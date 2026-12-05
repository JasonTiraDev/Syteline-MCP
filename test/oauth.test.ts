import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNodeServer, type Server } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig, type SytelineConfig } from '../src/config.js';
import { SytelineClient } from '../src/syteline/client.js';
import { ClientPool, createHttpHandler, loadHttpOptions, serveHttp } from '../src/http.js';
import { createTokenExchanger, loadOAuthOptions, profileFor } from '../src/oauth.js';
import type { AuditRecord } from '../src/audit.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const PUBLIC = 'https://mcp.example.com';

/** A pretend identity provider: discovery document and signing keys on a local port. */
let idp: Server;
let issuer: string;
let signingKey: CryptoKey;
let otherKey: CryptoKey;

before(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  idp = createNodeServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/keys` }));
    if (req.url === '/keys') return res.end(JSON.stringify({ keys: [jwk] }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', () => r()));
  const address = idp.address();
  issuer = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
after(() => idp.close());

async function token(claims: Record<string, unknown>, options: { key?: CryptoKey; audience?: string; expiresIn?: string; iss?: string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(options.iss ?? issuer)
    .setAudience(options.audience ?? `${PUBLIC}/mcp`)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(options.key ?? signingKey);
}

const OAUTH_ENV = () => ({
  SYTELINE_HTTP_AUTH: 'oauth',
  SYTELINE_HTTP_PUBLIC_URL: PUBLIC,
  SYTELINE_HTTP_ALLOWED_HOSTS: 'mcp.example.com',
  SYTELINE_OAUTH_ISSUER: issuer,
  SYTELINE_OAUTH_ALLOW_HTTP_ISSUER: 'true',
  SYTELINE_OAUTH_PROFILE_MAP: 'erp-admins=full,erp-orders=customer-service,erp-readers=read-only'
});

async function start(extra: Record<string, string> = {}) {
  const env = { ...OAUTH_ENV(), ...extra };
  const seen: Array<{ path: string; authorization?: string }> = [];
  const records: AuditRecord[] = [];
  let signIns = 0;
  const exchanges: URLSearchParams[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.href === 'https://idp.example.com/token') {
      const form = new URLSearchParams(String(init.body));
      exchanges.push(form);
      return Response.json({ access_token: `sl-token-${exchanges.length}`, expires_in: 3600 });
    }
    const headers = (init.headers ?? {}) as Record<string, string>;
    seen.push({ path: url.pathname, authorization: headers.Authorization });
    if (url.pathname.endsWith('/token/SL_TEST')) {
      signIns += 1;
      return Response.json({ Token: 'svc-token' });
    }
    return Response.json({ Items: [{ Item: 'A' }], MoreRowsExist: false, Success: true, RefreshItems: [] });
  };
  const base = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'svc_mcp', SYTELINE_PASSWORD: 'svc-pw', ...env };
  const options = { ...loadHttpOptions({ SYTELINE_HTTP_PORT: '1', ...env }), port: 0 };
  const config = loadConfig(base);
  const audit = { write: (r: AuditRecord) => records.push(r) };
  const configForProfile = (profile: string): SytelineConfig => loadConfig({ ...base, SYTELINE_PROFILE: profile });
  const serviceClient = new SytelineClient(config, fetchImpl, { audit });
  const pool = new ClientPool(config, audit, fetchImpl);
  const exchanger = options.oauth?.exchange ? createTokenExchanger(options.oauth.exchange, fetchImpl) : undefined;
  const server = await serveHttp(createHttpHandler(config, options, { pool, serviceClient, configForProfile, exchanger }), options);
  const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
  const connect = async (bearer: string) => {
    const client = new Client({ name: 'oauth-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }));
    return client;
  };
  const raw = (headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: '{}' });
  return { server, url, seen, records, connect, raw, exchanges, signIns: () => signIns };
}

const load = { name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'] } };

describe('OAuth resource-server mode', () => {
  it('challenges a caller without a token and points it at the identity provider', async () => {
    const t = await start();
    try {
      const response = await t.raw();
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
      const metadata = (await (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', t.url))).json()) as Record<string, unknown>;
      assert.equal(metadata.resource, `${PUBLIC}/mcp`);
      assert.deepEqual(metadata.authorization_servers, [issuer]);
    } finally {
      await t.server.close();
    }
  });

  it('refuses forged, expired and wrong-audience tokens', async () => {
    const t = await start();
    try {
      for (const bad of [
        await token({ preferred_username: 'mallory', roles: ['erp-admins'] }, { key: otherKey }),
        await token({ preferred_username: 'mallory', roles: ['erp-admins'] }, { expiresIn: '-10m' }),
        await token({ preferred_username: 'mallory', roles: ['erp-admins'] }, { audience: 'https://other.example.com' }),
        await token({ preferred_username: 'mallory', roles: ['erp-admins'] }, { iss: 'https://evil.example.com' }),
        'not-a-jwt'
      ]) {
        assert.equal((await t.raw({ authorization: `Bearer ${bad}` })).status, 401);
      }
      assert.equal(t.seen.length, 0, 'nothing reached SyteLine');
    } finally {
      await t.server.close();
    }
  });

  it('gives each user the profile their roles map to, on one shared SyteLine session', async () => {
    const t = await start();
    try {
      const alice = await t.connect(await token({ preferred_username: 'alice@example.com', roles: ['erp-readers'] }));
      const bob = await t.connect(await token({ upn: 'bob@example.com', groups: ['erp-orders', 'staff'] }));

      const aliceTools = (await alice.listTools()).tools.map((x) => x.name);
      assert.ok(!aliceTools.includes('syteline_update_collection'), 'read-only profile hides writes');
      assert.match(alice.getInstructions() ?? '', /read-only/);
      assert.equal((await alice.callTool(load)).isError, undefined);

      const bobItems = await bob.callTool({ name: 'syteline_update_collection', arguments: { ido: 'SLItems', changes: [{ action: 'update', itemId: 'x', properties: { Description: 'y' } }] } });
      assert.match((bobItems.content as Array<{ text: string }>)[0].text, /does not allow changes to SLItems/);
      const bobOrders = await bob.callTool({ name: 'syteline_update_collection', arguments: { ido: 'SLCos', changes: [{ action: 'update', itemId: 'x', properties: { CustPo: 'y' } }] } });
      assert.equal(bobOrders.isError, undefined);

      assert.deepEqual(
        t.records.map((r) => [r.user, r.tool, r.outcome]),
        [
          ['alice@example.com', 'syteline_load_collection', 'ok'],
          ['bob@example.com', 'syteline_update_collection', 'denied'],
          ['bob@example.com', 'syteline_update_collection', 'ok']
        ]
      );
      assert.equal(t.signIns(), 1, 'both users share the service session');
      assert.ok(t.seen.filter((s) => !s.path.includes('/token/')).every((s) => s.authorization === 'svc-token'));
    } finally {
      await t.server.close();
    }
  });

  it('refuses a signed-in user who holds none of the mapped roles', async () => {
    const t = await start();
    try {
      const response = await t.raw({ authorization: `Bearer ${await token({ preferred_username: 'carol', roles: ['marketing'] })}` });
      assert.equal(response.status, 403);
      assert.match(await response.text(), /carol is signed in but holds none of the roles/);
    } finally {
      await t.server.close();
    }
  });

  it('exchanges the user token for a SyteLine token instead of passing it through', async () => {
    const t = await start({
      SYTELINE_OAUTH_SYTELINE: 'exchange',
      SYTELINE_OAUTH_EXCHANGE_TOKEN_URL: 'https://idp.example.com/token',
      SYTELINE_OAUTH_EXCHANGE_CLIENT_ID: 'mcp-server',
      SYTELINE_OAUTH_EXCHANGE_CLIENT_SECRET: 'shh',
      SYTELINE_OAUTH_EXCHANGE_AUDIENCE: 'https://ionapi.example.com'
    });
    try {
      const jwt = await token({ preferred_username: 'dave', roles: ['erp-admins'] });
      const dave = await t.connect(jwt);
      await dave.callTool(load);
      await dave.callTool(load);
      assert.equal(t.signIns(), 0);
      assert.equal(t.exchanges.length, 1, 'the exchanged token is cached');
      assert.equal(t.exchanges[0].get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
      assert.equal(t.exchanges[0].get('subject_token'), jwt);
      assert.equal(t.exchanges[0].get('audience'), 'https://ionapi.example.com');
      const sytelineCalls = t.seen.filter((s) => s.path.includes('/load/'));
      assert.ok(sytelineCalls.length >= 2);
      assert.ok(sytelineCalls.every((s) => s.authorization === 'Bearer sl-token-1'), 'SyteLine never sees the user token, and the exchanged one goes as Bearer');
      assert.equal(t.records[0].user, 'dave');
    } finally {
      await t.server.close();
    }
  });

  it('accepts the audience with or without a trailing slash', async () => {
    const t = await start();
    try {
      const jwt = await token({ preferred_username: 'erin', roles: ['erp-readers'] }, { audience: `${PUBLIC}/mcp/` });
      assert.equal((await (await t.connect(jwt)).callTool(load)).isError, undefined);
    } finally {
      await t.server.close();
    }
  });

  it('validates its settings', () => {
    assert.throws(() => loadOAuthOptions({ SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_DEFAULT_PROFILE: 'read-only' }, '/mcp'), /SYTELINE_OAUTH_ISSUER/);
    assert.throws(() => loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'http://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_DEFAULT_PROFILE: 'read-only' }, '/mcp'), /https/);
    assert.throws(() => loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC }, '/mcp'), /PROFILE_MAP/);
    assert.throws(() => loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_PROFILE_MAP: 'x=root' }, '/mcp'), /role=profile/);
    const options = loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_PROFILE_MAP: 'Admins=full,Readers=read-only' }, '/mcp');
    assert.deepEqual(options.audience, [`${PUBLIC}/mcp`, `${PUBLIC}/mcp/`]);
    assert.throws(() => loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_DEFAULT_PROFILE: 'full', SYTELINE_OAUTH_SYTELINE: 'forward' }, '/mcp'), /service or exchange/);
    assert.throws(() => loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://idp.example.com', SYTELINE_HTTP_PUBLIC_URL: PUBLIC, SYTELINE_OAUTH_DEFAULT_PROFILE: 'full', SYTELINE_OAUTH_SYTELINE: 'exchange' }, '/mcp'), /EXCHANGE_TOKEN_URL/);
    assert.equal(profileFor(options, ['readers', 'admins']), 'full', 'strongest mapped role wins, case-insensitive');
    assert.equal(profileFor(options, ['nobody']), undefined);
  });
});

describe('token exchange grants', () => {
  it("sends Entra ID's on-behalf-of form", async () => {
    let form: URLSearchParams | undefined;
    let auth = '';
    const exchange = createTokenExchanger(
      { tokenUrl: 'https://login.example.com/token', clientId: 'mcp', clientSecret: 's', grant: 'on-behalf-of', scope: 'https://ionapi.example.com/.default' },
      async (_input, init = {}) => {
        form = new URLSearchParams(String(init.body));
        auth = (init.headers as Record<string, string>).authorization;
        return Response.json({ access_token: 'obo', expires_in: 600 });
      }
    );
    assert.equal(await exchange('user-jwt', 'k'), 'obo');
    assert.equal(form?.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(form?.get('assertion'), 'user-jwt');
    assert.equal(form?.get('requested_token_use'), 'on_behalf_of');
    assert.equal(auth, `Basic ${Buffer.from('mcp:s').toString('base64')}`);
  });

  it('reports a refused exchange as an invalid token', async () => {
    const exchange = createTokenExchanger(
      { tokenUrl: 'https://login.example.com/token', clientId: 'mcp', clientSecret: 's', grant: 'token-exchange' },
      async () => Response.json({ error: 'invalid_grant', error_description: 'consent required' }, { status: 400 })
    );
    await assert.rejects(exchange('user-jwt', 'k'), /consent required/);
  });
});
