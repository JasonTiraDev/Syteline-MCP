/**
 * Moving a mod: find everything a form, IDO, extension class or event needs (its closure), export it as
 * one package with a manifest, and import the package into another configuration in dependency order.
 *
 * Customizations are told apart from stock objects in two ways: a FormSync object is custom when it
 * exists at site scope, or carries a custom prefix and exists at vendor scope; an IDO, assembly, event or
 * task is custom when its name carries a custom prefix. Stock objects the mod uses are listed as
 * prerequisites, which the target must already have. What a static scan cannot see (names built at run
 * time, SQL objects) is listed for review.
 */
import { createHash } from 'node:crypto';
import { SytelineError, type SytelineClient } from '../syteline/client.js';
import { type FormSyncEntry, type FormSyncKind, type FormSyncObject, FORMSYNC_TYPES, clmRows, exportObjects, invoke, quote, rows, trim } from './live.js';

export type ModKind = FormSyncKind | 'ido' | 'assembly' | 'idoPropertyClass' | 'project' | 'uetClass' | 'event' | 'taskDefinition' | 'storedProcedure' | 'table';
export type Decision = 'include' | 'prerequisite' | 'review';

export interface ModItem {
  kind: ModKind;
  name: string;
  decision: Decision;
  /** FormSync objects: 0 vendor, 1 site, as found on the source. */
  scope?: number;
  reasons: string[];
  /** IDO project, table name for a UET class, and so on. */
  detail?: Record<string, unknown>;
}

export interface Reference {
  kind: ModKind;
  name: string;
  why: string;
  /** A guess from a name in text: dropped quietly when no such object exists. */
  soft?: boolean;
}

const FORMSYNC_KINDS = new Set<ModKind>(Object.keys(FORMSYNC_TYPES) as FormSyncKind[]);
export const isFormSyncKind = (k: ModKind): k is FormSyncKind => FORMSYNC_KINDS.has(k);

/** Import order: what an object needs comes before it. */
export const IMPORT_ORDER: ModKind[] = ['uetClass', 'table', 'storedProcedure', 'project', 'string', 'menu', 'script', 'validator', 'propertyClassExtension', 'componentClass', 'webElement', 'idoPropertyClass', 'assembly', 'ido', 'form', 'event', 'taskDefinition'];

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const STRING_ID = /^[sfm][A-Z0-9&][^\s(),=]*$/;
const add = (out: Reference[], kind: ModKind, name: string | undefined, why: string, soft = false) => {
  const n = name?.trim();
  if (n && /^[\w&/.\- ]{1,128}$/.test(n)) out.push({ kind, name: n, why, ...(soft ? { soft } : {}) });
};
/** The string IDs in a caption-like value: sFoo, FORMAT(sFoo), or nothing for literal text. */
function stringsIn(value: string): string[] {
  const v = decode(value).trim();
  if (STRING_ID.test(v)) return [v];
  return [...v.matchAll(/\bFORMAT\(\s*([sfm][A-Z0-9&][^\s(),]*)/g)].map((m) => m[1]!);
}
/** The IDO named at the start of a data source spec: "SL.SLItems( ... )", "STDOLE MGCore.SLSites(...)", "SLUMs". */
function idoOfSpec(spec: string): string | undefined {
  const m = /^\s*(?:STDOLE\s+)?(?:\w+\.)?([A-Za-z]\w*)\s*(?:\(|$)/.exec(decode(spec));
  return m && !/^(V|P|FP|GC|INLINE|LIST)$/i.test(m[1]!) ? m[1] : undefined;
}

/** References in one FormSync object's XML: forms it opens, IDOs it reads and calls, strings, validators, menus, classes, scripts and events. */
export function formSyncReferences(body: string, owner: string): Reference[] {
  const out: Reference[] = [];
  const tag = (t: string) => [...body.matchAll(new RegExp(`<${t}>([^<]*)</${t}>`, 'g'))].map((m) => decode(m[1]!));
  for (const v of [...tag('Caption'), ...tag('EffectiveCaption'), ...tag('Name').filter((n) => STRING_ID.test(n))]) for (const s of stringsIn(v)) add(out, 'string', s, `Caption in ${owner}`);
  for (const m of body.matchAll(/\b(?:ERRORMESSAGE|SUCCESSMESSAGE|MESSAGE)\(\s*([sfm][A-Z0-9][^\s(),]*)/g)) add(out, 'string', m[1], `Message in ${owner}`);
  for (const v of tag('Validators')) for (const part of v.split(',')) add(out, 'validator', part.split('(')[0], `Validator on ${owner}`);
  for (const v of tag('MenuName')) add(out, 'menu', v, `Menu on ${owner}`);
  for (const v of tag('PropertyClassName')) add(out, 'propertyClassExtension', v, `Property class on ${owner}`);
  for (const v of tag('ComponentClassName')) add(out, 'componentClass', v, `Component class on ${owner}`);
  for (const t of ['PrimaryDataSource', 'ComboListSource', 'ListSource']) for (const v of tag(t)) add(out, 'ido', idoOfSpec(v), `${t} of ${owner}`);
  for (const t of ['MaintainFromSpec', 'FindFromSpec', 'FilterFormSpec']) for (const v of tag(t)) add(out, 'form', /^\s*(\w+)/.exec(v)?.[1], `${t} of ${owner}`);
  // Event handler responses: 0 calls an IDO method, 3/6/7 open a form.
  for (const m of body.matchAll(/<ResponseType>(\d+)<\/ResponseType>\s*<Response>([^<]*)<\/Response>/g)) {
    const [type, response] = [m[1]!, decode(m[2]!)];
    if (type === '0') {
      const call = /^\s*(?:\w+\.)?([A-Za-z]\w*)\.(\w+)\s*\(/.exec(response);
      if (call) add(out, 'ido', call[1], `${owner} calls ${call[1]}.${call[2]}`);
    } else if (type === '3' || type === '6' || type === '7') add(out, 'form', /^\s*(\w+)/.exec(response)?.[1], `Opened by ${owner}`);
  }
  // Data source specs in form variables (fds_*): "Ido.LoadMethod( ... )", "OBJECT2( Ido.Method(...) )", "Server.Ido( ... )".
  for (const m of body.matchAll(/<Variable Name="fds\w*"[^>]*>[\s\S]*?<\/Variable>|<Variable>\s*<Name>fds\w*<\/Name>[\s\S]*?<\/Variable>/g)) {
    for (const call of decode(m[0]).matchAll(/\b([A-Za-z]\w*)\.([A-Za-z]\w*)\s*\(/g)) {
      add(out, 'ido', call[1], `Data source of ${owner}`, true);
      add(out, 'ido', call[2], `Data source of ${owner}`, true);
    }
  }
  for (const m of body.matchAll(/METADATA\(\)([^)<\s]+)/g)) add(out, 'webElement', m[1], `Web element used by ${owner}`);
  for (const m of body.matchAll(/CallGlobalScript\(\s*"(\w+)"/g)) add(out, 'script', m[1], `Global script called by ${owner}`);
  out.push(...codeReferences(body, owner));
  return out;
}

/** References in C#/VB source or script text: IDOs loaded or invoked, events fired, SQL objects. */
export function codeReferences(code: string, owner: string): Reference[] {
  const out: Reference[] = [];
  const text = decode(code);
  for (const m of text.matchAll(/\b(?:LoadCollection|LoadCollectionRequestData|UpdateCollectionRequestData|InvokeRequestData|Invoke|IDOName\s*=)\s*\(?\s*"([A-Za-z]\w*)"/g)) add(out, 'ido', m[1], `Used in code of ${owner}`);
  for (const m of text.matchAll(/\bFireEvent\w*\s*\(\s*"(\w+)"/g)) add(out, 'event', m[1], `Fired by ${owner}`);
  for (const m of text.matchAll(/\bCREATE\s+TABLE\s+(?:\[?dbo\]?\.)?\[?(\w+)/gi)) add(out, 'table', m[1], `Created by ${owner}`);
  for (const m of text.matchAll(/\bCommandText\s*=\s*"(\w+)"/g)) add(out, 'storedProcedure', m[1], `Called by ${owner}`);
  for (const m of text.matchAll(/\bEXEC(?:UTE)?\s+(?:\[?dbo\]?\.)?\[?(\w+)/gi)) add(out, 'storedProcedure', m[1], `Called by ${owner}`);
  return out;
}

export interface PlanOptions {
  /** Name prefixes that mark a customization. Default ue_. */
  prefixes: string[];
  /** Most objects in a plan before it stops (no partial plan). */
  maxItems?: number;
}
export interface Plan {
  roots: Array<{ kind: ModKind; name: string }>;
  items: ModItem[];
  review: string[];
  /** FormSync XML for every included FormSync object, from the plan's own exports. */
  formSync: FormSyncEntry[];
}

const keyOf = (kind: ModKind, name: string) => `${kind}|${name.toLowerCase()}`;

/** Walks from the roots to everything they need, over the live connection. */
export async function planMove(client: SytelineClient, roots: Array<{ kind: ModKind; name: string }>, options: PlanOptions): Promise<Plan> {
  const prefixes = options.prefixes.map((p) => p.toLowerCase());
  const custom = (name: string) => prefixes.some((p) => name.toLowerCase().startsWith(p));
  const max = options.maxItems ?? 400;
  const items = new Map<string, ModItem>();
  const review: string[] = [];
  const formSync: FormSyncEntry[] = [];
  const pending: Reference[] = roots.map((r) => ({ ...r, why: 'Selected' }));
  const record = (kind: ModKind, name: string, decision: Decision, why: string, extra: Partial<ModItem> = {}) => {
    const key = keyOf(kind, name);
    const existing = items.get(key);
    if (existing) {
      if (!existing.reasons.includes(why) && existing.reasons.length < 8) existing.reasons.push(why);
      return existing;
    }
    if (items.size >= max) throw new SytelineError(`The mod needs more than ${max} objects. Start from fewer roots, or raise maxItems. No partial plan is returned.`);
    const item: ModItem = { kind, name, decision, reasons: [why], ...extra };
    items.set(key, item);
    return item;
  };
  const seen = new Set<string>();
  const usedUetColumns = new Set<string>();
  const idosToScanForUet = new Set<string>();

  while (pending.length) {
    const batch = pending.splice(0).filter((r) => {
      const key = keyOf(r.kind, r.name);
      if (seen.has(key)) {
        const item = items.get(key);
        if (item && !item.reasons.includes(r.why) && item.reasons.length < 8) item.reasons.push(r.why);
        return false;
      }
      seen.add(key);
      return true;
    });
    // FormSync objects: one export at site scope for the batch, then vendor scope for custom names not found.
    const fsRefs = batch.filter((r) => isFormSyncKind(r.kind));
    if (fsRefs.length) {
      const site = await exportObjects(client, fsRefs.map((r) => ({ kind: r.kind as FormSyncKind, name: r.name, scope: 1 })));
      const at = (found: FormSyncEntry[], r: Reference) => found.find((f) => f.kind === r.kind && f.name.toLowerCase() === r.name.toLowerCase());
      const missing = fsRefs.filter((r) => !at(site.found, r));
      const vendorTry = missing.filter((r) => custom(r.name) || roots.some((x) => x.kind === r.kind && x.name.toLowerCase() === r.name.toLowerCase()));
      const vendor = await exportObjects(client, vendorTry.map((r) => ({ kind: r.kind as FormSyncKind, name: r.name, scope: 0 })));
      for (const r of fsRefs) {
        const entry = at(site.found, r) ?? at(vendor.found, r);
        if (!entry) {
          if (!r.soft) record(r.kind, r.name, custom(r.name) ? 'review' : 'prerequisite', custom(r.name) ? `${r.why}; not found at site or vendor scope` : r.why);
          continue;
        }
        if (entry.scope === 0 && !custom(r.name) && !roots.some((x) => x.kind === r.kind && x.name.toLowerCase() === r.name.toLowerCase())) {
          record(r.kind, r.name, 'prerequisite', r.why);
          continue;
        }
        const item = record(r.kind, entry.name, 'include', r.why, { scope: entry.scope });
        if (entry.kind === 'string') item.detail = { table: /<TableName>([^<]*)<\/TableName>/.exec(entry.body)?.[1] ?? 'Strings' };
        formSync.push(entry);
        for (const ref of formSyncReferences(entry.body, `${entry.kind} ${entry.name}`)) pending.push(ref);
        // Any custom-prefixed name in the object (scripts, variables) may be an IDO or a form it uses.
        for (const t of new Set([...entry.body.matchAll(/\b([A-Za-z]\w*)\b/g)].map((m) => m[1]!).filter((n) => custom(n) && n.toLowerCase() !== entry.name.toLowerCase()))) {
          pending.push({ kind: 'ido', name: t, why: `Named in ${entry.kind} ${entry.name}`, soft: true });
          if (entry.kind === 'form') pending.push({ kind: 'form', name: t, why: `Named in form ${entry.name}`, soft: true });
        }
        for (const m of entry.body.matchAll(/<DataSource>object\.(\w+)<\/DataSource>/g)) if (/^uf_/i.test(m[1]!)) usedUetColumns.add(m[1]!.toLowerCase());
      }
    }
    for (const r of batch.filter((x) => !isFormSyncKind(x.kind))) {
      if (r.kind === 'ido') {
        const [row] = await rows(client, 'IdoCollections', ['CollectionName', 'ServerName', 'CustomAssemblyName', 'Extends', 'ExtClassName'], `CollectionName = ${quote(r.name)} AND DevelopmentFlag = 0`, { max: 1 });
        if (!row) {
          if (!r.soft) record('ido', r.name, 'review', `${r.why}; no checked-in IDO by that name`);
          continue;
        }
        const name = trim(row.CollectionName);
        idosToScanForUet.add(name);
        if (!custom(name)) {
          record('ido', name, 'prerequisite', r.why);
          continue;
        }
        const project = trim(row.ServerName);
        record('ido', name, 'include', r.why, { detail: { project } });
        pending.push({ kind: 'project', name: project, why: `Project of ${name}` });
        if (trim(row.CustomAssemblyName)) pending.push({ kind: 'assembly', name: trim(row.CustomAssemblyName), why: `Extension class of ${name}` });
        if (trim(row.Extends)) pending.push({ kind: 'ido', name: trim(row.Extends), why: `Base IDO of ${name}` });
        const props = await rows(client, 'IdoProperties', ['PropertyName', 'PropertyClass', 'LabelStringID', 'Validators', 'DomainIDOName', 'SubCollectionName', 'ColumnName', 'BaseCollectionName'], `CollectionName = ${quote(name)} AND DevelopmentFlag = 0`, { max: 2000 });
        for (const p of props.filter((x) => !trim(x.BaseCollectionName) || trim(x.BaseCollectionName).toLowerCase() === name.toLowerCase())) {
          if (trim(p.PropertyClass)) pending.push({ kind: 'idoPropertyClass', name: trim(p.PropertyClass), why: `Property class of ${name}.${trim(p.PropertyName)}` });
          for (const s of stringsIn(trim(p.LabelStringID))) pending.push({ kind: 'string', name: s, why: `Label of ${name}.${trim(p.PropertyName)}` });
          for (const v of trim(p.Validators).split(',')) if (v.trim()) pending.push({ kind: 'validator', name: v.split('(')[0]!.trim(), why: `Validator on ${name}.${trim(p.PropertyName)}` });
          for (const t of ['DomainIDOName', 'SubCollectionName'] as const) if (trim(p[t])) pending.push({ kind: 'ido', name: trim(p[t]), why: `${t} of ${name}.${trim(p.PropertyName)}` });
          if (/^uf_/i.test(trim(p.ColumnName))) usedUetColumns.add(trim(p.ColumnName).toLowerCase());
        }
        const methods = await rows(client, 'IdoMethods', ['MethodName', 'MethodType', 'StoredProcName'], `CollectionName = ${quote(name)} AND DevelopmentFlag = 0`, { max: 1000 });
        for (const m of methods) if (trim(m.StoredProcName)) pending.push({ kind: 'storedProcedure', name: trim(m.StoredProcName), why: `Method ${name}.${trim(m.MethodName)}` });
        const tables = await rows(client, 'IdoTables', ['TableName'], `CollectionName = ${quote(name)} AND DevelopmentFlag = 0`, { max: 50 });
        for (const t of tables) if (custom(trim(t.TableName))) pending.push({ kind: 'table', name: trim(t.TableName), why: `Table of ${name}` });
      } else if (r.kind === 'assembly') {
        const [row] = await rows(client, 'IdoCustomAssemblies', ['AssemblyName'], `AssemblyName = ${quote(r.name)} AND DevelopmentFlag = 0`, { max: 1 });
        if (!row) {
          record('assembly', r.name, 'review', `${r.why}; no checked-in assembly by that name`);
          continue;
        }
        if (!custom(r.name)) {
          record('assembly', r.name, 'prerequisite', r.why);
          continue;
        }
        record('assembly', trim(row.AssemblyName), 'include', r.why);
        const sources = await rows(client, 'IdoCustomAssemblySources', ['FileName', 'SourceCode', 'DevelopmentFlag'], `AssemblyName = ${quote(r.name)}`, { max: 100 });
        const prod = sources.filter((s) => trim(s.DevelopmentFlag) === '0');
        const code = (prod.length ? prod : sources).map((s) => String(s.SourceCode ?? '')).join('\n');
        if (!code) review.push(`Assembly ${r.name}: no source to scan, so what it calls is unknown.`);
        for (const ref of codeReferences(code, `assembly ${r.name}`)) if (ref.kind !== 'ido' || ref.name.toLowerCase() !== r.name.toLowerCase()) pending.push(ref);
      } else if (r.kind === 'project' || r.kind === 'idoPropertyClass') {
        record(r.kind, r.name, custom(r.name) ? 'include' : 'prerequisite', r.why);
      } else if (r.kind === 'event') {
        const [row] = await rows(client, 'Events', ['EventName'], `EventName = ${quote(r.name)}`, { max: 1 });
        if (!row) {
          record('event', r.name, 'review', `${r.why}; no event by that name`);
          continue;
        }
        if (!custom(r.name)) {
          record('event', r.name, 'prerequisite', r.why);
          continue;
        }
        const handlers = await rows(client, 'EventHandlers', ['EventName', 'Sequence', 'Description', 'Active'], `EventName = ${quote(r.name)}`, { max: 100 });
        const actions = await rows(client, 'EventActions', ['EventName', 'EventHandlerSequence', 'Sequence', 'ActionType', 'Parameters'], `EventName = ${quote(r.name)}`, { max: 500 });
        record('event', r.name, 'include', r.why, { detail: { handlers: handlers.length, actions: actions.length } });
        for (const a of actions) {
          const p = String(a.Parameters ?? '');
          for (const m of p.matchAll(/\bIDO\s*\(\s*"?(\w+)"?\s*\)/gi)) pending.push({ kind: 'ido', name: m[1]!, why: `Action of event ${r.name}` });
          for (const m of p.matchAll(/\bEVENT(?:NAME)?\s*\(\s*"?(\w+)"?\s*\)/gi)) pending.push({ kind: 'event', name: m[1]!, why: `Action of event ${r.name}` });
        }
      } else if (r.kind === 'taskDefinition') {
        const [row] = await rows(client, 'BGTaskDefinitions', ['TaskName', 'TaskExecutable', 'TaskTypeCode'], `TaskName = ${quote(r.name)}`, { max: 1 });
        if (!row) {
          record('taskDefinition', r.name, 'review', `${r.why}; no task definition by that name`);
          continue;
        }
        record('taskDefinition', r.name, custom(r.name) ? 'include' : 'prerequisite', r.why, { detail: { executable: trim(row.TaskExecutable), type: trim(row.TaskTypeCode) } });
        const exe = /^(\w+)\.\w+$/.exec(trim(row.TaskExecutable));
        if (custom(r.name) && exe) pending.push({ kind: 'ido', name: exe[1]!, why: `Executable of task ${r.name}` });
      } else if (r.kind === 'table' || r.kind === 'storedProcedure') {
        record(r.kind, r.name, custom(r.name) ? 'review' : 'prerequisite', custom(r.name) ? `${r.why}; SQL objects move through your SQL deployment, not this package` : r.why);
      } else if (r.kind === 'uetClass') {
        record('uetClass', r.name, 'include', r.why);
      }
    }
    // User extended tables, once the IDOs are known: classes attached to their tables that hold a column the mod uses.
    if (!pending.length && idosToScanForUet.size) {
      const idos = [...idosToScanForUet];
      idosToScanForUet.clear();
      if (!usedUetColumns.size) continue;
      const tables = new Set<string>();
      for (const ido of idos) for (const t of await rows(client, 'IdoTables', ['TableName'], `CollectionName = ${quote(ido)} AND DevelopmentFlag = 0`, { max: 50 })) tables.add(trim(t.TableName));
      if (!tables.size) continue;
      const attached = await rows(client, 'TableClasses', ['TableName', 'ClassName', 'Active'], [...tables].map((t) => `TableName = ${quote(t)}`).join(' OR '), { max: 500 });
      for (const a of attached) {
        const cls = trim(a.ClassName);
        const fields = await rows(client, 'UserClassFlds', ['ClassName', 'FldName'], `ClassName = ${quote(cls)}`, { max: 500 });
        const used = fields.map((f) => trim(f.FldName)).filter((f) => usedUetColumns.has(f.toLowerCase()));
        if (!used.length) continue;
        const item = record('uetClass', cls, 'include', `Holds ${used.join(', ')} used by the mod`);
        const detail = (item.detail ??= { tables: [] as string[], fields: fields.map((f) => trim(f.FldName)) }) as { tables: string[] };
        if (!detail.tables.includes(trim(a.TableName))) detail.tables.push(trim(a.TableName));
      }
    }
  }
  review.push('Static references only: names built at run time, other prefixes, AES conditions, external files and SQL dependencies need a person to check.');
  const order = (k: ModKind) => IMPORT_ORDER.indexOf(k);
  const sorted = [...items.values()].sort((a, b) => (a.decision === b.decision ? 0 : a.decision === 'include' ? -1 : b.decision === 'include' ? 1 : 0) || order(a.kind) - order(b.kind) || a.name.localeCompare(b.name));
  return { roots, items: sorted, review, formSync };
}

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** FormSync XML holding just these objects, in one export document. */
export function formSyncDocument(entries: FormSyncEntry[]): string {
  const sections = new Map<FormSyncKind, string[]>();
  for (const e of entries) sections.set(e.kind, [...(sections.get(e.kind) ?? []), e.body.replace(/^\r?\n/, '')]);
  const plural: Record<FormSyncKind, string> = { form: 'Forms', validator: 'Validators', script: 'Scripts', string: 'Strings', menu: 'Menus', propertyClassExtension: 'PropertyClassExtensions', componentClass: 'ComponentClasses', webElement: 'WebUserControlElements' };
  const parts = ['<?xml version="1.0" encoding="utf-8"?>', '<FormsAndObjectsExport Version="010000">'];
  for (const kind of IMPORT_ORDER.filter(isFormSyncKind)) {
    const bodies = sections.get(kind);
    if (!bodies?.length) continue;
    parts.push(`   <${plural[kind]} Type="${FORMSYNC_TYPES[kind]}">`, ...bodies, `   </${plural[kind]}>`);
  }
  parts.push('</FormsAndObjectsExport>');
  return parts.join('\r\n');
}

/** Rows that describe UET classes, events and tasks, for the package's data.json. */
export async function definitionRows(client: SytelineClient, items: ModItem[]): Promise<Record<string, unknown[]>> {
  const included = (k: ModKind) => items.filter((i) => i.kind === k && i.decision === 'include').map((i) => i.name);
  const data: Record<string, unknown[]> = {};
  const grab = async (ido: string, props: string[], key: string, names: string[]) => {
    if (!names.length) return;
    data[ido] = await rows(client, ido, props, names.map((n) => `${key} = ${quote(n)}`).join(' OR '), { max: 5000 });
  };
  const classes = included('uetClass');
  await grab('UserClasses', ['ClassName', 'ClassLabel', 'ClassDesc', 'SysApply', 'SysDelete'], 'ClassName', classes);
  await grab('UserClassFlds', ['ClassName', 'FldName', 'SysApply', 'SysDelete'], 'ClassName', classes);
  await grab('TableClasses', ['TableName', 'ClassName', 'Active', 'AllowRecordAssoc', 'ExtendAllRecs', 'TableRule', 'SysApply', 'SysDelete'], 'ClassName', classes);
  const events = included('event');
  await grab('Events', ['EventName', 'Description', 'AccessAs'], 'EventName', events);
  await grab('EventHandlers', ['EventName', 'Sequence', 'Description', 'Active', 'AccessAs', 'AppliesToObjects', 'IgnoreFailure', 'KeepWithEventHandler', 'KeepWithSequence'], 'EventName', events);
  await grab('EventActions', ['EventName', 'EventHandlerSequence', 'Sequence', 'ActionType', 'Parameters', 'Description'], 'EventName', events);
  await grab('BGTaskDefinitions', ['TaskName', 'TaskDescription', 'TaskExecutable', 'TaskTypeCode', 'ExclusiveFlag', 'IsCancelable', 'MaxConcurrent', 'ReportType', 'PaperSize'], 'TaskName', included('taskDefinition'));
  return data;
}

/** IDO metadata XML for the included IDOs (grouped by project), property classes and assemblies. */
export async function idoDocuments(client: SytelineClient, items: ModItem[]): Promise<Array<{ project: string; idos: string; propertyClasses: string; assemblies: string; xml: string }>> {
  const included = items.filter((i) => i.decision === 'include');
  const byProject = new Map<string, string[]>();
  for (const i of included.filter((x) => x.kind === 'ido')) {
    const p = String(i.detail?.project ?? '');
    byProject.set(p, [...(byProject.get(p) ?? []), i.name]);
  }
  const propertyClasses = included.filter((i) => i.kind === 'idoPropertyClass').map((i) => i.name).join(',');
  const assemblies = included.filter((i) => i.kind === 'assembly').map((i) => i.name).join(',');
  const docs = [];
  const opt = (list: string) => (list ? '2' : '0');
  const groups = [...byProject.entries()];
  if (!groups.length && (propertyClasses || assemblies)) groups.push(['', []]);
  let first = true;
  for (const [project, idoNames] of groups) {
    const idos = idoNames.join(',');
    // Property classes and assemblies go with the first document only.
    const pc = first ? propertyClasses : '';
    const asm = first ? assemblies : '';
    first = false;
    const r = await invoke(client, 'IdoCollections', 'GenerateXml', [project, idos, pc, asm, opt(idos), opt(pc), opt(asm), '', '']);
    const xml = r.parameters[7] ?? '';
    if (!xml.trim()) throw new SytelineError(`GenerateXml returned nothing for project ${project || '(none)'}${r.parameters[8] ? `: ${r.parameters[8]}` : ''}.`);
    docs.push({ project, idos, propertyClasses: pc, assemblies: asm, xml });
  }
  return docs;
}

/** Re-reads FormSync objects on the current connection: which exist, at which scope. */
export async function existingFormSync(client: SytelineClient, objects: FormSyncObject[]): Promise<FormSyncEntry[]> {
  return (await exportObjects(client, objects)).found;
}

export { clmRows };
