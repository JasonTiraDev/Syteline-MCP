import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { loadPolicy, policyRefusal } from '../src/policy.js';
import { redact, type AuditRecord } from '../src/audit.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password', SYTELINE_PROFILE: 'full' };

describe('access policy', () => {
  it('allows everything but the default deny list when nothing is set', () => {
    const policy = loadPolicy({}, 100);
    assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'SLItems' }), undefined);
    assert.equal(policyRefusal(policy, 'syteline_invoke_method', { ido: 'SLCos', method: 'Anything' }), undefined);
    assert.match(policyRefusal(policy, 'syteline_load_collection', { ido: 'UserNames' }) ?? '', /does not allow the IDO UserNames/);
    assert.equal(policy.summary, undefined);
  });

  it('matches wildcards case-insensitively and lets deny win', () => {
    const policy = loadPolicy({ SYTELINE_ALLOW_IDOS: 'SL*,ue_*', SYTELINE_DENY_IDOS: 'SLEmployees' }, 100);
    assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'slitems' }), undefined);
    assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'ue_Things' }), undefined);
    assert.ok(policyRefusal(policy, 'syteline_load_collection', { ido: 'MGCore' }));
    assert.ok(policyRefusal(policy, 'syteline_load_collection', { ido: 'SLEmployees' }));
  });

  it('separates read and write IDOs, methods and events', () => {
    const policy = loadPolicy({ SYTELINE_WRITE_IDOS: 'SLCos', SYTELINE_ALLOW_METHODS: 'SLCos.Credit*', SYTELINE_ALLOW_EVENTS: 'ue_*' }, 100);
    assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'SLItems' }), undefined);
    assert.match(policyRefusal(policy, 'syteline_update_collection', { ido: 'SLItems', changes: [] }) ?? '', /does not allow changes to SLItems/);
    assert.equal(policyRefusal(policy, 'syteline_update_collection', { ido: 'SLCos', changes: [] }), undefined);
    assert.equal(policyRefusal(policy, 'syteline_invoke_method', { ido: 'SLCos', method: 'CreditCheck' }), undefined);
    assert.ok(policyRefusal(policy, 'syteline_invoke_method', { ido: 'SLCos', method: 'Delete' }));
    assert.equal(policyRefusal(policy, 'syteline_fire_event', { eventName: 'ue_Expedite' }), undefined);
    assert.ok(policyRefusal(policy, 'syteline_fire_event', { eventName: 'SomethingElse' }));
  });

  it('caps rows per write', () => {
    const policy = loadPolicy({}, 2);
    const changes = [{}, {}, {}];
    assert.match(policyRefusal(policy, 'syteline_update_collection', { ido: 'SLItems', changes }) ?? '', /at most 2/);
  });

  it('applies named profiles, and explicit settings override them', () => {
    assert.equal(loadConfig({ ...ENV, SYTELINE_PROFILE: 'read-only' }).readOnly, true);
    const cs = loadPolicy({ SYTELINE_PROFILE: 'customer-service' }, 100);
    assert.ok(policyRefusal(cs, 'syteline_update_collection', { ido: 'SLItems', changes: [] }));
    assert.ok(policyRefusal(cs, 'syteline_invoke_method', { ido: 'SLCos', method: 'X' }), 'profile allows no methods');
    const custom = loadPolicy({ SYTELINE_PROFILE: 'customer-service', SYTELINE_ALLOW_METHODS: 'SLCos.*' }, 100);
    assert.equal(policyRefusal(custom, 'syteline_invoke_method', { ido: 'SLCos', method: 'X' }), undefined);
    assert.throws(() => loadPolicy({ SYTELINE_PROFILE: 'nope' }, 100), /not known/);
  });
});

describe('audit log and policy in tool calls', () => {
  async function setup(env: Record<string, string>) {
    const records: AuditRecord[] = [];
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname.endsWith('/token/SL_TEST')) return new Response(JSON.stringify({ Token: 'b/T' }), { headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ Items: [{ Item: 'A' }], MoreRowsExist: false, Success: true }), { headers: { 'content-type': 'application/json' } });
    };
    const config = loadConfig({ ...ENV, ...env });
    const sytelineClient = new SytelineClient(config, fetchMock, { audit: { write: (r) => records.push(r) } });
    const server = createServer(config, { client: sytelineClient });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(a);
    return { client, records, calls };
  }

  it('records the user, tool, outcome and redacted arguments', async () => {
    const { client, records } = await setup({});
    await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'] } });
    await client.callTool({ name: 'syteline_upload_file', arguments: { ido: 'SLItems', property: 'Picture', itemId: 'x', contentBase64: 'AAAA' } });
    assert.equal(records.length, 2);
    assert.equal(records[0].user, 'test-user');
    assert.equal(records[0].tool, 'syteline_load_collection');
    assert.equal(records[0].outcome, 'ok');
    assert.equal(records[1].args.contentBase64, '[3 bytes]');
  });

  it('refuses a call outside the policy before it reaches SyteLine, and audits the refusal', async () => {
    const { client, records, calls } = await setup({ SYTELINE_WRITE_IDOS: 'SLCos' });
    const result = await client.callTool({
      name: 'syteline_update_collection',
      arguments: { ido: 'SLItems', changes: [{ action: 'update', itemId: 'x', properties: { Description: 'y' } }] }
    });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /does not allow changes to SLItems/);
    assert.equal(calls.length, 0);
    assert.equal(records[0].outcome, 'denied');
  });

  it('says so in the server instructions when a policy applies', async () => {
    const { client } = await setup({ SYTELINE_PROFILE: 'customer-service' });
    assert.match(client.getInstructions() ?? '', /access policy limits what you can use \(profile customer-service/);
  });

  it('redacts secrets and long values', () => {
    const out = redact({ password: 'x', nested: { apiToken: 'y' }, text: 'z'.repeat(600) }) as Record<string, unknown>;
    assert.equal(out.password, '[redacted]');
    assert.deepEqual(out.nested, { apiToken: '[redacted]' });
    assert.match(String(out.text), /600 chars/);
  });
});
