import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { SytelineClient } from '../src/syteline/client.js';
import { bearerIdentity, ClientPool, createHttpHandler, loadHttpOptions, serveHttp, type HttpOptions } from '../src/http.js';
import type { AuditRecord } from '../src/audit.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const USERS: Record<string, string> = { alice: 'alice-pw', bob: 'bob-pw' };

interface Seen {
  path: string;
  authorization?: string;
}

/** A pretend SyteLine: issues a token per user and echoes which token each load used. */
function fakeSyteline(seen: Seen[]): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = (init.headers ?? {}) as Record<string, string>;
    seen.push({ path: url.pathname, authorization: headers.Authorization });
    if (url.pathname.endsWith('/token/SL_TEST')) {
      const user = headers.username;
      if (!user || USERS[user] !== headers.password) return new Response('Invalid credentials', { status: 401 });
      return Response.json({ Token: `tok-${user}` });
    }
    return Response.json({ Items: [{ Item: 'A', SeenAuth: headers.Authorization }], MoreRowsExist: false });
  };
}

async function start(env: Record<string, string>, serviceUser = false) {
  const seen: Seen[] = [];
  const records: AuditRecord[] = [];
  const options: HttpOptions = { ...loadHttpOptions({ SYTELINE_HTTP_PORT: '1', ...env }), port: 0 };
  const config = loadConfig({ SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_PROFILE: 'full', ...(serviceUser ? { SYTELINE_USERNAME: 'alice', SYTELINE_PASSWORD: 'alice-pw' } : {}) }, {
    requireCredentials: serviceUser
  });
  const audit = { write: (r: AuditRecord) => records.push(r) };
  const pool = new ClientPool(config, audit, fakeSyteline(seen));
  const serviceClient = serviceUser ? new SytelineClient(config, fakeSyteline(seen), { audit }) : undefined;
  const server = await serveHttp(createHttpHandler(config, options, { pool, serviceClient, audit }), options);
  const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
  const connect = async (authorization?: string) => {
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: authorization ? { Authorization: authorization } : {} } }));
    return client;
  };
  return { server, url, seen, records, pool, connect };
}

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const load = { name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'] } };
const servers: Array<{ close: () => Promise<void> }> = [];
after(async () => Promise.all(servers.map((s) => s.close())));

describe('HTTP transport', () => {
  it('signs each user in as themselves and audits their name', async () => {
    const t = await start({});
    servers.push(t.server);
    const alice = await t.connect(basic('alice', 'alice-pw'));
    const bob = await t.connect(basic('bob', 'bob-pw'));
    const a = (await alice.callTool(load)).structuredContent as { items: Array<{ SeenAuth: string }> };
    const b = (await bob.callTool(load)).structuredContent as { items: Array<{ SeenAuth: string }> };
    assert.equal(a.items[0].SeenAuth, 'tok-alice');
    assert.equal(b.items[0].SeenAuth, 'tok-bob');
    assert.deepEqual(
      t.records.map((r) => r.user),
      ['alice', 'bob']
    );
    assert.equal(t.pool.size, 2);
    // A second call reuses alice's session instead of signing in again.
    await alice.callTool(load);
    assert.equal(t.seen.filter((s) => s.path.endsWith('/token/SL_TEST')).length, 2);
  });

  it('answers 401 with a Basic challenge for a missing or wrong login', async () => {
    const t = await start({});
    servers.push(t.server);
    const none = await fetch(t.url, { method: 'POST', headers: { 'content-type': 'application/json', host: t.url.host }, body: '{}' });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate') ?? '', /Basic/);
    const wrong = await fetch(t.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: basic('alice', 'nope') }, body: '{}' });
    assert.equal(wrong.status, 401);
    assert.equal(t.pool.size, 0);
  });

  it('passes a bearer token straight through to SyteLine', async () => {
    const t = await start({ SYTELINE_HTTP_AUTH: 'passthrough' });
    servers.push(t.server);
    const jwt = `x.${Buffer.from(JSON.stringify({ upn: 'carol@example.com' })).toString('base64url')}.y`;
    const client = await t.connect(`Bearer ${jwt}`);
    const result = (await client.callTool(load)).structuredContent as { items: Array<{ SeenAuth: string }> };
    assert.equal(result.items[0].SeenAuth, jwt);
    assert.equal(t.records[0].user, 'carol@example.com');
    assert.equal(t.seen.filter((s) => s.path.includes('/token/')).length, 0, 'never signs in itself');
  });

  it('guards the shared login with an API key in service mode', async () => {
    const t = await start({ SYTELINE_HTTP_AUTH: 'service', SYTELINE_HTTP_API_KEY: 'k-123' }, true);
    servers.push(t.server);
    const denied = await fetch(t.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(denied.status, 401);
    const client = await t.connect('Bearer k-123');
    const result = (await client.callTool(load)).structuredContent as { items: Array<{ SeenAuth: string }> };
    assert.equal(result.items[0].SeenAuth, 'tok-alice');
  });

  it('rejects unknown Host headers and serves a health check', async () => {
    const t = await start({});
    servers.push(t.server);
    const health = await fetch(new URL('/health', t.url));
    assert.equal(health.status, 200);
    // fetch can't set Host, so use node:http, as a DNS-rebinding page's request would arrive.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: t.url.port, path: '/mcp', method: 'POST', headers: { host: 'evil.example.com', 'content-type': 'application/json', authorization: basic('alice', 'alice-pw') } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 403);
  });

  it('refuses plain HTTP off localhost, and service mode without a key', () => {
    assert.throws(() => loadHttpOptions({ SYTELINE_HTTP_HOST: '0.0.0.0' }), /Refusing to serve plain HTTP/);
    assert.doesNotThrow(() => loadHttpOptions({ SYTELINE_HTTP_HOST: '0.0.0.0', SYTELINE_HTTP_ALLOW_INSECURE: 'true' }));
    assert.throws(() => loadHttpOptions({ SYTELINE_HTTP_AUTH: 'service' }), /SYTELINE_HTTP_API_KEY/);
  });

  it('names bearer callers by their token claims or a fingerprint', () => {
    assert.match(bearerIdentity('opaque-token'), /^bearer:[0-9a-f]{12}$/);
  });
});
