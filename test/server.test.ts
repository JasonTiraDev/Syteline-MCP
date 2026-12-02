import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig, type SytelineConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Responder = (call: Call) => Response | Promise<Response>;

const BASE = 'https://erp.example.com/IDORequestService/ido';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeConfig(overrides: Partial<SytelineConfig> = {}): SytelineConfig {
  return {
    ...loadConfig({
      SYTELINE_BASE_URL: BASE,
      SYTELINE_CONFIG: 'SL_TEST',
      SYTELINE_USERNAME: 'test-user',
      SYTELINE_PASSWORD: 'not-a-real-password'
    }),
    ...overrides
  };
}

async function setup(responder: Responder, overrides: Partial<SytelineConfig> = {}) {
  const calls: Call[] = [];
  const fetchMock: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // keep raw text
      }
    }
    const call = { url, method: init.method ?? 'GET', headers, body };
    calls.push(call);
    if (url.pathname.endsWith('/token/SL_TEST')) return json({ Success: true, Token: 'b/TOKEN123' });
    return responder(call);
  };
  const config = makeConfig(overrides);
  const server = createServer(config, { client: new SytelineClient(config, fetchMock) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return { client, calls, apiCalls: () => calls.filter((c) => !c.url.pathname.includes('/token/')) };
}

describe('tool listing', () => {
  it('advertises real input schemas, titles and annotations', async () => {
    const { client } = await setup(() => json({}));
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    assert.deepEqual(Object.keys(byName).sort(), [
      'syteline_download_document',
      'syteline_download_file',
      'syteline_fire_event',
      'syteline_get_ido_info',
      'syteline_invoke_method',
      'syteline_list_configurations',
      'syteline_list_documents',
      'syteline_load_collection',
      'syteline_update_collection',
      'syteline_upload_document',
      'syteline_upload_file'
    ]);

    const load = byName.syteline_load_collection;
    assert.ok(load.title);
    assert.deepEqual(load.inputSchema.required, ['ido', 'properties']);
    assert.ok(load.inputSchema.properties && 'filter' in load.inputSchema.properties);
    assert.ok(load.outputSchema, 'load collection declares an output schema');
    assert.equal(load.annotations?.readOnlyHint, true);
    assert.equal(byName.syteline_update_collection.annotations?.destructiveHint, true);

    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      for (const forbidden of ['BASE_URL', 'API_KEY', 'password', 'username', 'token']) {
        assert.ok(!props.includes(forbidden), `${tool.name} must not accept ${forbidden}`);
      }
    }
  });

  it('leaves out write tools in read-only mode', async () => {
    const { client } = await setup(() => json({}), { readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ['syteline_update_collection', 'syteline_invoke_method', 'syteline_fire_event', 'syteline_upload_file', 'syteline_upload_document']) {
      assert.ok(!names.includes(name), `${name} should be hidden`);
    }
    assert.ok(names.includes('syteline_load_collection'));
  });
});

describe('syteline_load_collection', () => {
  it('passes arguments, keeps the base path and returns flat rows', async () => {
    const { client, calls, apiCalls } = await setup(() =>
      json({
        Success: true,
        Items: [[{ Name: 'Item', Value: 'BK-100' }, { Name: '_ItemId', Value: 'PBT=[item] i.ID=[1]' }]],
        Bookmark: '<B>1</B>',
        MoreRowsExist: true
      })
    );
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLItems', properties: ['Item', 'Description'], filter: "Item LIKE 'BK%'" }
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      ido: 'SLItems',
      count: 1,
      moreRowsExist: true,
      bookmark: '<B>1</B>',
      items: [{ Item: 'BK-100', _ItemId: 'PBT=[item] i.ID=[1]' }]
    });

    const [call] = apiCalls();
    assert.equal(call.url.pathname, '/IDORequestService/ido/load/SLItems');
    assert.equal(call.url.searchParams.get('properties'), 'Item,Description');
    assert.equal(call.url.searchParams.get('filter'), "Item LIKE 'BK%'");
    assert.equal(call.url.searchParams.get('recordCap'), '100');
    assert.equal(call.headers.Authorization, 'b/TOKEN123');
    assert.equal(call.headers['X-Infor-MongooseConfig'], 'SL_TEST');

    const tokenCall = calls.find((c) => c.url.pathname.includes('/token/'))!;
    assert.equal(tokenCall.url.pathname, '/IDORequestService/ido/token/SL_TEST');
    assert.equal(tokenCall.headers.password, 'not-a-real-password');
    assert.ok(!tokenCall.url.href.includes('not-a-real-password'), 'password must not be in the URL');
  });

  it('rejects a record cap above the maximum before calling SyteLine', async () => {
    const { client, apiCalls } = await setup(() => json({ Items: [] }));
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLItems', properties: ['Item'], recordCap: 100000 }
    });
    assert.equal(result.isError, true);
    assert.equal(apiCalls().length, 0);
  });

  it('reports HTTP errors as isError results', async () => {
    const { client } = await setup(() => json({ Message: 'IDO SLNope not found' }, 404));
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLNope', properties: ['*'] }
    });
    assert.equal(result.isError, true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.match(text, /HTTP 404/);
    assert.match(text, /SLNope not found/);
  });

  it('reports Success:false responses as errors', async () => {
    const { client } = await setup(() => json({ Success: false, Message: 'Invalid filter' }));
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLItems', properties: ['Item'], filter: 'bad' }
    });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /Invalid filter/);
  });

  it('refreshes the token once on 401', async () => {
    let first = true;
    const { client, calls } = await setup(() => {
      if (first) {
        first = false;
        return json({ Message: 'expired' }, 401);
      }
      return json({ Items: [] });
    });
    const result = await client.callTool({
      name: 'syteline_load_collection',
      arguments: { ido: 'SLItems', properties: ['Item'] }
    });
    assert.equal(result.isError, undefined);
    assert.equal(calls.filter((c) => c.url.pathname.includes('/token/')).length, 2);
  });
});

describe('syteline_update_collection', () => {
  it('builds the documented Changes body', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true, RefreshItems: [] }));
    const result = await client.callTool({
      name: 'syteline_update_collection',
      arguments: {
        ido: 'SLItems',
        changes: [
          { action: 'update', itemId: 'ID1', properties: { Description: 'New', UnitCost: 12.5, Comment: null } },
          { action: 'delete', itemId: 'ID2' }
        ]
      }
    });
    assert.equal(result.isError, undefined);
    const [call] = apiCalls();
    assert.equal(call.method, 'POST');
    assert.equal(call.url.pathname, '/IDORequestService/ido/update/SLItems');
    assert.deepEqual(call.body, {
      IDOName: 'SLItems',
      RefreshAfterSave: true,
      Changes: [
        {
          Action: 2,
          ItemId: 'ID1',
          UpdateLocking: 0,
          Properties: [
            { Name: 'Description', Value: 'New', IsNull: false, Modified: true },
            { Name: 'UnitCost', Value: '12.5', IsNull: false, Modified: true },
            { Name: 'Comment', Value: null, IsNull: true, Modified: true }
          ]
        },
        { Action: 4, ItemId: 'ID2', UpdateLocking: 0, Properties: [] }
      ]
    });
  });

  it('requires itemId for updates', async () => {
    const { client, apiCalls } = await setup(() => json({}));
    const result = await client.callTool({
      name: 'syteline_update_collection',
      arguments: { ido: 'SLItems', changes: [{ action: 'update', properties: { Description: 'x' } }] }
    });
    assert.equal(result.isError, true);
    assert.equal(apiCalls().length, 0);
  });
});

describe('other tools', () => {
  it('invokes a method with ordered string parameters', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true, ReturnValue: '0', Parameters: ['A', 'out'] }));
    const result = await client.callTool({
      name: 'syteline_invoke_method',
      arguments: { ido: 'SLItems', method: 'ItemGetInfoSp', parameters: ['A', ''] }
    });
    assert.deepEqual(result.structuredContent, { returnValue: '0', parameters: ['A', 'out'] });
    const [call] = apiCalls();
    assert.equal(call.url.pathname, '/IDORequestService/ido/invoke/SLItems');
    assert.equal(call.url.searchParams.get('method'), 'ItemGetInfoSp');
    assert.deepEqual(call.body, ['A', '']);
  });

  it('fires an AES event by name', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true, Parameters: [{ Name: 'Result', Value: 'ok' }] }));
    const result = await client.callTool({
      name: 'syteline_fire_event',
      arguments: { eventName: 'MyEvent', parameters: [{ name: 'Result', output: true }] }
    });
    assert.deepEqual(result.structuredContent, { eventName: 'MyEvent', parameters: [{ name: 'Result', value: 'ok' }] });
    const [call] = apiCalls();
    assert.equal(call.url.pathname, '/IDORequestService/ido/aes/MyEvent');
    assert.deepEqual(call.body, [{ Name: 'Result', Value: '', Return: true }]);
  });

  it('returns downloads as embedded resources', async () => {
    const { client } = await setup(
      () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/pdf' } })
    );
    const result = await client.callTool({
      name: 'syteline_download_file',
      arguments: { ido: 'SLItems', property: 'Picture', rowPointer: 'RP1' }
    });
    assert.equal(result.isError, undefined);
    const resource = (result.content as Array<{ type: string; resource?: { blob: string; mimeType: string } }>).find(
      (c) => c.type === 'resource'
    );
    assert.equal(resource?.resource?.blob, 'AQID');
    assert.equal(resource?.resource?.mimeType, 'application/pdf');
  });

  it('reports a non-zero method return value as an error with its messages', async () => {
    const { client } = await setup(() => json({ Success: true, ReturnValue: '16', Parameters: ['ZZ-NOPE', '', 'ZZ-NOPE is invalid.', ''] }));
    const result = await client.callTool({
      name: 'syteline_invoke_method',
      arguments: { ido: 'SLItems', method: 'ValidateProductCodeSp', parameters: ['ZZ-NOPE', '', '', ''] }
    });
    assert.equal(result.isError, true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.match(text, /returned 16/);
    assert.match(text, /ZZ-NOPE is invalid\./);
  });

  it('lists documents without their contents', async () => {
    const { client } = await setup(() =>
      json({ Success: true, Documents: [{ DocumentName: 'spec', DocumentExtension: 'pdf', DocumentObject: 'AAAA\r\nAAAA' }] })
    );
    const result = await client.callTool({ name: 'syteline_list_documents', arguments: { ido: 'SLItems', rowPointer: 'RP1' } });
    assert.deepEqual(result.structuredContent, {
      count: 1,
      documents: [{ DocumentName: 'spec', DocumentExtension: 'pdf', DocumentSizeBytes: 6 }]
    });
  });

  it('explains a missing document instead of the raw .NET error', async () => {
    const { client } = await setup(() =>
      json({ Success: false, Message: 'Index was out of range. Must be non-negative and less than the size of the collection.' })
    );
    const result = await client.callTool({
      name: 'syteline_download_document',
      arguments: { ido: 'SLItems', rowPointer: 'RP1', name: 'nope' }
    });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /No document named "nope" is attached/);
  });

  it('refuses an empty file property and sniffs image types', async () => {
    const empty = await setup(() => new Response(new Uint8Array([]), { headers: { 'content-type': 'application/octet-stream' } }));
    const none = await empty.client.callTool({
      name: 'syteline_download_file',
      arguments: { ido: 'SLItems', property: 'Picture', rowPointer: 'RP1' }
    });
    assert.equal(none.isError, true);
    assert.match((none.content as Array<{ text: string }>)[0].text, /is empty/);

    const png = await setup(
      () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), { headers: { 'content-type': 'application/octet-stream' } })
    );
    const result = await png.client.callTool({
      name: 'syteline_download_file',
      arguments: { ido: 'SLItems', property: 'Picture', rowPointer: 'RP1' }
    });
    assert.equal((result.structuredContent as { contentType: string }).contentType, 'image/png');
  });
});

describe('config', () => {
  it('requires a base URL and credentials', () => {
    assert.throws(() => loadConfig({}), /SYTELINE_BASE_URL/);
    assert.throws(() => loadConfig({ SYTELINE_BASE_URL: BASE }), /SYTELINE_USERNAME/);
    assert.doesNotThrow(() => loadConfig({ SYTELINE_BASE_URL: BASE, SYTELINE_TOKEN: 'b/x' }));
  });

  it('accepts the legacy BASE_URL variable', () => {
    assert.equal(loadConfig({ BASE_URL: `${BASE}/`, SYTELINE_TOKEN: 'b/x' }).baseUrl, BASE);
  });
});
