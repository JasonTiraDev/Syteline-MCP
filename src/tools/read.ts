import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../syteline/client.js';
import { describeIdo } from '../syteline/ido.js';
import { guarded, normalizeItems, ok } from './common.js';
import { hiddenOf } from '../policy.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export const idoName = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_.]+$/, 'IDO names contain only letters, digits, underscore and dot')
  .describe('IDO collection name, case-sensitive, e.g. "SLItems", "SLCustomers", "SLCoitems".');

/** Largest load_collection answer, in characters of JSON. */
const MAX_RESULT_CHARS = 60_000;

export function registerReadTools(server: McpServer, client: SytelineClient): void {
  const { defaultRecordCap, maxRecordCap } = client.config;

  server.registerTool(
    'syteline_load_collection',
    {
      title: 'Query an IDO',
      description: [
        'Read rows from a SyteLine IDO collection (GET /load/{ido}). This is the main way to look data up.',
        'Request only the properties you need; wide IDOs have hundreds. If unsure of property names, call syteline_get_ido_info first.',
        'Filter is a SQL WHERE fragment using IDO property names, with single-quoted strings: Item = \'BK-100\' AND Stat = \'A\'. Use LIKE \'ABC%\' for prefixes.',
        `Returns at most recordCap rows (default ${defaultRecordCap}, max ${maxRecordCap}). When moreRowsExist is true, call again with the returned bookmark and loadType "NEXT".`,
        'Each row includes _ItemId, which syteline_update_collection needs to update or delete that row.'
      ].join('\n'),
      inputSchema: z.object({
        ido: idoName,
        properties: z
          .array(z.string().min(1))
          .min(1)
          .describe('Property names to return, e.g. ["Item", "Description", "UM"]. Use ["*"] for all properties (expensive on wide IDOs).'),
        filter: z
          .string()
          .optional()
          .describe("SQL WHERE fragment, e.g. Item = 'BK-100'. Key fields such as CustNum, VendNum, CoNum, PoNum and Job are right-justified with leading spaces: match them with (CoNum = '3971' OR CoNum LIKE '% 3971'). No comments or semicolons."),
        orderBy: z.string().optional().describe('SQL ORDER BY fragment, e.g. "OrderDate DESC"'),
        recordCap: z
          .number()
          .int()
          .min(1)
          .max(maxRecordCap)
          .optional()
          .describe(`Maximum rows to return. Default ${defaultRecordCap}.`),
        distinct: z.boolean().optional().describe('Return distinct rows only.'),
        readOnly: z
          .boolean()
          .optional()
          .describe('true when you will not update these rows: SyteLine leaves out each row\'s _ItemId, so the answer is much smaller and faster. Leave it off to get _ItemId for syteline_update_collection.'),
        loadType: z.enum(['FIRST', 'NEXT', 'PREVIOUS', 'LAST']).optional().describe('Paging direction; use NEXT with a bookmark.'),
        bookmark: z.string().optional().describe('Bookmark from a previous call, for paging.'),
        customLoadMethod: z.string().optional().describe('Custom Load Method (CLM) name, for IDOs that load through a method. Held to the method allow list.'),
        customLoadMethodParams: z.array(z.string()).optional().describe('Parameters for the custom load method, in order.'),
        postQueryCommand: z.string().optional().describe('Post Query Command (PQC): an IDO method run for each loaded row. Rarely needed; refused when the server is read-only, and held to the method allow list.')
      }),
      outputSchema: z.object({
        ido: z.string(),
        count: z.number(),
        moreRowsExist: z.boolean(),
        bookmark: z.string().optional(),
        items: z.array(z.record(z.string(), z.unknown())),
        hiddenProperties: z.array(z.string()).optional(),
        truncated: z.string().optional(),
        note: z.string().optional()
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_load_collection', async (args) => {
      // Hidden properties are dropped by the client; say which, so a missing value isn't read as blank.
      const hiddenProperties = hiddenOf(client.config.policy, args.ido, args.properties);
      const recordCap = args.recordCap ?? defaultRecordCap;
      const result = await client.json<{ Items?: unknown; Bookmark?: string; MoreRowsExist?: boolean }>(
        `load/${encodeURIComponent(args.ido)}`,
        {
          query: {
            properties: args.properties.join(','),
            filter: args.filter,
            orderBy: args.orderBy,
            recordCap,
            distinct: args.distinct,
            loadType: args.loadType,
            bookmark: args.bookmark,
            readOnly: args.readOnly || undefined,
            clm: args.customLoadMethod,
            clmParam: args.customLoadMethodParams?.join(','),
            pqc: args.postQueryCommand
          }
        }
      );
      let items = normalizeItems(result.Items);
      // Keep one answer to a size a model's context can take; wide IDOs with properties ["*"] run to megabytes.
      let cut = 0;
      while (items.length > 1 && JSON.stringify(items).length > MAX_RESULT_CHARS) {
        const keep = Math.max(1, Math.floor(items.length * 0.75));
        cut += items.length - keep;
        items = items.slice(0, keep);
      }
      return ok({
        ido: args.ido,
        count: items.length,
        moreRowsExist: Boolean(result.MoreRowsExist) || cut > 0,
        // A cut page's bookmark would skip the rows left out, so it is dropped.
        bookmark: cut > 0 ? undefined : result.Bookmark || undefined,
        items,
        ...(cut > 0
          ? {
              truncated: `${cut} more rows were left out to keep this answer under ${MAX_RESULT_CHARS / 1000}k characters. Ask for fewer properties, a narrower filter or a smaller recordCap.`
            }
          : {}),
        ...(hiddenProperties.length
          ? {
              hiddenProperties,
              note: `${hiddenProperties.join(', ')} ${hiddenProperties.length === 1 ? 'is' : 'are'} hidden by this server's access policy and left out of the rows. Tell the user the value is not available to you; it is not blank.`
            }
          : {})
      });
    })
  );

  server.registerTool(
    'syteline_get_ido_info',
    {
      title: 'Describe an IDO',
      description:
        'List the properties of a SyteLine IDO with their data types, lengths and whether they are required or read-only, plus its key properties and sub-collections (GET /info/{ido}). Use before querying or updating an IDO you have not used yet.',
      inputSchema: z.object({ ido: idoName }),
      outputSchema: z.object({
        ido: z.string(),
        keys: z.array(z.string()),
        primaryBaseTable: z.string().optional(),
        properties: z.array(
          z.object({
            name: z.string(),
            dataType: z.string().optional(),
            length: z.number().optional(),
            decimals: z.number().optional(),
            required: z.boolean().optional(),
            readOnly: z.boolean().optional(),
            propertyClass: z.string().optional()
          })
        ),
        subCollections: z.array(z.record(z.string(), z.unknown()))
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_get_ido_info', async ({ ido }) => ok({ ...(await describeIdo(client, ido)) }))
  );

  server.registerTool(
    'syteline_list_configurations',
    {
      title: 'List Mongoose configurations',
      description:
        'List the Mongoose configuration names on the server (GET /configurations). The server is already signed in to one configuration (SYTELINE_CONFIG); use this to check the name or troubleshoot.',
      inputSchema: z.object({
        configGroup: z.string().optional().describe('Only list configurations in this group.')
      }),
      outputSchema: z.object({ current: z.string(), configurations: z.array(z.string()) }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_list_configurations', async ({ configGroup }) => {
      const result = await client.json<{ Configurations?: string[] } | string[]>('configurations', {
        anonymous: true,
        query: { configGroup }
      });
      const configurations = Array.isArray(result) ? result : result.Configurations ?? [];
      return ok({ current: client.config.configName, configurations });
    })
  );
}
