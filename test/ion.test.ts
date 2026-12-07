import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, loadIonApi } from '../src/config.js';
import { SytelineClient, SytelineError } from '../src/syteline/client.js';

// Made-up values in the shape of a real .ionapi file.
const TENANT = 'ACME_TST';
const IONAPI = {
  ti: TENANT,
  cn: 'syteline-mcp',
  dt: '12',
  ci: 'ACME_TST~client-id',
  cs: 'client-secret-value',
  iu: 'https://mingle-ionapi.example.com',
  pu: `https://mingle-sso.example.com:443/${TENANT}/as/`,
  oa: 'authorization.oauth2',
  ot: 'token.oauth2',
  or: 'revoke_token.oauth2',
  ev: 'U123',
  v: '1.0',
  saak: 'ACME_TST#service-key',
  sask: 'service-secret-value'
};
const env = (extra: Record<string, string> = {}, file: Record<string, unknown> = IONAPI) => ({
  SYTELINE_IONAPI_JSON: JSON.stringify(file),
  SYTELINE_PROFILE: 'full',
  ...extra
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A pretend gateway: a token endpoint on the SSO host, IDO calls on the ION API host. */
function fakeGateway(calls: Call[], options: { expiresIn?: number; refreshToken?: string; configurations?: string[]; tokenError?: object } = {}): typeof fetch {
  let issued = 0;
  return async (input, init = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? init.body : undefined });
    if (url === `${IONAPI.pu}${IONAPI.ot}`) {
      if (options.tokenError) return Response.json(options.tokenError, { status: 400 });
      issued += 1;
      return Response.json({ access_token: `at-${issued}`, token_type: 'Bearer', expires_in: options.expiresIn ?? 7200, ...(options.refreshToken ? { refresh_token: options.refreshToken } : {}) });
    }
    if (url === `${IONAPI.pu}${IONAPI.or}`) return new Response(null, { status: 200 });
    if (!headers.Authorization?.startsWith('Bearer at-')) return new Response('Unauthorized', { status: 401 });
    if (url.includes('/configurations')) return Response.json({ Configurations: options.configurations ?? [`${TENANT}_DALS`] });
    return Response.json({ Items: [{ Item: 'A' }], MoreRowsExist: false });
  };
}

describe('.ionapi loading', () => {
  it('builds the gateway base URL from iu and ti, and the token URL from pu and ot', () => {
    const config = loadConfig(env({ SYTELINE_CONFIG: `${TENANT}_DALS` }));
    assert.equal(config.connection, 'ion');
    assert.equal(config.baseUrl, `https://mingle-ionapi.example.com/${TENANT}/CSI/IDORequestService/ido`);
    assert.equal(config.ion?.tokenUrl, `https://mingle-sso.example.com:443/${TENANT}/as/token.oauth2`);
    assert.equal(config.ion?.revokeUrl, `https://mingle-sso.example.com:443/${TENANT}/as/revoke_token.oauth2`);
    assert.equal(config.authScheme, 'Bearer');
    assert.equal(config.configName, `${TENANT}_DALS`);
  });

  it('needs no SyteLine user, ignores one if set, and leaves the configuration to discovery', () => {
    const config = loadConfig(env({ SYTELINE_USERNAME: 'sa', SYTELINE_PASSWORD: 'pw' }));
    assert.equal(config.username, undefined);
    assert.equal(config.password, undefined);
    assert.equal(config.configName, '');
  });

  it('stays direct unless an .ionapi file is given or ion is asked for', () => {
    const direct = loadConfig({ SYTELINE_BASE_URL: 'https://erp.example.com/IDORequestService/ido', SYTELINE_USERNAME: 'u', SYTELINE_PASSWORD: 'p' });
    assert.equal(direct.connection, 'direct');
    assert.equal(direct.authScheme, '');
    assert.equal(direct.configName, 'SL_PROD');
    assert.throws(() => loadConfig({ SYTELINE_CONNECTION: 'ion' }), /SYTELINE_IONAPI_FILE/);
    assert.throws(() => loadConfig({ SYTELINE_CONNECTION: 'gateway' }), /"direct" or "ion"/);
  });

  it('lets SYTELINE_BASE_URL override the gateway path', () => {
    const config = loadConfig(env({ SYTELINE_BASE_URL: `https://mingle-ionapi.example.com/${TENANT}/SL/IDORequestService/ido` }));
    assert.match(config.baseUrl, /\/SL\/IDORequestService\/ido$/);
  });

  it('catches the easy mistakes in the file without echoing secrets', () => {
    const bad = (changes: Record<string, unknown>) => () => loadIonApi({ SYTELINE_IONAPI_JSON: JSON.stringify({ ...IONAPI, ...changes }) });
    assert.throws(bad({ iu: undefined }), /missing iu/);
    assert.throws(bad({ iu: IONAPI.pu }), /same host/);
    assert.throws(bad({ pu: 'https://mingle-sso.example.com:443/as/' }), /exactly once; it has it 0 times/);
    assert.throws(bad({ ot: `${TENANT}/token.oauth2` }), /it has it 2 times/);
    assert.throws(bad({ pu: `http://mingle-sso.example.com/${TENANT}/as/` }), /https/);
    assert.throws(bad({ sask: undefined }), /only one of saak and sask/);
    assert.throws(() => loadIonApi({ SYTELINE_IONAPI_JSON: `{"cs":"${IONAPI.cs}"` }), (error: Error) => !error.message.includes(IONAPI.cs));
  });

  describe('from a file', () => {
    let dir: string;
    before(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'ionapi-'));
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    it('reads SYTELINE_IONAPI_FILE, BOM and all', () => {
      const file = path.join(dir, 'acme.ionapi');
      writeFileSync(file, `﻿${JSON.stringify(IONAPI)}`, { mode: 0o600 });
      const config = loadConfig({ SYTELINE_IONAPI_FILE: file });
      assert.equal(config.connection, 'ion');
      assert.equal(config.ion?.tenant, TENANT);
    });

    it('says which file it could not read', () => {
      assert.throws(() => loadConfig({ SYTELINE_IONAPI_FILE: path.join(dir, 'missing.ionapi') }), /missing\.ionapi.*ENOENT/);
    });
  });
});

describe('ION API gateway client', () => {
  it('signs in with the service account (password grant) and sends Bearer plus the configuration', async () => {
    const calls: Call[] = [];
    const config = loadConfig(env({ SYTELINE_CONFIG: `${TENANT}_DALS` }));
    const client = new SytelineClient(config, fakeGateway(calls));
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    const token = calls[0]!;
    assert.equal(token.method, 'POST');
    const form = new URLSearchParams(token.body);
    assert.equal(form.get('grant_type'), 'password');
    assert.equal(form.get('username'), IONAPI.saak);
    assert.equal(form.get('password'), IONAPI.sask);
    assert.equal(form.get('client_id'), IONAPI.ci);
    assert.equal(form.get('client_secret'), IONAPI.cs);
    const load = calls[1]!;
    assert.ok(load.url.startsWith(`https://mingle-ionapi.example.com/${TENANT}/CSI/IDORequestService/ido/load/SLItems`));
    assert.equal(load.headers.Authorization, 'Bearer at-1');
    assert.equal(load.headers['X-Infor-MongooseConfig'], `${TENANT}_DALS`);
    assert.equal(client.identity, `ion:${TENANT}`);
  });

  it('uses client credentials when the file has no service account', async () => {
    const calls: Call[] = [];
    const { saak: _k, sask: _s, ...noAccount } = IONAPI;
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: 'X' }, noAccount)), fakeGateway(calls));
    await client.signIn();
    assert.equal(new URLSearchParams(calls[0]!.body).get('grant_type'), 'client_credentials');
  });

  it('reuses the token until shortly before expires_in, then refreshes with the refresh token', async () => {
    const calls: Call[] = [];
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: 'X' })), fakeGateway(calls, { expiresIn: 1, refreshToken: 'rt-1' }));
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    // expires_in 1 second: renewed at half its life, so the second call needs a new token.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    const tokenCalls = calls.filter((c) => c.url.endsWith('token.oauth2'));
    assert.equal(tokenCalls.length, 2);
    const refresh = new URLSearchParams(tokenCalls[1]!.body);
    assert.equal(refresh.get('grant_type'), 'refresh_token');
    assert.equal(refresh.get('refresh_token'), 'rt-1');
    assert.equal(refresh.get('password'), null);
  });

  it('gets a new token once on a 401', async () => {
    const calls: Call[] = [];
    const gateway = fakeGateway(calls);
    let rejected = false;
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: 'X' })), async (input, init) => {
      if (!rejected && String(input).includes('/load/')) {
        rejected = true;
        return new Response('expired', { status: 401 });
      }
      return gateway(input, init);
    });
    await client.json('load/SLItems', { query: { properties: 'Item' } });
    assert.equal(calls.filter((c) => c.url.endsWith('token.oauth2')).length, 2);
  });

  it('sends the bearer token on calls that are anonymous when direct', async () => {
    const calls: Call[] = [];
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: 'X' })), fakeGateway(calls));
    const result = await client.json<{ Configurations: string[] }>('configurations', { anonymous: true });
    assert.deepEqual(result.Configurations, [`${TENANT}_DALS`]);
  });

  it('discovers the configuration name from the tenant group', async () => {
    const calls: Call[] = [];
    const client = new SytelineClient(loadConfig(env()), fakeGateway(calls));
    assert.equal(await client.discoverConfiguration(), `${TENANT}_DALS`);
    const lookup = calls.find((c) => c.url.includes('/configurations'))!;
    assert.equal(new URL(lookup.url).searchParams.get('configGroup'), TENANT);
    assert.equal(lookup.headers['X-Infor-MongooseConfig'], undefined);

    const several = new SytelineClient(loadConfig(env()), fakeGateway([], { configurations: ['A', 'B'] }));
    await assert.rejects(several.discoverConfiguration(), /several Mongoose configurations \(A, B\)/);
  });

  it('explains a refused sign-in without leaking the secrets', async () => {
    const client = new SytelineClient(
      loadConfig(env({ SYTELINE_CONFIG: 'X' })),
      fakeGateway([], { tokenError: { error: 'invalid_grant', error_description: 'Service Account not authorized' } })
    );
    await assert.rejects(client.signIn(), (error: Error) => {
      assert.ok(error instanceof SytelineError);
      assert.match(error.message, /invalid_grant: Service Account not authorized.*Create Service Account/);
      assert.ok(!error.message.includes(IONAPI.cs) && !error.message.includes(IONAPI.sask));
      return true;
    });
  });

  it('points at the configuration name on "Consumer Key is not found"', async () => {
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: TENANT })), async (input, init) => {
      if (String(input).endsWith('token.oauth2')) return Response.json({ access_token: 'at-1', expires_in: 7200 });
      return Response.json({ Success: false, Message: 'Consumer Key is not found.' });
    });
    await assert.rejects(client.json('load/SLItems', { query: { properties: 'Item' } }), /not the bare tenant ID/);
  });

  it('revokes the token on sign-out', async () => {
    const calls: Call[] = [];
    const client = new SytelineClient(loadConfig(env({ SYTELINE_CONFIG: 'X' })), fakeGateway(calls));
    await client.signIn();
    await client.signOut();
    const revoke = calls.find((c) => c.url.endsWith('revoke_token.oauth2'))!;
    assert.equal(new URLSearchParams(revoke.body).get('token'), 'at-1');
  });
});
