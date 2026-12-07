import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../../syteline/client.js';
import { confirmWrite, fail, guarded, ok } from '../../tools/common.js';
import { type FormSyncKind, exportObjects, formSyncObjectsIn, importObjects, invoke, quote, rows } from '../live.js';
import { IMPORT_ORDER, type ModItem, type ModKind, definitionRows, formSyncDocument, idoDocuments, isFormSyncKind, planMove, sha256 } from '../mod.js';
import { stamped, type Workdir } from '../workdir.js';
import { refreshCaches } from './form-tools.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const KINDS = ['form', 'ido', 'assembly', 'event', 'taskDefinition', 'validator', 'string', 'menu', 'script', 'propertyClassExtension', 'componentClass', 'uetClass'] as const;
const rootSchema = z.object({ kind: z.enum(KINDS), name: z.string().min(1).max(128) });
const MANIFEST = 'manifest.json';

export interface ModManifest {
  format: 'syteline-dev-mod/1';
  name: string;
  createdAt: string;
  sourceConfig: string;
  prefixes: string[];
  roots: Array<{ kind: ModKind; name: string }>;
  items: ModItem[];
  files: Record<string, string>;
  idoDocuments: Array<{ file: string; project: string; idos: string; propertyClasses: string; assemblies: string }>;
  review: string[];
}

const counts = (items: ModItem[]) => {
  const c: Record<string, Record<string, number>> = {};
  for (const i of items) (c[i.decision] ??= {})[i.kind] = ((c[i.decision] ??= {})[i.kind] ?? 0) + 1;
  return c;
};
const prefixesOf = (p?: string) => (p ?? process.env.SYTELINE_DEV_PREFIXES ?? 'ue_').split(',').map((x) => x.trim()).filter(Boolean);
/** Steps a person does after an import: things this package carries as rows but does not apply. */
function manualSteps(items: ModItem[]): string[] {
  const inc = (k: ModKind) => items.filter((i) => i.kind === k && i.decision === 'include');
  const steps: string[] = [];
  for (const c of inc('uetClass')) steps.push(`User extended table: create class ${c.name} with fields ${(c.detail?.fields as string[] | undefined)?.join(', ') ?? '(see data.json)'}, attach it to ${(c.detail?.tables as string[] | undefined)?.join(', ') ?? 'its table'}, then run Impact Schema. The definitions are in data.json.`);
  for (const e of inc('event')) steps.push(`Event ${e.name}: create it with its ${e.detail?.handlers ?? 0} handlers and ${e.detail?.actions ?? 0} actions from data.json (Event Handlers form), or move it with an extension bundle.`);
  for (const t of inc('taskDefinition')) steps.push(`Background task ${t.name}: add it in Background Task Definitions from data.json.`);
  for (const r of items.filter((i) => i.decision === 'review' && (i.kind === 'table' || i.kind === 'storedProcedure'))) steps.push(`SQL ${r.kind === 'table' ? 'table' : 'procedure'} ${r.name}: deploy through your SQL process (the Developer Workspace can export procedures).`);
  return steps;
}

export function registerModTools(server: McpServer, client: SytelineClient, workdir: Workdir, options: { writes: boolean }): void {
  server.registerTool(
    'sldev_plan_move',
    {
      title: 'Plan moving a mod: everything it needs',
      description: [
        'Start from forms, IDOs, extension classes, events or tasks and walk to everything they need: forms they open, IDOs they read and call, strings, validators, menus, property and component classes, global scripts, extension classes, base IDOs, projects, IDO property classes, user extended table classes behind the fields they show, events they fire and the tasks that run them.',
        'Each object is include (a customization that moves with the mod), prerequisite (stock, the target must already have it) or review (a static scan could not settle it, or SQL that moves another way). Every object says why it is there. Read-only.',
        'A FormSync object is a customization when it exists at site scope, or carries a custom prefix at vendor scope; IDOs, assemblies, events and tasks when their names carry a custom prefix (prefixes, default SYTELINE_DEV_PREFIXES or ue_).'
      ].join('\n'),
      inputSchema: z.object({
        roots: z.array(rootSchema).min(1).max(20).describe('Where the mod starts, e.g. [{ kind: "form", name: "ue_MyForm" }].'),
        prefixes: z.string().optional().describe('Custom-name prefixes, comma-separated. Default SYTELINE_DEV_PREFIXES or ue_.'),
        showPrerequisites: z.boolean().optional().describe('List every stock prerequisite, not only counts. Default false.'),
        maxItems: z.number().int().min(10).max(2000).optional().describe('Stop past this many objects. Default 400.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_plan_move', async ({ roots, prefixes, showPrerequisites = false, maxItems }) => {
      const plan = await planMove(client, roots, { prefixes: prefixesOf(prefixes), maxItems });
      const strip = (i: ModItem) => ({ kind: i.kind, name: i.name, scope: i.scope === undefined ? undefined : i.scope === 1 ? 'site' : 'vendor', reasons: i.reasons, detail: i.detail });
      return ok({
        roots,
        counts: counts(plan.items),
        include: plan.items.filter((i) => i.decision === 'include').map(strip),
        review: [...plan.items.filter((i) => i.decision === 'review').map(strip), ...plan.review],
        prerequisites: showPrerequisites ? plan.items.filter((i) => i.decision === 'prerequisite').map(strip) : undefined,
        manualSteps: manualSteps(plan.items),
        next: 'sldev_export_mod writes this set as one package; sldev_import_mod brings it into a sandbox.'
      });
    })
  );

  server.registerTool(
    'sldev_export_mod',
    {
      title: 'Export a mod and everything it needs as one package',
      description: [
        'Plan the move (as sldev_plan_move) and write the package to the work folder: formsync.xml (forms, strings, validators, menus, scripts, property and component classes, in one FormSync document), ido-*.xml (IDOs, IDO property classes and extension classes, as IdoCollections.GenerateXml writes them), data.json (user extended table classes, events with their handlers and actions, task definitions) and manifest.json (every object, why it is included, and a SHA-256 for each file). Read-only on the tenant.'
      ].join('\n'),
      inputSchema: z.object({
        name: z.string().regex(/^[\w.-]{1,60}$/).describe('Package name, used for its folder.'),
        roots: z.array(rootSchema).min(1).max(20),
        prefixes: z.string().optional(),
        maxItems: z.number().int().min(10).max(2000).optional()
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_export_mod', async ({ name, roots, prefixes, maxItems }) => {
      const prefixList = prefixesOf(prefixes);
      const plan = await planMove(client, roots, { prefixes: prefixList, maxItems });
      const included = plan.items.filter((i) => i.decision === 'include');
      if (!included.length) return fail(`Nothing in that selection is a customization to move (prefixes ${prefixList.join(', ')}). Check the root names, or the prefixes.`);
      const folder = `mods/${stamped(name, '')}`;
      const files: Record<string, string> = {};
      const save = async (file: string, text: string) => {
        files[file] = sha256(text);
        return workdir.write(`${folder}/${file}`, text);
      };
      const fsEntries = plan.formSync.filter((e) => included.some((i) => i.kind === e.kind && i.name.toLowerCase() === e.name.toLowerCase()));
      if (fsEntries.length) await save('formsync.xml', formSyncDocument(fsEntries));
      const docs = await idoDocuments(client, included);
      const idoFiles = [];
      for (const [n, d] of docs.entries()) {
        const file = `ido-${n + 1}${d.project ? `-${d.project.replace(/[^\w.-]/g, '_')}` : ''}.xml`;
        await save(file, d.xml);
        idoFiles.push({ file, project: d.project, idos: d.idos, propertyClasses: d.propertyClasses, assemblies: d.assemblies });
      }
      const data = await definitionRows(client, included);
      if (Object.keys(data).length) await save('data.json', JSON.stringify(data, null, 1));
      const manifest: ModManifest = { format: 'syteline-dev-mod/1', name, createdAt: new Date().toISOString(), sourceConfig: client.config.configName, prefixes: prefixList, roots, items: plan.items, files, idoDocuments: idoFiles, review: plan.review };
      const manifestPath = await workdir.write(`${folder}/${MANIFEST}`, JSON.stringify(manifest, null, 1));
      return ok({
        package: folder,
        manifest: manifestPath,
        files: Object.keys(files),
        idoDocuments: idoFiles.map((d) => ({ file: d.file, idos: d.idos || undefined, propertyClasses: d.propertyClasses || undefined, assemblies: d.assemblies || undefined })),
        counts: counts(plan.items),
        include: included.map((i) => `${i.kind} ${i.name}`),
        review: plan.items.filter((i) => i.decision === 'review').map((i) => `${i.kind} ${i.name}: ${i.reasons.join('; ')}`),
        manualSteps: manualSteps(plan.items)
      });
    })
  );

  if (!options.writes) return;

  server.registerTool(
    'sldev_import_mod',
    {
      title: 'Import a mod package into the sandbox',
      description: [
        'Bring a package from sldev_export_mod into this sandbox configuration, in dependency order: IDOs, property classes and extension classes first (ImportFromXmlString), then strings, menus, validators, classes and forms (one FormSync import, at site scope), then caches refreshed and every object read back. Only on configurations listed in SYTELINE_DEV_SANDBOX.',
        'Checks every file against the manifest first. Anything that already exists here is exported to the package\'s backups folder before it is replaced, and nothing is replaced unless replace is true. User extended tables, events, tasks and SQL come back as steps for a person, with their definitions in data.json.'
      ].join('\n'),
      inputSchema: z.object({
        package: z.string().describe('The package folder in the work folder, as sldev_export_mod returned it (mods/<name>-<time>).'),
        replace: z.boolean().optional().describe('Replace objects that already exist, after backing them up. Default false.'),
        dryRun: z.boolean().optional().describe('Check the package and report what would be created and replaced, without writing. Default false.')
      }),
      annotations: WRITES
    },
    guarded(client, 'sldev_import_mod', async ({ package: folder, replace = false, dryRun = false }, ctx) => {
      const manifest = JSON.parse(await workdir.read(`${folder}/${MANIFEST}`)) as ModManifest;
      if (manifest.format !== 'syteline-dev-mod/1') return fail(`${folder} is not a mod package (format ${String(manifest.format)}).`);
      const texts: Record<string, string> = {};
      for (const [file, hash] of Object.entries(manifest.files)) {
        texts[file] = await workdir.read(`${folder}/${file}`);
        if (sha256(texts[file]!) !== hash) return fail(`${file} in ${folder} does not match its manifest checksum. It was changed after export; export again.`);
      }
      const included = manifest.items.filter((i) => i.decision === 'include');
      // What exists here already.
      const fsItems = included.filter((i) => isFormSyncKind(i.kind));
      const fsHere = await exportObjects(client, fsItems.map((i) => ({ kind: i.kind as FormSyncKind, name: i.name, scope: 1 })));
      const idoItems = included.filter((i) => i.kind === 'ido' || i.kind === 'assembly');
      const idoHere: string[] = [];
      for (const i of idoItems) {
        const found = i.kind === 'ido'
          ? await rows(client, 'IdoCollections', ['CollectionName'], `CollectionName = ${quote(i.name)} AND DevelopmentFlag = 0`, { max: 1 })
          : await rows(client, 'IdoCustomAssemblies', ['AssemblyName'], `AssemblyName = ${quote(i.name)} AND DevelopmentFlag = 0`, { max: 1 });
        if (found.length) idoHere.push(`${i.kind} ${i.name}`);
      }
      const existing = [...fsHere.found.map((f) => `${f.kind} ${f.name}`), ...idoHere];
      const willCreate = included.filter((i) => (isFormSyncKind(i.kind) || i.kind === 'ido' || i.kind === 'assembly') && !existing.includes(`${i.kind} ${i.name}`)).map((i) => `${i.kind} ${i.name}`);
      const steps = manualSteps(manifest.items);
      if (dryRun) return ok({ package: folder, sourceConfig: manifest.sourceConfig, target: client.config.configName, willCreate, willReplace: existing, manualSteps: steps });
      if (existing.length && !replace) return fail(`These already exist in ${client.config.configName}: ${existing.join(', ')}. Pass replace: true to replace them after a backup, or dryRun: true to see the whole picture.`);
      const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Import mod ${manifest.name} (${included.length} objects${existing.length ? `, replacing ${existing.length}` : ''}) into ${client.config.configName}?`);
      if (pending) return pending;
      const done: string[] = [];
      const backups: string[] = [];
      const backupDir = `${folder}/backups/${stamped(client.config.configName, '')}`;
      if (fsHere.found.length) backups.push(await workdir.write(`${backupDir}/formsync-before.xml`, fsHere.xml));
      const idosHereNames = idoHere.filter((x) => x.startsWith('ido ')).map((x) => x.slice(4));
      const asmHereNames = idoHere.filter((x) => x.startsWith('assembly ')).map((x) => x.slice(9));
      if (idosHereNames.length || asmHereNames.length) {
        const before = await idoDocuments(client, [...idosHereNames.map((n) => included.find((i) => i.kind === 'ido' && i.name === n)!), ...asmHereNames.map((n) => ({ kind: 'assembly' as const, name: n, decision: 'include' as const, reasons: [] }))]);
        for (const [n, d] of before.entries()) backups.push(await workdir.write(`${backupDir}/ido-${n + 1}-before.xml`, d.xml));
      }
      if (backups.length) done.push(`Backed up ${existing.length} existing object(s) to ${backupDir}`);
      // 1. IDOs, property classes and extension classes.
      for (const d of manifest.idoDocuments) {
        const r = await invoke(client, 'IdoCollections', 'ImportFromXmlString', [texts[d.file]!, d.idos, d.propertyClasses, d.assemblies, ''], { allowNonZero: true });
        if (r.returnValue !== '0') return { ...fail(`Importing ${d.file} returned ${r.returnValue}: ${r.parameters[4] || 'no message'}. Steps done: ${done.join('; ') || 'none'}. Backups: ${backups.join(', ') || 'none'}.`), structuredContent: { done, backups } };
        done.push(`Imported ${d.file} (${[d.idos && `IDOs ${d.idos}`, d.propertyClasses && `property classes ${d.propertyClasses}`, d.assemblies && `assemblies ${d.assemblies}`].filter(Boolean).join('; ')})`);
      }
      // 2. FormSync objects, all at site scope.
      if (texts['formsync.xml']) {
        const xml = texts['formsync.xml']!.replace(/(\n {6}<\w+ Name="[^"]*" Scope=")0(")/g, '$11$2');
        const objects = formSyncObjectsIn(xml).map((o) => ({ kind: o.kind, name: o.name, scope: 1, stringTable: o.kind === 'string' ? /<TableName>([^<]*)<\/TableName>/.exec(o.body)?.[1] : undefined }));
        await importObjects(client, xml, objects);
        done.push(`Imported ${objects.length} FormSync object(s) at site scope`);
      }
      const refreshed = await refreshCaches(client, ['idos', 'forms']);
      client.invalidateToken();
      done.push(`Refreshed caches: ${refreshed.join(', ')}`);
      // 3. Read everything back.
      const after = await exportObjects(client, fsItems.map((i) => ({ kind: i.kind as FormSyncKind, name: i.name, scope: 1 })));
      const missing: string[] = fsItems.filter((i) => !after.found.some((f) => f.kind === i.kind && f.name.toLowerCase() === i.name.toLowerCase())).map((i) => `${i.kind} ${i.name}`);
      for (const i of idoItems) {
        const found = i.kind === 'ido'
          ? await rows(client, 'IdoCollections', ['CollectionName'], `CollectionName = ${quote(i.name)} AND DevelopmentFlag = 0`, { max: 1 })
          : await rows(client, 'IdoCustomAssemblies', ['AssemblyName'], `AssemblyName = ${quote(i.name)} AND DevelopmentFlag = 0`, { max: 1 });
        if (!found.length) missing.push(`${i.kind} ${i.name}`);
      }
      const result = { package: folder, target: client.config.configName, done, backups, created: willCreate, replaced: existing, verified: fsItems.length + idoItems.length - missing.length, missing, manualSteps: steps, order: IMPORT_ORDER.filter((k) => included.some((i) => i.kind === k)) };
      return missing.length ? { ...fail(`The import finished, but ${missing.join(', ')} cannot be read back. Backups: ${backups.join(', ') || 'none'}.`), structuredContent: result } : ok(result);
    })
  );
}

