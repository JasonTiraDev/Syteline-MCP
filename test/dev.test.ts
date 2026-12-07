import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { SytelineClient } from '../src/syteline/client.js';
import { createDevServer, configRefusal, isSandbox, loadDevConfig, loadDevSettings, type DevSettings } from '../src/dev/server.js';
import { diffSdks, loadSdkIndex, parseExtensionClass, traceCallChain } from '../src/dev/sdk.js';
import { SdkSource } from '../src/dev/tools/sdk-tools.js';
import { formsIn } from '../src/dev/live.js';
import { Workdir } from '../src/dev/workdir.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'dev-user', SYTELINE_PASSWORD: 'not-a-real-password' };

interface Call {
  url: URL;
  method: string;
  body?: unknown;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
/** A LoadCollection answer in the name/value pair shape Mongoose returns. */
const items = (rows: Array<Record<string, unknown>>) => json({ Success: true, Items: rows.map((r) => Object.entries(r).map(([Name, Value]) => ({ Name, Value }))), MoreRowsExist: false });

const CS_CLASS = `
using Mongoose.IDO;
namespace CSI.MG.Test
{
    [IDOExtensionClass("SLWidgets")]
    public class SLWidgets : CSIExtensionClassBase
    {
        [IDOMethod(MethodFlags.None, "Infobar")]
        public int WidgetCalcSp(string Item,
            DateTime? StartDate,
            ref decimal? Total,
            ref string Infobar,
            string Plant = null)
        {
            var svc = this.GetService<CSI.Test.IWidgetCalc>();
            var result = svc.WidgetCalcSp(Item, StartDate, Total, Infobar, Plant);
            Infobar = result.Infobar;
            return result.ReturnCode.Value;
        }

        [IDOMethod(MethodFlags.CustomLoad, "Infobar")]
        public DataTable WidgetListSp(string Filter, ref string Infobar)
        {
            return this.GetService<IWidgetList>().WidgetListSp(Filter, Infobar);
        }
    }
}`;

const VB_CLASS = `
<IDOExtensionClass("SLGadgets")>
Public Class SLGadgets
    Inherits CSIExtensionClassBase

    <IDOMethod(MethodFlags.None, "Infobar")>
    Public Function GadgetPostSp(ByVal PType As String, _
                                 ByVal PPostDate As Nullable(Of DateTime), _
                                 ByRef Infobar As String,
                                 <[Optional]> ByVal Plant As String = Nothing) As Integer Implements ISLGadgets.GadgetPostSp
        Dim svc As IGadgetPost = Me.GetService(Of CSI.Test.IGadgetPost)()
        Return svc.GadgetPostSp(PType, PPostDate, Infobar, Plant).Severity
    End Function

    <IDOMethod(MethodFlags.None, "Infobar")>
    Public Sub GadgetResetSp(ByRef Infobar As String)
        Dim cmd As IDbCommand
        cmd.CommandText = "GadgetResetSp"
    End Sub
End Class`;

describe('SDK parsing', () => {
  it('reads C# IDO methods with real types, ref parameters and defaults', () => {
    const methods = parseExtensionClass(CS_CLASS, 'CSI/MG/Test/SLWidgets.cs');
    assert.equal(methods.length, 2);
    const calc = methods[0]!;
    assert.equal(calc.ido, 'SLWidgets');
    assert.equal(calc.method, 'WidgetCalcSp');
    assert.equal(calc.returnType, 'int');
    assert.equal(calc.messageParameter, 'Infobar');
    assert.deepEqual(
      calc.parameters.map((p) => [p.name, p.type, p.output, p.optional]),
      [
        ['Item', 'string', false, false],
        ['StartDate', 'DateTime?', false, false],
        ['Total', 'decimal?', true, false],
        ['Infobar', 'string', true, false],
        ['Plant', 'string', false, true]
      ]
    );
    assert.deepEqual(calc.services, ['IWidgetCalc']);
    assert.match(methods[1]!.flags, /CustomLoad/);
    assert.equal(methods[1]!.returnType, 'DataTable');
  });

  it('reads VB methods, line continuations, Implements clauses and direct stored procedure calls', () => {
    const methods = parseExtensionClass(VB_CLASS, 'CSI/Test/SLGadgets.vb');
    assert.equal(methods.length, 2);
    const post = methods[0]!;
    assert.equal(post.returnType, 'Integer');
    assert.deepEqual(
      post.parameters.map((p) => [p.name, p.type, p.output, p.optional]),
      [
        ['PType', 'String', false, false],
        ['PPostDate', 'Nullable(Of DateTime)', false, false],
        ['Infobar', 'String', true, false],
        ['Plant', 'String', false, true]
      ]
    );
    assert.deepEqual(post.services, ['IGadgetPost']);
    assert.equal(methods[1]!.returnType, 'Void');
    assert.deepEqual(methods[1]!.directCalls, ['sql:GadgetResetSp']);
  });
});

/** A tiny SDK tree: one MG class, its interface, a registrar and a bounce implementation. */
function fakeSdk(release: string, extraParam = false): string {
  const root = mkdtempSync(path.join(os.tmpdir(), `sdk-${release}_SL10SolutionSDK-`));
  const ext = path.join(root, 'ObjectStudio/SyteLineDev/ExtensionClasses/CSI/CSI');
  mkdirSync(path.join(ext, 'MG/Test'), { recursive: true });
  mkdirSync(path.join(ext, 'App/Test/Internal'), { recursive: true });
  writeFileSync(path.join(ext, 'MG/Test/SLWidgets.cs'), extraParam ? CS_CLASS.replace('string Plant = null)', 'string Plant = null, string Whse = null)') : CS_CLASS);
  writeFileSync(path.join(ext, 'App/Test/IWidgetCalc.cs'), 'public interface IWidgetCalc {\n  (int? ReturnCode, string Infobar) WidgetCalcSp(string item);\n}');
  writeFileSync(path.join(ext, 'App/Test/TestModuleRegistrar.cs'), 'class R { void Go(IServiceCollection s) {\n s.AddScoped<IWidgetCalc, WidgetCalc>();\n} }');
  writeFileSync(
    path.join(ext, 'App/Test/Internal/WidgetCalc.cs'),
    'internal class WidgetCalc : IWidgetCalc {\n public WidgetCalc(IApplicationDB appDB) {}\n public (int?, string) WidgetCalcSp(string item) {\n  cmd.CommandType = CommandType.StoredProcedure;\n  cmd.CommandText = "WidgetCalcSp";\n }\n}'
  );
  return root;
}

describe('SDK index', () => {
  it('indexes an SDK folder, traces a method to its stored procedure, and diffs two releases', async () => {
    const cache = mkdtempSync(path.join(os.tmpdir(), 'sdk-cache-'));
    const older = await loadSdkIndex(fakeSdk('2026.06.00.3'), { cacheDir: cache });
    const newer = await loadSdkIndex(fakeSdk('2026.10.01.12', true), { cacheDir: cache });
    assert.equal(newer.release, '2026.10.01.12');
    const calc = newer.find('slwidgets', 'widgetcalcsp')!;
    assert.ok(calc);
    const chain = await traceCallChain(newer, calc);
    assert.deepEqual(chain.map((h) => [h.kind, h.name]), [
      ['interface', 'IWidgetCalc'],
      ['implementation', 'WidgetCalc'],
      ['stored-procedure', 'WidgetCalcSp']
    ]);
    assert.match(chain[1]!.detail!, /bounce: runs stored procedure WidgetCalcSp/);
    const diff = diffSdks(older, newer);
    assert.equal(diff.changed.length, 1);
    assert.equal(diff.changed[0]!.method, 'WidgetCalcSp');
    assert.equal(diff.added.length, 0);
    // A second load comes from the cache.
    const again = await loadSdkIndex(newer.root, { cacheDir: cache });
    assert.equal(again.data.builtAt, newer.data.builtAt);
  });
});

describe('FormSync XML', () => {
  it('lists forms with name, scope, caption and component count', () => {
    const xml = '<Forms><Form Name="ZZ_MCP_Test" Scope="1"><Caption>Test &amp; more</Caption><Components><Component Name="a"/><Component Name="b"></Component></Components></Form></Forms>';
    assert.deepEqual(formsIn(xml), [{ name: 'ZZ_MCP_Test', scope: '1', caption: 'Test & more', components: 2 }]);
  });
});

describe('dev settings', () => {
  it('marks sandboxes, refuses unlisted configurations, and ignores the business allow lists', () => {
    const settings = loadDevSettings({ SYTELINE_DEV_SANDBOX: 'JTDEMO_*', SYTELINE_DEV_CONFIGS: 'JTDEMO_DALS,SL_PROD' });
    assert.equal(isSandbox(settings, 'JTDEMO_DALS'), true);
    assert.equal(isSandbox(settings, 'SL_PROD'), false);
    assert.equal(configRefusal(settings, 'SL_PROD'), undefined);
    assert.match(configRefusal(settings, 'OTHER')!, /not in SYTELINE_DEV_CONFIGS/);
    const config = loadDevConfig({ ...ENV, SYTELINE_PROFILE: 'customer-service', SYTELINE_ALLOW_IDOS: 'SLCos', SYTELINE_READ_ONLY: 'true' });
    assert.equal(config.readOnly, false);
    assert.equal(config.policy.allowIdos.test('IdoCollections'), true);
    // The always-on security list still applies.
    assert.equal(config.policy.denyIdos.test('SLUserNames'), true);
  });

  it('keeps work-folder paths inside the folder', () => {
    const dir = new Workdir(mkdtempSync(path.join(os.tmpdir(), 'work-')));
    assert.throws(() => dir.resolve('../outside.xml'), /outside the dev work folder/);
    assert.ok(dir.resolve('forms/a.xml').startsWith(dir.root));
  });
});

async function setup(responder: (call: Call) => Response | Promise<Response>, options: { sandbox?: boolean; sdkPath?: string } = {}) {
  const calls: Call[] = [];
  const fetchMock: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // raw
      }
    }
    const call = { url, method: init.method ?? 'GET', body };
    calls.push(call);
    if (url.pathname.endsWith('/token/SL_TEST')) return json({ Success: true, Token: 'b/TOKEN' });
    return responder(call);
  };
  const config = loadDevConfig(ENV);
  const settings: DevSettings = {
    sandboxConfigs: options.sandbox ? ['SL_TEST'] : [],
    workdir: mkdtempSync(path.join(os.tmpdir(), 'devwork-')),
    sdkPath: options.sdkPath
  };
  const server = createDevServer(config, settings, {
    client: new SytelineClient(config, fetchMock),
    sdk: new SdkSource(options.sdkPath, mkdtempSync(path.join(os.tmpdir(), 'sdkc-')))
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
    return { result, text, data: result.structuredContent as Record<string, unknown> | undefined };
  };
  return { client, calls, call, settings, api: () => calls.filter((c) => !c.url.pathname.includes('/token/')) };
}

describe('dev server tools', () => {
  it('lists only reading tools outside a sandbox, and the loops inside one', async () => {
    const read = await setup(() => json({}));
    const readNames = (await read.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(readNames, [
      'sldev_assembly_source',
      'sldev_bundles',
      'sldev_export_form',
      'sldev_export_idos',
      'sldev_export_mod',
      'sldev_find_idos',
      'sldev_ido_metadata',
      'sldev_method_signature',
      'sldev_plan_move',
      'sldev_sdk_diff',
      'sldev_sdk_method',
      'sldev_sdk_trace',
      'sldev_task_history'
    ]);
    const sandbox = await setup(() => json({}), { sandbox: true });
    const all = (await sandbox.client.listTools()).tools.map((t) => t.name);
    for (const name of ['sldev_import_form', 'sldev_delete_form', 'sldev_import_mod', 'sldev_import_idos', 'sldev_build_assembly', 'sldev_refresh_metadata', 'sldev_run_report']) assert.ok(all.includes(name), name);
  });

  it('exports a form through FormSync and joins the output segments', async () => {
    const xml = '<?xml version="1.0"?><Export><Forms><Form Name="UnitofMeasureCodes" Scope="0"><Caption>U/M</Caption><Component Name="x"/></Form></Forms></Export>';
    const half = Math.floor(xml.length / 2);
    const { call, api, settings } = await setup((c) => {
      if (c.url.pathname.endsWith('/update/FormsAndObjects')) return json({ Success: true, RefreshItems: [{ Properties: [{ Name: 'DerFieldID', Value: '2' }] }] });
      const clm = c.url.searchParams.get('clm');
      if (clm === 'GetErrorMessages') return items([{ DerMessage: 'Action completed', DerMessageIcon: '64' }]);
      if (clm === 'GetUtilitiesOutput') {
        const segment = c.url.searchParams.get('clmParam')!.split(',')[1];
        return items([{ DerOutputText: `"${segment === '0' ? xml.slice(0, half) : xml.slice(half)}"` }]);
      }
      return json({ Success: true, Items: [] });
    });
    const { data, result } = await call('sldev_export_form', { form: 'UnitofMeasureCodes' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(data!.xml, xml);
    assert.equal(data!.components, 1);
    assert.ok(String(data!.savedTo).startsWith(settings.workdir));
    const update = api().find((c) => c.url.pathname.endsWith('/update/FormsAndObjects'))!;
    const props = (update.body as { Changes: Array<{ Properties: Array<{ Name: string; Value: string }> }> }).Changes.map((ch) => Object.fromEntries(ch.Properties.map((p) => [p.Name, p.Value])));
    assert.equal(props[0]!.DerProcessInformation, '4103');
    assert.equal(props[1]!.DerObjectName, 'UnitofMeasureCodes');
    assert.equal(props[1]!.DerScopeType, '0');
  });

  it('fails an export that does not contain the requested form', async () => {
    const { call } = await setup((c) => {
      if (c.url.pathname.endsWith('/update/FormsAndObjects')) return json({ Success: true, RefreshItems: [{ Properties: [{ Name: 'DerFieldID', Value: '1' }] }] });
      if (c.url.searchParams.get('clm') === 'GetUtilitiesOutput') return items([{ DerOutputText: '"<Export><Forms></Forms></Export>"' }]);
      return items([]);
    });
    const { result, text } = await call('sldev_export_form', { form: 'NoSuchForm' });
    assert.equal(result.isError, true);
    assert.match(text, /did not contain exactly the form NoSuchForm/);
  });

  it('refuses to import over an existing form, or a form that is not site scope', async () => {
    const { call, api } = await setup((c) => {
      if (c.url.searchParams.get('clm') === 'TreeLoadObjects') return items([{ DerObjectName: 'ZZ_MCP_Test', DerScopeType: '1' }]);
      return json({ Success: true });
    }, { sandbox: true });
    const site = '<Forms><Form Name="ZZ_MCP_Test" Scope="1"><Caption>T</Caption></Form></Forms>';
    const exists = await call('sldev_import_form', { xml: site });
    assert.equal(exists.result.isError, true);
    assert.match(exists.text, /already exists/);
    const vendor = await call('sldev_import_form', { xml: site.replace('Scope="1"', 'Scope="0"') });
    assert.match(vendor.text, /Only site-scope forms/);
    assert.equal(api().filter((c) => c.method === 'POST').length, 0);
  });

  it('deletes a site form through FormSync 4097 after backing it up, and checks it is gone', async () => {
    const xml = '<Export><Forms><Form Name="ZZ_MCP_Test" Scope="1"><Caption>T</Caption></Form></Forms></Export>';
    let deleted = false;
    const { call, api } = await setup((c) => {
      const clm = c.url.searchParams.get('clm');
      if (c.url.pathname.endsWith('/update/FormsAndObjects')) {
        const first = (c.body as { Changes: Array<{ Properties: Array<{ Name: string; Value: string }> }> }).Changes[0]!.Properties.find((p) => p.Name === 'DerProcessInformation')?.Value;
        if (first === '4097') deleted = true;
        return json({ Success: true, RefreshItems: [{ Properties: [{ Name: 'DerFieldID', Value: '1' }] }] });
      }
      if (clm === 'TreeLoadObjects') return items(deleted ? [] : [{ DerObjectName: 'ZZ_MCP_Test', DerScopeType: '1' }]);
      if (clm === 'GetErrorMessages') return items([]);
      if (clm === 'GetUtilitiesOutput') return items([{ DerOutputText: `"${xml}"` }]);
      if (c.url.pathname.includes('/invoke/')) return json({ Success: true, ReturnValue: '0', Parameters: [''] });
      return json({ Success: true, Items: [] });
    }, { sandbox: true });
    const { data, result } = await call('sldev_delete_form', { form: 'ZZ_MCP_Test' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(data!.deleted, true);
    assert.ok(String(data!.backup).includes('ZZ_MCP_Test'));
    const codes = api().filter((c) => c.url.pathname.endsWith('/update/FormsAndObjects')).map((c) => (c.body as { Changes: Array<{ Properties: Array<{ Name: string; Value: string }> }> }).Changes[0]!.Properties.find((p) => p.Name === 'DerProcessInformation')?.Value);
    assert.deepEqual(codes, ['4103', '4097']);
  });

  it('shows a method\'s live parameters with an invoke body and its drift from the SDK', async () => {
    const sdkPath = fakeSdk('2026.10.01.12');
    const { call } = await setup((c) => {
      const ido = c.url.pathname.split('/').pop();
      if (ido === 'IdoMethods') return items([{ CollectionName: 'SLWidgets', MethodName: 'WidgetCalcSp', MethodType: '2', StoredProcName: '', TxnFlag: '0' }]);
      if (ido === 'IdoMethodParameters') {
        return items([
          { MethodName: 'WidgetCalcSp', ParameterName: 'Infobar', Sequence: '3', InputFlag: '1', OutputFlag: '1', MessageFlag: '1' },
          { MethodName: 'WidgetCalcSp', ParameterName: 'Item', Sequence: '1', InputFlag: '1', OutputFlag: '0', MessageFlag: '0' },
          { MethodName: 'WidgetCalcSp', ParameterName: 'StartDate', Sequence: '2', InputFlag: '1', OutputFlag: '0', MessageFlag: '0' }
        ]);
      }
      return items([]);
    }, { sdkPath });
    const { data, result } = await call('sldev_method_signature', { ido: 'SLWidgets', method: 'WidgetCalcSp' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.deepEqual((data!.parameters as Array<{ name: string }>).map((p) => p.name), ['Item', 'StartDate', 'Infobar']);
    assert.deepEqual(data!.invokeBody, ['<Item>', '<StartDate>', '']);
    const drift = (data!.drift as string[]).join(' ');
    assert.match(drift, /registers 3 parameters; SDK 2026\.10\.01\.12 declares 5/);
    assert.match(drift, /Parameter 3 is Infobar in the tenant but Total in the SDK/);
  });

  it('rebuilds an assembly: build, check in, refresh, then reads both copies back', async () => {
    const source = 'class A {}';
    let checkedIn = false;
    const { call, api } = await setup((c) => {
      const tail = c.url.pathname.split('/').slice(-2).join('/');
      if (tail === 'load/IdoCustomAssemblies') {
        return items(checkedIn ? [{ AssemblyName: 'ZZ_MCP_Asm', DevelopmentFlag: '0' }] : [{ AssemblyName: 'ZZ_MCP_Asm', DevelopmentFlag: '0' }, { AssemblyName: 'ZZ_MCP_Asm', DevelopmentFlag: '1', LockBy: 'dev-user' }]);
      }
      if (tail === 'load/IdoCustomAssemblySources') return items([{ AssemblyName: 'ZZ_MCP_Asm', FileName: 'a.cs', DevelopmentFlag: '0', SourceCode: source }]);
      if (tail === 'invoke/IdoCustomAssemblies') {
        if (c.url.searchParams.get('method') === 'IdoCustomAssemblyCheckInSp') checkedIn = true;
        return json({ Success: true, ReturnValue: '0', Parameters: ['ZZ_MCP_Asm', ''] });
      }
      if (tail === 'invoke/IdoProjects') return json({ Success: true, ReturnValue: '0', Parameters: [] });
      return json({ Success: true });
    }, { sandbox: true });
    const { data, result } = await call('sldev_build_assembly', { assembly: 'ZZ_MCP_Asm' });
    assert.ok(!result.isError, JSON.stringify(result));
    const methods = api().filter((c) => c.url.pathname.includes('/invoke/')).map((c) => c.url.searchParams.get('method'));
    assert.deepEqual(methods, ['BuildFromSource', 'IdoCustomAssemblyCheckInSp', 'DiscardMetadataCache']);
    assert.deepEqual(data!.drift, []);
  });

  it('changes a source file: checks out the assembly and the file, saves, builds, checks both in', async () => {
    const oldCode = 'class A {}';
    const newCode = 'class A { int x; }';
    let asmOut = false;
    let fileOut = false;
    let saved = oldCode;
    let checkedIn = false;
    const { call, api } = await setup((c) => {
      const tail = c.url.pathname.split('/').slice(-2).join('/');
      const method = c.url.searchParams.get('method');
      if (tail === 'load/IdoCustomAssemblies') {
        const rows = [{ AssemblyName: 'ZZ_MCP_Asm', DevelopmentFlag: '0' }];
        if (asmOut && !checkedIn) rows.push({ AssemblyName: 'ZZ_MCP_Asm', DevelopmentFlag: '1', LockBy: 'sa' } as never);
        return items(rows);
      }
      if (tail === 'load/IdoCustomAssemblySources') {
        const prod = { AssemblyName: 'ZZ_MCP_Asm', FileName: 'a.cs', DevelopmentFlag: '0', SourceCode: checkedIn ? saved : oldCode, _ItemId: 'p1' };
        const dev = { AssemblyName: 'ZZ_MCP_Asm', FileName: 'a.cs', DevelopmentFlag: '1', SourceCode: saved, _ItemId: 'd1' };
        const all = fileOut && !checkedIn ? [prod, dev] : [prod];
        return items((c.url.searchParams.get('filter') ?? '').includes('DevelopmentFlag = 1') ? all.filter((r) => r.DevelopmentFlag === '1') : all);
      }
      if (tail === 'update/IdoCustomAssemblySources') {
        saved = newCode;
        return json({ Success: true });
      }
      if (tail.startsWith('invoke/')) {
        if (method === 'IdoCustomAssemblyCheckOutSp') asmOut = true;
        if (method === 'IdoCustomAssemblySourceCheckOutSp') fileOut = true;
        if (method === 'IdoCustomAssemblyCheckInSp') checkedIn = true;
        return json({ Success: true, ReturnValue: '0', Parameters: [] });
      }
      return json({ Success: true });
    }, { sandbox: true });
    const { data, result } = await call('sldev_build_assembly', { assembly: 'ZZ_MCP_Asm', source: newCode });
    assert.ok(!result.isError, JSON.stringify(result));
    const methods = api().filter((c) => c.url.pathname.includes('/invoke/')).map((c) => c.url.searchParams.get('method'));
    assert.deepEqual(methods, ['IdoCustomAssemblyCheckOutSp', 'IdoCustomAssemblySourceCheckOutSp', 'BuildFromSource', 'IdoCustomAssemblySourceCheckInSp', 'IdoCustomAssemblyCheckInSp', 'DiscardMetadataCache']);
    assert.equal(data!.productionHasNewCode, true);
  });

  it('treats a task whose history row has no completion date as not finished', async () => {
    const { call } = await setup((c) => {
      const ido = c.url.pathname.split('/').pop();
      if (ido === 'BGTaskHistories') return items([{ TaskNumber: '398', TaskName: 'ZZ', SubmissionDate: '20261207 10:00:00.000', CompletionDate: '' }]);
      return items([]);
    });
    const { data, result } = await call('sldev_task_history', { taskNumber: 398 });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal((data!.task as { finished: boolean }).finished, false);
  });

  it('reports the SDK as not configured rather than failing obscurely', async () => {
    const { call } = await setup(() => json({}));
    const { result, text } = await call('sldev_sdk_method', { ido: 'SLItems' });
    assert.equal(result.isError, true);
    assert.match(text, /SYTELINE_SDK_PATH/);
  });
});
