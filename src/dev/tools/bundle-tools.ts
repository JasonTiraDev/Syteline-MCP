import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../../syteline/client.js';
import { describeIdo } from '../../syteline/ido.js';
import { fail, guarded, ok } from '../../tools/common.js';
import { clmRows, quote, rows, trim } from '../live.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

/** The Developer Workspace's bundle IDO. When it is installed, bundle review goes through it rather than a second implementation here. */
export const WORKSPACE_BUNDLES_IDO = 'ue_LabDevBundles';

/** ExtensionBundleObjects.ObjectType codes seen on CSI 10. */
const OBJECT_TYPES: Record<string, string> = { '1': 'form', '7': 'string', '13': 'global script/variable' };

export async function workspaceInstalled(client: SytelineClient): Promise<boolean> {
  const found = await rows(client, 'IdoCollections', ['CollectionName'], `CollectionName = ${quote(WORKSPACE_BUNDLES_IDO)} AND DevelopmentFlag = 0`, { max: 1 }).catch(() => []);
  return found.length > 0;
}

export function registerBundleTools(server: McpServer, client: SytelineClient): void {
  server.registerTool(
    'sldev_bundles',
    {
      title: 'Extension bundles for deployment review',
      description: [
        'List extension bundles (ExtensionBundles) or show one bundle\'s objects (ExtensionBundleObjects): forms, strings, IDOs, tables and what data each carries.',
        `With review: true and the Developer Workspace installed (${WORKSPACE_BUNDLES_IDO}), also returns the Workspace's own bundle review (ReviewBundle). Exporting, importing and removing bundles stays in the Workspace, which keeps receipts and backups; this server does not repeat that transport.`
      ].join('\n'),
      inputSchema: z.object({
        bundle: z.string().max(100).optional().describe('Bundle name. Leave out to list bundles.'),
        filter: z.string().optional().describe('When listing: name pattern with * wildcards.'),
        review: z.boolean().optional().describe('Also run the Developer Workspace review for this bundle. Default false.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_bundles', async ({ bundle, filter, review }) => {
      const workspace = await workspaceInstalled(client);
      if (!bundle) {
        const list = await rows(client, 'ExtensionBundles', ['BundleName', 'BundleVersion', 'BundleDescription', 'BundleTag', 'Namespace', 'RecordDate', 'UpdatedBy'], filter ? `BundleName LIKE ${quote(filter.replace(/\*/g, '%'))}` : '', { orderBy: 'BundleName', max: 500 });
        return ok({
          developerWorkspace: workspace,
          count: list.length,
          bundles: list.map((b) => ({ bundle: trim(b.BundleName), version: trim(b.BundleVersion) || undefined, description: trim(b.BundleDescription) || undefined, tag: trim(b.BundleTag) || undefined, changed: trim(b.RecordDate), by: trim(b.UpdatedBy) || undefined }))
        });
      }
      const head = (await rows(client, 'ExtensionBundles', ['BundleName', 'BundleVersion', 'BundleDescription', 'RecordDate'], `BundleName = ${quote(bundle)}`, { max: 1 }))[0];
      if (!head) return fail(`There is no extension bundle named ${bundle}. Leave bundle out to list them.`);
      const objects = await rows(client, 'ExtensionBundleObjects', ['ObjectName', 'ObjectType', 'ObjectScope', 'ObjectDescription', 'ObjectIncludeData', 'IncludeSchema', 'FilterExpression', 'DisableTriggers'], `BundleName = ${quote(bundle)}`, { orderBy: 'ObjectType,ObjectName', max: 5000 });
      let workspaceReview: unknown;
      if (review) {
        if (!workspace) {
          workspaceReview = `The Developer Workspace (${WORKSPACE_BUNDLES_IDO}) is not installed in this configuration.`;
        } else {
          const info = await describeIdo(client, WORKSPACE_BUNDLES_IDO);
          const props = info.properties.map((p) => p.name).filter((n) => !/^(UDF|_)/.test(n));
          const reviewed = await clmRows(client, WORKSPACE_BUNDLES_IDO, props, 'ReviewBundle', bundle, 200); // the CLM refuses a page size outside 1-200
          workspaceReview = reviewed.map((r) => Object.fromEntries(Object.entries(r).filter(([k, v]) => !k.startsWith('_') && v !== null && v !== '')));
        }
      }
      return ok({
        bundle: trim(head.BundleName),
        version: trim(head.BundleVersion) || undefined,
        description: trim(head.BundleDescription) || undefined,
        objects: objects.map((o) => ({
          name: trim(o.ObjectName),
          type: OBJECT_TYPES[trim(o.ObjectType)] ?? `type ${trim(o.ObjectType)}`,
          scope: trim(o.ObjectScope),
          description: trim(o.ObjectDescription) || undefined,
          includesData: trim(o.ObjectIncludeData) === '1' || undefined,
          includesSchema: trim(o.IncludeSchema) === '1' || undefined,
          filter: trim(o.FilterExpression) || undefined
        })),
        developerWorkspace: workspace,
        workspaceReview
      });
    })
  );
}
