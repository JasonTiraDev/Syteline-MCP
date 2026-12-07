import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { SytelineClient } from '../src/syteline/client.js';
import { createDevServer, loadDevConfig, type DevSettings } from '../src/dev/server.js';
import { SdkSource } from '../src/dev/tools/sdk-tools.js';
import { formSyncObjectsIn } from '../src/dev/live.js';
import { codeReferences, formSyncDocument, formSyncReferences } from '../src/dev/mod.js';

const ENV = { SYTELINE_BASE_URL: 'https://sl.example.com/IDORequestService/ido', SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'dev-user', SYTELINE_PASSWORD: 'x' } as NodeJS.ProcessEnv;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const items = (rows: Array<Record<string, unknown>>) => json({ Success: true, Items: rows.map((r) => Object.entries(r).map(([Name, Value]) => ({ Name, Value }))), MoreRowsExist: false });

const SECTION: Record<string, [string, string, string]> = { '1': ['Forms', 'Form', 'form'], '5': ['Validators', 'Validator', 'validator'], '7': ['Strings', 'String', 'string'], '8': ['Menus', 'Menu', 'menu'] };
/** A FormSync export document the way SyteLine writes one: CRLF, three-space indents. */
function exportXml(objects: Array<{ type: string; name: string; scope: number; inner: string }>): string {
  const lines = ['﻿<?xml version="1.0" encoding="utf-8"?>', '<FormsAndObjectsExport Version="010000">'];
  for (const type of ['1', '5', '7', '8']) {
    const mine = objects.filter((o) => o.type === type);
    if (!mine.length) continue;
    const [plural, el] = SECTION[type]!;
    lines.push(`   <${plural} Type="${type}">`);
    for (const o of mine) lines.push(`      <${el} Name="${o.name}" Scope="${o.scope}" ScopeName="[NULL]">`, ...o.inner.split('\n').map((l) => `         ${l}`), `      </${el}>`);
    lines.push(`   </${plural}>`);
  }
  lines.push('</FormsAndObjectsExport>');
  return lines.join('\r\n');
}

const FORM_BODY = [
  '<Caption>sZZTitle</Caption>',
  '<PrimaryDataSource>ZZ.ue_ZZItems( LOCKMODE(Row) )</PrimaryDataSource>',
  '<Components>',
  '   <Component Name="Color">',
  '      <DataSource>object.Uf_ZZColor</DataSource>',
  '      <EffectiveCaption>FORMAT(sZZColor)</EffectiveCaption>',
  '      <Validators>GreaterThan0,ue_ZZCheck(Color)</Validators>',
  '      <MenuName>StdDefault</MenuName>',
  '   </Component>',
  '</Components>',
  '<EventHandlers>',
  '   <EventHandler>',
  '      <ResponseType>7</ResponseType>',
  '      <Response>Items( SETVARVALUES(X=1) )</Response>',
  '   </EventHandler>',
  '   <EventHandler>',
  '      <ResponseType>0</ResponseType>',
  '      <Response>ZZ.ue_ZZItems.ZZCheckSp( PARMS(MESSAGE) ERRORMESSAGE(mZZFailed) )</Response>',
  '   </EventHandler>',
  '</EventHandlers>'
].join('\n');

describe('mod move: reading references', () => {
  it('lists every object of a FormSync export, including nested String text', () => {
    const xml = exportXml([
      { type: '1', name: 'ue_ZZForm', scope: 1, inner: FORM_BODY },
      { type: '7', name: 'sZZTitle', scope: 1, inner: '<TableName>Strings</TableName>\n<String>ZZ title</String>' }
    ]);
    const found = formSyncObjectsIn(xml);
    assert.deepEqual(found.map((f) => `${f.kind} ${f.name} ${f.scope}`), ['form ue_ZZForm 1', 'string sZZTitle 1']);
    assert.match(found[1]!.body, /ZZ title/);
    // A package document of the same objects reads back the same.
    assert.deepEqual(formSyncObjectsIn(formSyncDocument(found)).map((f) => f.name), ['sZZTitle', 'ue_ZZForm']);
  });

  it('finds strings, validators, menus, IDOs, forms opened and IDO methods called in a form', () => {
    const refs = formSyncReferences(FORM_BODY, 'form ue_ZZForm').map((r) => `${r.kind} ${r.name}`);
    for (const want of ['string sZZTitle', 'string sZZColor', 'string mZZFailed', 'validator GreaterThan0', 'validator ue_ZZCheck', 'menu StdDefault', 'ido ue_ZZItems', 'form Items']) assert.ok(refs.includes(want), `${want} in ${refs.join(', ')}`);
  });

  it('reads the IDOs behind form data source variables', () => {
    const body = '<Variable Name="fds_SC2">\n   <Value>OBJECT2( ue_AGS_Results.ue_AGS_LoadResults( V(p) RECORDCAP(0) ) )</Value>\n</Variable>';
    const refs = formSyncReferences(body, 'form F').filter((r) => r.kind === 'ido');
    assert.deepEqual(refs.map((r) => `${r.name} ${r.soft}`), ['ue_AGS_Results true', 'ue_AGS_LoadResults true']);
  });

  it('finds IDOs, events and SQL in extension class source', () => {
    const refs = codeReferences('var r = Context.Commands.LoadCollection("SLItems", props, f); FireEvent("ue_ZZShipped"); cmd.CommandText = "ue_ZZCalcSp"; // CREATE TABLE dbo.ue_ZZLog', 'assembly A').map((r) => `${r.kind} ${r.name}`);
    assert.deepEqual(refs.sort(), ['event ue_ZZShipped', 'ido SLItems', 'storedProcedure ue_ZZCalcSp', 'table ue_ZZLog']);
  });
});

/** A small tenant: a custom form on a custom IDO with an extension class, a UET field and an event. */
function fakeTenant() {
  const site = new Map<string, { type: string; name: string; scope: number; inner: string }>();
  const put = (type: string, name: string, inner: string) => site.set(`${type}|${name.toLowerCase()}`, { type, name, scope: 1, inner });
  put('1', 'ue_ZZForm', FORM_BODY);
  put('7', 'sZZTitle', '<TableName>Strings</TableName>\n<String>ZZ title</String>');
  put('7', 'sZZColor', '<TableName>Strings</TableName>\n<String>Color</String>');
  put('7', 'sZZLabel', '<TableName>Strings</TableName>\n<String>Label</String>');
  put('5', 'ue_ZZCheck', '<Type>1</Type>');
  const sessions = new Map<string, string>();
  const imported: string[] = [];
  const invoked: string[] = [];
  const responder = async (c: { url: URL; body: unknown }) => {
    const p = c.url.pathname;
    const clm = c.url.searchParams.get('clm');
    const filter = c.url.searchParams.get('filter') ?? '';
    if (p.endsWith('/update/FormsAndObjects')) {
      const changes = (c.body as { Changes: Array<{ Properties: Array<{ Name: string; Value: string }> }> }).Changes.map((ch) => Object.fromEntries(ch.Properties.map((x) => [x.Name, x.Value])));
      const head = changes[0]!;
      if (head.DerProcessInformation === '4103') {
        const wanted = changes.slice(1).map((r) => site.get(`${r.DerObjectType}|${r.DerObjectName!.toLowerCase()}`)).filter((o) => o && String(o.scope) === changes.find((r) => r.DerObjectName === o.name)!.DerScopeType);
        sessions.set(head.DerMessage!, wanted.length ? exportXml(wanted as never) : '');
        return json({ Success: true, RefreshItems: [{ Properties: [{ Name: 'DerFieldID', Value: wanted.length ? '1' : '0' }] }] });
      }
      if (head.DerProcessInformation === '4104') {
        for (const r of changes.filter((x) => x.DerObjectType)) imported.push(`${r.DerObjectType} ${r.DerObjectName} scope ${r.DerScopeType} table '${r.DerTertiaryObjectName}'`);
        return json({ Success: true });
      }
    }
    if (clm === 'GetUtilitiesOutput') return items([{ DerOutputText: `"${sessions.get(c.url.searchParams.get('clmParam')!.split(',')[0]!) ?? ''}"` }]);
    if (clm === 'GetErrorMessages') return items([]);
    if (p.includes('/invoke/')) {
      const method = c.url.searchParams.get('method')!;
      invoked.push(method);
      if (method === 'GenerateXml') return json({ Success: true, ReturnValue: '0', Parameters: ['', '', '', '', '', '', '', '<ObjectStudioExport Version="060000"/>', ''] });
      return json({ Success: true, ReturnValue: '0', Parameters: ['', '', '', '', ''] });
    }
    const ido = p.split('/').pop();
    const has = (s: string) => filter.includes(s);
    if (ido === 'IdoCollections') {
      if (has("'ue_ZZItems'")) return items([{ CollectionName: 'ue_ZZItems', ServerName: 'ZZ', CustomAssemblyName: 'ue_ZZItemsAsm', Extends: '', ExtClassName: 'ZZItems' }]);
      if (has("'SLItems'")) return items([{ CollectionName: 'SLItems', ServerName: 'SL', CustomAssemblyName: '', Extends: '' }]);
      return items([]);
    }
    if (ido === 'IdoProperties') return items([{ PropertyName: 'Uf_ZZColor', PropertyClass: '', LabelStringID: 'sZZLabel', Validators: '', DomainIDOName: '', SubCollectionName: '', ColumnName: 'uf_zzcolor', BaseCollectionName: '' }]);
    if (ido === 'IdoMethods') return items([]);
    if (ido === 'IdoTables') return items(has('ue_ZZItems') ? [{ TableName: 'item' }] : []);
    if (ido === 'TableClasses') return items(has("'item'") || has("'ZZColorClass'") ? [{ TableName: 'item', ClassName: 'ZZColorClass', Active: '1' }] : []);
    if (ido === 'UserClassFlds') return items([{ ClassName: 'ZZColorClass', FldName: 'uf_zzcolor' }]);
    if (ido === 'UserClasses') return items([{ ClassName: 'ZZColorClass', ClassLabel: 'Color' }]);
    if (ido === 'IdoCustomAssemblies') return items(has('ue_ZZItemsAsm') ? [{ AssemblyName: 'ue_ZZItemsAsm' }] : []);
    if (ido === 'IdoCustomAssemblySources') return items([{ FileName: 'a.cs', DevelopmentFlag: '0', SourceCode: 'FireEvent("ue_ZZShipped"); LoadCollection("SLItems", p, f);' }]);
    if (ido === 'Events') return items(has('ue_ZZShipped') ? [{ EventName: 'ue_ZZShipped' }] : []);
    if (ido === 'EventHandlers') return items([{ EventName: 'ue_ZZShipped', Sequence: '1' }]);
    if (ido === 'EventActions') return items([{ EventName: 'ue_ZZShipped', EventHandlerSequence: '1', Sequence: '10', ActionType: '1', Parameters: 'IDO("SLItems")' }]);
    return items([]);
  };
  return { responder, imported, invoked };
}

async function setup(responder: (c: { url: URL; body: unknown }) => Response | Promise<Response>) {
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
    if (url.pathname.endsWith('/token/SL_TEST')) return json({ Success: true, Token: 'b/TOKEN' });
    return responder({ url, body });
  };
  const config = loadDevConfig(ENV);
  const settings: DevSettings = { sandboxConfigs: ['SL_TEST'], workdir: mkdtempSync(path.join(os.tmpdir(), 'modwork-')) };
  const server = createDevServer(config, settings, { client: new SytelineClient(config, fetchMock), sdk: new SdkSource(undefined, mkdtempSync(path.join(os.tmpdir(), 'sdkc-'))) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { result, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '', data: result.structuredContent as Record<string, unknown> | undefined };
  };
  return { call, settings };
}

describe('mod move: plan, export, import', () => {
  it('plans a form with its strings, validator, IDO, extension class, UET class and event, and lists stock objects as prerequisites', async () => {
    const tenant = fakeTenant();
    const { call } = await setup(tenant.responder);
    const { data, result } = await call('sldev_plan_move', { roots: [{ kind: 'form', name: 'ue_ZZForm' }], showPrerequisites: true });
    assert.ok(!result.isError, JSON.stringify(result));
    const include = (data!.include as Array<{ kind: string; name: string }>).map((i) => `${i.kind} ${i.name}`);
    for (const want of ['form ue_ZZForm', 'string sZZTitle', 'string sZZColor', 'string sZZLabel', 'validator ue_ZZCheck', 'ido ue_ZZItems', 'assembly ue_ZZItemsAsm', 'uetClass ZZColorClass', 'event ue_ZZShipped']) assert.ok(include.includes(want), `${want} in ${include.join(', ')}`);
    const prereq = (data!.prerequisites as Array<{ kind: string; name: string }>).map((i) => `${i.kind} ${i.name}`);
    for (const want of ['validator GreaterThan0', 'menu StdDefault', 'form Items', 'ido SLItems', 'project ZZ']) assert.ok(prereq.includes(want), `${want} in ${prereq.join(', ')}`);
    assert.ok((data!.manualSteps as string[]).some((s) => /ZZColorClass/.test(s) && /Impact Schema/.test(s)));
  });

  it('exports a package with a manifest and checksums, refuses to overwrite, then imports in order with backups', async () => {
    const tenant = fakeTenant();
    const { call, settings } = await setup(tenant.responder);
    const exported = await call('sldev_export_mod', { name: 'zz-mod', roots: [{ kind: 'form', name: 'ue_ZZForm' }] });
    assert.ok(!exported.result.isError, JSON.stringify(exported.result));
    const pkg = exported.data!.package as string;
    assert.deepEqual((exported.data!.files as string[]).sort(), ['data.json', 'formsync.xml', 'ido-1-ZZ.xml']);
    const manifest = JSON.parse(readFileSync(path.join(settings.workdir, pkg, 'manifest.json'), 'utf8'));
    assert.equal(manifest.format, 'syteline-dev-mod/1');
    const refused = await call('sldev_import_mod', { package: pkg });
    assert.equal(refused.result.isError, true);
    assert.match(refused.text, /already exist/);
    const dry = await call('sldev_import_mod', { package: pkg, dryRun: true });
    assert.ok((dry.data!.willReplace as string[]).includes('form ue_ZZForm'));
    const done = await call('sldev_import_mod', { package: pkg, replace: true });
    assert.ok(!done.result.isError, JSON.stringify(done.result));
    assert.ok((done.data!.backups as string[]).length >= 1);
    // IDO XML before FormSync, then caches.
    assert.deepEqual(tenant.invoked.filter((m) => m !== 'GenerateXml'), ['ImportFromXmlString', 'DiscardMetadataCache', 'SetFormsMetadataDirty']);
    assert.ok(tenant.imported.includes("7 sZZTitle scope 1 table 'Strings'"));
    assert.ok(tenant.imported.includes("1 ue_ZZForm scope 1 table ''"));
  });

  it('refuses a package whose files changed after export', async () => {
    const tenant = fakeTenant();
    const { call, settings } = await setup(tenant.responder);
    const exported = await call('sldev_export_mod', { name: 'zz-mod', roots: [{ kind: 'form', name: 'ue_ZZForm' }] });
    const pkg = exported.data!.package as string;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(settings.workdir, pkg, 'formsync.xml'), 'changed');
    const r = await call('sldev_import_mod', { package: pkg, replace: true });
    assert.equal(r.result.isError, true);
    assert.match(r.text, /checksum/);
  });
});
