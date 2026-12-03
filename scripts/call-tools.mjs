#!/usr/bin/env node
// Runs the built server over stdio and calls its tools, the way an MCP client such as
// Claude Desktop would. Useful for smoke-testing against a live SyteLine.
//
//   node scripts/call-tools.mjs syteline_load_collection '{"ido":"SLItems","recordCap":5}'
//   node scripts/call-tools.mjs plan.json
//
// A plan is a JSON array of steps: { "label": "item", "tool": "...", "args": { ... } }.
// Args may refer to earlier results with "{{label.path.to.value}}", e.g.
// "{{item.items.0._ItemId}}". Credentials come from .env, as for the server itself.
//
// Besides tool names, a step's "tool" can be one of these protocol calls:
//   @info, @list (tools, resources, templates and prompts), @read {uri},
//   @prompt {name, arguments}, @complete {ref, argument}.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [first, second] = process.argv.slice(2);
if (!first) {
  console.error('Usage: call-tools.mjs <tool> [json-args] | call-tools.mjs <plan.json>');
  process.exit(2);
}
const steps = first.endsWith('.json')
  ? JSON.parse(readFileSync(first, 'utf8'))
  : [{ label: 'result', tool: first, args: second ? JSON.parse(second) : {} }];

const results = {};
const lookup = (path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), results);
const resolve = (value) => {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{([^}]+)\}\}$/);
    if (whole) return lookup(whole[1]);
    return value.replace(/\{\{([^}]+)\}\}/g, (_, p) => String(lookup(p)));
  }
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
  return value;
};
const shorten = (value) =>
  JSON.stringify(value, (k, v) => (typeof v === 'string' && v.length > 200 ? `${v.slice(0, 60)}… (${v.length} chars)` : v), 2);

const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/index.js')], cwd: root, env: { ...process.env }, stderr: 'inherit' });
// MCP_PROTOCOL=2026-07-28 pins the newer stateless protocol; the default negotiates like a 2025 client.
const client = new Client(
  { name: 'call-tools', version: '1.0.0' },
  process.env.MCP_PROTOCOL ? { versionNegotiation: { mode: { pin: process.env.MCP_PROTOCOL } } } : undefined
);
await client.connect(transport);

async function protocolCall(name, args) {
  const wrap = (data) => ({ structuredContent: data });
  switch (name) {
    case '@info':
      return wrap({ server: client.getServerVersion(), capabilities: client.getServerCapabilities() });
    case '@list':
      return wrap({
        tools: (await client.listTools()).tools.map((t) => t.name),
        resources: (await client.listResources()).resources.map((r) => r.uri),
        templates: (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate),
        prompts: (await client.listPrompts()).prompts.map((p) => p.name)
      });
    case '@read':
      return wrap(await client.readResource(args));
    case '@prompt':
      return wrap(await client.getPrompt(args));
    case '@complete':
      return wrap(await client.complete(args));
    default:
      throw new Error(`Unknown protocol call ${name}`);
  }
}

let failures = 0;
for (const step of steps) {
  const args = resolve(step.args ?? {});
  const started = Date.now();
  let result;
  try {
    result = step.tool.startsWith('@') ? await protocolCall(step.tool, args) : await client.callTool({ name: step.tool, arguments: args });
  } catch (error) {
    result = { isError: true, content: [{ type: 'text', text: `Protocol error: ${error.message}` }] };
  }
  const ms = Date.now() - started;
  const expectError = step.expectError === true;
  const failed = Boolean(result.isError) !== expectError;
  if (failed) failures++;
  results[step.label ?? step.tool] = result.structuredContent ?? { content: result.content };
  console.log(`\n=== ${step.label ?? step.tool}: ${step.tool} ${failed ? 'FAILED' : result.isError ? 'ok (expected error)' : 'ok'} in ${ms} ms`);
  console.log('args:', shorten(args));
  if (result.isError) console.log('error:', result.content?.map((c) => c.text).join('\n'));
  else console.log('result:', shorten(result.structuredContent ?? result.content));
}
await client.close();
console.log(`\n${steps.length - failures}/${steps.length} steps passed`);
process.exit(failures ? 1 : 0);
