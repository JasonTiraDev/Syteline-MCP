import { createHash, randomUUID } from 'node:crypto';
import { SytelineError, type SytelineClient } from '../syteline/client.js';
import { normalizeItems } from '../tools/common.js';
import { loadRows, quote, type Row } from '../tools/business.js';

/** Shared calls for the developer tools: metadata loads, positional method calls, FormSync. */

export const trim = (v: unknown) => String(v ?? '').trim();
export const flag = (v: unknown) => v === true || trim(v) === '1' || /^true$/i.test(trim(v));
export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Loads rows, paging with the bookmark. Metadata IDOs are on no deny list, so this goes straight through. */
export async function rows(client: SytelineClient, ido: string, properties: string[], filter: string, options: { orderBy?: string; max?: number } = {}): Promise<Row[]> {
  return (await loadRows(client, ido, properties, filter, options)).rows;
}

/** A custom load method's rows (recordCap 0 = all; FormSync's methods need it). */
export async function clmRows(client: SytelineClient, ido: string, properties: string[], method: string, parameters: string, recordCap = 0): Promise<Row[]> {
  const result = await client.json<{ Items?: unknown }>(`load/${encodeURIComponent(ido)}`, {
    query: { properties: properties.join(','), clm: method, clmParam: parameters, recordCap, readOnly: true }
  });
  return normalizeItems(result.Items);
}

export interface InvokeResult {
  returnValue: string;
  parameters: string[];
}

/** Calls an IDO method with positional string parameters. Throws, with the method's messages, when it returns non-zero. */
export async function invoke(client: SytelineClient, ido: string, method: string, parameters: string[], options: { allowNonZero?: boolean } = {}): Promise<InvokeResult> {
  const result = await client.json<{ ReturnValue?: unknown; Parameters?: unknown[] }>(`invoke/${encodeURIComponent(ido)}`, {
    method: 'POST',
    query: { method },
    json: parameters
  });
  const out = (result.Parameters ?? []).map((p) => (p == null ? '' : String(p)));
  const returnValue = trim(result.ReturnValue);
  if (!options.allowNonZero && returnValue && returnValue !== '0' && /^-?\d+$/.test(returnValue)) {
    const messages = out.filter((p) => /[a-z]{2,}\s/i.test(p));
    throw new SytelineError(`${ido}.${method} returned ${returnValue}: ${messages.join(' | ') || 'no message'}`);
  }
  return { returnValue, parameters: out };
}

/** One UpdateCollection row that FormSync reads as a command or a selection (Action 1, every value a string). */
function formSyncRow(values: Record<string, string | number>) {
  return { Action: 1, Properties: Object.entries(values).map(([Name, v]) => ({ Name, Value: String(v), Modified: true })) };
}

export interface FormSyncMessage {
  message: string;
  icon: string;
}

/** FormSync's messages for a session. Icon 16 is an error, 48 a warning, 64 information. */
export async function formSyncMessages(client: SytelineClient, session: string): Promise<FormSyncMessage[]> {
  const found = await clmRows(client, 'FormsAndObjects', ['DerMessage', 'DerMessageIcon'], 'GetErrorMessages', session);
  return found.map((r) => ({ message: trim(r.DerMessage), icon: trim(r.DerMessageIcon) }));
}

/** A FormSync session failed: an error or warning icon, or the "Cannot locate" lines it writes as information. */
export const formSyncFailed = (messages: FormSyncMessage[]) =>
  messages.filter((m) => m.icon === '16' || m.icon === '48' || m.message.startsWith('?') || /^Cannot locate/i.test(m.message));

/** FormSync scope codes for DerScopeType. */
export const SCOPES = { vendor: 0, site: 1 } as const;

export interface FormEntry {
  name: string;
  scope?: string;
  caption?: string;
  components: number;
}

/** The forms in a FormSync XML document: name, scope, caption and how many components each has. No XML library: FormSync writes plain, predictable XML. */
export function formsIn(xml: string): FormEntry[] {
  const forms: FormEntry[] = [];
  const pattern = /<Form\b([^>]*)>([\s\S]*?)<\/Form>/g;
  for (const m of xml.matchAll(pattern)) {
    const attrs = m[1]!;
    const body = m[2]!;
    forms.push({
      name: decodeXml(/\bName="([^"]*)"/.exec(attrs)?.[1] ?? ''),
      scope: /\bScope="([^"]*)"/.exec(attrs)?.[1],
      caption: (() => {
        const c = /<Caption>([\s\S]*?)<\/Caption>/.exec(body)?.[1];
        return c === undefined ? undefined : decodeXml(c);
      })(),
      components: (body.match(/<Component\b/g) ?? []).length
    });
  }
  return forms;
}

export const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/**
 * Exports a form as FormSync XML (DerProcessInformation 4103), the route proven on CSI 2026.8:
 * a command row plus a selection row, then the output read back in segments. A missing form can
 * come back as an empty document with Success, so the XML is checked for exactly that form.
 */
export async function exportForm(client: SytelineClient, name: string, scope: number): Promise<{ xml: string; messages: FormSyncMessage[] }> {
  const config = client.config.configName;
  const session = randomUUID();
  const head = { DerProcessInformation: 4103, DerObjectName: config, DerScopeNameStr: config, DerTargetExists: 0, DerFieldID: '', DerObjectType: '', DerMessage: session };
  const selection = { DerObjectName: name, DerObjectType: 1, DerScopeType: scope, DerScopeNameStr: '', DerTargetExists: 'False', DerFieldID: 0 };
  const result = await client.json<{ RefreshItems?: Array<{ Properties?: Array<{ Name: string; Value: unknown }> }> }>('update/FormsAndObjects', {
    method: 'POST',
    query: { refresh: true },
    json: { Changes: [formSyncRow(head), formSyncRow(selection)] }
  });
  const messages = await formSyncMessages(client, session);
  const failed = formSyncFailed(messages);
  if (failed.length) throw new SytelineError(`FormSync could not export ${name}: ${failed.map((m) => m.message).join(' | ')}`);
  const first = result.RefreshItems?.[0]?.Properties ?? [];
  const segments = Number(first.find((p) => p.Name === 'DerFieldID')?.Value ?? 0);
  if (!segments) throw new SytelineError(`FormSync returned no export for ${name}${messages.length ? `: ${messages.map((m) => m.message).join(' | ')}` : ''}. Check the form name and scope.`);
  const fragments: string[] = [];
  for (let segment = 0; segment < segments; segment++) {
    const part = await clmRows(client, 'FormsAndObjects', ['DerOutputText'], 'GetUtilitiesOutput', `${session},${segment}`);
    // Each row's text comes wrapped in one character either side.
    for (const r of part) fragments.push(String(r.DerOutputText ?? '').slice(1, -1));
  }
  const xml = fragments.join('').replace(/^﻿/, '');
  const forms = formsIn(xml);
  if (forms.length !== 1 || forms[0]!.name !== name) {
    throw new SytelineError(`The export did not contain exactly the form ${name} (found ${forms.map((f) => f.name).join(', ') || 'none'}). FormSync reports success for missing forms; check the name and scope (${scope === 0 ? 'vendor' : 'site'}).`);
  }
  return { xml, messages };
}

/** Whether a site-scope form already exists, through FormSync's own object tree. */
export async function siteFormExists(client: SytelineClient, name: string): Promise<boolean> {
  const config = client.config.configName;
  const found = await clmRows(client, 'FormsAndObjects', ['DerObjectName', 'DerScopeType'], 'TreeLoadObjects', `${config},${config},1,1,1,${name},Form,Site`);
  return found.some((r) => trim(r.DerObjectName) === name);
}

/**
 * Imports FormSync XML (DerProcessInformation 4104). The XML goes in 800-character chunks of
 * DerExplanation wrapped in @, then one selection row per form. DerTertiaryObjectName must be
 * empty for a form: "Forms" there makes FormSync look for a string table and save nothing.
 */
export async function importForms(client: SytelineClient, xml: string, forms: FormEntry[]): Promise<FormSyncMessage[]> {
  const config = client.config.configName;
  const session = randomUUID();
  const changes = [];
  for (let pos = 0; pos < xml.length; pos += 800) {
    changes.push(formSyncRow({ DerProcessInformation: 4104, DerMessage: session, DerSecondaryObjectName: config, DerObjectName: '', DerExplanation: `@${xml.slice(pos, pos + 800)}@` }));
  }
  for (const f of forms) changes.push(formSyncRow({ DerObjectName: f.name, DerObjectType: 1, DerScopeType: 1, DerScopeNameStr: '', DerTertiaryObjectName: '' }));
  await client.json('update/FormsAndObjects', { method: 'POST', query: { refresh: true }, json: { Changes: changes } });
  const messages = await formSyncMessages(client, session);
  const failed = formSyncFailed(messages);
  if (failed.length) throw new SytelineError(`FormSync did not import the form: ${failed.map((m) => m.message).join(' | ')}`);
  return messages;
}

/** The SyteLine user for check-out and check-in: the signed-in user, or SYTELINE_DEV_USER through the gateway. */
export function developerUser(client: SytelineClient): string {
  const user = process.env.SYTELINE_DEV_USER?.trim() || client.config.username;
  if (!user) throw new SytelineError('Check-out and check-in need a SyteLine user name. Through the ION API gateway, set SYTELINE_DEV_USER to the SyteLine user the .ionapi service account maps to.');
  return user;
}

export { quote, normalizeItems };
export type { Row };

/**
 * Deletes a site-scope form through FormSync (DerProcessInformation 4097), the call the Developer
 * Workspace's removal uses (LifecycleManager.RemoveObject): a command row plus one selection row.
 */
export async function deleteSiteForm(client: SytelineClient, name: string): Promise<FormSyncMessage[]> {
  const config = client.config.configName;
  const session = randomUUID();
  const head = { DerProcessInformation: 4097, DerMessage: session, DerObjectName: config, DerScopeNameStr: config, DerTargetExists: 0, DerFieldID: '', DerObjectType: '' };
  const selection = { DerObjectName: name, DerObjectType: 1, DerScopeType: SCOPES.site, DerScopeNameStr: '', DerFieldID: 1, DerTargetExists: 'False' };
  await client.json('update/FormsAndObjects', { method: 'POST', query: { refresh: true }, json: { Changes: [formSyncRow(head), formSyncRow(selection)] } });
  const messages = await formSyncMessages(client, session);
  const failed = formSyncFailed(messages);
  if (failed.length) throw new SytelineError(`FormSync could not delete ${name}: ${failed.map((m) => m.message).join(' | ')}`);
  return messages;
}

/** FormSync object type codes (DerObjectType), from Mongoose's ObjectType enum. */
export const FORMSYNC_TYPES = { form: 1, validator: 5, script: 6, string: 7, menu: 8, propertyClassExtension: 9, componentClass: 13, webElement: 18 } as const;
export type FormSyncKind = keyof typeof FORMSYNC_TYPES;
export interface FormSyncObject {
  kind: FormSyncKind;
  name: string;
  /** 0 vendor, 1 site. */
  scope: number;
}
const ELEMENT_OF: Record<FormSyncKind, string> = { form: 'Form', validator: 'Validator', script: 'Script', string: 'String', menu: 'Menu', propertyClassExtension: 'PropertyClassExtension', componentClass: 'ComponentClass', webElement: 'WebUserControlElement' };
const KIND_OF_SECTION = Object.fromEntries(Object.entries(FORMSYNC_TYPES).map(([k, v]) => [String(v), k as FormSyncKind]));

export interface FormSyncEntry extends FormSyncObject {
  /** The object's own XML element, for reference scanning and hashing. */
  body: string;
}

/** Every object in a FormSync export, by section (Forms Type="1", Strings Type="7", ...). */
export function formSyncObjectsIn(xml: string): FormSyncEntry[] {
  const found: FormSyncEntry[] = [];
  for (const section of xml.matchAll(/<(\w+) Type="(\d+)">([\s\S]*?)\n {3}<\/\1>/g)) {
    const kind = KIND_OF_SECTION[section[2]!];
    if (!kind) continue;
    const element = ELEMENT_OF[kind];
    // Objects sit one level in (6 spaces); nested elements of the same name (a String's text) are deeper.
    for (const m of section[3]!.matchAll(new RegExp(`\\n {6}<${element} Name="([^"]*)" Scope="(\\d+)"[^>]*>([\\s\\S]*?)\\n {6}</${element}>`, 'g'))) {
      found.push({ kind, name: decodeXml(m[1]!), scope: Number(m[2]), body: m[0] });
    }
    for (const m of section[3]!.matchAll(new RegExp(`\\n {6}<${element} Name="([^"]*)" Scope="(\\d+)"[^>]*/>`, 'g'))) found.push({ kind, name: decodeXml(m[1]!), scope: Number(m[2]), body: m[0] });
  }
  return found;
}

/** Exports several FormSync objects of any type in one session. Missing objects are simply absent from the XML. */
export async function exportObjects(client: SytelineClient, objects: FormSyncObject[]): Promise<{ xml: string; found: FormSyncEntry[]; messages: FormSyncMessage[] }> {
  if (!objects.length) return { xml: '', found: [], messages: [] };
  const config = client.config.configName;
  const session = randomUUID();
  const changes = [formSyncRow({ DerProcessInformation: 4103, DerObjectName: config, DerScopeNameStr: config, DerTargetExists: 0, DerFieldID: '', DerObjectType: '', DerMessage: session })];
  for (const o of objects) changes.push(formSyncRow({ DerObjectName: o.name, DerObjectType: FORMSYNC_TYPES[o.kind], DerScopeType: o.scope, DerScopeNameStr: '', DerTargetExists: 'False', DerFieldID: 0 }));
  const result = await client.json<{ RefreshItems?: Array<{ Properties?: Array<{ Name: string; Value: unknown }> }> }>('update/FormsAndObjects', { method: 'POST', query: { refresh: true }, json: { Changes: changes } });
  const messages = await formSyncMessages(client, session);
  const segments = Number(result.RefreshItems?.[0]?.Properties?.find((p) => p.Name === 'DerFieldID')?.Value ?? 0);
  const fragments: string[] = [];
  for (let segment = 0; segment < segments; segment++) {
    for (const r of await clmRows(client, 'FormsAndObjects', ['DerOutputText'], 'GetUtilitiesOutput', `${session},${segment}`)) fragments.push(String(r.DerOutputText ?? '').slice(1, -1));
  }
  const xml = fragments.join('').replace(/^﻿/, '');
  return { xml, found: formSyncObjectsIn(xml), messages };
}

/**
 * Imports FormSync XML holding objects of any type (4104), one selection row per object, at the scope
 * given. A string's selection row names its string table in DerTertiaryObjectName; a form's leaves it empty.
 */
export async function importObjects(client: SytelineClient, xml: string, objects: Array<FormSyncObject & { stringTable?: string }>): Promise<FormSyncMessage[]> {
  const config = client.config.configName;
  const session = randomUUID();
  const changes = [];
  for (let pos = 0; pos < xml.length; pos += 800) {
    changes.push(formSyncRow({ DerProcessInformation: 4104, DerMessage: session, DerSecondaryObjectName: config, DerObjectName: '', DerExplanation: `@${xml.slice(pos, pos + 800)}@` }));
  }
  for (const o of objects) {
    changes.push(formSyncRow({ DerObjectName: o.name, DerObjectType: FORMSYNC_TYPES[o.kind], DerScopeType: o.scope, DerScopeNameStr: '', DerTertiaryObjectName: o.kind === 'string' ? (o.stringTable ?? 'Strings') : '' }));
  }
  await client.json('update/FormsAndObjects', { method: 'POST', query: { refresh: true }, json: { Changes: changes } });
  const messages = await formSyncMessages(client, session);
  const failed = formSyncFailed(messages);
  if (failed.length) throw new SytelineError(`FormSync did not import everything: ${failed.map((m) => m.message).join(' | ')}`);
  return messages;
}
