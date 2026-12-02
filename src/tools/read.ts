import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../syteline/client.js';
import { guarded, normalizeItems, ok } from './common.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

const idoName = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_.]+$/, 'IDO names contain only letters, digits, underscore and dot')
  .describe('IDO collection name, case-sensitive, e.g. "SLItems", "SLCustomers", "SLCoitems".');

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
        filter: z.string().optional().describe("SQL WHERE fragment, e.g. CustNum = 'C000123'"),
        orderBy: z.string().optional().describe('SQL ORDER BY fragment, e.g. "OrderDate DESC"'),
        recordCap: z
          .number()
          .int()
          .min(1)
          .max(maxRecordCap)
          .optional()
          .describe(`Maximum rows to return. Default ${defaultRecordCap}.`),
        distinct: z.boolean().optional().describe('Return distinct rows only.'),
        loadType: z.enum(['FIRST', 'NEXT', 'PREVIOUS', 'LAST']).optional().describe('Paging direction; use NEXT with a bookmark.'),
        bookmark: z.string().optional().describe('Bookmark from a previous call, for paging.'),
        customLoadMethod: z.string().optional().describe('Custom Load Method (CLM) name, for IDOs that load through a method.'),
        customLoadMethodParams: z.array(z.string()).optional().describe('Parameters for the custom load method, in order.'),
        postQueryCommand: z.string().optional().describe('Post Query Command (PQC) name.')
      }),
      outputSchema: z.object({
        ido: z.string(),
        count: z.number(),
        moreRowsExist: z.boolean(),
        bookmark: z.string().optional(),
        items: z.array(z.record(z.string(), z.unknown()))
      }),
      annotations: READ_ONLY
    },
    guarded('syteline_load_collection', async (args) => {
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
            clm: args.customLoadMethod,
            clmParam: args.customLoadMethodParams?.join(','),
            pqc: args.postQueryCommand
          }
        }
      );
      const items = normalizeItems(result.Items);
      return ok({
        ido: args.ido,
        count: items.length,
        moreRowsExist: Boolean(result.MoreRowsExist),
        bookmark: result.Bookmark || undefined,
        items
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
    guarded('syteline_get_ido_info', async ({ ido }) => {
      const info = await client.json<{
        Properties?: Array<Record<string, unknown>>;
        Keys?: string[];
        SubCollections?: Array<Record<string, unknown>>;
        PrimaryBaseTable?: string;
      }>(`info/${encodeURIComponent(ido)}`);
      const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
      const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
      const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
      return ok({
        ido,
        keys: info.Keys ?? [],
        primaryBaseTable: str(info.PrimaryBaseTable),
        properties: (info.Properties ?? []).map((p) => ({
          name: String(p.Name),
          dataType: str(p.DataType) ?? str(p.ClrTypeName),
          length: num(p.Length),
          decimals: num(p.DecimalPos),
          required: bool(p.Required),
          readOnly: bool(p.ReadOnly),
          propertyClass: str(p.PropertyClass)
        })),
        subCollections: info.SubCollections ?? []
      });
    })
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
    guarded('syteline_list_configurations', async ({ configGroup }) => {
      const result = await client.json<{ Configurations?: string[] } | string[]>('configurations', {
        anonymous: true,
        query: { configGroup }
      });
      const configurations = Array.isArray(result) ? result : result.Configurations ?? [];
      return ok({ current: client.config.configName, configurations });
    })
  );
}
