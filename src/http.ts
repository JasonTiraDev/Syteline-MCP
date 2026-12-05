import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import {
  bearerAuthChallengeResponse,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  verifyBearerToken,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse
} from '@modelcontextprotocol/server';
import type { SytelineConfig } from './config.js';
import { createServer } from './server.js';
import { SytelineClient, SytelineError } from './syteline/client.js';
import type { AuditSink } from './audit.js';
import { createJwtVerifier, createTokenExchanger, loadOAuthOptions, profileFor, protectedResourceMetadata, type OAuthOptions } from './oauth.js';
import { log } from './log.js';
import { SignInLimiter } from './limiter.js';

/**
 * How HTTP callers prove who they are:
 * - `user`: HTTP Basic with the caller's own SyteLine login. The server signs in to SyteLine as
 *   that user, so SyteLine applies that user's permissions and stamps their name on changes.
 * - `passthrough`: `Authorization: Bearer <token>` is sent on to SyteLine unchecked. That is "token
 *   passthrough" in MCP terms, not MCP authorization: only behind a trusted gateway that has already
 *   signed the user in. Prefer `oauth`.
 * - `service`: one shared SyteLine login from the environment, guarded by SYTELINE_HTTP_API_KEY.
 *   For unattended jobs; everyone shares one identity.
 * - `oauth`: an access token from the site's identity provider, checked here (see oauth.ts). The
 *   user's roles pick their access profile; SyteLine is reached with the same token or a service login.
 */
export type HttpAuthMode = 'user' | 'passthrough' | 'service' | 'oauth';

export interface HttpOptions {
  port: number;
  host: string;
  path: string;
  auth: HttpAuthMode;
  apiKey?: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  tlsCert?: string;
  tlsKey?: string;
  oauth?: OAuthOptions;
  /** Take the client address from X-Forwarded-For (only behind a proxy that sets it). */
  trustProxy?: boolean;
}

/** Set by the node listener from the socket; any copy a caller sends is discarded. */
const PEER_HEADER = 'x-syteline-mcp-peer';

export function loadHttpOptions(env: NodeJS.ProcessEnv): HttpOptions {
  const auth = (env.SYTELINE_HTTP_AUTH?.trim() || 'user') as HttpAuthMode;
  if (!['user', 'passthrough', 'service', 'oauth'].includes(auth)) {
    throw new Error(`SYTELINE_HTTP_AUTH must be user, passthrough, service or oauth, got "${auth}".`);
  }
  const port = Number.parseInt(env.SYTELINE_HTTP_PORT ?? '3000', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`SYTELINE_HTTP_PORT is not a valid port: "${env.SYTELINE_HTTP_PORT}"`);
  const host = env.SYTELINE_HTTP_HOST?.trim() || '127.0.0.1';
  const list = (value: string | undefined) => (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  const options: HttpOptions = {
    port,
    host,
    path: env.SYTELINE_HTTP_PATH?.trim() || '/mcp',
    auth,
    apiKey: env.SYTELINE_HTTP_API_KEY || undefined,
    allowedHosts: [...localhostAllowedHostnames(), ...list(env.SYTELINE_HTTP_ALLOWED_HOSTS)],
    allowedOrigins: [...localhostAllowedOrigins(), ...list(env.SYTELINE_HTTP_ALLOWED_ORIGINS)],
    tlsCert: env.SYTELINE_HTTP_TLS_CERT || undefined,
    tlsKey: env.SYTELINE_HTTP_TLS_KEY || undefined,
    trustProxy: /^(1|true|yes)$/i.test(env.SYTELINE_HTTP_TRUST_PROXY ?? '')
  };
  if (auth === 'oauth') options.oauth = loadOAuthOptions(env, options.path);
  if (auth === 'service' && !options.apiKey) {
    throw new Error('SYTELINE_HTTP_AUTH=service needs SYTELINE_HTTP_API_KEY, so only your callers can use the shared login.');
  }
  if (Boolean(options.tlsCert) !== Boolean(options.tlsKey)) {
    throw new Error('Set both SYTELINE_HTTP_TLS_CERT and SYTELINE_HTTP_TLS_KEY, or neither.');
  }
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (!loopback && !options.tlsCert && !/^(1|true|yes)$/i.test(env.SYTELINE_HTTP_ALLOW_INSECURE ?? '')) {
    throw new Error(
      `Refusing to serve plain HTTP on ${host}: logins and tokens would cross the network unencrypted. Set SYTELINE_HTTP_TLS_CERT and SYTELINE_HTTP_TLS_KEY, put a TLS proxy in front and set SYTELINE_HTTP_ALLOW_INSECURE=true, or bind to 127.0.0.1.`
    );
  }
  return options;
}

const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

/** A name for a bearer token in the audit log: the user claim if it is a JWT, else a fingerprint. */
export function bearerIdentity(token: string): string {
  const [, payload] = token.split('.');
  if (payload) {
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
      const name = claims.upn ?? claims.preferred_username ?? claims.email ?? claims.unique_name ?? claims.sub;
      if (typeof name === 'string' && name) return name;
    } catch {
      // not a JWT
    }
  }
  return `bearer:${hash(token).slice(0, 12)}`;
}

interface Entry {
  client: SytelineClient;
  lastUsed: number;
}

/**
 * Hands out one SytelineClient per caller identity, so each user's SyteLine session
 * token is cached and reused, and idle ones are dropped.
 */
export class ClientPool {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<SytelineClient>>();

  constructor(
    private readonly config: SytelineConfig,
    private readonly audit: AuditSink | undefined,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly maxEntries = 500
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** A client signed in as this SyteLine user. Throws a SytelineError (status 401) when the login is wrong. */
  async forUser(username: string, password: string): Promise<SytelineClient> {
    const key = `u:${hash(username.toLowerCase(), password)}`;
    return this.get(key, async () => {
      const client = new SytelineClient({ ...this.config, username, password, token: undefined }, this.fetchImpl, { identity: username, audit: this.audit });
      await client.signIn();
      return client;
    });
  }

  /** A client that sends this caller's token on to SyteLine as it is, optionally under another access profile. */
  async forToken(token: string, options: { identity?: string; config?: SytelineConfig } = {}): Promise<SytelineClient> {
    const config = options.config ?? this.config;
    return this.get(`t:${hash(token)}:${config.policy.summary ?? ''}:${config.readOnly}`, async () =>
      new SytelineClient({ ...config, username: undefined, password: undefined, token }, this.fetchImpl, {
        identity: options.identity ?? bearerIdentity(token),
        audit: this.audit
      })
    );
  }

  private async get(key: string, make: () => Promise<SytelineClient>): Promise<SytelineClient> {
    const now = Date.now();
    for (const [k, entry] of this.entries) {
      if (now - entry.lastUsed > this.config.tokenTtlMs) this.entries.delete(k);
    }
    const found = this.entries.get(key);
    if (found) {
      found.lastUsed = now;
      return found.client;
    }
    // Callers arriving while the first one is still signing in share its sign-in, rather than
    // each opening a SyteLine session (and, with one session per user, ending each other's).
    const pending = this.pending.get(key);
    if (pending) return pending;
    const making = make().finally(() => this.pending.delete(key));
    this.pending.set(key, making);
    const client = await making;
    if (this.entries.size >= this.maxEntries) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (oldest) this.entries.delete(oldest[0]);
    }
    this.entries.set(key, { client, lastUsed: now });
    return client;
  }
}

function plain(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(hash(a));
  const y = Buffer.from(hash(b));
  return timingSafeEqual(x, y);
}

/**
 * The web-standard request handler: checks Host and Origin, works out who is calling,
 * and serves MCP with a server bound to that caller's SyteLine client.
 */
export function createHttpHandler(
  config: SytelineConfig,
  options: HttpOptions,
  deps: {
    pool: ClientPool;
    serviceClient?: SytelineClient;
    /** The configuration (policy, read-only) for an access profile; oauth mode only. */
    configForProfile?: (profile: string) => SytelineConfig;
    verifier?: import('@modelcontextprotocol/server').OAuthTokenVerifier;
    exchanger?: (userToken: string, cacheKey: string) => Promise<string>;
    /** Throttles failed sign-ins (user and service modes). */
    limiter?: SignInLimiter;
    /** Where failed and throttled sign-ins are recorded, besides stderr. */
    audit?: AuditSink;
  }
): (request: Request) => Promise<Response> {
  const limiter = deps.limiter ?? new SignInLimiter();
  const service = (): SytelineClient | undefined => deps.serviceClient;
  const clientAddress = (request: Request): string => {
    if (options.trustProxy) {
      // The right-most entry is the one the trusted proxy added; entries to its left come from the caller and can be forged.
      const forwarded = request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
      if (forwarded) return forwarded;
    }
    return request.headers.get(PEER_HEADER) ?? 'unknown';
  };
  /** Logs and audits a refused sign-in. */
  const recordSignIn = (user: string, address: string, outcome: 'denied' | 'error', message: string) => {
    log(`Sign-in ${outcome === 'denied' ? 'refused' : 'failed'} for ${user} from ${address}: ${message}`);
    deps.audit?.write({ time: new Date().toISOString(), user, tool: 'http_sign_in', args: { address }, outcome, ms: 0, message });
  };
  /** A 429 when this caller has failed too often, else undefined. */
  const throttled = (user: string | undefined, address: string): Response | undefined => {
    const wait = limiter.retryAfter(user, address);
    if (!wait) return undefined;
    recordSignIn(user ?? '(api key)', address, 'denied', `throttled for ${wait}s after repeated failed sign-ins`);
    return plain(429, `Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? 's' : ''}.`, { 'retry-after': String(wait) });
  };
  const oauth = options.oauth;
  const verifier = oauth ? (deps.verifier ?? createJwtVerifier(oauth)) : undefined;
  const metadataUrl = oauth ? getOAuthProtectedResourceMetadataUrl(oauth.publicUrl) : undefined;
  const metadataPath = metadataUrl ? new URL(metadataUrl).pathname : undefined;
  const exchangeToken = oauth?.exchange ? (deps.exchanger ?? createTokenExchanger(oauth.exchange)) : undefined;
  const mcp = createMcpHandler(
    (ctx) => {
      const client = ctx.authInfo?.extra?.client;
      if (!(client instanceof SytelineClient)) throw new Error('No SyteLine client for this request.');
      return createServer(client.config, { client });
    },
    { onerror: (error) => log('HTTP transport error', error) }
  );
  const challenge =
    options.auth === 'user'
      ? { 'www-authenticate': 'Basic realm="SyteLine", charset="UTF-8"' }
      : { 'www-authenticate': 'Bearer realm="SyteLine"' };

  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ status: 'ok' });
    if (oauth && (url.pathname === metadataPath || url.pathname === '/.well-known/oauth-protected-resource')) {
      return Response.json(protectedResourceMetadata(oauth), { headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.pathname !== options.path) return plain(404, `Not found. The MCP endpoint is ${options.path}.`);
    const rejected = hostHeaderValidationResponse(request, options.allowedHosts) ?? originValidationResponse(request, options.allowedOrigins);
    if (rejected) return rejected;

    const header = request.headers.get('authorization') ?? '';
    let client: SytelineClient | undefined;
    try {
      if (oauth && verifier) {
        let info;
        try {
          info = await verifyBearerToken(request.headers.get('authorization'), {
            verifier,
            requiredScopes: oauth.requiredScopes.length ? oauth.requiredScopes : undefined,
            resourceMetadataUrl: metadataUrl
          });
        } catch (error) {
          return bearerAuthChallengeResponse(error, { requiredScopes: oauth.requiredScopes, resourceMetadataUrl: metadataUrl });
        }
        const { user, roles } = info.extra as { user: string; roles: string[] };
        const profile = profileFor(oauth, roles);
        if (!profile) {
          return plain(403, `${user} is signed in but holds none of the roles this server maps to SyteLine access (${oauth.profileMap.map((m) => m.role).join(', ')}).`);
        }
        const profileConfig = deps.configForProfile?.(profile) ?? config;
        if (oauth.syteline === 'exchange' && exchangeToken) {
          let sytelineToken: string;
          try {
            sytelineToken = await exchangeToken(info.token, hash(info.token));
          } catch (error) {
            return bearerAuthChallengeResponse(error, { resourceMetadataUrl: metadataUrl });
          }
          // An exchanged token is an OAuth access token (ION API), which gateways expect as "Bearer <token>",
          // unlike a Mongoose session token. SYTELINE_AUTH_SCHEME still wins when it is set.
          client = await deps.pool.forToken(sytelineToken, { identity: user, config: { ...profileConfig, authScheme: profileConfig.authScheme || 'Bearer' } });
        } else {
          const shared = service();
          if (!shared) return plain(500, 'No SyteLine service login is configured (SYTELINE_USERNAME / SYTELINE_PASSWORD).');
          client = shared.actingAs(user, profileConfig);
        }
      } else if (options.auth === 'service') {
        const address = clientAddress(request);
        const presented = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? '';
        if (!presented || !sameSecret(presented, options.apiKey ?? '')) {
          const blocked = throttled(undefined, address);
          if (blocked) return blocked;
          if (presented) {
            limiter.failed(undefined, address);
            recordSignIn('(api key)', address, 'denied', 'wrong API key');
          }
          return plain(401, 'A valid API key is required.', challenge);
        }
        client = service();
      } else if (options.auth === 'passthrough') {
        const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
        if (!token) return plain(401, 'Send your SyteLine or ION API token as Authorization: Bearer <token>.', challenge);
        client = await deps.pool.forToken(token);
      } else {
        const basic = /^Basic\s+(.+)$/i.exec(header)?.[1];
        const decoded = basic ? Buffer.from(basic, 'base64').toString('utf8') : '';
        const split = decoded.indexOf(':');
        if (split <= 0) return plain(401, 'Sign in with your SyteLine user name and password (HTTP Basic).', challenge);
        const user = decoded.slice(0, split);
        const address = clientAddress(request);
        const blocked = throttled(user, address);
        if (blocked) return blocked;
        try {
          client = await deps.pool.forUser(user, decoded.slice(split + 1));
          limiter.succeeded(user);
        } catch (error) {
          if (error instanceof SytelineError && (error.status === 401 || /token|credential|authentic|refused the sign-in/i.test(error.message))) {
            limiter.failed(user, address);
            recordSignIn(user, address, 'denied', error.message);
            return plain(401, 'SyteLine did not accept that login.', challenge);
          }
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof SytelineError && (error.status === 401 || /token|credential|authentic/i.test(error.message))) {
        return plain(401, 'SyteLine did not accept that login.', challenge);
      }
      log('Sign-in failed', error);
      return plain(502, `Could not reach SyteLine to sign in: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!client) return plain(500, 'No SyteLine client is configured for this mode.');
    return mcp.fetch(request, { authInfo: { token: 'syteline', clientId: client.identity, scopes: [], extra: { client } } });
  };
}

/** Adapts the web-standard handler to node:http. */
function nodeListener(handler: (request: Request) => Promise<Response>, secure: boolean) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (key === PEER_HEADER) continue;
        if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
        else if (value !== undefined) headers.set(key, value);
      }
      if (req.socket.remoteAddress) headers.set(PEER_HEADER, req.socket.remoteAddress);
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(`${secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        signal: controller.signal,
        // @ts-expect-error Node's fetch needs duplex for streamed bodies
        duplex: hasBody ? 'half' : undefined
      });
      const response = await handler(request);
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (!response.body) return res.end();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
      }
      res.end();
    } catch (error) {
      log('HTTP request failed', error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    }
  };
}

export function serveHttp(handler: (request: Request) => Promise<Response>, options: HttpOptions): Promise<{ close: () => Promise<void>; port: number }> {
  const secure = Boolean(options.tlsCert);
  const listener = nodeListener(handler, secure);
  const server = secure
    ? createHttpsServer({ cert: readFileSync(options.tlsCert!), key: readFileSync(options.tlsKey!) }, listener)
    : createHttpServer(listener);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      resolve({ port, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}
