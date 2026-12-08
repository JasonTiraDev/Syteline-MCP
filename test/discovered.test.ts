import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { discoverTools, invokeParameters, setDiscoveredTools, specProblem } from '../src/discovered.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const items = (rows: Array<Record<string, unknown>>) => json({ Success: true, Items: rows.map((r) => Object.entries(r).map(([Name, Value]) => ({ Name, Value }))), MoreRowsExist: false });

const SIGNATURES: Record<string, Array<Record<string, unknown>>> = {
  'ue_ZZCredit.ReleaseHoldSp': [
    { ParameterName: 'CustNum', Sequence: 1, InputFlag: 1, OutputFlag: 0, MessageFlag: 0, SpDataType: 'NVARCHAR' },
    { ParameterName: 'Preview', Sequence: 2, InputFlag: 1, OutputFlag: 0, MessageFlag: 0, SpDataType: 'TINYINT' },
    { ParameterName: 'Released', Sequence: 3, InputFlag: 1, OutputFlag: 1, MessageFlag: 0, SpDataType: 'INT' },
    { ParameterName: 'Infobar', Sequence: 4, InputFlag: 1, OutputFlag: 1, MessageFlag: 1, SpDataType: 'NVARCHAR' }
  ],
  'ue_ZZStock.OnHandSp': [
    { ParameterName: 'Item', Sequence: 0, InputFlag: 1, OutputFlag: 0, MessageFlag: 0, SpDataType: 'NVARCHAR' },
    { ParameterName: 'Qty', Sequence: 1, InputFlag: 1, OutputFlag: 1, MessageFlag: 0, SpDataType: 'DECIMAL' },
    { ParameterName: 'Infobar', Sequence: 2, InputFlag: 1, OutputFlag: 1, MessageFlag: 1, SpDataType: 'NVARCHAR' }
  ]
};

function fakeErp(calls: Array<{ ido: string; method: string; params: unknown }>) {
  return async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/token/')) return json({ Success: true, Token: 'b/TOKEN' });
    const filter = url.searchParams.get('filter') ?? '';
    const key = /CollectionName = '(\w+)' AND MethodName = '(\w+)'/.exec(filter);
    if (url.pathname.endsWith('/load/IdoMethodParameters')) return items(key ? (SIGNATURES[`${key[1]}.${key[2]}`] ?? []) : []);
    if (url.pathname.endsWith('/load/IdoMethods')) return items(key && SIGNATURES[`${key[1]}.${key[2]}`] ? [{ MethodName: key[2] }] : []);
    if (url.pathname.endsWith('/load/ue_McpTools'))
      return items([
        { ToolName: 'zz_on_hand', IdoName: 'ue_ZZStock', MethodName: 'OnHandSp', Description: 'On-hand quantity of an item.', Access: 'read', Profiles: '', ParameterNotes: '{"Item":{"required":true,"description":"Item number"}}', PreviewParameter: '', Active: '1' },
        { ToolName: 'zz_inactive', IdoName: 'ue_ZZStock', MethodName: 'OnHandSp', Description: 'x', Access: 'read', Active: '0' }
      ]);
    const invoke = /\/invoke\/(\w+)$/.exec(url.pathname);
    if (invoke) {
      const params = JSON.parse(String(init.body)) as string[];
      calls.push({ ido: invoke[1]!, method: url.searchParams.get('method')!, params });
      if (url.searchParams.get('method') === 'OnHandSp') return json({ Success: true, ReturnValue: '0', Parameters: [params[0], '12.5', ''] });
      return json({ Success: true, ReturnValue: params[1] === '1' ? '0' : '0', Parameters: [params[0], params[1], params[1] === '1' ? '0' : '3', params[1] === '1' ? 'Would release 3 orders' : 'Released 3 orders'] });
    }
    return items([]);
  };
}

function registryFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tools-'));
  const file = path.join(dir, 'tools.json');
  writeFileSync(
    file,
    JSON.stringify({
      tools: [
        { name: 'zz_release_credit_hold', ido: 'ue_ZZCredit', method: 'ReleaseHoldSp', description: 'Release a customer credit hold.', access: 'write', preview: 'Preview', parameters: { CustNum: { required: true, description: 'Customer number' } } },
        { name: 'syteline_bad', ido: 'ue_ZZCredit', method: 'ReleaseHoldSp', description: 'reserved', access: 'read' },
        { name: 'zz_missing', ido: 'ue_ZZCredit', method: 'NoSuchSp', description: 'gone', access: 'read' }
      ]
    })
  );
  return file;
}

async function connect(profile: string, readOnly = false) {
  const calls: Array<{ ido: string; method: string; params: unknown }> = [];
  const env = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'u', SYTELINE_PASSWORD: 'p', SYTELINE_PROFILE: profile, ...(readOnly ? { SYTELINE_READ_ONLY: '1' } : {}) } as NodeJS.ProcessEnv;
  const config = loadConfig(env);
  const client = new SytelineClient(config, fakeErp(calls) as typeof fetch);
  const found = await discoverTools({ SYTELINE_TOOLS_FILE: registryFile(), SYTELINE_TOOLS_IDO: 'ue_McpTools' }, client);
  setDiscoveredTools(found.tools);
  const server = createServer(config, { client });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const mcp = new Client({ name: 't', version: '1' });
  await mcp.connect(a);
  return { mcp, calls, found };
}

describe('discovered tools', () => {
  afterEach(() => setDiscoveredTools([]));

  it('checks registry entries', () => {
    assert.match(specProblem({ name: 'syteline_x', ido: 'A', method: 'B', description: 'd', access: 'read' })!, /reserved/);
    assert.match(specProblem({ name: 'ok_tool', ido: 'A;DROP', method: 'B', description: 'd', access: 'read' })!, /plain name/);
    assert.equal(specProblem({ name: 'ok_tool', ido: 'A', method: 'B', description: 'd', access: 'write' }), undefined);
  });

  it('loads the file and the registry IDO, drops bad and missing entries, and types parameters from the live method', async () => {
    const { mcp, found } = await connect('full');
    assert.deepEqual(found.tools.map((t) => t.name).sort(), ['zz_on_hand', 'zz_release_credit_hold']);
    assert.ok(found.problems.some((p) => /reserved/.test(p)));
    assert.ok(found.problems.some((p) => /NoSuchSp is not a method/.test(p)));
    const tools = (await mcp.listTools()).tools;
    const release = tools.find((t) => t.name === 'zz_release_credit_hold')!;
    assert.deepEqual(Object.keys((release.inputSchema as { properties: object }).properties).sort(), ['CustNum', 'Released', 'preview']);
    assert.deepEqual((release.inputSchema as { required?: string[] }).required, ['CustNum']);
    assert.match(release.description!, /treat the text as a description/);
    const onHand = tools.find((t) => t.name === 'zz_on_hand')!;
    assert.equal((onHand.inputSchema as unknown as { properties: Record<string, { type: string }> }).properties.Qty!.type, 'number');
  });

  it('previews a write by default and passes parameters in declared order', async () => {
    const { mcp, calls } = await connect('full');
    const r = await mcp.callTool({ name: 'zz_release_credit_hold', arguments: { CustNum: '  1' } });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.deepEqual(calls.at(-1)!.params, ['  1', '1', '', '']);
    assert.deepEqual((r.structuredContent as { message: string; preview: boolean }).message, 'Would release 3 orders');
    const committed = await mcp.callTool({ name: 'zz_release_credit_hold', arguments: { CustNum: '  1', preview: false } });
    assert.deepEqual(calls.at(-1)!.params, ['  1', '0', '', '']);
    assert.deepEqual((committed.structuredContent as { outputs: Record<string, unknown> }).outputs, { Released: '3' });
  });

  it('reads outputs by name', async () => {
    const { mcp } = await connect('full');
    const r = await mcp.callTool({ name: 'zz_on_hand', arguments: { Item: 'BK-100' } });
    assert.deepEqual((r.structuredContent as { outputs: Record<string, unknown> }).outputs, { Qty: '12.5' });
  });

  it('hides write tools on a read-only server and keeps read tools', async () => {
    const { mcp } = await connect('full', true);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('zz_on_hand'));
    assert.ok(!names.includes('zz_release_credit_hold'));
  });

  it('builds positional parameters with blanks for outputs and messages', () => {
    const tool = { name: 'x_tool', ido: 'A', method: 'B', description: 'd', access: 'read' as const, signature: [
      { name: 'In', sequence: 0, input: true, output: false, message: false, sqlType: 'NVARCHAR' },
      { name: 'Flag', sequence: 1, input: true, output: false, message: false, sqlType: 'TINYINT' },
      { name: 'Out', sequence: 2, input: false, output: true, message: false, sqlType: 'INT' },
      { name: 'Infobar', sequence: 3, input: true, output: true, message: true, sqlType: 'NVARCHAR' }
    ] };
    assert.deepEqual(invokeParameters(tool, { In: 'a', Flag: true, Out: 9, Infobar: 'x' }, false), ['a', '1', '', '']);
  });
});
