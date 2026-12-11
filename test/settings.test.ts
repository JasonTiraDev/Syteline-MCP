import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createBareServer } from '../src/server.js';
import { StdioRuntime, SETTINGS_TOOL } from '../src/settings/runtime.js';
import { connectionEnv, mergeWithSaved, persistSpec } from '../src/settings/store.js';
import { startSettingsServer } from '../src/settings/web.js';

// A fresh random password each run: the fake SyteLine accepts only this one.
const PW = randomUUID();
const A = 'https://a.example.com/IDORequestService/ido';
const B = 'https://b.example.com/IDORequestService/ido';
const ION = JSON.stringify({
  ti: 'ACME_TST',
  cn: 'test',
  ci: 'ACME_TST~client',
  cs: 'client-secret-not-real',
  iu: 'https://mingle-ionapi.example.com',
  pu: 'https://mingle-sso.example.com:443/ACME_TST/as/',
  oa: 'authorization.oauth2',
  ot: 'token.oauth2',
  or: 'revoke_token.oauth2',
  saak: 'ACME_TST#key',
  sask: 'sa-secret-not-real'
});

/** A fake SyteLine: user "good" with password PW signs in to any configuration on host a or b. */
function fakeFetch(seen: string[] = []): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    seen.push(`${url.host}${url.pathname}`);
    const h = (init.headers ?? {}) as Record<string, string>;
    if (url.pathname.includes('/token/')) {
      const ok = h.username === 'good' && h.password === PW;
      return new Response(JSON.stringify(ok ? { Success: true, Token: 'T' } : { Success: false, Message: 'Invalid login' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname.endsWith('/token.oauth2')) return new Response(JSON.stringify({ access_token: 'ion-token', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/configurations')) return new Response(JSON.stringify({ Configurations: ['ACME_TST_SITE'] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

describe('settings store', () => {
  it('keeps a saved password only for the same user on the same server', () => {
    const saved = { name: 'default', baseUrl: A, username: 'good', password: PW };
    assert.equal(mergeWithSaved({ name: 'default', baseUrl: A, username: 'good' }, saved).password, PW);
    assert.equal(mergeWithSaved({ name: 'default', baseUrl: B, username: 'good' }, saved).password, undefined, 'another host must not get the saved password');
    assert.equal(mergeWithSaved({ name: 'default', baseUrl: A, username: 'other' }, saved).password, undefined);
    assert.equal(mergeWithSaved({ name: 'default', baseUrl: A, username: 'good', password: 'new' }, saved).password, 'new');
  });

  it('writes a dropped .ionapi file owner-only and drops the direct login', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'slset-'));
    const out = persistSpec({ name: 'trn', connection: 'ion', ionapiJson: ION, username: 'u', password: 'p' }, dir);
    assert.equal(out.ionapiFile, path.join(dir, 'trn.ionapi'));
    assert.equal(out.ionapiJson, undefined);
    assert.equal(out.password, undefined);
    assert.equal(readFileSync(out.ionapiFile!, 'utf8'), ION);
    if (process.platform !== 'win32') assert.equal(statSync(out.ionapiFile!).mode & 0o777, 0o600);
    rmSync(dir, { recursive: true });
  });

  it('refuses a broken .ionapi file without echoing it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'slset-'));
    assert.throws(() => persistSpec({ name: 'x', connection: 'ion', ionapiJson: '{"cs":"leak-me"' }, dir), (e: Error) => !e.message.includes('leak-me'));
    rmSync(dir, { recursive: true });
  });

  it('builds an ION environment that does not inherit the direct server or configuration', () => {
    const env = connectionEnv({ SYTELINE_BASE_URL: A, SYTELINE_CONFIG: 'OLD', SYTELINE_USERNAME: 'u', SYTELINE_PASSWORD: 'p' }, { name: 'default', connection: 'ion', ionapiJson: ION });
    assert.equal(env.SYTELINE_CONNECTION, 'ion');
    assert.equal(env.SYTELINE_BASE_URL, undefined);
    assert.equal(env.SYTELINE_CONFIG, undefined);
    assert.equal(env.SYTELINE_IONAPI_JSON, ION);
  });
});

describe('settings page server', () => {
  let dir: string;
  let runtime: StdioRuntime;
  let url: string;
  let origin: string;
  const savedEnv = { ...process.env };

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'slset-'));
    runtime = new StdioRuntime({ SYTELINE_SETTINGS_DIR: dir, SYTELINE_SETTINGS_OPEN: 'false', SYTELINE_BASE_URL: A, SYTELINE_CONFIG: 'CFG', SYTELINE_USERNAME: 'good', SYTELINE_PASSWORD: PW }, fakeFetch());
    await runtime.start();
    url = await runtime.openPage(false);
    origin = new URL(url).origin;
  });
  after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  });

  const token = () => new URL(url).searchParams.get('t')!;
  const api = (p: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${p}`, body === undefined ? { headers: { 'X-Settings-Token': token(), ...headers } } : { method: 'POST', headers: { 'X-Settings-Token': token(), 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('listens on 127.0.0.1 only and serves the page with the token', async () => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=/);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
    assert.equal((await fetch(`${origin}/?t=wrong`)).status, 403);
  });

  it('refuses the API without the token, from another origin, or under another host name', async () => {
    assert.equal((await fetch(`${origin}/api/state`)).status, 403);
    assert.equal((await api('/api/test', { spec: { name: 'default' } }, { Origin: 'https://evil.example' })).status, 403);
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1 sends its own Host.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const req = request(`${origin}/api/state`, { headers: { Host: 'evil.example', 'X-Settings-Token': token() } }, (res) => resolve(res.statusCode ?? 0));
      req.end();
    });
    assert.equal(status, 421);
  });

  it('shows the current connection but never the password', async () => {
    const res = await api('/api/state');
    const text = await res.text();
    assert.ok(!text.includes(PW));
    const state = JSON.parse(text);
    assert.equal(state.connections[0].hasPassword, true);
    assert.equal(state.connections[0].baseUrl, A);
    assert.equal(state.connected, true);
  });

  it('tests a connection without saving it', async () => {
    const bad = await (await api('/api/test', { spec: { name: 'default', connection: 'direct', baseUrl: A, config: 'CFG', username: 'good', password: 'nope' } })).json();
    assert.equal(bad.ok, false);
    const good = await (await api('/api/test', { spec: { name: 'default', connection: 'direct', baseUrl: A, config: 'CFG', username: 'good' } })).json();
    assert.equal(good.ok, true, good.message);
    assert.equal(existsSync(path.join(dir, 'connection.json')), false);
  });

  it('does not send the saved password to a different server', async () => {
    const r = await (await api('/api/test', { spec: { name: 'default', connection: 'direct', baseUrl: B, config: 'CFG', username: 'good' } })).json();
    assert.equal(r.ok, false);
  });

  it('saves owner-only only after a good sign-in', async () => {
    const bad = await (await api('/api/save', { spec: { name: 'default', connection: 'direct', baseUrl: B, config: 'NEW', username: 'good', password: 'nope' } })).json();
    assert.equal(bad.ok, false);
    assert.equal(existsSync(path.join(dir, 'connection.json')), false);
    const good = await (await api('/api/save', { spec: { name: 'default', connection: 'direct', baseUrl: B, config: 'NEW', username: 'good', password: PW } })).json();
    assert.equal(good.ok, true, good.message);
    const file = path.join(dir, 'connection.json');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).config, 'NEW');
    assert.equal(runtime.config?.configName, 'NEW');
    assert.equal(runtime.config?.baseUrl, B);
  });

  it('forgets the saved connection and goes back to the environment', async () => {
    const r = await (await api('/api/remove', { name: 'default' })).json();
    assert.equal(r.ok, true, r.message);
    assert.equal(existsSync(path.join(dir, 'connection.json')), false);
    assert.equal(runtime.config?.configName, 'CFG');
  });
});

describe('switching connection in a running server', () => {
  it('starts with only the settings tool, then gains the SyteLine tools after a save, without reconnecting', async () => {
    const savedEnv = { ...process.env };
    const dir = mkdtempSync(path.join(tmpdir(), 'slset-'));
    const runtime = new StdioRuntime({ SYTELINE_SETTINGS_DIR: dir, SYTELINE_SETTINGS_OPEN: 'false' }, fakeFetch());
    const live = await runtime.start();
    assert.equal(live, undefined);
    assert.match(runtime.startupProblem ?? '', /SYTELINE_BASE_URL/);

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => {
      const server = createBareServer(undefined);
      runtime.attach(server);
      return server;
    }, { transport: serverSide });
    const client = new Client({ name: 't', version: '1' });
    let changed = 0;
    client.setNotificationHandler?.('notifications/tools/list_changed' as never, (() => {
      changed++;
    }) as never);
    await client.connect(clientSide);
    const before = (await client.listTools()).tools.map((t) => t.name);
    assert.deepEqual(before, [SETTINGS_TOOL]);

    const tool = await client.callTool({ name: SETTINGS_TOOL, arguments: {} });
    const text = (tool.content as { text: string }[])[0]!.text;
    assert.match(text, /http:\/\/127\.0\.0\.1:\d+\/\?t=/);

    const r = await runtime.save({ name: 'default', connection: 'ion', ionapiJson: ION });
    assert.equal(r.ok, true, r.message);
    assert.equal(runtime.config?.configName, 'ACME_TST_SITE');
    const after = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(after.includes(SETTINGS_TOOL));
    assert.ok(after.includes('syteline_load_collection'));
    assert.ok(after.length > 10);
    assert.ok(existsSync(path.join(dir, 'default.ionapi')));

    await client.close();
    await handle.close();
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    void changed;
  });
});
