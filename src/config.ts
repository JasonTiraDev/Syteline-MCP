import { readFileSync, statSync } from 'node:fs';
import { log } from './log.js';
import { loadPolicy, profileIsReadOnly, type AccessPolicy } from './policy.js';

/**
 * Credentials from an Infor ION API `.ionapi` file (an API Gateway authorized app). Only the
 * fields the server uses are kept; the secrets never leave this object or reach a log.
 */
export interface IonApiCredentials {
  /** `ti`: the tenant, also the first path segment of every gateway API URL. */
  tenant: string;
  clientId: string;
  clientSecret: string;
  /** `pu` + `ot`: the tenant's OAuth 2.0 token endpoint, on the SSO host. */
  tokenUrl: string;
  /** `pu` + `or`, when the file has it: where the token is revoked on shutdown. */
  revokeUrl?: string;
  /** `iu`: the ION API gateway host, where API calls go. A different host from `pu`. */
  gatewayUrl: string;
  /** `saak` / `sask`: the service account, present when the file was downloaded with Create Service Account. */
  serviceAccountKey?: string;
  serviceAccountSecret?: string;
}

/**
 * Server configuration, read once from the environment at startup.
 *
 * Credentials and the server URL only ever come from here. No tool accepts
 * a URL, token or password as an argument, so the model can't redirect the
 * session token to another host or see a password.
 */
export interface SytelineConfig {
  /**
   * How the server reaches SyteLine. `direct`: the IDORequestService itself, signing in with a
   * SyteLine user (Mongoose token). `ion`: through the Infor ION API gateway, with an OAuth 2.0
   * bearer token from a `.ionapi` file.
   */
  connection: 'direct' | 'ion';
  /** The `.ionapi` credentials, in `ion` mode. */
  ion?: IonApiCredentials;
  /** IDORequestService base URL, e.g. https://erp.example.com/IDORequestService/ido */
  baseUrl: string;
  /**
   * Mongoose configuration name, e.g. SL_PROD. Sent as X-Infor-MongooseConfig. Empty in `ion` mode
   * when SYTELINE_CONFIG is not set: the server then asks the gateway at startup (`discoverConfiguration`).
   */
  configName: string;
  username?: string;
  password?: string;
  /** Pre-issued token. When set, username/password are not used. */
  token?: string;
  /** Scheme put before the token in the Authorization header. Mongoose expects none. */
  authScheme: string;
  tokenTtlMs: number;
  defaultRecordCap: number;
  maxRecordCap: number;
  /** When true, tools that write to SyteLine are not registered at all. */
  readOnly: boolean;
  /** When true, every write asks the user to approve it first (needs a client that supports elicitation). */
  confirmWrites: boolean;
  requestTimeoutMs: number;
  maxDownloadBytes: number;
  /** Which IDOs, methods and events the assistant may use (SYTELINE_PROFILE and the SYTELINE_ALLOW_* lists). */
  policy: AccessPolicy;
  /** Where to write one JSON line per tool call: a file path or "stderr". Unset means no audit log. */
  auditLog?: string;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string): boolean {
  return /^(1|true|yes|on)$/i.test(env[name]?.trim() ?? '');
}

export interface LoadConfigOptions {
  /** The profile comes from a signed-in user's role: settings may narrow it but never widen it. */
  roleProfile?: boolean;
  /** False when callers bring their own SyteLine identity (HTTP user or passthrough mode). */
  requireCredentials?: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: LoadConfigOptions = {}): SytelineConfig {
  const connection = connectionFromEnv(env);
  const ion = connection === 'ion' ? loadIonApi(env) : undefined;
  // Through the gateway the .ionapi file names the server. SYTELINE_BASE_URL may change the path on the
  // gateway host (e.g. /SL/ instead of /CSI/), but a URL for another host (often a direct setup left in the
  // same .env) would send the ION token to the wrong server, so it is ignored.
  const given = env.SYTELINE_BASE_URL || env.BASE_URL;
  const sameHost = (url: string | undefined, host: string) => {
    try {
      return Boolean(url) && new URL(url!).host === new URL(host).host;
    } catch {
      return false;
    }
  };
  const baseUrl = ion
    ? sameHost(given, ion.gatewayUrl)
      ? given
      : `${ion.gatewayUrl}/${encodeURIComponent(ion.tenant)}/CSI/IDORequestService/ido`
    : given;
  if (!baseUrl) {
    throw new Error(
      'SYTELINE_BASE_URL is not set. Point it at your IDORequestService, e.g. https://erp.example.com/IDORequestService/ido'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`SYTELINE_BASE_URL is not a valid URL: "${baseUrl}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`SYTELINE_BASE_URL must start with https:// or http://, got "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    // The base URL is logged at startup; a login in it would end up in logs.
    throw new Error('SYTELINE_BASE_URL must not contain a user name or password. Use SYTELINE_USERNAME and SYTELINE_PASSWORD.');
  }

  const token = env.SYTELINE_TOKEN || undefined;
  const username = env.SYTELINE_USERNAME || undefined;
  const password = env.SYTELINE_PASSWORD || undefined;
  if ((options.requireCredentials ?? true) && !ion && !token && !(username && password)) {
    throw new Error('Set SYTELINE_USERNAME and SYTELINE_PASSWORD (or SYTELINE_TOKEN) so the server can authenticate, or SYTELINE_IONAPI_FILE to go through the ION API gateway.');
  }

  const defaultRecordCap = intFromEnv(env, 'SYTELINE_DEFAULT_RECORD_CAP', 100);
  const maxRecordCap = intFromEnv(env, 'SYTELINE_MAX_RECORD_CAP', 1000);

  return {
    connection,
    ion,
    baseUrl: parsed.toString().replace(/\/+$/, ''),
    configName: env.SYTELINE_CONFIG?.trim() || (ion ? '' : 'SL_PROD'),
    // In ion mode the gateway login is the .ionapi file; a SyteLine user name or password is never sent.
    username: ion ? undefined : username,
    password: ion ? undefined : password,
    token,
    // Mongoose wants its session token bare; the ION API gateway wants an OAuth bearer token.
    authScheme: (env.SYTELINE_AUTH_SCHEME ?? (ion ? 'Bearer' : '')).trim(),
    tokenTtlMs: intFromEnv(env, 'SYTELINE_TOKEN_TTL_MINUTES', 20) * 60_000,
    defaultRecordCap: Math.min(defaultRecordCap, maxRecordCap),
    maxRecordCap,
    readOnly: boolFromEnv(env, 'SYTELINE_READ_ONLY') || profileIsReadOnly(env),
    confirmWrites: boolFromEnv(env, 'SYTELINE_CONFIRM_WRITES'),
    requestTimeoutMs: intFromEnv(env, 'SYTELINE_TIMEOUT_SECONDS', 60) * 1000,
    maxDownloadBytes: intFromEnv(env, 'SYTELINE_MAX_DOWNLOAD_MB', 10) * 1024 * 1024,
    policy: loadPolicy(env, Math.min(intFromEnv(env, 'SYTELINE_MAX_WRITE_ROWS', 100), 100), { roleProfile: options.roleProfile }),
    auditLog: env.SYTELINE_AUDIT_LOG?.trim() || undefined
  };
}

function connectionFromEnv(env: NodeJS.ProcessEnv): 'direct' | 'ion' {
  const raw = env.SYTELINE_CONNECTION?.trim().toLowerCase();
  if (!raw) return env.SYTELINE_IONAPI_FILE?.trim() || env.SYTELINE_IONAPI_JSON?.trim() ? 'ion' : 'direct';
  if (raw === 'direct' || raw === 'ion') return raw;
  throw new Error(`SYTELINE_CONNECTION must be "direct" or "ion", got "${env.SYTELINE_CONNECTION}".`);
}

/**
 * Reads the `.ionapi` file (SYTELINE_IONAPI_FILE), or its contents (SYTELINE_IONAPI_JSON, for
 * containers and secret stores), and checks it the way it is easiest to get wrong: `pu` is the SSO
 * host and already holds the tenant; `iu` is a different host, where API calls go.
 */
export function loadIonApi(env: NodeJS.ProcessEnv): IonApiCredentials {
  const file = env.SYTELINE_IONAPI_FILE?.trim();
  const inline = env.SYTELINE_IONAPI_JSON?.trim();
  if (!file && !inline) {
    throw new Error('SYTELINE_CONNECTION=ion needs SYTELINE_IONAPI_FILE, the path to the .ionapi file downloaded from API Gateway > Authorized Apps.');
  }
  let text: string;
  if (inline) {
    text = inline;
  } else {
    try {
      text = readFileSync(file!, 'utf8');
    } catch (error) {
      throw new Error(`Could not read SYTELINE_IONAPI_FILE "${file}": ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    }
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  } catch {
    // Never echo the contents: they hold the client secret.
    throw new Error(`${inline ? 'SYTELINE_IONAPI_JSON' : `SYTELINE_IONAPI_FILE "${file}"`} is not valid JSON. Use the .ionapi file exactly as API Gateway downloaded it.`);
  }
  const field = (name: string) => (typeof raw[name] === 'string' ? (raw[name] as string).trim() : '');
  const missing = ['ti', 'ci', 'cs', 'pu', 'ot', 'iu'].filter((name) => !field(name));
  if (missing.length) throw new Error(`The .ionapi file is missing ${missing.join(', ')}. Download it again from API Gateway > Authorized Apps.`);
  const tenant = field('ti');
  const join = (base: string, tail: string) => `${base.replace(/\/+$/, '')}/${tail.replace(/^\/+/, '')}`;
  const tokenUrl = join(field('pu'), field('ot'));
  const gatewayUrl = field('iu').replace(/\/+$/, '');
  for (const [name, value] of [['pu + ot', tokenUrl], ['iu', gatewayUrl]] as const) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`The .ionapi file's ${name} is not a valid URL.`);
    }
    if (url.protocol !== 'https:') throw new Error(`The .ionapi file's ${name} must be an https:// URL.`);
  }
  // pu carries the tenant; a pu without it means the file is not what it seems, and the tenant
  // in the token URL twice gives the gateway's unhelpful "Ambiguous URI empty segment".
  const occurrences = tokenUrl.split(`/${tenant}/`).length - 1;
  if (occurrences !== 1) {
    throw new Error(`The .ionapi token URL (pu + ot) should contain the tenant ${tenant} exactly once; it has it ${occurrences} times. Check that the file is the one downloaded for this tenant.`);
  }
  if (new URL(gatewayUrl).host === new URL(tokenUrl).host) {
    throw new Error('The .ionapi file has the same host for iu and pu. iu must be the ION API gateway host (e.g. mingle-ionapi...), pu the SSO host.');
  }
  const key = field('saak');
  const secret = field('sask');
  if (Boolean(key) !== Boolean(secret)) throw new Error('The .ionapi file has only one of saak and sask. Download it again with Create Service Account turned on.');
  if (file && !inline) {
    try {
      // Group- or world-readable means anyone on the machine can use the tenant's API credentials.
      if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
        log(`Warning: ${file} can be read by other users on this machine. Run chmod 600 on it.`);
      }
    } catch {
      // already read above; a stat failure here is not worth stopping for
    }
  }
  return {
    tenant,
    clientId: field('ci'),
    clientSecret: field('cs'),
    tokenUrl,
    revokeUrl: field('or') ? join(field('pu'), field('or')) : undefined,
    gatewayUrl,
    serviceAccountKey: key || undefined,
    serviceAccountSecret: secret || undefined
  };
}

const LOCAL_HOSTS = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/**
 * A warning to log at startup when the server talks to SyteLine over plain
 * HTTP to a host other than this machine: the sign-in sends the password and
 * every call sends the session token, both readable on the wire.
 */
export function plainHttpWarning(baseUrl: string): string | undefined {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || LOCAL_HOSTS.test(url.hostname)) return undefined;
  return `Warning: SYTELINE_BASE_URL uses plain http:// to ${url.hostname}. The SyteLine password and session token travel unencrypted; use https:// outside a test network.`;
}
