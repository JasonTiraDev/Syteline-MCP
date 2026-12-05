#!/usr/bin/env node
// Runs the evaluation cases in evals/cases.json against a live SyteLine (credentials from .env, as
// for the server) and compares each answer with evals/baseline.json, so a change to a tool, its
// description or the policy can't quietly change an answer.
//
//   npm run eval              # compare with the baseline; exits 1 on any difference
//   npm run eval -- --update  # record the current answers as the baseline (review the diff first)
//   npm run eval -- late-orders stock-promise   # only these cases
//
// Each case names a tool call and the result paths worth pinning ("summary.lateLines",
// "items.0.CustNum"), or an error it must produce. The question text says what the call answers,
// so the same file can drive an end-to-end run through a model.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const update = args.includes('--update');
const only = args.filter((a) => !a.startsWith('--'));
const cases = JSON.parse(readFileSync(join(root, 'evals/cases.json'), 'utf8')).filter((c) => !only.length || only.includes(c.id));
const baselinePath = join(root, 'evals/baseline.json');
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
const WRITE_TOOLS = ['syteline_update_collection', 'syteline_invoke_method', 'syteline_fire_event', 'syteline_upload_document', 'syteline_upload_file'];

const get = (value, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), value);

// One server per distinct environment (profile), started on first use.
const clients = new Map();
async function clientFor(env = {}) {
  const key = JSON.stringify(env);
  if (!clients.has(key)) {
    // A case's env wins over the caller's, and no profile means the server's default.
    const base = { ...process.env };
    delete base.SYTELINE_PROFILE;
    delete base.SYTELINE_READ_ONLY;
    const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/index.js')], cwd: root, env: { ...base, ...env }, stderr: 'ignore' });
    const client = new Client({ name: 'syteline-eval', version: '1.0.0' });
    await client.connect(transport);
    clients.set(key, client);
  }
  return clients.get(key);
}

let failed = 0;
const recorded = { ...baseline };
for (const c of cases) {
  const client = await clientFor(c.env);
  const started = Date.now();
  let result;
  try {
    if (c.tool === '@tools') {
      const names = (await client.listTools()).tools.map((t) => t.name);
      result = { structuredContent: { count: names.length, hasWriteTools: names.some((n) => WRITE_TOOLS.includes(n)) } };
    } else {
      result = await client.callTool({ name: c.tool, arguments: c.args });
    }
  } catch (error) {
    result = { isError: true, content: [{ type: 'text', text: `Protocol error: ${error.message}` }] };
  }
  const ms = Date.now() - started;
  const text = (result.content ?? []).map((x) => x.text ?? '').join(' ');
  let problem;
  let answer;
  if (c.expectError) {
    if (!result.isError) problem = 'expected an error, got a result';
    else if (!text.includes(c.expectError)) problem = `error did not mention "${c.expectError}": ${text.slice(0, 200)}`;
  } else if (result.isError) {
    problem = `error: ${text.slice(0, 300)}`;
  } else {
    answer = Object.fromEntries(c.snapshot.map((p) => [p, get(result.structuredContent, p) ?? null]));
    const expected = baseline[c.id];
    if (update) recorded[c.id] = answer;
    else if (!expected) problem = 'no baseline yet (run with --update and review it)';
    else {
      const diffs = c.snapshot.filter((p) => JSON.stringify(expected[p]) !== JSON.stringify(answer[p]));
      if (diffs.length) problem = diffs.map((p) => `${p}: expected ${JSON.stringify(expected[p])}, got ${JSON.stringify(answer[p])}`).join('; ');
    }
  }
  if (problem) failed++;
  console.log(`${problem ? 'FAIL' : 'pass'}  ${c.id.padEnd(24)} ${String(ms).padStart(5)} ms${problem ? `  ${problem}` : ''}`);
}
for (const client of clients.values()) await client.close();
if (update) {
  writeFileSync(baselinePath, `${JSON.stringify(recorded, null, 2)}\n`);
  console.log(`\nBaseline written to evals/baseline.json. Review it before committing.`);
}
console.log(`\n${cases.length - failed}/${cases.length} cases passed`);
process.exit(failed ? 1 : 0);
