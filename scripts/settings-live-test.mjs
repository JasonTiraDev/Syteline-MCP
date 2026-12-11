#!/usr/bin/env node
// Live test of the settings page against a sandbox, read-only on SyteLine data. Runs the built
// server over stdio like Claude Desktop, drives the page's API, and checks the running server
// switches configuration without a restart. Saved settings go to a temporary folder, never ~.
//
//   node scripts/settings-live-test.mjs JTDEMO_DALS DSDEMO_DALS
//
// Credentials come from .env, as for the server. Nothing secret is printed.
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dev = pkg.name.includes('dev');
const [first, second] = process.argv.slice(2);
if (!first || !second) {
  console.error('Usage: settings-live-test.mjs <config> <second-config>');
  process.exit(2);
}
const envFile = dotenv.parse(readFileSync(join(root, '.env')));
const secret = envFile.SYTELINE_PASSWORD;
const dir = mkdtempSync(join(tmpdir(), 'sl-settings-live-'));
const env = { ...process.env, SYTELINE_SETTINGS_DIR: dir, SYTELINE_SETTINGS_OPEN: 'false', SYTELINE_CONFIG: first, SYTELINE_PROFILE: 'read-only' };
if (dev) Object.assign(env, { SYTELINE_DEV_CONNECTIONS_FILE: join(dir, 'connections.json'), SYTELINE_DEV_SANDBOX: '', SYTELINE_DEV_CONFIGS: '', SYTELINE_DEV_WORKDIR: join(dir, 'work') });

let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
};
// Mask the password in output, unless it is so short (or equal to the user name) that masking would mangle ordinary words.
const maskable = secret && secret.length >= 6 && secret !== envFile.SYTELINE_USERNAME;
const clean = (s) => (maskable ? String(s).split(secret).join('***') : String(s));
/** Whether any value in the answer, other than the user name, is the password. */
const leaks = (value, key = '') => {
  if (!secret) return false;
  if (typeof value === 'string') return key !== 'username' && (value === secret || (maskable && value.includes(secret)));
  if (Array.isArray(value)) return value.some((v) => leaks(v));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => leaks(v, k));
  return false;
};

const client = new Client({ name: 'settings-live-test', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/index.js')], env, stderr: 'ignore' }));
const settingsTool = dev ? 'sldev_settings' : 'syteline_settings';
const tools = async () => (await client.listTools()).tools.map((t) => t.name);
const text = (r) => r.content?.map((c) => c.text ?? '').join('\n') ?? '';
const probe = async () => {
  const r = dev
    ? await client.callTool({ name: 'sldev_find_idos', arguments: { name: 'SLParms', limit: 1 } })
    : await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLParms', properties: ['Site'], recordCap: 1 } });
  return { error: Boolean(r.isError), text: text(r).slice(0, 200) };
};

const t0 = Date.now();
const before = await tools();
check(before.includes(settingsTool) && before.length > 5, `starts from .env with ${before.length} tools`);
const opened = text(await client.callTool({ name: settingsTool, arguments: {} }));
const url = opened.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/)?.[0];
check(Boolean(url), `${settingsTool} returns a local link`);
const origin = new URL(url).origin;
const token = new URL(url).searchParams.get('t');
const api = async (path, body) => {
  const res = await fetch(`${origin}${path}`, body === undefined ? { headers: { 'X-Settings-Token': token } } : { method: 'POST', headers: { 'X-Settings-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = JSON.parse(await res.text());
  if (leaks(data)) check(false, `${path} leaked the password`);
  return data;
};

const state = await api('/api/state');
check(state.connected && state.connections[0].hasPassword, 'page state: connected, password saved, not shown', clean(state.status));
check((await fetch(`${origin}/api/state`)).status === 403, 'API refuses a request without the token');

const p0 = await probe();
check(!p0.error, `read on ${first} before any change`, clean(p0.text));

const base = { name: 'default', connection: 'direct', baseUrl: envFile.SYTELINE_BASE_URL, username: envFile.SYTELINE_USERNAME };
const bad = await api('/api/test', { spec: { ...base, config: first, password: 'definitely-wrong' } });
check(!bad.ok, 'test with a wrong password fails', clean(bad.message));
const good = await api('/api/test', { spec: { ...base, config: second } });
check(good.ok, `test ${second} with the kept password`, clean(good.message));

if (dev) {
  const add = await api('/api/save', { spec: { name: 'second', connection: 'direct', config: second, sandbox: false } });
  check(add.ok, `add named connection for ${second}`, clean(add.message));
  const conns = text(await client.callTool({ name: 'sldev_connections', arguments: {} }));
  check(conns.includes('second') && conns.includes(second), 'sldev_connections lists it', clean(conns.slice(0, 160)));
  if (process.platform !== 'win32') check((statSync(join(dir, 'connections.json')).mode & 0o777) === 0o600, 'connections.json is owner-only');
}

const t1 = Date.now();
const save = await api('/api/save', { spec: { ...base, config: second } });
check(save.ok, `save default as ${second}`, clean(save.message));
const p1 = await probe();
check(!p1.error, `read on ${second} after the switch, same process (${Date.now() - t1} ms incl. sign-in)`, clean(p1.text));
check((await tools()).length === before.length, 'same tools after the switch');
const st2 = await api('/api/state');
check(st2.status.includes(second), 'page shows the new connection', clean(st2.status));

const rm = await api('/api/remove', { name: 'default' });
check(rm.ok, 'forget the saved default', clean(rm.message));
if (dev) check((await api('/api/remove', { name: 'second' })).ok, 'remove the named connection');
const p2 = await probe();
check(!p2.error, `read on ${first} again after forgetting`, clean(p2.text));
check((await api('/api/state')).status.includes(first), `back to ${first} from .env`);

await client.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${failures ? `${failures} FAILED` : 'ALL OK'} in ${Math.round((Date.now() - t0) / 1000)} s; temp settings removed`);
process.exit(failures ? 1 : 0);
