import type { CallToolResult } from '@modelcontextprotocol/server';
import { SytelineError } from '../syteline/client.js';
import { log } from '../log.js';

/** A successful result: structured data for clients, plus the same as JSON text for models that read text. */
export function ok<T extends Record<string, unknown>>(data: T): CallToolResult & { structuredContent: T } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

/** A failed result the model can see and act on (rather than a protocol error it can't). */
export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/** Wraps a tool handler so SyteLine and network errors come back as `isError` results. */
export function guarded<A extends unknown[]>(
  toolName: string,
  handler: (...args: A) => Promise<CallToolResult>
): (...args: A) => Promise<CallToolResult> {
  return async (...args: A) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof SytelineError) {
        log(`${toolName} failed: ${error.message}`);
        return fail(error.message);
      }
      log(`${toolName} failed unexpectedly`, error);
      return fail(`${toolName} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

type Row = Record<string, unknown>;

/**
 * Normalizes LoadCollection `Items` into plain `{ Property: value }` rows.
 * Depending on the Mongoose build, items arrive either as objects or as
 * arrays of `{ Name, Value }` pairs.
 */
export function normalizeItems(items: unknown): Row[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (Array.isArray(item)) {
      const row: Row = {};
      for (const pair of item) {
        if (pair && typeof pair === 'object' && 'Name' in pair) {
          row[String((pair as { Name: unknown }).Name)] = (pair as { Value?: unknown }).Value ?? null;
        }
      }
      return row;
    }
    return item && typeof item === 'object' ? (item as Row) : { value: item };
  });
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function fromBase64(content: string): Uint8Array {
  const cleaned = content.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new SytelineError('contentBase64 is not valid base64.');
  }
  return new Uint8Array(Buffer.from(cleaned, 'base64'));
}
