#!/usr/bin/env node
// Read-only probe for the "move a mod" tools: what form XML references, how FormSync exports each
// object type, and where UETs, AES events and task definitions live. Writes dev-probe-out/mod-probe.json.
// FormSync exports run as update sessions but change nothing. Never prints credentials.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config({ quiet: true });
const base = process.env.SYTELINE_BASE_URL.replace(/\/+$/, '');
const cfg = process.env.SYTELINE_CONFIG;
const out = { started: new Date().toISOString() };
let token;
{
  const r = await fetch(`${base}/token/${encodeURIComponent(cfg)}`, { headers: { username: process.env.SYTELINE_USERNAME, password: process.env.SYTELINE_PASSWORD, Accept: 'application/json' } });
  const t = await r.text();
  try { token = JSON.parse(t).Token; } catch { token = t.replace(/"/g, ''); }
}
const api = async (p, init = {}) => {
  const r = await fetch(`${base}/${p}`, { ...init, headers: { Authorization: token, 'X-Infor-MongooseConfig': cfg, Accept: 'application/json', 'Content-Type': 'application/json' } });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { status: r.status, text: text.slice(0, 400) }; }
};
const rows = (b) => (Array.isArray(b?.Items) ? b.Items.map((it) => (Array.isArray(it) ? Object.fromEntries(it.map((p) => [p.Name, p.Value])) : it)) : { error: b?.Message ?? b?.text ?? b });
const load = async (ido, props, filter, cap = 20, extra = {}) => rows(await api(`load/${ido}?${new URLSearchParams({ properties: props, ...(filter ? { filter } : {}), recordCap: String(cap), ...extra })}`));
const info = async (ido) => {
  const b = await api(`info/${ido}`);
  return b.Properties ? b.Properties.map((p) => p.Name).filter((n) => !/^UDF|^_/.test(n)) : { error: b.Message ?? b.text ?? 'no info' };
};
const row = (v) => ({ Action: 1, Properties: Object.entries(v).map(([Name, x]) => ({ Name, Value: String(x), Modified: true })) });
const clip = (s, n = 1500) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}...[${s.length}]` : s);

/** FormSync 4103 export of several objects in one session: [{name, type, scope}] */
async function exportObjects(objs) {
  const session = randomUUID();
  const changes = [row({ DerProcessInformation: 4103, DerObjectName: cfg, DerScopeNameStr: cfg, DerTargetExists: 0, DerFieldID: '', DerObjectType: '', DerMessage: session })];
  for (const o of objs) changes.push(row({ DerObjectName: o.name, DerObjectType: o.type, DerScopeType: o.scope, DerScopeNameStr: '', DerTargetExists: 'False', DerFieldID: 0 }));
  const res = await api('update/FormsAndObjects?refresh=true', { method: 'POST', body: JSON.stringify({ Changes: changes }) });
  const segs = Number(res.RefreshItems?.[0]?.Properties?.find((p) => p.Name === 'DerFieldID')?.Value ?? 0);
  let xml = '';
  for (let s = 0; s < segs; s++) for (const r of rows(await api(`load/FormsAndObjects?${new URLSearchParams({ properties: 'DerOutputText', clm: 'GetUtilitiesOutput', clmParam: `${session},${s}`, recordCap: '0', readOnly: 'true' })}`))) xml += String(r.DerOutputText ?? '').slice(1, -1);
  const messages = rows(await api(`load/FormsAndObjects?${new URLSearchParams({ properties: 'DerMessage,DerMessageIcon', clm: 'GetErrorMessages', clmParam: session, recordCap: '0', readOnly: 'true' })}`));
  return { success: res.Success, message: res.Message, segments: segs, chars: xml.length, xml, messages };
}
const tags = (xml) => {
  const c = {};
  for (const m of xml.matchAll(/<([A-Za-z]\w*)/g)) c[m[1]] = (c[m[1]] ?? 0) + 1;
  return c;
};
const sampleOf = (xml, tag, n = 3) => [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]{0,400}?</${tag}>`, 'g'))].slice(0, n).map((m) => m[0]);

// 1. Vendor forms with validators, scripts and component classes: element vocabulary and samples.
out.forms = {};
for (const name of ['Items', 'CustomerOrders']) {
  const e = await exportObjects([{ name, type: 1, scope: 0 }]);
  out.forms[name] = { chars: e.chars, messages: e.messages, tags: tags(e.xml) };
  for (const t of ['Validators', 'Validator', 'ComponentClassName', 'PropertyClassName', 'Caption', 'Response', 'ResponseType', 'Variable', 'ComboListSource', 'PrimaryDataSource', 'DataSource', 'Script', 'ScriptName', 'GlobalScript', 'StringTableName', 'Menu', 'MenuName', 'FindForm', 'ListSource'])
    out.forms[name][`sample_${t}`] = sampleOf(e.xml, t);
  out.forms[name].head = clip(e.xml, 600);
  if (name === 'Items') fs.writeFileSync('dev-probe-out/Items-form.xml', e.xml);
}
// 2. One object of each other FormSync type, picked from the Items form where possible.
const itemsXml = fs.readFileSync('dev-probe-out/Items-form.xml', 'utf8');
const firstText = (re) => re.exec(itemsXml)?.[1];
const picks = {
  string: firstText(/<Caption>(s[^<]+)<\/Caption>/),
  validator: firstText(/<Validator[^>]*>\s*<Name>([^<]+)</) ?? firstText(/<ValidatorName>([^<]+)</) ?? firstText(/<Validators>\s*<Validator>([^<]+)</),
  componentClass: firstText(/<ComponentClassName>([^<]+)</),
  propertyClass: firstText(/<PropertyClassName>([^<]+)</),
  menu: firstText(/<MenuName>([^<]+)</)
};
out.picks = picks;
const types = { string: 7, validator: 5, componentClass: 13, propertyClass: 9, menu: 8 };
out.typeExports = {};
for (const [k, type] of Object.entries(types)) {
  if (!picks[k]) { out.typeExports[k] = 'no sample name found'; continue; }
  const e = await exportObjects([{ name: picks[k], type, scope: 0 }]);
  out.typeExports[k] = { name: picks[k], type, success: e.success, message: e.message, chars: e.chars, messages: e.messages, xml: clip(e.xml, 1200) };
}
// Global scripts (type 6): take one name from the scripts list if the tree shows any.
// 3. Several objects of mixed types in one session.
const mixed = [{ name: 'UnitofMeasureCodes', type: 1, scope: 0 }];
if (picks.string) mixed.push({ name: picks.string, type: 7, scope: 0 });
if (picks.componentClass) mixed.push({ name: picks.componentClass, type: 13, scope: 0 });
const m = await exportObjects(mixed);
out.mixedExport = { objects: mixed, chars: m.chars, messages: m.messages, tags: Object.fromEntries(Object.entries(tags(m.xml)).filter(([t]) => /s$|^Form|^String|^Component/.test(t))), head: clip(m.xml, 400) };
// 4. TreeLoadObjects with other type words and an empty name.
out.tree = {};
for (const [word, name] of [['Form', ''], ['String', picks.string ?? ''], ['Strings', ''], ['Validator', ''], ['ComponentClass', ''], ['Script', ''], ['GlobalScript', ''], ['Menu', ''], ['Form', 'ue_%']]) {
  const r = await load('FormsAndObjects', 'DerObjectName,DerObjectType,DerScopeType,DerObjectTypeStr', '', 15, { clm: 'TreeLoadObjects', clmParam: `${cfg},${cfg},1,1,1,${name},${word},Site`, readOnly: 'true' });
  out.tree[`${word}|${name}`] = Array.isArray(r) ? { count: r.length, first: r.slice(0, 5) } : r;
}
// 5. Where UETs, AES events, task definitions, strings and validators live as IDOs.
const ido = await load('IdoCollections', 'CollectionName,ServerName', "DevelopmentFlag = 0 AND (CollectionName LIKE '%UserClass%' OR CollectionName LIKE '%UserDefined%' OR CollectionName LIKE '%TableClass%' OR CollectionName LIKE '%Uet%' OR CollectionName LIKE 'Event%' OR CollectionName LIKE '%String%' OR CollectionName LIKE '%Validator%' OR CollectionName LIKE '%ComponentClass%' OR CollectionName LIKE '%Script%' OR CollectionName LIKE 'UserIndex%')", 200);
out.metaIdos = Array.isArray(ido) ? ido.map((r) => `${r.CollectionName} (${r.ServerName})`) : ido;
out.metaInfo = {};
for (const n of ['TableClasses', 'UserClasses', 'UserClassFlds', 'UserDefinedFields', 'UserClassRelationships', 'EventHandlers', 'EventActions', 'Events', 'EventTriggers', 'BGTaskDefinitions']) out.metaInfo[n] = await info(n);
out.metaSamples = {
  tableClasses: await load('TableClasses', 'TableName,ClassName,Flag', '', 10),
  userClassFlds: await load('UserClassFlds', 'ClassName,FldName,Sequence', '', 10),
  eventHandlers: await load('EventHandlers', 'EventName,Sequence,Description,AppliesToObjects,Active', "EventName LIKE 'ue%'", 10)
};
// 6. Sandbox customizations to move in a live test: site forms and ue_ IDOs.
out.ueIdos = await load('IdoCollections', 'CollectionName,CustomAssemblyName,Extends,ServerName', "CollectionName LIKE 'ue[_]%' AND DevelopmentFlag = 0", 100);
out.finished = new Date().toISOString();
fs.writeFileSync('dev-probe-out/mod-probe.json', JSON.stringify(out, null, 1));
console.log('wrote dev-probe-out/mod-probe.json');
