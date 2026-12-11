/**
 * Saved connection settings: what the settings page writes, so nobody has to edit .env.
 *
 * A connection is stored as a small JSON object (the same shape the developer server's
 * connections.json uses). A dropped .ionapi file is written next to it as its own file, and the
 * connection names it by path. Both are written owner-only (0600 in a 0700 folder) because they
 * hold a password or a client secret. On Windows the folder sits under the user's profile, which
 * only that user can read by default.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadIonApi, type IonApiCredentials } from '../config.js';

export interface ConnectionSpec {
  name: string;
  connection?: 'direct' | 'ion';
  baseUrl?: string;
  config?: string;
  username?: string;
  password?: string;
  /** Name of an environment variable that holds the password. */
  passwordEnv?: string;
  ionapiFile?: string;
  /** Contents of a .ionapi file not saved yet (a drop being tested). Never written to disk in a spec. */
  ionapiJson?: string;
  /** The SyteLine user for check-out and check-in through the gateway (developer server). */
  devUser?: string;
  /** Developer server: whether the write tools are on for this connection's configuration. */
  sandbox?: boolean;
}

export const home = (p: string) => (p === '~' || p.startsWith('~/') ? path.join(homedir(), p.slice(1)) : p);

/** The folder saved settings go to: SYTELINE_SETTINGS_DIR, else ~/.<app> (%APPDATA%\<app> on Windows). */
export function settingsDir(env: NodeJS.ProcessEnv, app: string): string {
  const given = env.SYTELINE_SETTINGS_DIR?.trim();
  if (given) return path.resolve(home(given));
  if (process.platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, app);
  return path.join(homedir(), `.${app}`);
}

/** Writes a file only its owner can read, atomically (write then rename), creating an owner-only folder. */
export function writePrivate(file: string, text: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // not ours to change (e.g. a shared parent); the file itself is still 0600
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function removeFile(file: string): void {
  rmSync(file, { force: true });
}

const NAME = /^[\w.-]{1,40}$/;

/** Checks one connection from a file or the settings page; returns it without unknown keys. */
export function cleanSpec(raw: unknown, where: string): ConnectionSpec {
  const c = (raw ?? {}) as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const v = c[key];
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') throw new Error(`${where}: ${key} must be text.`);
    return key === 'password' ? v : v.trim() || undefined;
  };
  const name = str('name');
  if (!name || !NAME.test(name)) throw new Error(`${where} needs a name of letters, digits, dot, dash or underscore (at most 40).`);
  const connection = str('connection');
  if (connection && connection !== 'direct' && connection !== 'ion') throw new Error(`${where}: connection must be "direct" or "ion".`);
  if (c.sandbox !== undefined && typeof c.sandbox !== 'boolean') throw new Error(`${where}: sandbox must be true or false.`);
  const spec: ConnectionSpec = {
    name,
    connection: connection as ConnectionSpec['connection'],
    baseUrl: str('baseUrl'),
    config: c.config === '' ? '' : str('config'),
    username: str('username'),
    password: str('password'),
    passwordEnv: str('passwordEnv'),
    ionapiFile: str('ionapiFile'),
    ionapiJson: str('ionapiJson'),
    devUser: str('devUser'),
    sandbox: c.sandbox as boolean | undefined
  };
  for (const key of Object.keys(spec) as (keyof ConnectionSpec)[]) if (spec[key] === undefined) delete spec[key];
  return spec;
}

/**
 * The environment a connection's config is built from: the base environment (.env, or the values
 * Claude Desktop passes from an extension's settings) with the connection's own values on top.
 */
export function connectionEnv(env: NodeJS.ProcessEnv, spec: ConnectionSpec): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  // The base login only carries over to the same user on the same server: a connection that names
  // another server or user and no password of its own must never send the base password there.
  const otherServer = spec.baseUrl !== undefined && hostOf(spec.baseUrl) !== hostOf(env.SYTELINE_BASE_URL || env.BASE_URL);
  const otherUser = spec.username !== undefined && spec.username !== env.SYTELINE_USERNAME;
  if ((otherServer || otherUser) && !spec.password && !spec.passwordEnv) {
    delete out.SYTELINE_PASSWORD;
    delete out.SYTELINE_TOKEN;
  }
  if (spec.connection) out.SYTELINE_CONNECTION = spec.connection;
  if (spec.baseUrl) out.SYTELINE_BASE_URL = spec.baseUrl;
  if (spec.config !== undefined) out.SYTELINE_CONFIG = spec.config;
  if (spec.username) {
    out.SYTELINE_USERNAME = spec.username;
    // A saved user and password replace a pre-issued token from the environment.
    delete out.SYTELINE_TOKEN;
  }
  if (spec.password) out.SYTELINE_PASSWORD = spec.password;
  if (spec.passwordEnv) {
    const value = env[spec.passwordEnv];
    if (!value) throw new Error(`Connection ${spec.name} takes its password from ${spec.passwordEnv}, which is not set.`);
    out.SYTELINE_PASSWORD = value;
  }
  const ion = spec.ionapiJson || spec.ionapiFile;
  if (ion && spec.connection !== 'direct') {
    if (spec.ionapiJson) {
      out.SYTELINE_IONAPI_JSON = spec.ionapiJson;
      delete out.SYTELINE_IONAPI_FILE;
    } else {
      out.SYTELINE_IONAPI_FILE = home(spec.ionapiFile!);
      delete out.SYTELINE_IONAPI_JSON;
    }
    out.SYTELINE_CONNECTION = 'ion';
    // An ION connection names its configuration, or the gateway is asked; never inherit the direct one.
    if (spec.config === undefined) delete out.SYTELINE_CONFIG;
    if (spec.baseUrl === undefined) {
      delete out.SYTELINE_BASE_URL;
      delete out.BASE_URL;
    }
  } else if (spec.connection === 'direct') {
    delete out.SYTELINE_IONAPI_FILE;
    delete out.SYTELINE_IONAPI_JSON;
  }
  return out;
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).host.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Reads and checks a .ionapi file's text; throws the same errors the server gives at startup. */
export function parseIonApi(text: string): IonApiCredentials {
  return loadIonApi({ SYTELINE_IONAPI_JSON: text });
}

/** What the settings page may show about a connection: never a password or a secret. */
export interface ConnectionView {
  name: string;
  connection: 'direct' | 'ion';
  baseUrl: string;
  config: string;
  username: string;
  hasPassword: boolean;
  passwordEnv?: string;
  ion?: { tenant: string; gateway: string; serviceAccount: boolean; file: string } | { error: string };
  devUser?: string;
  sandbox?: boolean;
  /** Saved through this page (can be removed), rather than read from .env or the extension's settings. */
  saved?: boolean;
}

export function viewOf(spec: ConnectionSpec): ConnectionView {
  const ionText = spec.ionapiJson ?? (spec.ionapiFile ? safeRead(home(spec.ionapiFile)) : undefined);
  let ion: ConnectionView['ion'];
  if (spec.ionapiJson || spec.ionapiFile) {
    try {
      if (ionText === undefined) throw new Error(`Can't read ${spec.ionapiFile}.`);
      const creds = parseIonApi(ionText);
      ion = { tenant: creds.tenant, gateway: creds.gatewayUrl, serviceAccount: Boolean(creds.serviceAccountKey), file: spec.ionapiFile ? path.basename(spec.ionapiFile) : '(not saved yet)' };
    } catch (error) {
      ion = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    name: spec.name,
    connection: spec.connection ?? (ion ? 'ion' : 'direct'),
    baseUrl: spec.baseUrl ?? '',
    config: spec.config ?? '',
    username: spec.username ?? '',
    hasPassword: Boolean(spec.password),
    passwordEnv: spec.passwordEnv,
    ion,
    devUser: spec.devUser,
    sandbox: spec.sandbox
  };
}

function safeRead(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * A spec from the settings page, completed from the one saved under the same name: a blank
 * password keeps the saved one, and no new .ionapi drop keeps the saved file.
 */
export function mergeWithSaved(incoming: ConnectionSpec, saved: ConnectionSpec | undefined, fallbackBaseUrl?: string): ConnectionSpec {
  const out: ConnectionSpec = { ...incoming };
  // A saved password is only reused for the same user on the same server, so changing the URL
  // (by hand, or by anything else that reaches this page) can never send it to another host.
  const sameServer = hostOf(out.baseUrl ?? fallbackBaseUrl) === hostOf(saved?.baseUrl ?? fallbackBaseUrl);
  const sameUser = (out.username ?? '') === (saved?.username ?? '');
  if (!out.password && !out.passwordEnv && sameServer && sameUser) {
    if (saved?.password) out.password = saved.password;
    else if (saved?.passwordEnv) out.passwordEnv = saved.passwordEnv;
  }
  if (!out.ionapiJson && !out.ionapiFile && saved?.ionapiFile && out.connection !== 'direct') out.ionapiFile = saved.ionapiFile;
  return out;
}

/**
 * Makes a spec ready to save: a dropped .ionapi file is written to `<dir>/<name>.ionapi` (0600)
 * and named by path; settings that don't apply to the chosen connection are dropped.
 */
export function persistSpec(spec: ConnectionSpec, dir: string): ConnectionSpec {
  const out: ConnectionSpec = { ...spec };
  if (out.connection === 'ion') {
    if (out.ionapiJson) {
      parseIonApi(out.ionapiJson);
      const file = path.join(dir, `${out.name}.ionapi`);
      writePrivate(file, out.ionapiJson);
      out.ionapiFile = file;
    }
    if (!out.ionapiFile) throw new Error(`Connection ${out.name} goes through the ION API gateway, so it needs a .ionapi file.`);
    // The gateway login is the .ionapi file; a SyteLine password is never sent through it.
    delete out.password;
    delete out.passwordEnv;
    delete out.username;
  } else {
    delete out.ionapiFile;
  }
  delete out.ionapiJson;
  return out;
}
