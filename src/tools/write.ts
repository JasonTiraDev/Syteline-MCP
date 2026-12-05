import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../syteline/client.js';
import type { Matcher } from '../policy.js';
import { confirmWrite, fail, guarded, normalizeItems, ok } from './common.js';

const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

/** False when a method or event allow list permits nothing, so its tool is left out rather than always refusing. */
const allowsAny = (m: Matcher) => m.patterns.length > 0 || m.test('Any.Name');

const ACTION_CODES = { insert: 1, update: 2, delete: 4 } as const;


const propertyValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const change = z
  .object({
    action: z.enum(['insert', 'update', 'delete']),
    itemId: z
      .string()
      .optional()
      .describe('The row\'s _ItemId from syteline_load_collection. Required for update and delete.'),
    properties: z
      .record(z.string(), propertyValue)
      .optional()
      .describe('Property values to set, e.g. {"Description": "New text", "UnitPrice": 12.5}. Use null to clear a value. Only list properties you are changing.')
  })
  .refine((c) => c.action === 'insert' || Boolean(c.itemId), {
    message: 'itemId is required for update and delete. Load the row first and use its _ItemId.',
    path: ['itemId']
  })
  .refine((c) => c.action === 'delete' || (c.properties && Object.keys(c.properties).length > 0), {
    message: 'properties must list at least one property for insert and update.',
    path: ['properties']
  });

export function registerWriteTools(server: McpServer, client: SytelineClient): void {
  server.registerTool(
    'syteline_update_collection',
    {
      title: 'Insert, update or delete IDO rows',
      description: [
        'Write changes to a SyteLine IDO (POST /update/{ido}). Changes run through IDO business logic, extension classes and table triggers, but not the form\'s own scripts, so defaults a form fills in (price lookup, converted quantities, warehouse) are not set for you. Prefer updating existing rows to inserting new ones.',
        'To update or delete, first load the row with syteline_load_collection and pass its _ItemId as itemId.',
        'A save changes the row\'s _ItemId (it embeds the record date), so reload the row before updating it again. Saving also stamps the record date even when no value changed.',
        'Confirm with the user before deleting rows or changing many rows at once.'
      ].join('\n'),
      inputSchema: z.object({
        ido: z.string().min(1).describe('IDO collection name, case-sensitive, e.g. "SLItems".'),
        changes: z.array(change).min(1).max(100).describe('Changes to apply, in order.'),
        refresh: z.boolean().optional().describe('Return the saved rows as SyteLine stored them. Default true.')
      }),
      outputSchema: z.object({
        ido: z.string(),
        applied: z.number(),
        refreshedItems: z.array(z.record(z.string(), z.unknown()))
      }),
      annotations: WRITES
    },
    guarded(client, 'syteline_update_collection', async ({ ido, changes, refresh }, ctx) => {
      const counts = (['insert', 'update', 'delete'] as const)
        .map((action) => [action, changes.filter((c) => c.action === action).length] as const)
        .filter(([, n]) => n > 0)
        .map(([action, n]) => `${action} ${n} row${n === 1 ? '' : 's'}`);
      // Show what will change, not just how many rows, so the approval means something.
      const detail = changes
        .slice(0, 10)
        .map((c, i) => {
          const values = Object.entries(c.properties ?? {})
            .map(([k, v]) => `${k} = ${v === null ? 'blank' : JSON.stringify(v)}`)
            .join(', ');
          return `${i + 1}. ${c.action}${values ? `: ${values}` : ''}`;
        })
        .join('\n');
      const more = changes.length > 10 ? `\n...and ${changes.length - 10} more` : '';
      const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Allow SyteLine to ${counts.join(', ')} in ${ido}?\n${detail}${more}`);
      if (pending) return pending;
      const refreshAfterSave = refresh ?? true;
      const body = {
        IDOName: ido,
        RefreshAfterSave: refreshAfterSave,
        Changes: changes.map((c) => ({
          Action: ACTION_CODES[c.action],
          ItemId: c.itemId ?? '',
          UpdateLocking: 0,
          Properties: Object.entries(c.properties ?? {}).map(([Name, value]) => ({
            Name,
            Value: value === null ? null : String(value),
            IsNull: value === null,
            Modified: true
          }))
        }))
      };
      const result = await client.json<{ RefreshItems?: Array<{ Properties?: Array<{ Name: string; Value: unknown }> }> }>(
        `update/${encodeURIComponent(ido)}`,
        { method: 'POST', query: { refresh: refreshAfterSave }, json: body }
      );
      const refreshedItems = normalizeItems((result.RefreshItems ?? []).map((item) => item.Properties ?? item));
      return ok({ ido, applied: changes.length, refreshedItems });
    })
  );

  if (allowsAny(client.config.policy.allowMethods)) {
    server.registerTool(
      'syteline_invoke_method',
      {
        title: 'Call an IDO method',
        description: [
          'Call a method on a SyteLine IDO (POST /invoke/{ido}?method=...), such as a stored-procedure-backed method or an extension class method.',
          'Pass every parameter in declaration order as strings, including output parameters (pass "" for those). Output values come back in parameters.',
          'SyteLine methods return 0 for success; a non-zero return value comes back as an error, with the messages (usually in an Infobar parameter) and all output parameters.',
          'Methods can change data. Confirm with the user before calling a method whose effect you are not sure of.'
        ].join('\n'),
        inputSchema: z.object({
          ido: z.string().min(1).describe('IDO collection name, case-sensitive.'),
          method: z.string().min(1).describe('Method name, case-sensitive.'),
          parameters: z.array(z.string()).default([]).describe('Method parameters as strings, in order.')
        }),
        outputSchema: z.object({
          returnValue: z.string().optional(),
          parameters: z.array(z.unknown())
        }),
        annotations: WRITES
      },
      guarded(client, 'syteline_invoke_method', async ({ ido, method, parameters }, ctx) => {
        const pending = confirmWrite(
          server,
          client.config.confirmWrites,
          ctx,
          `Allow SyteLine to run the method ${ido}.${method}(${parameters.map((p) => JSON.stringify(p)).join(', ')})?`
        );
        if (pending) return pending;
        const result = await client.json<{ ReturnValue?: string; Parameters?: unknown[] }>(
          `invoke/${encodeURIComponent(ido)}`,
          { method: 'POST', query: { method }, json: parameters }
        );
        const returnValue = result.ReturnValue == null ? undefined : String(result.ReturnValue).trim();
        const output = { returnValue, parameters: result.Parameters ?? [] };
        if (returnValue !== undefined && returnValue !== '' && returnValue !== '0' && /^-?\d+$/.test(returnValue)) {
          const messages = output.parameters.filter((p): p is string => typeof p === 'string' && /[a-z]{2,}\s/i.test(p));
          return fail(
            [
              `${ido}.${method} returned ${returnValue}, which means it failed.`,
              messages.length ? `Messages: ${messages.join(' | ')}` : 'It returned no message.',
              `Output: ${JSON.stringify(output)}`
            ].join('\n')
          );
        }
        return ok(output);
      })
    );
  }

  if (allowsAny(client.config.policy.allowEvents)) {
    server.registerTool(
      'syteline_fire_event',
      {
        title: 'Fire an Application Event System event',
        description:
          'Fire a named AES event (POST /aes/{eventName}) so its handlers run, for example to start a workflow. Output parameters come back with their values. SyteLine reports success even for an event name that does not exist or has no handlers, so success does not prove anything ran. Confirm with the user first; event handlers can change data or send messages.',
        inputSchema: z.object({
          eventName: z.string().min(1).describe('Event name, case-sensitive.'),
          parameters: z
            .array(
              z.object({
                name: z.string().min(1),
                value: z.string().default(''),
                output: z.boolean().optional().describe('True for a parameter the event writes back.')
              })
            )
            .default([])
        }),
        outputSchema: z.object({
          eventName: z.string(),
          parameters: z.array(z.object({ name: z.string(), value: z.unknown() }))
        }),
        annotations: WRITES
      },
      guarded(client, 'syteline_fire_event', async ({ eventName, parameters }, ctx) => {
        const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Allow SyteLine to fire the event ${eventName}?`);
        if (pending) return pending;
        const result = await client.json<{ Parameters?: Array<{ Name: string; Value: unknown }> }>(
          `aes/${encodeURIComponent(eventName)}`,
          {
            method: 'POST',
            json: parameters.map((p) => ({ Name: p.name, Value: p.value, Return: p.output ?? false }))
          }
        );
        return ok({
          eventName,
          parameters: (result.Parameters ?? []).map((p) => ({ name: p.Name, value: p.Value }))
        });
      })
    );
  }
}
