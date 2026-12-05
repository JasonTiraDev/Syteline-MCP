// Regression tests for the fixes from the 5 December 2026 independent review.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { loadPolicy, policyRefusal, unsafeExpression, isHidden } from '../src/policy.js';
import { ClientPool, createHttpHandler, loadHttpOptions } from '../src/http.js';
import { createAuditSink, redact } from '../src/audit.js';
import { loadRows } from '../src/tools/business.js';
import { loadOAuthOptions } from '../src/oauth.js';

/** Whether the OAuth settings accept this role=profile map. */
function loadOAuthOptionsOk(map: string): boolean {
  try {
    loadOAuthOptions({ SYTELINE_OAUTH_ISSUER: 'https://login.example.com', SYTELINE_OAUTH_AUDIENCE: 'api://erp', SYTELINE_HTTP_PUBLIC_URL: 'https://mcp.example.com', SYTELINE_OAUTH_PROFILE_MAP: map } as NodeJS.ProcessEnv, '/mcp');
    return true;
  } catch (error) {
    if (/PROFILE_MAP/.test(String(error))) return false;
    throw error;
  }
}

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

type Row = Record<string, string | null>;
interface Seen {
  ido: string;
  filter: string;
  query: URLSearchParams;
  init?: RequestInit;
}

/** A fake SyteLine answering loads from `data`, recording every request. */
function fake(data: Record<string, Row[]> = {}, answer?: (ido: string, url: URL) => Response | undefined) {
  const seen: Seen[] = [];
  let tokens = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/token/')) return Response.json({ Token: `tok-${++tokens}` });
    const ido = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    seen.push({ ido, filter: url.searchParams.get('filter') ?? '', query: url.searchParams, init });
    const custom = answer?.(ido, url);
    if (custom) return custom;
    let rows = data[ido] ?? [];
    const filter = url.searchParams.get('filter') ?? '';
    const eq = /(CustNum|VendNum) = '([^']+)'/.exec(filter);
    if (eq) rows = rows.filter((r) => r[eq[1]!] === eq[2]);
    const like = /Name LIKE '%([^%]+)%'/.exec(filter);
    if (like) rows = rows.filter((r) => String(r.Name).toLowerCase().includes(like[1]!.toLowerCase()));
    return Response.json({ Items: rows, MoreRowsExist: false });
  };
  return { fetchImpl, seen, tokens: () => tokens };
}

async function connect(fetchImpl: typeof fetch, env: Record<string, string> = {}) {
  const config = loadConfig({ ...ENV, ...env });
  const server = createServer(config, { client: new SytelineClient(config, fetchImpl) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(a);
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');

describe('loads cannot run methods past the policy', () => {
  it('refuses a post-query command when read-only, and holds custom load methods to the method list', () => {
    const readOnly = loadPolicy({}, 100);
    assert.match(policyRefusal(readOnly, 'syteline_load_collection', { ido: 'SLItems', postQueryCommand: 'DoIt(FP(Item))' }, { readOnly: true }) ?? '', /read-only/);
    const cs = loadPolicy({ SYTELINE_PROFILE: 'customer-service' }, 100);
    assert.match(policyRefusal(cs, 'syteline_load_collection', { ido: 'SLItems', customLoadMethod: 'MyClm' }) ?? '', /SLItems\.MyClm/);
    assert.match(policyRefusal(cs, 'syteline_load_collection', { ido: 'SLItems', postQueryCommand: 'DoIt(FP(Item))' }) ?? '', /SLItems\.DoIt/);
    const full = loadPolicy({ SYTELINE_PROFILE: 'full' }, 100);
    assert.equal(policyRefusal(full, 'syteline_load_collection', { ido: 'SLItems', customLoadMethod: 'MyClm' }), undefined);
    // A read-only server runs only custom load methods an administrator named.
    assert.match(policyRefusal(full, 'syteline_load_collection', { ido: 'SLItems', customLoadMethod: 'MyClm' }, { readOnly: true }) ?? '', /SYTELINE_ALLOW_METHODS/);
    const named = loadPolicy({ SYTELINE_PROFILE: 'read-only', SYTELINE_ALLOW_METHODS: 'SLItems.MyClm' }, 100);
    assert.equal(policyRefusal(named, 'syteline_load_collection', { ido: 'SLItems', customLoadMethod: 'MyClm' }, { readOnly: true }), undefined);
  });

  it('never sends the post-query command from a read-only server', async () => {
    const f = fake();
    const client = await connect(f.fetchImpl);
    const result = await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'], postQueryCommand: 'ZZNoSuchMethod' } });
    assert.equal(result.isError, true);
    assert.equal(f.seen.length, 0);
  });
});

describe('filters and sorts', () => {
  it('refuses comments, semicolons and unbalanced quotes, but not the same characters inside a string', () => {
    assert.ok(unsafeExpression("Item='X' /* ' */ AND UnitCost > 10 /* ' */"));
    assert.ok(unsafeExpression("Item='X' -- '\nAND UnitCost > 10"));
    assert.ok(unsafeExpression("Item = 'X'; DROP TABLE item"));
    assert.ok(unsafeExpression("Item = 'X"));
    assert.equal(unsafeExpression("Description LIKE '%--%' AND Name = 'O''Brien /* x */'"), undefined);
  });

  it('does not send a commented filter that hides a cost field', async () => {
    const f = fake();
    const client = await connect(f.fetchImpl, { SYTELINE_PROFILE: 'customer-service' });
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLItems', properties: ['Item'], filter: "Item = 'X' /* ' */ OR UnitCost > 0 /* ' */" }
    });
    assert.equal(result.isError, true);
    assert.match(text(result), /comment/);
    assert.equal(f.seen.length, 0);
  });
});

describe('sensitive data and role profiles', () => {
  it('denies payroll, employee, bank and card IDOs and hides SSN and bank numbers unless allowed', () => {
    const p = loadPolicy({ SYTELINE_PROFILE: 'full' }, 100);
    for (const ido of ['SLEmployees', 'SLEmpSalaries', 'SLPrtrxs', 'SLBankHdrs', 'EFTFiles', 'CCITrans', 'SLPLVendorBankAccounts']) {
      assert.ok(policyRefusal(p, 'syteline_load_collection', { ido }), ido);
    }
    for (const ido of ['SLItems', 'SLCustomers', 'SLVendors', 'SLPrices', 'SLProjs', 'SLJobs', 'SLShifts']) {
      assert.equal(policyRefusal(p, 'syteline_load_collection', { ido }), undefined, ido);
    }
    assert.ok(isHidden(p, 'SLVendors', 'BankTransitNum'));
    assert.ok(isHidden(p, 'SLCustomers', 'BankAcctNo'));
    assert.ok(isHidden(p, 'SLEmployees', 'Ssn'));
    assert.ok(isHidden(p, 'SLVendors', 'Account'), 'a vendor\'s Account is its EFT bank account');
    assert.equal(isHidden(p, 'SLCustomers', 'CreditLimit'), false);
    assert.match(policyRefusal(p, 'syteline_load_collection', { ido: 'SLEmployees' }) ?? '', /SYTELINE_ALLOW_PERSONAL_DATA/);
    assert.equal(isHidden(p, 'SLCustomers', 'BusinessName'), false);
    const allowed = loadPolicy({ SYTELINE_PROFILE: 'full', SYTELINE_ALLOW_PERSONAL_DATA: 'true' }, 100);
    assert.equal(policyRefusal(allowed, 'syteline_load_collection', { ido: 'SLEmployees' }), undefined);
    assert.equal(isHidden(allowed, 'SLVendors', 'BankTransitNum'), false);
  });

  it('lets one profile or SSO role opt in to personal data with "+personal"', () => {
    const hr = loadPolicy({ SYTELINE_PROFILE: 'read-only+personal' }, 100);
    assert.equal(policyRefusal(hr, 'syteline_load_collection', { ido: 'SLEmployees' }), undefined);
    assert.equal(isHidden(hr, 'SLEmployees', 'Ssn'), false);
    assert.ok(policyRefusal(hr, 'syteline_load_collection', { ido: 'SLUserNames' }), 'security IDOs stay denied');
    assert.ok(isHidden(hr, 'SLUserNames', 'UserPassword'));
    const role = loadPolicy({ SYTELINE_PROFILE: 'customer-service+personal' }, 100, { roleProfile: true });
    assert.equal(policyRefusal(role, 'syteline_load_collection', { ido: 'SLEmployees' }), undefined);
    assert.ok(isHidden(role, 'SLItems', 'UnitCost'), 'the rest of the profile still applies');
    assert.equal(loadConfig({ ...ENV, SYTELINE_PROFILE: 'read-only+personal' }).readOnly, true);
    assert.throws(() => loadPolicy({ SYTELINE_PROFILE: 'full+everything' }, 100), /not known/);
    assert.ok(loadOAuthOptionsOk('ERP.HR=read-only+personal'));
    assert.equal(loadOAuthOptionsOk('ERP.HR=full+bogus'), false);
  });

  it('lets an admin replace or lift the order desk credit lock, but not for SSO roles', () => {
    const update = (policy: ReturnType<typeof loadPolicy>) =>
      policyRefusal(policy, 'syteline_update_collection', { ido: 'SLCustomers', changes: [{ action: 'update', itemId: 'x', properties: { CreditLimit: 1 } }] });
    assert.equal(update(loadPolicy({ SYTELINE_PROFILE: 'customer-service', SYTELINE_LOCK_PROPERTIES: '' }, 100)), undefined, 'empty lifts the lock');
    assert.equal(update(loadPolicy({ SYTELINE_PROFILE: 'customer-service', SYTELINE_LOCK_PROPERTIES: 'SLCustomers.TermsCode' }, 100)), undefined, 'a list replaces it');
    assert.ok(update(loadPolicy({ SYTELINE_PROFILE: 'customer-service', SYTELINE_LOCK_PROPERTIES: '' }, 100, { roleProfile: true })), 'roles keep it');
  });

  it('lets the order desk edit customers but not their credit, and not delete rows', () => {
    const cs = loadPolicy({ SYTELINE_PROFILE: 'customer-service' }, 100);
    const update = (properties: Record<string, unknown>) =>
      policyRefusal(cs, 'syteline_update_collection', { ido: 'SLCustomers', changes: [{ action: 'update', itemId: 'x', properties }] });
    assert.match(update({ CreditLimit: 99999 }) ?? '', /not change it/);
    assert.match(update({ CreditHold: 0 }) ?? '', /not change it/);
    assert.match(update({ TermsCode: 'N30' }) ?? '', /not change it/);
    assert.equal(update({ Contact_1: 'Pat' }), undefined);
    assert.match(
      policyRefusal(cs, 'syteline_update_collection', { ido: 'SLCoitems', changes: [{ action: 'delete', itemId: 'x' }] }) ?? '',
      /deleting/
    );
    const full = loadPolicy({ SYTELINE_PROFILE: 'full' }, 100);
    assert.equal(policyRefusal(full, 'syteline_update_collection', { ido: 'SLCoitems', changes: [{ action: 'delete', itemId: 'x' }] }), undefined);
  });

  it('never lets base settings undo a role profile', () => {
    const env = { SYTELINE_PROFILE: 'customer-service', SYTELINE_ALLOW_METHODS: '*', SYTELINE_HIDE_PROPERTIES: 'SLCoitems.Price' };
    const role = loadPolicy(env, 100, { roleProfile: true });
    assert.ok(policyRefusal(role, 'syteline_invoke_method', { ido: 'SLCos', method: 'X' }), 'role keeps "no methods"');
    assert.ok(isHidden(role, 'SLItems', 'UnitCost'), 'role keeps cost masking');
    assert.ok(isHidden(role, 'SLCoitems', 'Price'), 'base setting adds to it');
    const base = loadPolicy(env, 100);
    assert.equal(policyRefusal(base, 'syteline_invoke_method', { ido: 'SLCos', method: 'X' }), undefined, 'base profile can be widened explicitly');
    assert.ok(isHidden(base, 'SLItems', 'UnitCost'), 'hide lists always add up');
  });
});

describe('customer and vendor names', () => {
  const data = {
    SLCustomers: [
      { CustNum: '      4', Name: 'Gilmore Two Wheelers' },
      { CustNum: '      5', Name: 'Gilmore Parts' },
      { CustNum: '      9', Name: 'Coordinated Cycles' }
    ],
    SLVendors: [{ VendNum: '      2', Name: 'Acme Spokes' }]
  };

  it('late orders resolves a unique name to its number', async () => {
    const f = fake(data);
    const client = await connect(f.fetchImpl);
    await client.callTool({ name: 'syteline_late_orders', arguments: { customer: 'Coordinated', asOf: '2024-01-15' } });
    const lines = f.seen.find((s) => s.ido === 'SLCoitems');
    assert.match(lines?.filter ?? '', /CoCustNum = '      9'/);
  });

  it('asks which one when a name matches several, and says so when nothing matches', async () => {
    const f = fake(data);
    const client = await connect(f.fetchImpl);
    const several = (await client.callTool({ name: 'syteline_late_orders', arguments: { customer: 'Gilmore Two Wheelers Inc', asOf: '2024-01-15' } })).structuredContent as {
      found?: boolean;
    };
    assert.equal(several.found, false);
    const many = (await client.callTool({ name: 'syteline_late_orders', arguments: { customer: 'Gilmore', asOf: '2024-01-15' } })).structuredContent as {
      found: boolean;
      candidates: unknown[];
    };
    assert.equal(many.found, false);
    assert.equal(many.candidates.length, 2);
    const unknownNumber = (await client.callTool({ name: 'syteline_late_purchase_orders', arguments: { vendor: '77', asOf: '2024-01-15' } })).structuredContent as {
      found: boolean;
    };
    assert.equal(unknownNumber.found, false);
    assert.equal(f.seen.filter((s) => s.ido === 'SLCoitems' || s.ido === 'SLPoitems').length, 0, 'no late list is loaded for an unknown party');
  });
});

describe('business tool queries', () => {
  it('stock check counts only job orders and production-schedule releases (Type J, R) as supply, and dates are YYYYMMDD', async () => {
    const f = fake({ SLItems: [{ Item: 'BIKE', Description: 'Bike', UM: 'EA' }] });
    const client = await connect(f.fetchImpl);
    await client.callTool({ name: 'syteline_stock_check', arguments: { item: 'BIKE' } });
    assert.match(f.seen.find((s) => s.ido === 'SLJobs')?.filter ?? '', /Type IN \('J','R'\)/);
    await client.callTool({ name: 'syteline_late_orders', arguments: { asOf: '2024-01-15' } });
    assert.match(f.seen.find((s) => s.ido === 'SLCoitems' && /DueDate/.test(s.filter))?.filter ?? '', /DueDate < '20240115'/);
  });

  it('refuses dates that do not exist', async () => {
    const client = await connect(fake().fetchImpl);
    const result = await client.callTool({ name: 'syteline_late_orders', arguments: { asOf: '2026-02-30' } });
    assert.equal(result.isError, true);
  });

  it('stops paging on an empty page instead of looping', async () => {
    let calls = 0;
    const f = fake({}, () => {
      calls += 1;
      return Response.json({ Items: [], MoreRowsExist: true, Bookmark: `b${calls}` });
    });
    const config = loadConfig({ ...ENV, SYTELINE_PROFILE: 'full' });
    const result = await loadRows(new SytelineClient(config, f.fetchImpl), 'SLItems', ['Item'], "Item = 'X'");
    assert.equal(calls, 1);
    assert.equal(result.truncated, true);
  });
});

describe('client', () => {
  it('signs in once when queued requests all hit an ended session', async () => {
    let current = '';
    let signIns = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/token/')) {
        signIns += 1;
        current = `tok-${signIns}`;
        return Response.json({ Token: current });
      }
      await new Promise((r) => setTimeout(r, 2));
      const auth = new Headers(init?.headers).get('Authorization');
      // The first token is ended by the server once it has been used.
      if (auth === 'tok-1') return Response.json({ Success: false, Message: '[E=SessionDeleted] Your session has been deleted.' });
      return Response.json({ Items: [{ Item: 'A' }], MoreRowsExist: false });
    };
    const client = new SytelineClient(loadConfig({ ...ENV, SYTELINE_PROFILE: 'full' }), fetchImpl);
    await Promise.all([1, 2, 3, 4].map(() => client.json('load/SLItems', { query: { properties: 'Item' } })));
    assert.equal(signIns, 2);
  });

  it('treats a non-JSON answer as an error, not as no rows', async () => {
    const client = new SytelineClient(
      loadConfig({ ...ENV, SYTELINE_PROFILE: 'full' }),
      async (input) =>
        String(input).includes('/token/') ? Response.json({ Token: 't' }) : new Response('<html>Sign in</html>', { status: 200 })
    );
    await assert.rejects(client.json('load/SLItems', { query: { properties: 'Item' } }), /not JSON/);
  });

  it('never follows redirects', async () => {
    const f = fake();
    const client = new SytelineClient(loadConfig({ ...ENV, SYTELINE_PROFILE: 'full' }), f.fetchImpl);
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    assert.equal(f.seen[0]?.init?.redirect, 'error');
  });

  it('shares one sign-in between concurrent first requests from the same user', async () => {
    let signIns = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes('/token/')) {
        signIns += 1;
        await new Promise((r) => setTimeout(r, 5));
        return Response.json({ Token: 't' });
      }
      return Response.json({ Items: [] });
    };
    const pool = new ClientPool(loadConfig({ ...ENV, SYTELINE_PROFILE: 'full' }, { requireCredentials: false }), undefined, fetchImpl);
    const clients = await Promise.all([1, 2, 3].map(() => pool.forUser('alice', 'pw')));
    assert.equal(signIns, 1);
    assert.equal(new Set(clients).size, 1);
  });
});

describe('HTTP sign-in throttle', () => {
  it('takes the address the trusted proxy added, not one the caller wrote', async () => {
    const config = loadConfig({ SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_PROFILE: 'full' }, { requireCredentials: false });
    const options = { ...loadHttpOptions({ SYTELINE_HTTP_PORT: '1', SYTELINE_HTTP_TRUST_PROXY: 'true' }), port: 0 };
    const pool = new ClientPool(config, undefined, async (input) =>
      String(input).includes('/token/') ? new Response('Invalid credentials', { status: 401 }) : Response.json({ Items: [] })
    );
    const handler = createHttpHandler(config, options, { pool });
    let refused = 0;
    for (let i = 0; i < 30; i++) {
      const response = await handler(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            host: '127.0.0.1',
            authorization: `Basic ${Buffer.from(`user${i}:wrong`).toString('base64')}`,
            'x-forwarded-for': `10.0.0.${i}, 203.0.113.9`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
        })
      );
      if (response.status === 429) refused += 1;
    }
    assert.ok(refused > 0, 'a rotated left-most X-Forwarded-For no longer escapes the per-address limit');
  });
});

describe('audit log', () => {
  it('expands ~ and redacts secret event parameters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const previous = process.env.HOME;
    process.env.HOME = dir;
    try {
      const sink = createAuditSink('~/audit.jsonl');
      sink?.write({ time: 't', user: 'u', tool: 'x', args: {}, outcome: 'ok', ms: 1 });
      await new Promise((r) => setTimeout(r, 50));
      assert.match(readFileSync(join(dir, 'audit.jsonl'), 'utf8'), /"tool":"x"/);
    } finally {
      process.env.HOME = previous;
    }
    // The value is built at run time so secret scanners don't flag a test fixture.
    const fixture = ['fixture', 'value'].join('-');
    assert.deepEqual(redact({ parameters: [{ name: 'Password', value: fixture }, { name: 'Item', value: 'A' }] }), {
      parameters: [{ name: 'Password', value: '[redacted]' }, { name: 'Item', value: 'A' }]
    });
  });
});
