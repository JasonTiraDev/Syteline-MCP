import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../../syteline/client.js';
import { describeIdo } from '../../syteline/ido.js';
import { likeText } from '../../tools/business.js';
import { fail, guarded, ok } from '../../tools/common.js';
import { flag, quote, rows, trim, type Row } from '../live.js';
import { describeSdkMethod, type SdkSource } from './sdk-tools.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const idoName = z.string().min(1).regex(/^[A-Za-z0-9_]+$/, 'IDO names contain only letters, digits and underscore');

const COLLECTION_PROPS = ['CollectionName', 'DevelopmentFlag', 'ServerName', 'ExtClassName', 'ExtClassNamespace', 'CustomAssemblyName', 'Extends', 'ReplaceFlag', 'AccessAs', 'LockBy', 'RevisionNo', 'RevisionDate', 'CollectionDesc'];
const METHOD_PROPS = ['CollectionName', 'MethodName', 'MethodType', 'StoredProcName', 'TxnFlag', 'MethodDesc', 'BaseCollectionName'];
const PARAM_PROPS = ['MethodName', 'ParameterName', 'Sequence', 'InputFlag', 'OutputFlag', 'MessageFlag', 'DataType', 'SpDataType', 'SpDataLength', 'SpDataScale'];
const METHOD_TYPES: Record<string, string> = { '0': 'stored procedure', '1': 'custom load (stored procedure)', '2': 'extension class method', '3': 'custom load (extension class)' };

function collectionCard(r: Row) {
  return {
    ido: trim(r.CollectionName),
    copy: flag(r.DevelopmentFlag) ? 'development (checked out)' : 'production',
    project: trim(r.ServerName) || undefined,
    extensionClass: trim(r.ExtClassName) ? `${trim(r.ExtClassNamespace) ? `${trim(r.ExtClassNamespace)}.` : ''}${trim(r.ExtClassName)}` : undefined,
    customAssembly: trim(r.CustomAssemblyName) || undefined,
    extends: trim(r.Extends) || undefined,
    replaces: flag(r.ReplaceFlag) || undefined,
    accessAs: trim(r.AccessAs) || undefined,
    lockedBy: trim(r.LockBy) || undefined,
    revision: trim(r.RevisionNo) ? `${trim(r.RevisionNo)} (${trim(r.RevisionDate)})` : undefined,
    description: trim(r.CollectionDesc) || undefined
  };
}

/** Parameters of one or more methods, in call order, one entry per name (the view repeats rows per extending IDO). */
function orderedParams(params: Row[]) {
  const byMethod = new Map<string, Row[]>();
  for (const p of params) {
    const list = byMethod.get(trim(p.MethodName)) ?? [];
    if (!list.some((x) => trim(x.ParameterName) === trim(p.ParameterName))) list.push(p);
    byMethod.set(trim(p.MethodName), list);
  }
  for (const list of byMethod.values()) list.sort((a, b) => Number(a.Sequence) - Number(b.Sequence));
  return byMethod;
}

const paramCard = (p: Row) => ({
  position: Number(p.Sequence),
  name: trim(p.ParameterName),
  direction: flag(p.OutputFlag) ? (flag(p.InputFlag) ? 'in/out' : 'out') : 'in',
  message: flag(p.MessageFlag) || undefined,
  sqlType: trim(p.SpDataType) ? `${trim(p.SpDataType)}${trim(p.SpDataLength) && trim(p.SpDataLength) !== '0' ? `(${trim(p.SpDataLength)}${trim(p.SpDataScale) && trim(p.SpDataScale) !== '0' ? `,${trim(p.SpDataScale)}` : ''})` : ''}` : undefined
});

export function registerMetadataTools(server: McpServer, client: SytelineClient, sdk: SdkSource): void {
  server.registerTool(
    'sldev_find_idos',
    {
      title: 'Find IDOs',
      description:
        'Search the IDO catalog (IdoCollections) by name, project, extension class or custom assembly. Use * as a wildcard, e.g. "SLCo*", or search project:"ue_Lab*" or assembly:"ue_*". Returns each IDO\'s project, extension class, assembly and what it extends.',
      inputSchema: z.object({
        name: z.string().optional().describe('IDO name pattern with * wildcards, e.g. "SLCo*" or "*Bundle*".'),
        project: z.string().optional().describe('Project (ServerName) pattern, e.g. "ue_Lab*".'),
        assembly: z.string().optional().describe('Custom assembly name pattern.'),
        includeDevelopment: z.boolean().optional().describe('Also list checked-out development copies. Default false.'),
        limit: z.number().int().min(1).max(500).optional().describe('Most rows. Default 100.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_find_idos', async ({ name, project, assembly, includeDevelopment, limit = 100 }) => {
      const like = (prop: string, pattern?: string) => (pattern?.trim() ? `${prop} LIKE ${quote(likeText(pattern.trim()).replace(/\*/g, '%'))}` : '');
      const parts = [like('CollectionName', name), like('ServerName', project), like('CustomAssemblyName', assembly), includeDevelopment ? '' : 'DevelopmentFlag = 0'].filter(Boolean);
      if (parts.length === (includeDevelopment ? 0 : 1)) return fail('Give at least one of name, project or assembly.');
      const found = await rows(client, 'IdoCollections', COLLECTION_PROPS, parts.join(' AND '), { orderBy: 'CollectionName', max: limit + 1 });
      return ok({ count: Math.min(found.length, limit), truncated: found.length > limit || undefined, idos: found.slice(0, limit).map(collectionCard) });
    })
  );

  server.registerTool(
    'sldev_ido_metadata',
    {
      title: 'Explain an IDO',
      description: [
        'One card for an IDO from live metadata: its project, extension class and custom assembly, what it extends, base tables with their join text, properties (type, read-only, required, key, bound column or derived), methods with their parameter lists, and the application events that have handlers for it.',
        'Both copies are shown when someone has it checked out (a development copy beside production). Use sldev_method_signature for one method in detail.'
      ].join('\n'),
      inputSchema: z.object({
        ido: idoName.describe('IDO name, case-sensitive, e.g. "SLCoitems".'),
        sections: z
          .array(z.enum(['properties', 'tables', 'methods', 'events']))
          .optional()
          .describe('Which sections to include. Default all.'),
        propertyFilter: z.string().optional().describe('Only properties whose name contains this text (case-insensitive).')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_ido_metadata', async ({ ido, sections, propertyFilter }) => {
      const want = new Set(sections ?? ['properties', 'tables', 'methods', 'events']);
      const collections = await rows(client, 'IdoCollections', COLLECTION_PROPS, `CollectionName = ${quote(ido)}`, { max: 5 });
      if (!collections.length) {
        const near = await rows(client, 'IdoCollections', ['CollectionName'], `CollectionName LIKE ${quote(`%${likeText(ido.replace(/^SL/, ''))}%`)} AND DevelopmentFlag = 0`, { orderBy: 'CollectionName', max: 15 });
        return fail(`There is no IDO named ${ido} (names are case-sensitive).${near.length ? ` Similar: ${near.map((r) => trim(r.CollectionName)).join(', ')}.` : ''}`);
      }
      const card: Record<string, unknown> = { ido, copies: collections.map(collectionCard) };
      if (want.has('tables')) {
        const tables = await rows(client, 'IdoTables', ['TableAlias', 'TableName', 'TableType', 'JoinType', 'JoinText'], `CollectionName = ${quote(ido)} AND DevelopmentFlag = 0`, { max: 200 });
        card.tables = tables.map((t) => ({
          alias: trim(t.TableAlias),
          table: trim(t.TableName),
          primary: trim(t.TableType) === '0' && !trim(t.JoinText) ? true : undefined,
          join: trim(t.JoinText) || undefined
        }));
      }
      if (want.has('properties')) {
        const info = await describeIdo(client, ido);
        const bindings = await rows(client, 'IdoProperties', ['PropertyName', 'BaseCollectionName', 'ColumnTableAlias', 'ColumnName', 'PropertyClass', 'DomainIDOName', 'PropertyType'], `CollectionName = ${quote(ido)} AND DevelopmentFlag = 0`, { max: 5000 });
        const bound = new Map<string, Row>();
        for (const b of bindings) {
          const key = trim(b.PropertyName);
          // The view repeats each property once per IDO that extends this one; keep this IDO's own row.
          if (!bound.has(key) || trim(b.BaseCollectionName) === ido) bound.set(key, b);
        }
        const filter = propertyFilter?.toLowerCase();
        card.keys = info.keys;
        card.properties = info.properties
          .filter((p) => !filter || p.name.toLowerCase().includes(filter))
          .map((p) => {
            const b = bound.get(p.name);
            const column = b && trim(b.ColumnName) ? `${trim(b.ColumnTableAlias) ? `${trim(b.ColumnTableAlias)}.` : ''}${trim(b.ColumnName)}` : undefined;
            return {
              name: p.name,
              type: p.dataType,
              length: p.length,
              required: p.required || undefined,
              readOnly: p.readOnly || undefined,
              key: info.keys.includes(p.name) || undefined,
              column,
              derived: b && !column ? true : undefined,
              class: (b && trim(b.PropertyClass)) || p.propertyClass || undefined,
              domain: (b && trim(b.DomainIDOName)) || undefined
            };
          });
      }
      if (want.has('methods')) {
        const methods = await rows(client, 'IdoMethods', METHOD_PROPS, `CollectionName = ${quote(ido)} AND DevelopmentFlag = 0`, { orderBy: 'MethodName', max: 2000 });
        const params = orderedParams(await rows(client, 'IdoMethodParameters', PARAM_PROPS, `CollectionName = ${quote(ido)} AND DevelopmentFlag = 0`, { max: 20000 }));
        const seen = new Set<string>();
        card.methods = methods
          .filter((m) => !seen.has(trim(m.MethodName)) && seen.add(trim(m.MethodName)))
          .map((m) => ({
            method: trim(m.MethodName),
            type: METHOD_TYPES[trim(m.MethodType)] ?? trim(m.MethodType),
            storedProcedure: trim(m.StoredProcName) || undefined,
            transaction: flag(m.TxnFlag) || undefined,
            parameters: (params.get(trim(m.MethodName)) ?? []).map((p) => `${trim(p.ParameterName)}${flag(p.OutputFlag) ? ' (out)' : ''}`)
          }));
      }
      if (want.has('events')) {
        const events = await rows(client, 'IdoEventHandlerAppliesToObjects', ['EventName', 'EventHandlerCount'], `CollectionName = ${quote(ido)}`, { orderBy: 'EventName', max: 500 });
        card.events = events.map((e) => ({ event: trim(e.EventName), handlers: Number(e.EventHandlerCount) || 0 }));
      }
      return ok(card);
    })
  );

  server.registerTool(
    'sldev_method_signature',
    {
      title: 'IDO method signature and invoke body',
      description: [
        'The live registration of an IDO method (IdoMethods, IdoMethodParameters): kind, stored procedure, transaction flag, and its parameters in call order with direction and SQL type, plus a positional invoke body for POST /invoke/{ido}?method=... to start from.',
        'When SYTELINE_SDK_PATH is set, also the SDK\'s typed C#/VB signature and a drift check: a different parameter count or order between the tenant and the SDK is the classic "48 versus 30 parameters" bug.'
      ].join('\n'),
      inputSchema: z.object({
        ido: idoName,
        method: z.string().min(1).regex(/^\w+$/).describe('Method name, case-sensitive.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_method_signature', async ({ ido, method }) => {
      const where = `CollectionName = ${quote(ido)} AND MethodName = ${quote(method)} AND DevelopmentFlag = 0`;
      const registered = (await rows(client, 'IdoMethods', METHOD_PROPS, where, { max: 10 }))[0];
      let sdkPart: ReturnType<typeof describeSdkMethod> | undefined;
      let sdkNote: string | undefined;
      if (sdk.configured) {
        try {
          const index = await sdk.get();
          const found = index.find(ido, method);
          if (found) sdkPart = describeSdkMethod(index, found);
          else sdkNote = `SDK ${index.release} declares no ${ido}.${method} (a stored-procedure method or a custom one).`;
        } catch (error) {
          sdkNote = `SDK not read: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (!registered) {
        return sdkPart
          ? ok({ ido, method, registered: false, note: `${ido}.${method} is not registered in this tenant, though the SDK declares it.`, sdk: sdkPart })
          : fail(`${ido}.${method} is not registered in this tenant (names are case-sensitive). sldev_ido_metadata lists the IDO's methods.`);
      }
      const params = orderedParams(await rows(client, 'IdoMethodParameters', PARAM_PROPS, where, { max: 500 })).get(trim(registered.MethodName)) ?? [];
      const live = params.map(paramCard);
      const drift: string[] = [];
      if (sdkPart) {
        const sdkNames = sdkPart.parameters.map((p) => p.name.toLowerCase());
        const liveNames = live.map((p) => p.name.toLowerCase());
        if (sdkNames.length !== liveNames.length) drift.push(`The tenant registers ${liveNames.length} parameters; SDK ${sdkPart.sdkRelease} declares ${sdkNames.length}.`);
        const order = liveNames.findIndex((n, i) => sdkNames[i] !== undefined && sdkNames[i] !== n);
        if (order >= 0) drift.push(`Parameter ${order + 1} is ${live[order]!.name} in the tenant but ${sdkPart.parameters[order]!.name} in the SDK.`);
        for (const [i, p] of live.entries()) {
          const s = sdkPart.parameters[i];
          if (s && s.name.toLowerCase() === p.name.toLowerCase() && s.output !== (p.direction !== 'in')) drift.push(`${p.name} is ${p.direction} in the tenant but ${s.output ? 'ref' : 'in'} in the SDK.`);
        }
      }
      return ok({
        ido,
        method: trim(registered.MethodName),
        type: METHOD_TYPES[trim(registered.MethodType)] ?? trim(registered.MethodType),
        storedProcedure: trim(registered.StoredProcName) || undefined,
        transaction: flag(registered.TxnFlag),
        parameters: live,
        invokeBody: live.map((p) => (p.direction === 'out' || p.message ? '' : `<${p.name}>`)),
        callWith: `POST /invoke/${ido}?method=${trim(registered.MethodName)} with the body as a JSON array of strings, every parameter in order ("" for outputs). Through syteline-mcp: syteline_invoke_method.`,
        sdk: sdkPart,
        sdkNote,
        drift: drift.length ? drift : sdkPart ? ['None: the tenant and the SDK agree on parameter count, order and direction.'] : undefined
      });
    })
  );
}
