#!/usr/bin/env node
// Read-only probe of the developer metadata IDOs, for building the dev server. Writes dev-probe-out/probe.json.
// Usage: node scripts/dev-probe.mjs  (reads SYTELINE_* from .env or the environment). Never prints credentials.
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ quiet: true });
const base = process.env.SYTELINE_BASE_URL.replace(/\/+$/, '');
const cfg = process.env.SYTELINE_CONFIG;
const out = {};
let token;
async function signIn() {
  const r = await fetch(`${base}/token/${encodeURIComponent(cfg)}`, { headers: { username: process.env.SYTELINE_USERNAME, password: process.env.SYTELINE_PASSWORD, Accept: 'application/json' } });
  const t = await r.text();
  try { token = JSON.parse(t).Token; } catch { token = t.replace(/"/g, ''); }
  if (!token) throw new Error('no token');
}
async function get(p, q = {}) {
  const u = new URL(`${base}/${p}`);
  for (const [k, v] of Object.entries(q)) if (v !== undefined) u.searchParams.set(k, String(v));
  const r = await fetch(u, { headers: { Authorization: token, 'X-Infor-MongooseConfig': cfg, Accept: 'application/json' } });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { status: r.status, text: text.slice(0, 500) }; }
}
const rows = (b) => (Array.isArray(b?.Items) ? b.Items.map((it) => (Array.isArray(it) ? Object.fromEntries(it.map((p) => [p.Name, p.Value])) : it)) : b);
const trimRow = (r) => (r && typeof r === 'object' ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}...[${v.length}]` : v])) : r);
async function info(ido) {
  const b = await get(`info/${ido}`);
  return { keys: b.Keys, props: (b.Properties ?? []).map((p) => [p.Name, p.DataType ?? p.ClrTypeName, p.ReadOnly ? 'ro' : '', p.Required ? 'req' : '', p.IsKey ? 'key' : ''].filter(Boolean).join(':')), raw: b.Properties ? undefined : b, sampleProp: b.Properties?.[0] };
}
async function load(ido, filter, cap = 5, props) {
  let properties = props;
  if (!properties) {
    const i = await get(`info/${ido}`);
    properties = (i.Properties ?? []).map((p) => p.Name).filter((n) => !/AssemblyImage|SourceCode|^Code$|FormData|Image$/i.test(n)).join(',');
  }
  const b = await get(`load/${ido}`, { properties, filter, recordCap: cap });
  const r = rows(b);
  return Array.isArray(r) ? r.map(trimRow) : r;
}
await signIn();
const metaIdos = ['IdoCollections', 'IdoProperties', 'IdoTables', 'IdoMethods', 'IdoMethodParameters', 'IdoCustomAssemblies', 'IdoCustomAssemblySources', 'IdoProjects', 'FormsAndObjects', 'ExtensionBundles', 'ExtensionBundleObjects', 'BGTaskHistories', 'ActiveBGTasks', 'BGTaskDefinitions', 'IdoEventHandlerAppliesToObjects', 'FileServerExtension'];
out.info = {};
for (const ido of metaIdos) out.info[ido] = await info(ido).catch((e) => String(e));
const methodIdos = ['IdoCustomAssemblies', 'IdoCustomAssemblySources', 'IdoProjects', 'FormsAndObjects', 'IdoCollections', 'SLJobQueues', 'BGTaskDefinitions', 'FileServerExtension', 'ExtensionBundles'];
const inList = methodIdos.map((n) => `'${n}'`).join(',');
out.methods = await load('IdoMethods', `CollectionName IN (${inList}) OR CollectionName LIKE 'ue_LabDev%'`, 500);
out.methodParams = await load('IdoMethodParameters', `CollectionName IN (${inList}) OR CollectionName LIKE 'ue_LabDev%'`, 3000);
out.samples = {
  collectionSLCoitems: await load('IdoCollections', "CollectionName = 'SLCoitems'", 2),
  tablesSLCoitems: await load('IdoTables', "CollectionName = 'SLCoitems'", 10),
  propsSLCoitems: await load('IdoProperties', "CollectionName = 'SLCoitems'", 5),
  methodsSLCos: await load('IdoMethods', "CollectionName = 'SLCos' AND MethodName = 'CalcUpdCOFreightChargeSp'", 2),
  paramsSLCos: await load('IdoMethodParameters', "CollectionName = 'SLCos' AND MethodName = 'CalcUpdCOFreightChargeSp'", 10),
  assemblies: await load('IdoCustomAssemblies', "AssemblyName LIKE 'ue_Lab%'", 10),
  assemblySources: await load('IdoCustomAssemblySources', "AssemblyName LIKE 'ue_Lab%'", 10),
  projects: await load('IdoProjects', "ProjectName LIKE 'ue_Lab%'", 5),
  formsAndObjects: await load('FormsAndObjects', undefined, 3),
  bundles: await load('ExtensionBundles', undefined, 5),
  bundleObjects: await load('ExtensionBundleObjects', undefined, 5),
  bgHistory: await load('BGTaskHistories', undefined, 3),
  ueLabDevIdos: await load('IdoCollections', "CollectionName LIKE 'ue_LabDev%' OR CollectionName LIKE 'ue_DW%'", 50, 'CollectionName,ExtClassName,CustomAssemblyName,ProjectName')
};
fs.mkdirSync('dev-probe-out', { recursive: true });
fs.writeFileSync(path.join('dev-probe-out', 'probe.json'), JSON.stringify(out, null, 1));
console.log('wrote dev-probe-out/probe.json', JSON.stringify(out).length, 'bytes');
