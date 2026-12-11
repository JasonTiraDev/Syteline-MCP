#!/usr/bin/env node
// Browser test of the settings page with Playwright, read-only on SyteLine data. Runs the built
// server over stdio like Claude Desktop, opens the page the settings tool returns in Chromium,
// and drives it the way a person would, taking a screenshot after each step.
//
//   node scripts/settings-ui-test.mjs <config> <second-config> <screenshot-folder>
//
// Needs Playwright (npm i --no-save playwright) and a Chromium it can launch. Credentials come
// from .env; saved settings go to a temporary folder, never ~. The .ionapi file it drops is fake
// (example.invalid hosts) and is expected to fail sign-in.
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createRequire } from 'node:module';

// Playwright isn't a dependency: take a local install, else one on NODE_PATH.
const { chromium } = await import('playwright').catch(() => createRequire(import.meta.url)('playwright'));
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dev = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name.includes('dev');
const [first, second, outDir] = process.argv.slice(2);
if (!first || !second || !outDir) {
  console.error('Usage: settings-ui-test.mjs <config> <second-config> <screenshot-folder>');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const envFile = dotenv.parse(readFileSync(join(root, '.env')));
const dir = mkdtempSync(join(tmpdir(), 'sl-settings-ui-'));
const env = { ...process.env, SYTELINE_SETTINGS_DIR: dir, SYTELINE_SETTINGS_OPEN: 'false', SYTELINE_CONFIG: first, SYTELINE_PROFILE: 'read-only' };
if (dev) Object.assign(env, { SYTELINE_DEV_CONNECTIONS_FILE: join(dir, 'connections.json'), SYTELINE_DEV_SANDBOX: '', SYTELINE_DEV_CONFIGS: '', SYTELINE_DEV_WORKDIR: join(dir, 'work') });

let failures = 0;
let shot = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
};

const client = new Client({ name: 'settings-ui-test', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/index.js')], env, stderr: 'ignore' }));
const text = (r) => r.content?.map((c) => c.text ?? '').join('\n') ?? '';
const probe = async () => {
  const r = dev
    ? await client.callTool({ name: 'sldev_find_idos', arguments: { name: 'SLParms', limit: 1 } })
    : await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLParms', properties: ['Site'], recordCap: 1 } });
  return !r.isError;
};
const url = text(await client.callTool({ name: dev ? 'sldev_settings' : 'syteline_settings', arguments: {} })).match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/)?.[0];
check(Boolean(url), 'settings tool returns a link');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
page.on('dialog', (d) => d.accept()); // the Forget / Remove confirmation
const snap = async (name) => {
  shot++;
  await page.screenshot({ path: join(outDir, `${String(shot).padStart(2, '0')}-${name}.png`), fullPage: true });
};
const msg = async () => (await page.locator('#msg').textContent())?.trim() ?? '';
const status = async () => (await page.locator('#status').textContent())?.trim() ?? '';
const press = async (id) => {
  await page.click(id);
  await page.waitForFunction(() => [...document.querySelectorAll('.btn')].every((b) => !b.disabled), null, { timeout: 60000 });
};
const pick = async (name) => {
  if (dev) await page.locator('#list .item', { hasText: name }).first().click();
};

await page.goto(url);
await page.waitForFunction(() => !document.getElementById('status').textContent.includes('Loading'));
check(page.url().endsWith('/') && !page.url().includes('t='), 'token is removed from the address bar');
check((await status()).includes(first), 'page shows the .env connection', await status());
check((await page.inputValue('#password')) === '', 'saved password is not filled in');
await snap('loaded');

// A wrong password: Test fails, nothing changes.
await page.fill('#password', 'wrong-password-for-test');
await press('#test');
check(/failed/i.test(await msg()), 'wrong password: Test fails', await msg());
await snap('wrong-password');

// Type the second configuration, leave the password blank (keeps the saved one), Test.
await page.fill('#password', '');
await page.fill('#config', second);
await press('#test');
check(/Signed in to/.test(await msg()) && (await msg()).includes(second), `Test ${second}`, await msg());
await snap('test-second-config');

// Save and apply: the running server switches without a restart.
await press('#save');
check(/Saved/.test(await msg()), `Save and apply ${second}`, await msg());
check((await status()).includes(second), 'status shows the new connection', await status());
check(await probe(), `read through MCP on ${second} in the same process`);
await snap('saved-second-config');

// Drop a fake .ionapi file: parsed and shown, Test fails (its hosts don't exist), Save refuses.
await pick('default');
await page.click('#m-ion');
const fake = JSON.stringify({ ti: 'FAKE_TST', cn: 'ui-test', ci: 'FAKE_TST~ui-test', cs: 'not-a-secret', iu: 'https://mingle-ionapi.example.invalid', pu: 'https://mingle-sso.example.invalid/FAKE_TST/as/', ot: 'token.oauth2', or: 'revoke_token.oauth2' });
await page.locator('#drop').dispatchEvent('drop', {
  dataTransfer: await page.evaluateHandle((json) => {
    const dt = new DataTransfer();
    dt.items.add(new File([json], 'FAKE_TST.ionapi', { type: 'application/json' }));
    return dt;
  }, fake)
});
await page.waitForFunction(() => document.getElementById('ioninfo').textContent.includes('FAKE_TST'));
check((await page.locator('#ioninfo').textContent()).includes('FAKE_TST'), 'dropped .ionapi is read', await page.locator('#ioninfo').textContent());
await snap('ionapi-dropped');
await press('#test');
check(/failed/i.test(await msg()), 'fake .ionapi: Test fails', await msg());
await snap('ionapi-test-fails');
await press('#save');
check(/Not saved/.test(await msg()), 'fake .ionapi: Save refuses', await msg());
check((await status()).includes(second), `still on ${second}`, await status());
await snap('ionapi-save-refused');

// Paste .env lines into the paste box.
await page.click('#m-direct');
await page.click('#pastetoggle');
await page.fill('#paste', `SYTELINE_BASE_URL=${envFile.SYTELINE_BASE_URL}\nSYTELINE_CONFIG=${first}`);
await page.click('#pasteuse');
check((await page.inputValue('#config')) === first, 'pasted .env lines fill the form', await msg());
await snap('pasted-env-lines');

if (dev) {
  // Add a named connection, then remove it.
  await page.click('#add');
  await page.fill('#name', 'ui-second');
  await page.fill('#config', second);
  await press('#save');
  check(/Saved ui-second/.test(await msg()), 'add a named connection', await msg());
  check((await page.locator('#list').textContent()).includes('ui-second'), 'it is in the list');
  await snap('named-connection-added');
  await pick('ui-second');
  await press('#remove');
  check(/Removed/.test(await msg()), 'remove it', await msg());
  await snap('named-connection-removed');
}

// Forget: back to .env.
await pick('default');
await press('#remove');
check(/Forgot|Removed/.test(await msg()), 'Forget the saved connection', await msg());
check((await status()).includes(first), `back to ${first}`, await status());
check(await probe(), `read through MCP on ${first} again`);
await snap('forgot-back-to-env');

await browser.close();
await client.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${failures ? `${failures} FAILED` : 'ALL OK'}; ${shot} screenshots in ${outDir}; temp settings removed`);
process.exit(failures ? 1 : 0);
