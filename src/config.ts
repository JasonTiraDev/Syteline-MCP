import { loadPolicy, profileIsReadOnly, type AccessPolicy } from './policy.js';

/**
 * Server configuration, read once from the environment at startup.
 *
 * Credentials and the server URL only ever come from here. No tool accepts
 * a URL, token or password as an argument, so the model can't redirect the
 * session token to another host or see a password.
 */
export interface SytelineConfig {
  /** IDORequestService base URL, e.g. https://erp.example.com/IDORequestService/ido */
  baseUrl: string;
  /** Mongoose configuration name, e.g. SL_PROD. Sent as X-Infor-MongooseConfig. */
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
  const baseUrl = env.SYTELINE_BASE_URL ?? env.BASE_URL;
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
  if ((options.requireCredentials ?? true) && !token && !(username && password)) {
    throw new Error('Set SYTELINE_USERNAME and SYTELINE_PASSWORD (or SYTELINE_TOKEN) so the server can authenticate.');
  }

  const defaultRecordCap = intFromEnv(env, 'SYTELINE_DEFAULT_RECORD_CAP', 100);
  const maxRecordCap = intFromEnv(env, 'SYTELINE_MAX_RECORD_CAP', 1000);

  return {
    baseUrl: parsed.toString().replace(/\/+$/, ''),
    configName: env.SYTELINE_CONFIG || 'SL_PROD',
    username,
    password,
    token,
    authScheme: (env.SYTELINE_AUTH_SCHEME ?? '').trim(),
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
