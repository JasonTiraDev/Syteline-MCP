import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { isHidden, loadPolicy, policyRefusal } from '../src/policy.js';
import { SignInLimiter } from '../src/limiter.js';
import { ClientPool, createHttpHandler, loadHttpOptions } from '../src/http.js';
import type { AuditRecord } from '../src/audit.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const CREDS = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

async function toolNames(env: Record<string, string>): Promise<string[]> {
  const config = loadConfig({ ...CREDS, ...env });
  const server = createServer(config, { client: new SytelineClient(config, async () => Response.json({})) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(a);
  return (await client.listTools()).tools.map((t) => t.name);
}

describe('read-only by default', () => {
  it('registers no write tools unless a profile asks for them', async () => {
    const plain = await toolNames({});
    assert.equal(plain.includes('syteline_update_collection'), false);
    assert.equal(plain.includes('syteline_invoke_method'), false);
    assert.equal(plain.includes('syteline_upload_document'), false);
    assert.equal(plain.includes('syteline_load_collection'), true);
    // SYTELINE_READ_ONLY=false alone does not turn writes on; the profile has to.
    assert.equal(loadConfig({ ...CREDS, SYTELINE_READ_ONLY: 'false' }).readOnly, true);
    const full = await toolNames({ SYTELINE_PROFILE: 'full' });
    assert.equal(full.includes('syteline_update_collection'), true);
  });
});

describe('security IDOs', () => {
  // All found readable on a live SyteLine with the old deny list.
  const sensitive = [
    'UserNames',
    'SLUserNames',
    'PortalUserNames',
    'POC_UserNames',
    'SLPortalUserAccountDetails',
    'UserLoginInformations',
    'SLPushPassSettings',
    'PasswordParameters',
    'ESBSecurityUserMaster2',
    'ConnectionInformations',
    'KeyValuePairs'
  ];

  it('are refused in every profile, even when a site sets its own deny list', () => {
    for (const env of [{}, { SYTELINE_PROFILE: 'full' }, { SYTELINE_PROFILE: 'planner' }, { SYTELINE_DENY_IDOS: 'SLEmployees' }, { SYTELINE_ALLOW_IDOS: '*' }]) {
      const policy = loadPolicy(env, 100);
      for (const ido of sensitive) {
        assert.ok(policyRefusal(policy, 'syteline_load_collection', { ido }), `${ido} should be refused with ${JSON.stringify(env)}`);
      }
      assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'SLItems' }), undefined);
      assert.equal(policyRefusal(policy, 'syteline_load_collection', { ido: 'SLCustomers' }), undefined);
    }
    assert.ok(policyRefusal(loadPolicy({ SYTELINE_DENY_IDOS: 'SLEmployees' }, 100), 'syteline_load_collection', { ido: 'SLEmployees' }));
  });

  it('hides password, secret and token properties in any IDO and profile', () => {
    const policy = loadPolicy({ SYTELINE_PROFILE: 'full' }, 100);
    for (const p of ['UserPassword', 'SQLServerPassword', 'SourceControlPassword', 'DerOldPassword', 'ClientSecret', 'ApiKey', 'AccessToken', 'AuthCert', 'AuthCertInfo', 'IsAuthCert', 'ClientCalendarSyncHashKey']) {
      assert.ok(isHidden(policy, 'SLAnything', p), p);
    }
    assert.equal(isHidden(policy, 'SLItems', 'Description'), false);
    assert.equal(policy.summary, undefined, 'the built-in floor does not clutter the policy summary');
  });
});

describe('customer-service cost mask', () => {
  const policy = loadPolicy({ SYTELINE_PROFILE: 'customer-service' }, 100);

  it('hides cost buckets that are not named Cost', () => {
    // Property names seen on SLItems and SLCoitems in a live sandbox.
    const costs = ['UnitCost', 'AsmMatl', 'CompMatl', 'SubMatl', 'AsmLbr', 'CompFovhd', 'SubVovhd', 'AsmOutside', 'CompOutside', 'FrzAsmMatl', 'FrzCompOutside', 'DerPurFovhdCos', 'CgsTotal', 'CgsTotalMatl', 'CgsTotalLbr', 'CgsTotalFovhd', 'CgsTotalVovhd', 'CgsTotalOut', 'DerMatlExtended', 'DerLbrExtended', 'DerTotExtended', 'MarginPct'];
    for (const p of costs) assert.ok(isHidden(policy, 'SLItems', p), p);
  });

  it('keeps prices and ordinary item fields', () => {
    for (const p of ['Item', 'Description', 'MatlType', 'PriUnitPrice1', 'UWsPrice', 'Price', 'ExtendedPrice', 'QtyOrdered', 'DueDate']) {
      assert.equal(isHidden(policy, 'SLCoitems', p), false, p);
    }
  });
});

describe('failed sign-ins', () => {
  it('blocks a user name after five failures in the window, and frees it afterwards', () => {
    let now = 0;
    const limiter = new SignInLimiter({ perUser: 5, perAddress: 20, windowMs: 60_000 }, () => now);
    for (let i = 0; i < 5; i++) {
      assert.equal(limiter.retryAfter('alice', '10.0.0.1'), 0);
      limiter.failed('alice', '10.0.0.1');
    }
    assert.ok(limiter.retryAfter('Alice', '10.0.0.2') > 0, 'user names match case-insensitively, from any address');
    assert.equal(limiter.retryAfter('bob', '10.0.0.2'), 0);
    now = 61_000;
    assert.equal(limiter.retryAfter('alice', '10.0.0.1'), 0);
  });

  it('blocks an address that sprays many user names', () => {
    const limiter = new SignInLimiter({ perUser: 5, perAddress: 3, windowMs: 60_000 });
    for (const user of ['a', 'b', 'c']) limiter.failed(user, '10.0.0.9');
    assert.ok(limiter.retryAfter('d', '10.0.0.9') > 0);
    assert.equal(limiter.retryAfter('d', '10.0.0.8'), 0);
  });

  it('stops asking SyteLine after repeated wrong logins, answers 429 and logs each one', async () => {
    let signIns = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes('/token/')) {
        signIns++;
        return new Response('Invalid credentials', { status: 401 });
      }
      return Response.json({});
    };
    const records: AuditRecord[] = [];
    const audit = { write: (r: AuditRecord) => records.push(r) };
    const config = loadConfig({ SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST' }, { requireCredentials: false });
    const handler = createHttpHandler(config, loadHttpOptions({}), { pool: new ClientPool(config, audit, fetchImpl), audit });
    const attempt = () =>
      handler(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            host: 'localhost',
            authorization: `Basic ${Buffer.from('zz_nouser:wrong').toString('base64')}`,
            'x-syteline-mcp-peer': '10.1.1.1',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: '{}'
        })
      );
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await attempt()).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
    assert.equal(signIns, 5, 'throttled attempts never reach SyteLine');
    assert.equal(records.filter((r) => r.tool === 'http_sign_in').length, 7);
    assert.ok(records.every((r) => r.user === 'zz_nouser' && r.args.address === '10.1.1.1'));
  });
});

describe('service sessions', () => {
  it('spreads concurrent requests over several sessions on one login, opening them only when needed', async () => {
    const { ServiceSessions } = await import('../src/syteline/client.js');
    let signIns = 0;
    let active = 0;
    let peak = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes('/token/')) {
        signIns++;
        return Response.json({ Token: `tok-${signIns}` });
      }
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return Response.json({ Items: [], MoreRowsExist: false });
    };
    const config = loadConfig({ ...CREDS, SYTELINE_SERVICE_SESSIONS: '3' });
    const sessions = new ServiceSessions(config, config.serviceSessions, fetchImpl);
    await sessions.pick().json('load/SLItems');
    assert.equal(signIns, 1, 'one request, one session');
    await Promise.all(Array.from({ length: 6 }, () => sessions.pick().json('load/SLItems')));
    assert.equal(signIns, 3);
    assert.equal(peak, 3, 'never more than one request per session at once, but three sessions in parallel');
  });
});

describe('method and event tools', () => {
  it('are left out when the profile allows no methods or events', async () => {
    const cs = await toolNames({ SYTELINE_PROFILE: 'customer-service' });
    assert.equal(cs.includes('syteline_invoke_method'), false);
    assert.equal(cs.includes('syteline_fire_event'), true, 'customer-service allows ue_ events');
    assert.equal(cs.includes('syteline_update_collection'), true);
    const planner = await toolNames({ SYTELINE_PROFILE: 'planner', SYTELINE_ALLOW_EVENTS: '' });
    assert.equal(planner.includes('syteline_invoke_method'), false);
    assert.equal(planner.includes('syteline_fire_event'), false);
    const custom = await toolNames({ SYTELINE_PROFILE: 'customer-service', SYTELINE_ALLOW_METHODS: 'SLCos.Credit*' });
    assert.equal(custom.includes('syteline_invoke_method'), true);
  });
});

describe('service sessions on a SyteLine that allows one session per user', () => {
  it('falls back to one session once SyteLine ends one', async () => {
    const { ServiceSessions } = await import('../src/syteline/client.js');
    let signIns = 0;
    let current = '';
    const fetchImpl: typeof fetch = async (input, init = {}) => {
      if (String(input).includes('/token/')) {
        signIns++;
        current = `tok-${signIns}`; // a new sign-in ends the previous session
        return Response.json({ Token: current });
      }
      const auth = (init.headers as Record<string, string>).Authorization;
      await new Promise((r) => setTimeout(r, 10));
      if (auth !== current) return Response.json({ Success: false, Message: '[E=SessionDeleted] Your session has been deleted.' });
      return Response.json({ Items: [], MoreRowsExist: false });
    };
    const config = loadConfig({ ...CREDS, SYTELINE_SERVICE_SESSIONS: '3' });
    const sessions = new ServiceSessions(config, config.serviceSessions, fetchImpl);
    await Promise.allSettled(Array.from({ length: 4 }, () => sessions.pick().json('load/SLItems')));
    assert.equal(sessions.collapsed, true);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => sessions.pick().json('load/SLItems')));
    assert.ok(results.every((r) => r.status === 'fulfilled'), 'after the fallback every call works');
  });
});
