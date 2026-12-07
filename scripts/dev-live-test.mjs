#!/usr/bin/env node
// Live test of the developer server (dist/dev/index.js) against a sandbox configuration.
// Drives it over stdio the way an MCP client does, runs every tool, then removes the ZZ_MCP test
// objects it created with direct REST calls once the server has stopped (one session per user).
//
//   SYTELINE_DEV_SANDBOX=JTDEMO_DALS SYTELINE_SDK_PATH=/sdk/<release> node scripts/dev-live-test.mjs [report.json]
//
// Writes a JSON report (default dev-probe-out/live-report.json). Never prints credentials.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: join(root, '.env'), quiet: true });
const reportFile = process.argv[2] ?? join(root, 'dev-probe-out', 'live-report.json');
const FORM = 'ZZ_MCP_UomTest';
const ASM = 'ZZ_MCP_DevProbe';
const report = { started: new Date().toISOString(), config: process.env.SYTELINE_CONFIG, steps: [], cleanup: [] };
const save = () => {
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, JSON.stringify(report, null, 1));
};

// Direct REST, used only while the server is not running (one session per user).
const base = process.env.SYTELINE_BASE_URL.replace(/\/+$/, '');
const cfg = process.env.SYTELINE_CONFIG;
let token;
async function signIn() {
  const r = await fetch(`${base}/token/${encodeURIComponent(cfg)}`, { headers: { username: process.env.SYTELINE_USERNAME, password: process.env.SYTELINE_PASSWORD, Accept: 'application/json' } });
  const text = await r.text();
  try {
    token = JSON.parse(text).Token;
  } catch {
    token = text.replace(/"/g, '');
  }
}
const api = async (path, init = {}) => {
  const r = await fetch(`${base}/${path}`, { ...init, headers: { Authorization: token, 'X-Infor-MongooseConfig': cfg, Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: r.status, text: text.slice(0, 300) };
  }
};
const load = async (ido, props, filter, extra = {}) => {
  const q = new URLSearchParams({ properties: props, filter, recordCap: '100', ...extra });
  const b = await api(`load/${ido}?${q}`);
  return (b.Items ?? []).map((it) => (Array.isArray(it) ? Object.fromEntries(it.map((p) => [p.Name, p.Value])) : it));
};
const invokeRaw = (ido, method, params) => api(`invoke/${ido}?method=${method}`, { method: 'POST', body: JSON.stringify(params) });
const brief2 = (v) => (v && typeof v === 'object' && 'ReturnValue' in v ? { ReturnValue: v.ReturnValue, Message: v.Message ?? undefined, Parameters: v.Parameters } : v);
const note = (what, value) => {
  report.cleanup.push({ what, value: brief2(value) });
  console.error(`[cleanup] ${what}: ${JSON.stringify(brief2(value)).slice(0, 300)}`);
  save();
};
const user = process.env.SYTELINE_DEV_USER || process.env.SYTELINE_USERNAME;
const siteFormRows = async () => {
  // Same call as the server's siteFormExists: the configuration name, no filter, every row.
  const q = new URLSearchParams({ properties: 'DerObjectName,DerScopeType', clm: 'TreeLoadObjects', clmParam: `${cfg},${cfg},1,1,1,${FORM},Form,Site`, recordCap: '0', readOnly: 'true' });
  const b = await api(`load/FormsAndObjects?${q}`);
  const found = (b.Items ?? []).map((it) => (Array.isArray(it) ? Object.fromEntries(it.map((p) => [p.Name, p.Value])) : it));
  return found.filter((r) => String(r.DerObjectName ?? '').trim() === FORM);
};

/** Removes every ZZ_MCP test object: undo check-outs, delete source rows and both assembly copies, then the site form. */
async function removeTestObjects(phase) {
  const sources = await load('IdoCustomAssemblySources', 'AssemblyName,FileName,DevelopmentFlag', `AssemblyName = '${ASM}'`);
  const asms = await load('IdoCustomAssemblies', 'AssemblyName,DevelopmentFlag,LockBy', `AssemblyName = '${ASM}'`);
  if (sources.length || asms.length) {
    for (const f of [...new Set(sources.map((x) => x.FileName))]) note(`${phase}: undo check-out of ${f}`, await invokeRaw('IdoCustomAssemblySources', 'IdoCustomAsmSourceUndoChkOutSp', [ASM, f, user]));
    note(`${phase}: undo assembly check-out`, await invokeRaw('IdoCustomAssemblies', 'IdoCustomAssemblyUndoCheckOutSp', [ASM, user]));
    for (const x of await load('IdoCustomAssemblySources', 'AssemblyName,FileName,DevelopmentFlag', `AssemblyName = '${ASM}'`)) {
      note(`${phase}: delete source ${x.FileName} (flag ${x.DevelopmentFlag})`, await invokeRaw('IdoCustomAssemblySources', 'IdoCustomAssemblySourceDeleteSp', [ASM, x.FileName, String(x.DevelopmentFlag), '1']));
    }
    for (const flag of ['1', '0']) note(`${phase}: delete assembly copy ${flag}`, await invokeRaw('IdoCustomAssemblies', 'IdoCustomAssemblyDeleteSp', [ASM, flag, '1']));
    note(`${phase}: assembly rows left`, await load('IdoCustomAssemblies', 'AssemblyName,DevelopmentFlag,LockBy', `AssemblyName = '${ASM}'`));
    note(`${phase}: assembly source rows left`, await load('IdoCustomAssemblySources', 'AssemblyName,FileName,DevelopmentFlag', `AssemblyName = '${ASM}'`));
  }
  // The site form: FormSync 4097, as the Developer Workspace removes forms.
  const formRows = await siteFormRows();
  note(`${phase}: site form ${FORM} present`, formRows.length > 0);
  if (formRows.length) {
    const session = crypto.randomUUID();
    const row = (v) => ({ Action: 1, Properties: Object.entries(v).map(([Name, x]) => ({ Name, Value: String(x), Modified: true })) });
    const res = await api('update/FormsAndObjects?refresh=true', { method: 'POST', body: JSON.stringify({ Changes: [
      row({ DerProcessInformation: 4097, DerMessage: session, DerObjectName: cfg, DerScopeNameStr: cfg, DerTargetExists: 0, DerFieldID: '', DerObjectType: '' }),
      row({ DerObjectName: FORM, DerObjectType: 1, DerScopeType: 1, DerScopeNameStr: '', DerFieldID: 1, DerTargetExists: 'False' })
    ] }) });
    const q = new URLSearchParams({ properties: 'DerMessage,DerMessageIcon', clm: 'GetErrorMessages', clmParam: session, recordCap: '0', readOnly: 'true' });
    note(`${phase}: FormSync 4097 delete of ${FORM}`, { success: res.Success, messages: (await api(`load/FormsAndObjects?${q}`)).Items });
    note(`${phase}: site form still there`, (await siteFormRows()).length > 0);
  }
}

// Leftovers from an earlier run would make the imports refuse, so remove them first.
await signIn();
await removeTestObjects('pre-clean');
// No REST delete for a site form is known, so a form left by an earlier run is replaced instead.
const formLeftOver = (await siteFormRows()).length > 0;

const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/dev/index.js')], cwd: root, env: { ...process.env }, stderr: 'inherit' });
const client = new Client({ name: 'dev-live-test', version: '1.0.0' });
await client.connect(transport);

const brief = (v) => JSON.stringify(v, (k, x) => (typeof x === 'string' && x.length > 400 ? `${x.slice(0, 200)}... (${x.length} chars)` : x));
async function step(label, tool, args, check) {
  const t = Date.now();
  let result;
  try {
    result = await client.callTool({ name: tool, arguments: args });
  } catch (error) {
    result = { isError: true, content: [{ type: 'text', text: `protocol error: ${error.message}` }] };
  }
  const data = result.structuredContent;
  const text = result.content?.[0]?.text ?? '';
  let verdict = result.isError ? 'error' : 'ok';
  let note;
  if (check) {
    try {
      const outcome = check(data ?? {}, text, result);
      if (outcome === false) verdict = 'FAIL';
      else {
        // A check that passed decides the verdict, so an expected refusal counts as ok.
        if (outcome === true) verdict = 'ok';
        else if (typeof outcome === 'string') note = outcome;
      }
    } catch (error) {
      verdict = 'FAIL';
      note = error.message;
    }
  }
  const entry = { label, tool, ms: Date.now() - t, verdict, note, result: JSON.parse(brief(data ?? text)) };
  report.steps.push(entry);
  console.error(`[${verdict}] ${label} (${entry.ms} ms)${note ? ` - ${note}` : ''}${verdict !== 'ok' ? ` ${text.slice(0, 300)}` : ''}`);
  save();
  return { data, text, result };
}
const expect = (cond, message) => {
  if (!cond) throw new Error(message);
  return true;
};

try {
  report.tools = (await client.listTools()).tools.map((t) => t.name);

  // Reading
  await step('find SLCo* IDOs', 'sldev_find_idos', { name: 'SLCo*', limit: 5 }, (d) => expect(d.idos.length > 0, 'no IDOs'));
  await step('explain SLCoitems', 'sldev_ido_metadata', { ido: 'SLCoitems', propertyFilter: 'DueDate' }, (d) =>
    expect(d.tables.some((t) => /cust_num/.test(t.join ?? '')) && d.properties.length > 0 && d.methods.length > 0, 'missing tables, properties or methods')
  );
  await step('method signature with SDK drift check', 'sldev_method_signature', { ido: 'SLCos', method: 'CalcUpdCOFreightChargeSp' }, (d) =>
    expect(d.parameters.length === 5, `expected 5 parameters, got ${d.parameters.length}`) && (d.sdk ? `drift: ${d.drift.join(' ')}` : `no SDK: ${d.sdkNote}`)
  );
  await step('SDK typed signature', 'sldev_sdk_method', { ido: 'SLItems', method: 'CreateItemSp' }, (d) => expect(d.parameters.some((p) => p.output), 'no output parameters'));
  await step('SDK call chain', 'sldev_sdk_trace', { ido: 'SLCos', method: 'CalcUpdCOFreightChargeSp' }, (d) => d.summary);
  await step('SDK diff (same release, plus assembly scan)', 'sldev_sdk_diff', { otherSdkPath: process.env.SYTELINE_SDK_PATH, idos: 'SLCo*', assembly: 'ue_LabReportProof' }, (d) =>
    expect(d.counts.changed === 0 && d.counts.added === 0, 'a release differs from itself')
  );
  await step('list lab assemblies', 'sldev_assembly_source', { filter: 'ue_Lab*' }, (d) => expect(d.count > 0, 'none'));
  await step('assembly with both copies', 'sldev_assembly_source', { assembly: 'ue_LabReportProof', length: 500 }, (d) => `drift: ${JSON.stringify(d.drift)}`);
  await step('list bundles', 'sldev_bundles', {}, (d) => `${d.count} bundles, workspace ${d.developerWorkspace}`);
  await step('bundle with Workspace review', 'sldev_bundles', { bundle: 'DevWorkspace', review: true }, (d) => `${d.objects.length} objects`);
  await step('task 16 history', 'sldev_task_history', { taskNumber: 16 }, (d) => expect(d.task.status === 'succeeded', d.task.status));
  const vendor = await step('export vendor form', 'sldev_export_form', { form: 'UnitofMeasureCodes', includeXml: true }, (d) => expect(d.xml.includes('UnitofMeasureCodes'), 'no form'));
  await step('export a missing form fails', 'sldev_export_form', { form: 'ZZ_MCP_NoSuchForm' }, (d, text, r) => expect(r.isError, 'a missing form exported without error'));

  // Form loop: clone the vendor form as a site form, import, change, re-import with replace, read back.
  if (vendor.data?.xml) {
    const clone = vendor.data.xml
      .replace(/\bUnitofMeasureCodes\b/g, FORM)
      .replace(new RegExp(`(<Form\\b[^>]*Name="${FORM}"[^>]*?)Scope="\\d+"`), '$1Scope="1"')
      .replace(/<Caption>[^<]*<\/Caption>/, '<Caption>ZZ MCP test form</Caption>');
    await step('import cloned form', 'sldev_import_form', { xml: clone, replace: formLeftOver }, (d) => expect(d.verified?.every((v) => v.saved && v.matches), JSON.stringify(d?.verified)));
    await step('import refuses overwrite', 'sldev_import_form', { xml: clone }, (d, text, r) => expect(r.isError && /already exists/.test(text), 'overwrote without replace'));
    const changed = clone.replace('<Caption>ZZ MCP test form</Caption>', '<Caption>ZZ MCP test form v2</Caption>');
    await step('replace form with backup', 'sldev_import_form', { xml: changed, replace: true }, (d) => expect(d.backups?.length === 1 && d.verified?.[0]?.caption === 'ZZ MCP test form v2', JSON.stringify(d)));
    await step('read site form back', 'sldev_export_form', { form: FORM, scope: 'site' }, (d) => expect(d.caption === 'ZZ MCP test form v2', d.caption));
    await step('delete site form with backup', 'sldev_delete_form', { form: FORM }, (d) => expect(d.deleted === true && Boolean(d.backup), JSON.stringify(d)));
  }

  // Extension class loop: export a lab assembly, import a renamed copy, change it, build, check in, reload.
  const exported = await step('export lab assembly XML', 'sldev_export_idos', { assemblies: 'ue_LabReportProof', saveAs: 'ido-exports/labproof.xml' }, (d) => expect(d.characters > 100, 'empty'));
  if (exported.data?.savedTo) {
    const xml = readFileSync(exported.data.savedTo, 'utf8').replace(/ue_LabReportProof/g, ASM);
    await step('import renamed assembly', 'sldev_import_idos', { xml, assemblies: ASM }, (d) => expect(d.readback?.[0]?.copies?.length > 0, JSON.stringify(d)));
    const before = await step('read new assembly', 'sldev_assembly_source', { assembly: ASM }, (d) => expect(d.sourceFiles.length > 0, 'no source'));
    const file = before.data?.sourceFiles?.find((s) => s.copy === 'production')?.file ?? before.data?.sourceFiles?.[0]?.file;
    const original = before.data?.source?.text ?? '';
    if (file && before.data?.source && before.data.source.nextOffset === undefined) {
      const marker = `// ZZ-MCP build test ${new Date().toISOString()}`;
      await step('build changed source and check in', 'sldev_build_assembly', { assembly: ASM, file, source: `${original}\n${marker}\n` }, (d) =>
        expect(d.productionHasNewCode === true, `production has new code: ${d.productionHasNewCode}; ${JSON.stringify(d.drift)}`)
      );
      await step('build a compile error stops before check-in', 'sldev_build_assembly', { assembly: ASM, file, source: `${original}\nthis is not C#\n` }, (d, text, r) => expect(r.isError && /build failed/i.test(text), text.slice(0, 200)));
      await step('assembly after failed build', 'sldev_assembly_source', { assembly: ASM }, (d) => `drift: ${JSON.stringify(d.drift)}`);
    } else {
      report.steps.push({ label: 'build skipped', verdict: 'FAIL', note: 'source longer than one page or missing' });
    }
  }
  await step('refresh caches', 'sldev_refresh_metadata', { what: ['idos', 'forms'] });

  // Report loop: the lab inventory report, same criteria as task 16.
  await step('run report and wait', 'sldev_run_report', {
    taskName: 'ue_LabInventoryReportViewer',
    parameters: 'SETVARVALUES(ItemStarting=~LIT~(AL-10000),ItemEnding=~LIT~(AL-10000),Whse=~LIT~())',
    waitSeconds: 120
  }, (d) => `task ${d.taskNumber}: ${d.task?.status} ${d.task?.error ?? ''} ${d.task?.reportOutput ?? ''} ${d.note ?? ''}`);

} finally {
  await client.close().catch(() => undefined);
}

// Cleanup with direct REST, now that the server's session is gone.
await signIn();
await removeTestObjects('cleanup');
report.finished = new Date().toISOString();
report.summary = report.steps.reduce((acc, s) => ({ ...acc, [s.verdict]: (acc[s.verdict] ?? 0) + 1 }), {});
save();
console.error(`Done: ${JSON.stringify(report.summary)}. Report: ${reportFile}`);
