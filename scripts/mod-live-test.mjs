#!/usr/bin/env node
// Live test of the mod move tools against a sandbox. Read-only part: plan and export a real custom
// form's mod. Write part: a ZZ_MCP test mod (a site form and its site string) is created with raw
// FormSync, exported, deleted, imported again from the package, checked, and removed.
//
//   SYTELINE_DEV_SANDBOX=JTDEMO_DALS node scripts/mod-live-test.mjs [report.json] [realRootForm]
//
// Never prints credentials.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: join(root, '.env'), quiet: true });
const reportFile = process.argv[2] ?? join(root, 'dev-probe-out', 'mod-live-report.json');
const REAL_ROOT = process.argv[3] ?? 'ue_AGS_AVL_BOM_Inquiry';
const FORM = 'ZZ_MCP_ModForm';
const STRING = 'sZZMCPModTitle';
const report = { started: new Date().toISOString(), steps: [], setup: [], cleanup: [] };
const save = () => {
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, JSON.stringify(report, null, 1));
};

// Raw REST, only while the server is not running (one session per user).
const base = process.env.SYTELINE_BASE_URL.replace(/\/+$/, '');
const cfg = process.env.SYTELINE_CONFIG;
let token;
async function signIn() {
  const r = await fetch(`${base}/token/${encodeURIComponent(cfg)}`, { headers: { username: process.env.SYTELINE_USERNAME, password: process.env.SYTELINE_PASSWORD, Accept: 'application/json' } });
  const t = await r.text();
  try { token = JSON.parse(t).Token; } catch { token = t.replace(/"/g, ''); }
}
const api = async (p, init = {}) => {
  const r = await fetch(`${base}/${p}`, { ...init, headers: { Authorization: token, 'X-Infor-MongooseConfig': cfg, Accept: 'application/json', 'Content-Type': 'application/json' } });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { status: r.status, text: text.slice(0, 300) }; }
};
const rowsOf = (b) => (b.Items ?? []).map((it) => (Array.isArray(it) ? Object.fromEntries(it.map((p) => [p.Name, p.Value])) : it));
const row = (v) => ({ Action: 1, Properties: Object.entries(v).map(([Name, x]) => ({ Name, Value: String(x), Modified: true })) });
const messages = async (s) => rowsOf(await api(`load/FormsAndObjects?${new URLSearchParams({ properties: 'DerMessage,DerMessageIcon', clm: 'GetErrorMessages', clmParam: s, recordCap: '0', readOnly: 'true' })}`));
async function exportRaw(objs) {
  const s = randomUUID();
  const res = await api('update/FormsAndObjects?refresh=true', { method: 'POST', body: JSON.stringify({ Changes: [row({ DerProcessInformation: 4103, DerObjectName: cfg, DerScopeNameStr: cfg, DerTargetExists: 0, DerFieldID: '', DerObjectType: '', DerMessage: s }), ...objs.map((o) => row({ DerObjectName: o.name, DerObjectType: o.type, DerScopeType: o.scope, DerScopeNameStr: '', DerTargetExists: 'False', DerFieldID: 0 }))] }) });
  const n = Number(res.RefreshItems?.[0]?.Properties?.find((p) => p.Name === 'DerFieldID')?.Value ?? 0);
  let xml = '';
  for (let i = 0; i < n; i++) for (const r of rowsOf(await api(`load/FormsAndObjects?${new URLSearchParams({ properties: 'DerOutputText', clm: 'GetUtilitiesOutput', clmParam: `${s},${i}`, recordCap: '0', readOnly: 'true' })}`))) xml += String(r.DerOutputText ?? '').slice(1, -1);
  return xml.replace(/^﻿/, '');
}
async function importRaw(xml, objs) {
  const s = randomUUID();
  const changes = [];
  for (let p = 0; p < xml.length; p += 800) changes.push(row({ DerProcessInformation: 4104, DerMessage: s, DerSecondaryObjectName: cfg, DerObjectName: '', DerExplanation: `@${xml.slice(p, p + 800)}@` }));
  for (const o of objs) changes.push(row({ DerObjectName: o.name, DerObjectType: o.type, DerScopeType: 1, DerScopeNameStr: '', DerTertiaryObjectName: o.type === 7 ? 'Strings' : '' }));
  const res = await api('update/FormsAndObjects?refresh=true', { method: 'POST', body: JSON.stringify({ Changes: changes }) });
  return { success: res.Success, message: res.Message, messages: await messages(s) };
}
async function deleteRaw(name, type) {
  const s = randomUUID();
  const res = await api('update/FormsAndObjects?refresh=true', { method: 'POST', body: JSON.stringify({ Changes: [
    row({ DerProcessInformation: 4097, DerMessage: s, DerObjectName: cfg, DerScopeNameStr: cfg, DerTargetExists: 0, DerFieldID: '', DerObjectType: '' }),
    row({ DerObjectName: name, DerObjectType: type, DerScopeType: 1, DerScopeNameStr: '', DerFieldID: 1, DerTargetExists: 'False', ...(type === 7 ? { DerTertiaryObjectName: 'Strings' } : {}) })
  ] }) });
  return { success: res.Success, message: res.Message, messages: await messages(s) };
}
const present = async () => {
  const xml = await exportRaw([{ name: FORM, type: 1, scope: 1 }, { name: STRING, type: 7, scope: 1 }]);
  return { form: xml.includes(`Name="${FORM}"`), string: xml.includes(`Name="${STRING}"`) };
};
const note = (list, what, value) => {
  report[list].push({ what, value });
  console.error(`[${list}] ${what}: ${JSON.stringify(value).slice(0, 400)}`);
  save();
};
async function removeTestMod(list) {
  const p = await present();
  if (p.form) note(list, `delete ${FORM}`, await deleteRaw(FORM, 1));
  if (p.string) note(list, `delete ${STRING}`, await deleteRaw(STRING, 7));
  note(list, 'left after removal', await present());
}

// Setup: a ZZ_MCP site form (a copy of UnitofMeasureCodes) titled by a new site string.
await signIn();
await removeTestMod('setup');
const vendor = await exportRaw([{ name: 'UnitofMeasureCodes', type: 1, scope: 0 }]);
const formBlock = /\r?\n {6}<Form Name="UnitofMeasureCodes"[\s\S]*?\r?\n {6}<\/Form>/.exec(vendor)?.[0];
if (!formBlock) throw new Error('could not export UnitofMeasureCodes');
const form = formBlock.replace(/\bUnitofMeasureCodes\b/g, FORM).replace(/Scope="0"/, 'Scope="1"').replace(/<Caption>[^<]*<\/Caption>/, `<Caption>${STRING}</Caption>`);
const setupXml = ['<?xml version="1.0" encoding="utf-8"?>', '<FormsAndObjectsExport Version="010000">', '   <Strings Type="7">', `      <String Name="${STRING}" Scope="1" ScopeName="[NULL]">`, '         <TableName>Strings</TableName>', '         <String>ZZ MCP mod move test</String>', '      </String>', '   </Strings>', '   <Forms Type="1">', form.replace(/^\r?\n/, ''), '   </Forms>', '</FormsAndObjectsExport>'].join('\r\n');
note('setup', 'import test string and form', await importRaw(setupXml, [{ name: STRING, type: 7 }, { name: FORM, type: 1 }]));
note('setup', 'present after setup', await present());

const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/dev/index.js')], cwd: root, env: { ...process.env }, stderr: 'inherit' });
let client = new Client({ name: 'mod-live-test', version: '1.0.0' });
await client.connect(transport);
async function step(label, tool, args, check) {
  const t = Date.now();
  let result;
  try { result = await client.callTool({ name: tool, arguments: args }); } catch (e) { result = { isError: true, content: [{ type: 'text', text: `protocol error: ${e.message}` }] }; }
  const data = result.structuredContent ?? {};
  const text = result.content?.[0]?.text ?? '';
  let verdict = result.isError ? 'error' : 'ok';
  let noteText;
  if (check) {
    try {
      const o = check(data, text, result);
      if (o === false) verdict = 'FAIL';
      else if (o === true) verdict = 'ok';
      else if (typeof o === 'string') noteText = o;
    } catch (e) { verdict = 'FAIL'; noteText = e.message; }
  }
  report.steps.push({ label, tool, ms: Date.now() - t, verdict, note: noteText, result: JSON.parse(JSON.stringify(data, (k, v) => (typeof v === 'string' && v.length > 400 ? `${v.slice(0, 200)}...` : v))) });
  console.error(`[${verdict}] ${label} (${Date.now() - t} ms)${noteText ? ` - ${noteText}` : ''}${verdict !== 'ok' ? ` ${text.slice(0, 400)}` : ''}`);
  save();
  return { data, text, result };
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); return true; };
const names = (list) => (list ?? []).map((i) => (typeof i === 'string' ? i : `${i.kind} ${i.name}`));

try {
  // Read-only: a real mod on the sandbox.
  const real = await step(`plan ${REAL_ROOT}`, 'sldev_plan_move', { roots: [{ kind: 'form', name: REAL_ROOT }] }, (d) => `counts ${JSON.stringify(d.counts)}; include ${names(d.include).join(', ').slice(0, 600)}; review ${JSON.stringify(d.review).slice(0, 300)}; manual ${JSON.stringify(d.manualSteps).slice(0, 300)}`);
  await step(`export ${REAL_ROOT}`, 'sldev_export_mod', { name: 'real-mod', roots: [{ kind: 'form', name: REAL_ROOT }] }, (d) => (d.files ? `files ${d.files.join(', ')} in ${d.package}` : false));
  void real;
  // Write: the ZZ_MCP test mod.
  const plan = await step('plan test mod', 'sldev_plan_move', { roots: [{ kind: 'form', name: FORM }], showPrerequisites: true }, (d) => expect(names(d.include).includes(`form ${FORM}`) && names(d.include).includes(`string ${STRING}`), `include: ${names(d.include).join(', ')}`));
  void plan;
  const exp = await step('export test mod', 'sldev_export_mod', { name: 'zz-mcp-mod', roots: [{ kind: 'form', name: FORM }] }, (d) => expect(d.files?.includes('formsync.xml'), JSON.stringify(d)));
  const pkg = exp.data.package;
  await step('import refuses existing objects', 'sldev_import_mod', { package: pkg }, (d, text, r) => expect(r.isError && /already exist/.test(text), text.slice(0, 200)));
  await step('delete test form with the tool', 'sldev_delete_form', { form: FORM }, (d) => expect(d.deleted === true, JSON.stringify(d)));
  await client.close();
  await signIn();
  note('setup', `delete ${STRING} before re-import`, await deleteRaw(STRING, 7));
  note('setup', 'present before import', await present());
  const again = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/dev/index.js')], cwd: root, env: { ...process.env }, stderr: 'inherit' });
  client = new Client({ name: 'mod-live-test', version: '1.0.0' });
  await client.connect(again);
  await step('dry run shows what it creates', 'sldev_import_mod', { package: pkg, dryRun: true }, (d) => `create ${JSON.stringify(d.willCreate)} replace ${JSON.stringify(d.willReplace)}`);
  await step('import the package', 'sldev_import_mod', { package: pkg }, (d) => expect(d.missing?.length === 0 && d.verified >= 1, JSON.stringify(d)));
  await step('read the form back', 'sldev_export_form', { form: FORM, scope: 'site' }, (d) => expect(d.caption === STRING, `caption ${d.caption}`));
  await step('import again needs replace, and replaces after backup', 'sldev_import_mod', { package: pkg, replace: true }, (d) => expect(d.backups?.length >= 1 && d.missing?.length === 0, JSON.stringify(d)));
} finally {
  await client.close().catch(() => undefined);
}
await signIn();
await removeTestMod('cleanup');
report.finished = new Date().toISOString();
report.summary = report.steps.reduce((a, s) => ({ ...a, [s.verdict]: (a[s.verdict] ?? 0) + 1 }), {});
save();
console.error(`Done: ${JSON.stringify(report.summary)}. Report: ${reportFile}`);
