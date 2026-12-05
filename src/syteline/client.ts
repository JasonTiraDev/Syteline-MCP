import { AsyncLocalStorage } from 'node:async_hooks';
import type { SytelineConfig } from '../config.js';
import { log } from '../log.js';
import type { AuditSink } from '../audit.js';
import { isHidden, referencedProperties } from '../policy.js';

/** An error from SyteLine or the network, with a message written for the model to act on. */
export class SytelineError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'SytelineError';
  }
}

/**
 * The cancellation signal of the MCP request being handled. Tool handlers run inside
 * `withRequestSignal`, so a client cancelling a call (or disconnecting) aborts the
 * SyteLine request it started instead of leaving it running.
 */
const requestSignal = new AsyncLocalStorage<AbortSignal | undefined>();

export function withRequestSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return requestSignal.run(signal, fn);
}

type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, QueryValue>;
  /** JSON body; serialized with JSON.stringify. */
  json?: unknown;
  /** Raw binary body, sent as application/octet-stream. */
  binary?: Uint8Array;
  /** Skip the Authorization header (token and configuration endpoints). */
  anonymous?: boolean;
  headers?: Record<string, string>;
}

export interface BinaryResult {
  bytes: Uint8Array;
  contentType: string;
  fileName?: string;
}

/** Mongoose methods report failure in-band with `Success: false` and a `Message`. */
interface MethodResponse {
  Success?: boolean;
  Message?: string | null;
}

/**
 * Thin client for the Mongoose IDORequestService REST API.
 * Owns the session token: fetches it on first use, caches it, and refreshes
 * once on a 401.
 */
/** Built-in SyteLine logins that bypass SyteLine's own permissions. */
const SUPER_USERS = /^(sa|admin|administrator)$/i;
const warnedSuperUser = new Set<string>();

const SESSION_ENDED = /E=SessionDeleted|session has been deleted|session (has )?(expired|timed out)/i;
const SESSION_LIMIT = /session count limit/i;

/** One SyteLine session: its token, and the queue its requests wait in. Shared by clients made with `actingAs`. */
interface Session {
  token: string | undefined;
  tokenExpiresAt: number;
  tokenRequest: Promise<string> | undefined;
  /**
   * Mongoose ends a session that receives overlapping requests ("[E=SessionDeleted]"), and MCP
   * clients do call tools in parallel, so requests on one session are sent one at a time.
   */
  queue: Promise<unknown>;
  /** Requests queued or running on this session, for picking the least busy one. */
  inFlight: number;
}

export class SytelineClient {
  private readonly session: Session;
  /** Who this client acts as, for the audit log: the SyteLine user, or a label for a passed-through token. */
  readonly identity: string;
  /** Where tool calls are recorded, when an audit log is configured. */
  readonly audit: AuditSink | undefined;
  /** Told when SyteLine ends this client's session, so a ServiceSessions pool can react. */
  private readonly onSessionEnded: (() => void) | undefined;

  constructor(
    readonly config: SytelineConfig,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    options: { identity?: string; audit?: AuditSink; session?: Session; onSessionEnded?: () => void } = {}
  ) {
    this.onSessionEnded = options.onSessionEnded;
    this.identity = options.identity ?? config.username ?? 'token';
    this.audit = options.audit;
    this.session = options.session ?? {
      token: config.token,
      tokenExpiresAt: config.token ? Number.POSITIVE_INFINITY : 0,
      tokenRequest: undefined,
      queue: Promise.resolve(),
      inFlight: 0
    };
  }

  /** Requests waiting for or using this client's SyteLine session. */
  get load(): number {
    return this.session.inFlight;
  }

  /**
   * The same SyteLine session, recorded in the audit log as someone else and held to another
   * access policy. For a signed-in person using a shared service login: SyteLine sees the service
   * user, the policy and the audit log see the person.
   */
  actingAs(identity: string, config: SytelineConfig): SytelineClient {
    return new SytelineClient({ ...config, username: this.config.username, password: this.config.password, token: this.config.token }, this.fetchImpl, {
      identity,
      audit: this.audit,
      session: this.session
    });
  }

  /** Builds an absolute URL under the base URL. Keeps the base path (`/IDORequestService/ido`). */
  url(path: string, query: Record<string, QueryValue> = {}): URL {
    const segments = path.replace(/^\/+/, '');
    const url = new URL(`${this.config.baseUrl}/${segments}`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    return url;
  }

  async json<T = unknown>(path: string, options: RequestOptions = {}, retried = false): Promise<T> {
    options = this.guardHidden(path, options);
    const response = await this.send(path, { ...options, headers: { Accept: 'application/json', ...options.headers } });
    const text = await response.text();
    if (!text) return {} as T;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Some endpoints (token, older builds) answer with a bare string.
      return text as T;
    }
    const method = body as MethodResponse;
    if (method && typeof method === 'object' && method.Success === false) {
      const message = method.Message || 'no message given';
      // An administrator, an idle timeout or a license sweep can end the session while the token
      // still looks valid; Mongoose then answers 200 with this message. Sign in again once.
      if (SESSION_ENDED.test(message) && !options.anonymous && !retried && !this.config.token) {
        log('SyteLine ended the session, signing in again');
        this.onSessionEnded?.();
        this.invalidateToken();
        return this.json<T>(path, options, true);
      }
      if (SESSION_LIMIT.test(message)) {
        throw new SytelineError(
          `SyteLine refused a new session for ${this.identity}: the user's session limit is reached. Close the user's other sessions (Session Management form) or wait for idle ones to expire, then try again.`
        );
      }
      throw new SytelineError(`SyteLine reported a failure: ${message}`);
    }
    return this.stripHidden(path, body) as T;
  }

  /**
   * Hidden properties (SYTELINE_HIDE_PROPERTIES, or the profile's) are enforced here, under every
   * tool, resource and completion: they are dropped from what is asked for and from what comes
   * back, and a filter, sort or write that names one is refused, so a value can't be inferred.
   */
  private guardHidden(path: string, options: RequestOptions): RequestOptions {
    const policy = this.config.policy;
    if (!policy?.hideProperties.patterns.length) return options;
    const [kind, rawIdo] = path.split('/');
    const ido = decodeURIComponent(rawIdo ?? '');
    const refuse = (property: string, what: string) =>
      new SytelineError(`${ido}.${property} is hidden by this server's access policy, so it can't be ${what}. Tell the user; an administrator can change SYTELINE_HIDE_PROPERTIES.`);
    const query = { ...(options.query ?? {}) };
    if (kind === 'load') {
      for (const name of [...referencedProperties(String(query.filter ?? '')), ...referencedProperties(String(query.orderBy ?? ''))]) {
        if (isHidden(policy, ido, name)) throw refuse(name, 'used in a filter or sort');
      }
      if (typeof query.properties === 'string' && query.properties.trim() !== '*') {
        const kept = query.properties.split(',').filter((p) => !isHidden(policy, ido, p.trim()));
        if (!kept.length) throw refuse(query.properties, 'read');
        query.properties = kept.join(',');
      }
      return { ...options, query };
    }
    if (kind === 'file' && typeof query.property === 'string' && isHidden(policy, ido, query.property)) throw refuse(query.property, 'read');
    if (kind === 'update') {
      const changes = (options.json as { Changes?: Array<{ Properties?: Array<{ Name: string }> }> } | undefined)?.Changes ?? [];
      for (const change of changes) for (const p of change.Properties ?? []) if (isHidden(policy, ido, p.Name)) throw refuse(p.Name, 'changed');
    }
    return options;
  }

  private stripHidden(path: string, body: unknown): unknown {
    const policy = this.config.policy;
    if (!policy?.hideProperties.patterns.length || !body || typeof body !== 'object') return body;
    const [kind, rawIdo] = path.split('/');
    const ido = decodeURIComponent(rawIdo ?? '');
    const hidden = (name: unknown) => typeof name === 'string' && isHidden(policy, ido, name);
    const cleanRow = (row: unknown): unknown =>
      Array.isArray(row)
        ? row.filter((pair) => !(pair && typeof pair === 'object' && hidden((pair as { Name?: unknown }).Name)))
        : row && typeof row === 'object'
          ? Object.fromEntries(Object.entries(row).filter(([k]) => !hidden(k)))
          : row;
    const b = body as Record<string, unknown>;
    if (kind === 'load' && Array.isArray(b.Items)) return { ...b, Items: b.Items.map(cleanRow) };
    if (kind === 'info' && Array.isArray(b.Properties)) {
      return { ...b, Properties: b.Properties.filter((p) => !hidden((p as { Name?: unknown })?.Name)) };
    }
    if (kind === 'update' && Array.isArray(b.RefreshItems)) {
      return {
        ...b,
        RefreshItems: b.RefreshItems.map((item) =>
          item && typeof item === 'object' && Array.isArray((item as { Properties?: unknown }).Properties)
            ? { ...item, Properties: cleanRow((item as { Properties: unknown[] }).Properties) }
            : cleanRow(item)
        )
      };
    }
    return body;
  }

  async binary(path: string, options: RequestOptions = {}): Promise<BinaryResult> {
    options = this.guardHidden(path, options);
    const response = await this.send(path, { ...options, headers: { Accept: '*/*', ...options.headers } });
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > this.config.maxDownloadBytes) {
      throw new SytelineError(
        `The file is ${formatBytes(length)}, over the ${formatBytes(this.config.maxDownloadBytes)} download limit (SYTELINE_MAX_DOWNLOAD_MB).`
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > this.config.maxDownloadBytes) {
      throw new SytelineError(
        `The file is ${formatBytes(bytes.byteLength)}, over the ${formatBytes(this.config.maxDownloadBytes)} download limit (SYTELINE_MAX_DOWNLOAD_MB).`
      );
    }
    if (contentType.includes('application/json')) {
      // Errors and some document payloads come back as JSON even on binary endpoints.
      const text = new TextDecoder().decode(bytes);
      try {
        const body = JSON.parse(text) as MethodResponse;
        if (body && body.Success === false) {
          throw new SytelineError(`SyteLine reported a failure: ${body.Message || 'no message given'}`);
        }
      } catch (error) {
        if (error instanceof SytelineError) throw error;
      }
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const fileName = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
    return { bytes, contentType, fileName: fileName ? decodeURIComponent(fileName) : undefined };
  }

  /** Counts the request against this session from the start (sign-in included), so ServiceSessions can spread load. */
  private async send(path: string, options: RequestOptions, retried = false): Promise<Response> {
    if (options.anonymous) return this.sendNow(path, options, retried);
    this.session.inFlight++;
    try {
      return await this.sendNow(path, options, retried);
    } finally {
      this.session.inFlight--;
    }
  }

  private async sendNow(path: string, options: RequestOptions, retried = false): Promise<Response> {
    const url = this.url(path, options.query);
    const headers: Record<string, string> = {
      'X-Infor-MongooseConfig': this.config.configName,
      ...options.headers
    };
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.binary) {
      headers['Content-Type'] = 'application/octet-stream';
      body = options.binary as unknown as BodyInit;
    }
    if (!options.anonymous) {
      const token = await this.getToken();
      headers.Authorization = this.config.authScheme ? `${this.config.authScheme} ${token}` : token;
    }

    // The token request is shared between calls, so only the caller's own requests follow its cancellation.
    const cancel = options.anonymous ? undefined : requestSignal.getStore();
    // The timeout starts when the request is sent, not while it waits its turn.
    let timeout: AbortSignal | undefined;
    let response: Response;
    try {
      const request = () => {
        if (cancel?.aborted) throw new Error('cancelled');
        timeout = AbortSignal.timeout(this.config.requestTimeoutMs);
        return this.fetchImpl(url, {
          method: options.method ?? 'GET',
          headers,
          body,
          signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout
        });
      };
      if (options.anonymous) {
        response = await request();
      } else {
        // Wait for the session's earlier requests (whatever their outcome), then hold it until the answer is read.
        const turn = this.session.queue.then(async () => {
          const r = await request();
          const buffered = new Response(await r.arrayBuffer(), { status: r.status, statusText: r.statusText, headers: r.headers });
          return buffered;
        });
        this.session.queue = turn.catch(() => undefined);
        response = await turn;
      }
    } catch (error) {
      if (cancel?.aborted) throw new SytelineError('The request was cancelled.');
      if (timeout?.aborted) {
        throw new SytelineError(
          `SyteLine did not answer within ${this.config.requestTimeoutMs / 1000} seconds (SYTELINE_TIMEOUT_SECONDS). Narrow the request, for example with a filter or a smaller recordCap.`
        );
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new SytelineError(`Could not reach SyteLine at ${url.origin}: ${reason}`);
    }

    if (response.status === 401 && !options.anonymous && !retried && !this.config.token) {
      log('401 from SyteLine, refreshing the session token');
      this.invalidateToken();
      return this.send(path, options, true);
    }
    if (!response.ok) {
      throw await errorFromResponse(response, path);
    }
    return response;
  }

  invalidateToken(): void {
    if (this.config.token) return;
    this.session.token = undefined;
    this.session.tokenExpiresAt = 0;
  }

  private async getToken(): Promise<string> {
    if (this.session.token && Date.now() < this.session.tokenExpiresAt) return this.session.token;
    // Concurrent tool calls share one token request.
    this.session.tokenRequest ??= this.fetchToken().finally(() => {
      this.session.tokenRequest = undefined;
    });
    return this.session.tokenRequest;
  }

  /** Gets a session token now, so a wrong login fails here rather than on the first tool call. */
  async signIn(): Promise<void> {
    await this.getToken();
  }

  private async fetchToken(): Promise<string> {
    const { username, password, configName } = this.config;
    if (!username || !password) {
      throw new SytelineError('The SyteLine token was rejected and no SYTELINE_USERNAME/SYTELINE_PASSWORD are set to get a new one.');
    }
    // Header form of the token call, so the password never appears in a URL or access log.
    let result: { Token?: string } | string;
    try {
      result = await this.json<{ Token?: string } | string>(`token/${encodeURIComponent(configName)}`, {
        anonymous: true,
        headers: { username, password, Accept: 'application/json, text/plain' }
      });
    } catch (error) {
      // Mongoose gives an unlicensed or disabled user only this generic line.
      if (error instanceof SytelineError && /contact the system administrator/i.test(error.message)) {
        throw new SytelineError(
          `SyteLine refused the sign-in for ${username}. The usual cause is that the user has no license module assigned (User Modules form) or is disabled; ask the SyteLine administrator.`,
          error.status
        );
      }
      throw error;
    }
    const token = (typeof result === 'string' ? result : result.Token ?? '').replace(/^"|"$/g, '').trim();
    if (!token) {
      throw new SytelineError(`SyteLine returned no token for configuration "${configName}". Check SYTELINE_CONFIG and the credentials.`);
    }
    this.session.token = token;
    this.session.tokenExpiresAt = Date.now() + this.config.tokenTtlMs;
    log(`Acquired a session token for configuration ${configName}`);
    if (SUPER_USERS.test(username) && !warnedSuperUser.has(username.toLowerCase())) {
      warnedSuperUser.add(username.toLowerCase());
      log(
        `Warning: signed in to SyteLine as ${username}, a super user. SyteLine will not limit what the assistant can read or change; only this server's profile does. Use a SyteLine user with just the rights the assistant needs.`
      );
    }
    return token;
  }
}

async function errorFromResponse(response: Response, path: string): Promise<SytelineError> {
  let detail = '';
  try {
    const text = await response.text();
    try {
      const body = JSON.parse(text) as MethodResponse & { message?: string };
      detail = body.Message || body.message || text;
    } catch {
      detail = text;
    }
  } catch {
    // ignore unreadable bodies
  }
  detail = detail.trim().slice(0, 500);
  const hint =
    response.status === 401
      ? ' Authentication failed: check SYTELINE_USERNAME, SYTELINE_PASSWORD and SYTELINE_CONFIG.'
      : response.status === 404
        ? ' Check the IDO, method or event name (they are case-sensitive).'
        : '';
  return new SytelineError(
    `SyteLine returned HTTP ${response.status} for ${path.split('?')[0]}.${detail ? ` ${detail}` : ''}${hint}`,
    response.status
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * A few SyteLine sessions on one service login, for HTTP modes where many people share it.
 * Mongoose answers one request per session at a time, so with a single session everyone waits in
 * line; with several, each request goes to the least busy one. A session signs in only when it is
 * first needed, so the extra ones (and the licenses they hold) are used only under load.
 */
export class ServiceSessions {
  readonly clients: SytelineClient[];
  /**
   * True once SyteLine has ended one of the pool's sessions. Many SyteLine sites end a user's
   * earlier session when the same user signs in again (seen live on a demo system), so sessions on
   * one login would keep knocking each other out. The pool then uses only its first session.
   */
  collapsed = false;

  constructor(config: SytelineConfig, size: number, fetchImpl: typeof fetch = globalThis.fetch, audit?: AuditSink) {
    const onSessionEnded = () => {
      if (this.clients.length < 2 || this.collapsed) return;
      this.collapsed = true;
      log(
        `SyteLine ended one of the ${this.clients.length} service sessions for ${config.username ?? 'the service user'}, which usually means it allows one session per user. Using one session from now on; set SYTELINE_SERVICE_SESSIONS=1, or give the server a SyteLine user allowed several sessions.`
      );
    };
    this.clients = Array.from({ length: Math.max(1, size) }, () => new SytelineClient(config, fetchImpl, { audit, onSessionEnded }));
  }

  /** The session with the fewest requests waiting; the first one when all are equal or the pool has collapsed. */
  pick(): SytelineClient {
    if (this.collapsed) return this.clients[0];
    return this.clients.reduce((best, c) => (c.load < best.load ? c : best), this.clients[0]);
  }
}
