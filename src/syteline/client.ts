import { AsyncLocalStorage } from 'node:async_hooks';
import type { IonApiCredentials, SytelineConfig } from '../config.js';
import { log } from '../log.js';
import type { AuditSink } from '../audit.js';
import { isHidden, referencedProperties, unsafeExpression } from '../policy.js';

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
  /** Largest body to read; a larger declared Content-Length is not downloaded. */
  maxBytes?: number;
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
/** The token each answered request was sent with, so a session-ended retry can tell if someone already signed in again. */
const usedToken = new WeakMap<Response, string>();

/** One SyteLine session: its token, and the queue its requests wait in. Shared by clients made with `actingAs`. */
interface Session {
  token: string | undefined;
  tokenExpiresAt: number;
  /** ION API only: the refresh token the last grant returned, if any. */
  refreshToken?: string;
  tokenRequest: Promise<string> | undefined;
  /**
   * Mongoose ends a session that receives overlapping requests ("[E=SessionDeleted]"), and MCP
   * clients do call tools in parallel, so requests on one session are sent one at a time.
   */
  queue: Promise<unknown>;
}

export class SytelineClient {
  private readonly session: Session;
  /** Who this client acts as, for the audit log: the SyteLine user, or a label for a passed-through token. */
  readonly identity: string;
  /** Where tool calls are recorded, when an audit log is configured. */
  readonly audit: AuditSink | undefined;

  constructor(
    readonly config: SytelineConfig,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    options: { identity?: string; audit?: AuditSink; session?: Session } = {}
  ) {
    this.identity = options.identity ?? config.username ?? (config.ion && !config.token ? `ion:${config.ion.tenant}` : 'token');
    this.audit = options.audit;
    this.session = options.session ?? {
      token: config.token,
      tokenExpiresAt: config.token ? Number.POSITIVE_INFINITY : 0,
      tokenRequest: undefined,
      queue: Promise.resolve()
    };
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
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // The token and configuration endpoints (and older builds) answer with a bare string. Anything
      // else that isn't JSON is a sign-in page, proxy or IIS error page: don't read it as "no rows".
      if (options.anonymous) return (text ? text : {}) as T;
      throw new SytelineError(
        `SyteLine answered ${path.split('?')[0]} with ${text ? 'something that is not JSON' : 'an empty body'} (HTTP ${response.status}${text ? `: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''}). A proxy, sign-in page or IIS error may be in the way; check SYTELINE_BASE_URL.`
      );
    }
    const method = body as MethodResponse;
    if (method && typeof method === 'object' && method.Success === false) {
      const message = method.Message || 'no message given';
      // An administrator, an idle timeout or a license sweep can end the session while the token
      // still looks valid; Mongoose then answers 200 with this message. Sign in again once.
      if (SESSION_ENDED.test(message) && !options.anonymous && !retried && !this.config.token) {
        log('SyteLine ended the session, signing in again');
        this.invalidateToken(usedToken.get(response));
        return this.json<T>(path, options, true);
      }
      if (SESSION_LIMIT.test(message)) {
        throw new SytelineError(
          `SyteLine refused a new session for ${this.identity}: the user's session limit is reached. Close the user's other sessions (Session Management form) or wait for idle ones to expire, then try again.`
        );
      }
      if (/Consumer Key is not found|Missing Mongoose configuration header/i.test(message)) {
        throw new SytelineError(
          `SyteLine reported a failure: ${message} Through the ION API gateway, SYTELINE_CONFIG must be the tenant's Mongoose configuration (often the tenant ID plus a site suffix, shown in the SyteLine client under Help > About), not the bare tenant ID. Leave SYTELINE_CONFIG unset to have the server look it up.`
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
    if (path.startsWith('load/')) {
      for (const [what, expression] of [['filter', options.query?.filter], ['sort', options.query?.orderBy]] as const) {
        const problem = unsafeExpression(expression === undefined || expression === null ? undefined : String(expression));
        if (problem) throw new SytelineError(`The ${what} was not sent because ${problem}. Write it as a plain SQL WHERE or ORDER BY fragment.`);
      }
    }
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
    const response = await this.send(path, { ...options, maxBytes: this.config.maxDownloadBytes, headers: { Accept: '*/*', ...options.headers } });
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

  private async send(path: string, options: RequestOptions, retried = false): Promise<Response> {
    const url = this.url(path, options.query);
    const headers: Record<string, string> = {
      ...(this.config.configName ? { 'X-Infor-MongooseConfig': this.config.configName } : {}),
      ...options.headers
    };
    // Through the ION API gateway every call needs the bearer token, even the ones Mongoose answers
    // without a sign-in when called directly (configurations).
    options = options.anonymous && this.config.connection === 'ion' ? { ...options, anonymous: false } : options;
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.binary) {
      headers['Content-Type'] = 'application/octet-stream';
      body = options.binary as unknown as BodyInit;
    }
    let token: string | undefined;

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
          // Never follow a redirect: the sign-in headers (username, password) would go with it.
          redirect: 'error',
          signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout
        });
      };
      if (options.anonymous) {
        response = await request();
      } else {
        // Wait for the session's earlier requests (whatever their outcome), then hold it until the answer is read.
        // The token is read in this request's turn, so a request queued behind a sign-in that ended
        // the old session uses the new token instead of failing and signing in yet again.
        const turn = this.session.queue.then(async () => {
          token = await this.getToken();
          headers.Authorization = this.config.authScheme ? `${this.config.authScheme} ${token}` : token;
          const r = await request();
          // Don't read a body that is already known to be over the download limit.
          const length = Number(r.headers.get('content-length') ?? 0);
          if (options.maxBytes && length > options.maxBytes) {
            await r.body?.cancel().catch(() => undefined);
            return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
          }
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
          options.method === 'POST'
            ? `SyteLine did not answer within ${this.config.requestTimeoutMs / 1000} seconds (SYTELINE_TIMEOUT_SECONDS). The change may or may not have been saved: read the data again before retrying, so it isn't made twice.`
            : `SyteLine did not answer within ${this.config.requestTimeoutMs / 1000} seconds (SYTELINE_TIMEOUT_SECONDS). Narrow the request, for example with a filter or a smaller recordCap.`
        );
      }
      if (error instanceof SytelineError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const cause = (error as { cause?: { message?: string } })?.cause?.message ?? '';
      if (/redirect/i.test(`${reason} ${cause}`)) {
        throw new SytelineError(
          `SyteLine at ${url.origin} answered with a redirect, which this server does not follow (sign-in details would go with it). Set SYTELINE_BASE_URL to the address it redirects to.`
        );
      }
      throw new SytelineError(`Could not reach SyteLine at ${url.origin}: ${reason}`);
    }

    if (response.status === 401 && !options.anonymous && !retried && !this.config.token) {
      log('401 from SyteLine, refreshing the session token');
      this.invalidateToken(token);
      return this.send(path, options, true);
    }
    if (!response.ok) {
      throw await errorFromResponse(response, path, this.config.connection === 'ion');
    }
    if (token) usedToken.set(response, token);
    return response;
  }

  /**
   * Forgets the session token. Given the token a failed request used, only forgets it if it is
   * still the current one: another request may already have signed in again.
   */
  invalidateToken(failed?: string): void {
    if (this.config.token) return;
    if (failed !== undefined && this.session.token !== failed) return;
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

  private async fetchIonToken(ion: IonApiCredentials): Promise<string> {
    const timeout = this.config.requestTimeoutMs;
    let result: { status: number; body: Record<string, unknown> } | undefined;
    if (this.session.refreshToken) {
      result = await ionTokenRequest(this.fetchImpl, ion, timeout, { grant_type: 'refresh_token', refresh_token: this.session.refreshToken }).catch(() => undefined);
      this.session.refreshToken = undefined;
      if (result && typeof result.body.access_token !== 'string') result = undefined;
    }
    result ??= await ionTokenRequest(
      this.fetchImpl,
      ion,
      timeout,
      ion.serviceAccountKey && ion.serviceAccountSecret
        ? { grant_type: 'password', username: ion.serviceAccountKey, password: ion.serviceAccountSecret }
        : { grant_type: 'client_credentials' }
    );
    const { status, body } = result;
    const token = typeof body.access_token === 'string' ? body.access_token.trim() : '';
    if (!token) {
      const code = typeof body.error === 'string' ? body.error : `HTTP ${status}`;
      const detail = typeof body.error_description === 'string' && body.error_description ? `: ${body.error_description.slice(0, 200)}` : '';
      const hint = /service account/i.test(detail)
        ? ' Download the .ionapi file again with Create Service Account turned on, for an Infor OS user linked to a SyteLine user.'
        : /invalid_client/i.test(code)
          ? ' The client id or secret is wrong, or the authorized app was deleted; download the .ionapi file again.'
          : /ambiguous uri/i.test(detail)
            ? ' The token URL is malformed; check pu and ot in the .ionapi file.'
            : '';
      throw new SytelineError(`The ION API gateway refused the sign-in (${code}${detail}).${hint}`, status);
    }
    const lifetime = Number(body.expires_in);
    // Renew a minute early, so a call never leaves with a token about to lapse. No stated lifetime: SYTELINE_TOKEN_TTL_MINUTES.
    const ttl = Number.isFinite(lifetime) && lifetime > 0 ? Math.max(lifetime - 60, lifetime / 2) * 1000 : this.config.tokenTtlMs;
    this.session.token = token;
    this.session.tokenExpiresAt = Date.now() + ttl;
    this.session.refreshToken = typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined;
    log(`Acquired an ION API token for tenant ${ion.tenant}${this.config.configName ? `, configuration ${this.config.configName}` : ''}`);
    return token;
  }

  /**
   * In ion mode with no SYTELINE_CONFIG: asks the gateway which Mongoose configurations belong to
   * the tenant (`configurations?configGroup=<ti>`). The bare tenant ID is often not the name: it is
   * usually the tenant plus a site suffix, and the wrong name gives "Consumer Key is not found".
   * Shared cloud servers list other applications' configurations without the group, so it is always sent.
   */
  async discoverConfiguration(): Promise<string> {
    const ion = this.config.ion;
    if (!ion) throw new SytelineError('Set SYTELINE_CONFIG to the Mongoose configuration name.');
    const result = await this.json<{ Configurations?: string[] } | string[]>('configurations', { query: { configGroup: ion.tenant } });
    const names = Array.isArray(result) ? result : result.Configurations ?? [];
    if (names.length === 1) return names[0]!;
    if (!names.length) {
      throw new SytelineError(`The gateway lists no Mongoose configuration for tenant ${ion.tenant}. Set SYTELINE_CONFIG (it is shown in the SyteLine client under Help > About).`);
    }
    throw new SytelineError(`Tenant ${ion.tenant} has several Mongoose configurations (${names.join(', ')}). Set SYTELINE_CONFIG to the one to use.`);
  }

  /** ION API only: revokes the token (`pu` + `or`) on shutdown, so a copied token stops working. Best effort. */
  async signOut(): Promise<void> {
    const ion = this.config.ion;
    const token = this.session.token;
    if (!ion?.revokeUrl || !token || this.config.token) return;
    this.session.token = undefined;
    this.session.tokenExpiresAt = 0;
    this.session.refreshToken = undefined;
    await this.fetchImpl(ion.revokeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, token_type_hint: 'access_token', client_id: ion.clientId, client_secret: ion.clientSecret }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    }).catch(() => undefined);
  }

  private async fetchToken(): Promise<string> {
    if (this.config.connection === 'ion' && this.config.ion) return this.fetchIonToken(this.config.ion);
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

/**
 * ION API gateway sign-in, for SytelineClient: an OAuth 2.0 form POST to the tenant's token
 * endpoint (`pu` + `ot`). With a service account in the .ionapi file (`saak`/`sask`) it is the
 * password grant Infor documents for backend-service apps; without one, client credentials.
 * A refresh token, when one came back, is tried first so the service account isn't re-sent.
 */
async function ionTokenRequest(
  fetchImpl: typeof fetch,
  ion: IonApiCredentials,
  timeoutMs: number,
  form: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await fetchImpl(ion.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ ...form, client_id: ion.clientId, client_secret: ion.clientSecret }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SytelineError(`Could not reach the ION API token endpoint at ${new URL(ion.tokenUrl).origin}: ${reason}`);
  }
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { error_description: text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) };
  }
  return { status: response.status, body };
}

async function errorFromResponse(response: Response, path: string, ion = false): Promise<SytelineError> {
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
      ? ion
        ? ' The ION API gateway rejected the token: check the .ionapi file (SYTELINE_IONAPI_FILE) and SYTELINE_CONFIG.'
        : ' Authentication failed: check SYTELINE_USERNAME, SYTELINE_PASSWORD and SYTELINE_CONFIG.'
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

