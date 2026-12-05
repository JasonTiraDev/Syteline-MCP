import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { setTimeout as delay } from 'node:timers/promises';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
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
      SYTELINE_PASSWORD: 'not-a-real-password',
      SYTELINE_PROFILE: 'full'
    }),
    ...overrides
  };
}

async function setup(
  responder: Responder,
  overrides: Partial<SytelineConfig> = {},
  answerElicitation?: (message: string) => { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string | number | boolean | string[]> },
  protocol?: string
) {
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
    const call = { url, method: init.method ?? 'GET', headers, body, signal: init.signal ?? undefined };
    calls.push(call);
    if (url.pathname.endsWith('/token/SL_TEST')) return json({ Success: true, Token: 'b/TOKEN123' });
    return responder(call);
  };
  const config = makeConfig(overrides);
  const server = createServer(config, { client: new SytelineClient(config, fetchMock) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (protocol) {
    // serveStdio picks the protocol era per connection, as in production.
    const sytelineClient = new SytelineClient(config, fetchMock);
    serveStdio(() => createServer(config, { client: sytelineClient }), { transport: serverTransport });
  } else {
    await server.connect(serverTransport);
  }
  const client = new Client(
    { name: 'test', version: '1.0.0' },
    {
      ...(answerElicitation ? { capabilities: { elicitation: { form: {} } } } : {}),
      ...(protocol ? { versionNegotiation: { mode: { pin: protocol } } } : {})
    }
  );
  if (answerElicitation) {
    client.setRequestHandler('elicitation/create', async (request) => answerElicitation(String(request.params.message)));
  }
  await client.connect(clientTransport);
  return { client, calls, apiCalls: () => calls.filter((c) => !c.url.pathname.includes('/token/')) };
}

describe('tool listing', () => {
  it('advertises real input schemas, titles and annotations', async () => {
    const { client } = await setup(() => json({}));
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    assert.deepEqual(Object.keys(byName).sort(), [
      'syteline_background_task_status',
      'syteline_credit_check',
      'syteline_customer_credit',
      'syteline_download_document',
      'syteline_download_file',
      'syteline_finance_summary',
      'syteline_fire_event',
      'syteline_get_ido_info',
      'syteline_invoke_method',
      'syteline_job_status',
      'syteline_late_orders',
      'syteline_late_purchase_orders',
      'syteline_list_configurations',
      'syteline_list_documents',
      'syteline_load_collection',
      'syteline_order_status',
      'syteline_planning_exceptions',
      'syteline_price_lookup',
      'syteline_shipment_tracking',
      'syteline_stock_check',
      'syteline_submit_background_task',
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

describe('2026 SDK features', () => {
  it('describes itself with a title, description, website and icon', async () => {
    const { client } = await setup(() => json({}));
    const info = client.getServerVersion();
    assert.equal(info?.title, 'SyteLine ERP');
    assert.ok(info?.description);
    assert.match(String(info?.websiteUrl), /^https:\/\//);
    assert.match(String(info?.icons?.[0]?.src), /^data:image\/svg\+xml;base64,/);
  });

  it('serves IDO descriptions as resources, with name completion', async () => {
    const { client, apiCalls } = await setup((call) => {
      if (call.url.pathname.endsWith('/info/SLItems')) {
        return json({ Keys: ['Item'], Properties: [{ Name: 'Item', DataType: 'String', Length: 30, Required: true }] });
      }
      if (call.url.pathname.endsWith('/load/IdoCollections')) {
        return json({
          Success: true,
          Items: [{ CollectionName: 'SLItemwhses' }, { CollectionName: 'SLItems_IDS' }, { CollectionName: 'SLItems' }]
        });
      }
      return json({ Success: true, Configurations: ['SL_TEST', 'SL_OTHER'] });
    });
    const { resourceTemplates } = await client.listResourceTemplates();
    assert.ok(resourceTemplates.some((t) => t.uriTemplate === 'syteline://ido/{ido}'));
    const { resources } = await client.listResources();
    assert.ok(resources.some((r) => r.uri === 'syteline://ido/SLItems'));
    assert.ok(resources.some((r) => r.uri === 'syteline://configurations'));

    const read = await client.readResource({ uri: 'syteline://ido/SLItems' });
    const body = JSON.parse(String((read.contents[0] as { text: string }).text));
    assert.deepEqual(body.keys, ['Item']);
    assert.equal(body.properties[0].dataType, 'String');

    const completion = await client.complete({
      ref: { type: 'ref/resource', uri: 'syteline://ido/{ido}' },
      argument: { name: 'ido', value: "SLIt'em" }
    });
    assert.deepEqual(completion.completion.values, ['SLItems', 'SLItemwhses']);
    const lookup = apiCalls().find((c) => c.url.pathname.endsWith('/load/IdoCollections'));
    assert.equal(lookup?.url.searchParams.get('filter'), "CollectionName LIKE 'SLItem%'", 'typed quotes are stripped');

    const configs = await client.readResource({ uri: 'syteline://configurations' });
    assert.match(String((configs.contents[0] as { text: string }).text), /SL_OTHER/);
  });

  it('offers prompts whose arguments complete from SyteLine', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true, Items: [{ CustNum: 'C000100' }, { CustNum: 'C000101' }] }));
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['customer_order_review', 'item_snapshot']);

    const completion = await client.complete({
      ref: { type: 'ref/prompt', name: 'customer_order_review' },
      argument: { name: 'customer', value: 'C0001' }
    });
    assert.deepEqual(completion.completion.values, ['C000100', 'C000101']);
    const lookup = apiCalls().find((c) => c.url.pathname.endsWith('/load/SLCustomers'));
    assert.equal(lookup?.url.searchParams.get('filter'), "(CustNum LIKE 'C0001%' OR CustNum LIKE '% C0001%') OR Name LIKE '%C0001%'");

    const prompt = await client.getPrompt({ name: 'customer_order_review', arguments: { customer: 'C000100' } });
    assert.match(String((prompt.messages[0].content as { text: string }).text), /CustNum = 'C000100'/);
  });

  it('asks the user before writing when SYTELINE_CONFIRM_WRITES is on', async () => {
    const asked: string[] = [];
    const { client, apiCalls } = await setup(
      () => json({ Success: true, RefreshItems: [] }),
      { confirmWrites: true },
      (message) => {
        asked.push(message);
        return { action: 'accept', content: { confirm: true } };
      }
    );
    const result = await client.callTool({
      name: 'syteline_update_collection',
      arguments: { ido: 'SLItems', changes: [{ action: 'delete', itemId: 'X' }] }
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(asked, ['Allow SyteLine to delete 1 row in SLItems?\n1. delete']);
    assert.equal(apiCalls().length, 1);
  });

  it('asks through input_required on the 2026-07-28 protocol', async () => {
    const asked: string[] = [];
    const { client, apiCalls } = await setup(
      () => json({ Success: true, ReturnValue: '0', Parameters: [] }),
      { confirmWrites: true },
      (message) => {
        asked.push(message);
        return { action: 'accept', content: { confirm: true } };
      },
      '2026-07-28'
    );
    const result = await client.callTool({
      name: 'syteline_invoke_method',
      arguments: { ido: 'SLItems', method: 'ValidateProductCodeSp', parameters: ['SA'] }
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(asked, ['Allow SyteLine to run the method SLItems.ValidateProductCodeSp("SA")?']);
    assert.equal(apiCalls().length, 1);
  });

  it('returns the same tool error when a 2025 client cannot be asked', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true }), { confirmWrites: true });
    const result = await client.callTool({ name: 'syteline_fire_event', arguments: { eventName: 'MyEvent' } });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /cannot show that question/);
    assert.equal(apiCalls().length, 0);
  });

  it('returns a tool error when a 2026 client cannot be asked', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true }), { confirmWrites: true }, undefined, '2026-07-28');
    const result = await client.callTool({ name: 'syteline_fire_event', arguments: { eventName: 'MyEvent' } });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /cannot show that question/);
    assert.equal(apiCalls().length, 0);
  });

  it('writes nothing when the user declines', async () => {
    const { client, apiCalls } = await setup(() => json({ Success: true }), { confirmWrites: true }, () => ({ action: 'decline' }));
    const result = await client.callTool({
      name: 'syteline_fire_event',
      arguments: { eventName: 'MyEvent' }
    });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /did not approve/);
    assert.equal(apiCalls().length, 0);
  });

  it('aborts the SyteLine request when the client cancels the call', async () => {
    let aborted = false;
    const { client } = await setup(
      (call) =>
        new Promise<Response>((_, reject) => {
          const signal = (call as Call & { signal?: AbortSignal }).signal;
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason);
          });
        })
    );
    const controller = new AbortController();
    const pending = client
      .callTool({ name: 'syteline_get_ido_info', arguments: { ido: 'SLItems' } }, { signal: controller.signal })
      .catch(() => undefined);
    await delay(50);
    controller.abort();
    await pending;
    await delay(50);
    assert.equal(aborted, true);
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
