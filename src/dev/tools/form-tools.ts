import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../../syteline/client.js';
import { confirmWrite, fail, guarded, ok } from '../../tools/common.js';
import { deleteSiteForm, exportForm, formsIn, importForms, invoke, SCOPES, siteFormExists } from '../live.js';
import { stamped, type Workdir } from '../workdir.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const formName = z.string().min(1).max(100).regex(/^\w+$/, 'Form names contain only letters, digits and underscore');
/** Largest XML returned inline; the full export is always in the saved file. */
const MAX_INLINE = 60_000;

/** Refreshes the metadata caches the dev loop needs after a change. Returns what was done, for the result. */
export async function refreshCaches(client: SytelineClient, what: Array<'idos' | 'forms' | 'objects'>, farm = false): Promise<string[]> {
  const done: string[] = [];
  if (what.includes('idos')) {
    if (farm) {
      await invoke(client, 'IdoProjects', 'DiscardFarmMetadataCache', ['']);
      done.push('IdoProjects.DiscardFarmMetadataCache (every server in the farm)');
    } else {
      await invoke(client, 'IdoProjects', 'DiscardMetadataCache', []);
      done.push('IdoProjects.DiscardMetadataCache');
    }
  }
  if (what.includes('forms')) {
    await invoke(client, 'IdoProjects', 'SetFormsMetadataDirty', ['']);
    done.push('IdoProjects.SetFormsMetadataDirty');
  }
  if (what.includes('objects')) {
    await invoke(client, 'IdoProjects', 'SetObjectsMetadataDirty', ['']);
    done.push('IdoProjects.SetObjectsMetadataDirty');
  }
  return done;
}

export function registerFormTools(server: McpServer, client: SytelineClient, workdir: Workdir, options: { writes: boolean }): void {
  server.registerTool(
    'sldev_export_form',
    {
      title: 'Export a form as FormSync XML',
      description: [
        'Export one form definition through FormSync (FormsAndObjects, process 4103), the same XML the Form Sync utility writes. Saved to the dev work folder; returned inline when small enough.',
        'scope "vendor" is Infor\'s shipped form, "site" the site-level customization. The export is checked to contain exactly the requested form, because FormSync reports success for a form that does not exist.',
        'Edit the XML following the mongoose-forms rules, then bring it back with sldev_import_form.'
      ].join('\n'),
      inputSchema: z.object({
        form: formName.describe('Form name, e.g. "UnitofMeasureCodes".'),
        scope: z.enum(['vendor', 'site']).optional().describe('Default vendor.'),
        saveAs: z.string().optional().describe('File in the work folder, e.g. "forms/UnitofMeasureCodes.xml". Default forms/<form>-<time>.xml.'),
        includeXml: z.boolean().optional().describe('Return the XML inline even when it is long. Default: only when under 60,000 characters.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_export_form', async ({ form, scope = 'vendor', saveAs, includeXml }) => {
      const { xml, messages } = await exportForm(client, form, SCOPES[scope]);
      const file = await workdir.write(saveAs ?? `forms/${stamped(form, '.xml')}`, xml);
      const [entry] = formsIn(xml);
      const inline = includeXml || xml.length <= MAX_INLINE;
      return ok({
        form,
        scope,
        caption: entry?.caption,
        components: entry?.components,
        characters: xml.length,
        savedTo: file,
        messages: messages.map((m) => m.message).filter(Boolean),
        xml: inline ? xml : undefined,
        note: inline ? undefined : `The XML is ${xml.length} characters; read it from ${file}, or call again with includeXml.`
      });
    })
  );

  if (!options.writes) return;

  server.registerTool(
    'sldev_import_form',
    {
      title: 'Import a form into the sandbox',
      description: [
        'Import FormSync XML (FormsAndObjects, process 4104) into this sandbox configuration as site-scope forms, then read each form back with a fresh export and compare it. Only on configurations listed in SYTELINE_DEV_SANDBOX.',
        'Give the XML inline or as a file in the dev work folder. Every form in it must be site scope (Scope="1"). An existing form is not overwritten unless replace is true; then its current definition is exported to the work folder first as a backup.',
        'Afterwards the forms metadata cache is marked dirty so the web client loads the new definition (users may still need to reopen the form).'
      ].join('\n'),
      inputSchema: z.object({
        file: z.string().optional().describe('FormSync XML file in the work folder.'),
        xml: z.string().optional().describe('FormSync XML, when not given as a file.'),
        replace: z.boolean().optional().describe('Overwrite forms that already exist, after backing them up. Default false.'),
        refreshCache: z.boolean().optional().describe('Mark forms metadata dirty afterwards. Default true.')
      }),
      annotations: WRITES
    },
    guarded(client, 'sldev_import_form', async ({ file, xml, replace = false, refreshCache = true }, ctx) => {
      if (Boolean(file) === Boolean(xml)) return fail('Give exactly one of file or xml.');
      const text = (xml ?? (await workdir.read(file!))).replace(/^﻿/, '');
      const forms = formsIn(text);
      if (!forms.length) return fail('The XML holds no <Form> definitions. Export a form with sldev_export_form to see the expected shape.');
      const bad = forms.filter((f) => !/^\w+$/.test(f.name) || f.scope !== '1');
      if (bad.length) return fail(`Only site-scope forms (Scope="1") with letters, digits and underscores in their names can be imported: ${bad.map((f) => `${f.name || '(no name)'} scope ${f.scope ?? 'missing'}`).join(', ')}. Change Scope to 1 for a site customization.`);
      if (new Set(forms.map((f) => f.name)).size !== forms.length) return fail('The XML names the same form twice.');
      const existing: string[] = [];
      for (const f of forms) if (await siteFormExists(client, f.name)) existing.push(f.name);
      if (existing.length && !replace) return fail(`${existing.join(', ')} already exist${existing.length === 1 ? 's' : ''} at site scope. Pass replace: true to overwrite after a backup, or rename the form in the XML.`);
      const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Import ${forms.length} form${forms.length === 1 ? '' : 's'} (${forms.map((f) => f.name).join(', ')}) into ${client.config.configName}${existing.length ? `, replacing ${existing.join(', ')}` : ''}?`);
      if (pending) return pending;
      const backups: string[] = [];
      for (const name of existing) {
        const { xml: before } = await exportForm(client, name, SCOPES.site);
        backups.push(await workdir.write(`backups/${stamped(name, '.xml')}`, before));
      }
      const messages = await importForms(client, text, forms);
      const refreshed = refreshCache ? await refreshCaches(client, ['forms']) : [];
      // FormSync can report success and save nothing: export each form again and compare.
      const verified = [];
      for (const f of forms) {
        try {
          const { xml: after } = await exportForm(client, f.name, SCOPES.site);
          const [saved] = formsIn(after);
          const same = saved?.caption === f.caption && saved?.components === f.components;
          verified.push({ form: f.name, saved: true, matches: same, caption: saved?.caption, components: saved?.components, expectedComponents: f.components });
        } catch (error) {
          verified.push({ form: f.name, saved: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      const failed = verified.filter((v) => !v.saved || !v.matches);
      const result = { config: client.config.configName, imported: forms.map((f) => f.name), replaced: existing, backups, verified, refreshed, messages: messages.map((m) => m.message).filter(Boolean) };
      return failed.length ? { ...fail(`FormSync finished, but the readback does not match for ${failed.map((v) => v.form).join(', ')}: ${JSON.stringify(failed)}`), structuredContent: result } : ok(result);
    })
  );

  server.registerTool(
    'sldev_delete_form',
    {
      title: 'Delete a site form from the sandbox',
      description: [
        'Delete a site-scope form (a customization or a form you created) through FormSync process 4097, after exporting it to the work folder as a backup. Vendor forms are never touched: deleting the site copy of a vendor form puts the vendor version back. Only on configurations listed in SYTELINE_DEV_SANDBOX.',
        'To bring a deleted form back, import its backup with sldev_import_form.'
      ].join('\n'),
      inputSchema: z.object({
        form: formName,
        refreshCache: z.boolean().optional().describe('Mark forms metadata dirty afterwards. Default true.')
      }),
      annotations: WRITES
    },
    guarded(client, 'sldev_delete_form', async ({ form, refreshCache = true }, ctx) => {
      if (!(await siteFormExists(client, form))) return fail(`There is no site-scope form ${form} in ${client.config.configName}.`);
      const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Delete the site form ${form} from ${client.config.configName}?`);
      if (pending) return pending;
      const { xml: before } = await exportForm(client, form, SCOPES.site);
      const backup = await workdir.write(`backups/${stamped(form, '.xml')}`, before);
      const messages = await deleteSiteForm(client, form);
      const refreshed = refreshCache ? await refreshCaches(client, ['forms']) : [];
      const stillThere = await siteFormExists(client, form);
      const result = { config: client.config.configName, form, deleted: !stillThere, backup, refreshed, messages: messages.map((m) => m.message).filter(Boolean) };
      return stillThere ? { ...fail(`FormSync reported success, but ${form} is still listed at site scope. The backup is at ${backup}.`), structuredContent: result } : ok(result);
    })
  );

  server.registerTool(
    'sldev_refresh_metadata',
    {
      title: 'Refresh IDO and form metadata caches',
      description: [
        'Clear the metadata caches after changing IDOs, extension classes or forms, so the next call or form open uses the new definitions: idos runs IdoProjects.DiscardMetadataCache (farm: true uses DiscardFarmMetadataCache, every server), forms runs SetFormsMetadataDirty, objects SetObjectsMetadataDirty.',
        'Clearing the IDO cache slows the next calls for every user of the configuration while it reloads. A new extension class build usually also needs a fresh sign-in, which the next call does on its own.'
      ].join('\n'),
      inputSchema: z.object({
        what: z.array(z.enum(['idos', 'forms', 'objects'])).min(1).optional().describe('Default ["idos", "forms"].'),
        farm: z.boolean().optional().describe('Discard the IDO cache on every server in the farm. Default false.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    guarded(client, 'sldev_refresh_metadata', async ({ what = ['idos', 'forms'] as Array<'idos' | 'forms' | 'objects'>, farm }) => {
      const done = await refreshCaches(client, what, farm);
      if (what.includes('idos')) client.invalidateToken();
      return ok({ config: client.config.configName, done, note: what.includes('idos') ? 'The session token was dropped, so the next call signs in again and loads the new IDO metadata.' : undefined });
    })
  );
}
