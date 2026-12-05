import { CLIENT_CAPABILITIES_META_KEY, acceptedContent, inputRequired, isInputRequiredResult } from '@modelcontextprotocol/server';
import type { CallToolResult, InputRequiredResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SytelineError, withRequestSignal, type SytelineClient } from '../syteline/client.js';
import { redact, type AuditRecord } from '../audit.js';
import { policyRefusal } from '../policy.js';
import { log } from '../log.js';

/** A successful result: structured data for clients, plus the same as JSON text for models that read text. */
export function ok<T extends Record<string, unknown>>(data: T): CallToolResult & { structuredContent: T } {
  return {
    // Compact: indentation costs the model's context about 40% more for the same rows.
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data
  };
}

/** A failed result the model can see and act on (rather than a protocol error it can't). */
export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Wraps a tool handler so that:
 * - the access policy is checked before anything reaches SyteLine,
 * - SyteLine and network errors come back as `isError` results,
 * - cancelling the MCP request aborts the SyteLine calls it made,
 * - every call is written to the audit log, when one is configured.
 */
export function guarded<A, R extends CallToolResult | InputRequiredResult = CallToolResult>(
  client: SytelineClient,
  toolName: string,
  handler: (args: A, ctx: ServerContext) => Promise<R>
): (args: A, ctx: ServerContext) => Promise<R | CallToolResult> {
  return async (args: A, ctx: ServerContext) => {
    const started = Date.now();
    const audit = (outcome: AuditRecord['outcome'], message?: string) => {
      if (!client.audit) return;
      const approved = acceptedContent(ctx?.mcpReq?.inputResponses, 'confirm', confirmation)?.confirm === true ? true : undefined;
      client.audit.write({
        time: new Date(started).toISOString(),
        user: client.identity,
        tool: toolName,
        args: redact(args) as Record<string, unknown>,
        outcome,
        approved,
        ms: Date.now() - started,
        message: message?.slice(0, 500)
      });
    };
    const refusal = policyRefusal(client.config.policy, toolName, (args ?? {}) as Record<string, unknown>, { readOnly: client.config.readOnly });
    if (refusal) {
      log(`${toolName} refused by policy: ${refusal}`);
      audit('denied', refusal);
      return fail(refusal);
    }
    try {
      const result = await withRequestSignal(ctx?.mcpReq?.signal, () => handler(args, ctx));
      if (isInputRequiredResult(result)) {
        audit('awaiting_approval');
      } else if ((result as CallToolResult).isError) {
        const text = ((result as CallToolResult).content ?? []).map((c) => ('text' in c ? c.text : '')).join(' ');
        audit(text.startsWith('The user did not approve') ? 'declined' : 'error', text);
      } else {
        audit('ok');
      }
      return result;
    } catch (error) {
      if (error instanceof SytelineError) {
        log(`${toolName} failed: ${error.message}`);
        audit('error', error.message);
        return fail(error.message);
      }
      log(`${toolName} failed unexpectedly`, error);
      const message = `${toolName} failed: ${error instanceof Error ? error.message : String(error)}`;
      audit('error', message);
      return fail(message);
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

const confirmation = z.object({ confirm: z.boolean().describe('Allow this change') });

/**
 * Asks the user to approve a write before it runs (SYTELINE_CONFIRM_WRITES), using the
 * 2026-07-28 input_required flow; the SDK turns it into an elicitation for older clients.
 * Returns undefined once the user has approved, so the caller goes ahead.
 */
export function confirmWrite(
  server: McpServer,
  enabled: boolean,
  ctx: ServerContext,
  message: string
): InputRequiredResult | CallToolResult | undefined {
  if (!enabled) return undefined;
  const responses = ctx?.mcpReq?.inputResponses;
  if (acceptedContent(responses, 'confirm', confirmation)?.confirm === true) return undefined;
  if (responses && 'confirm' in responses) {
    return fail('The user did not approve this change, so nothing was written. Ask them what they want to do instead.');
  }
  // Without elicitation the SDK would answer with its own error (a protocol error on 2026-07-28,
  // which the model never sees), so say it here as a tool error. A 2026-07-28 request states the
  // client's capabilities itself; a 2025-era connection declared them when it connected.
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const capabilities = (
    envelope && CLIENT_CAPABILITIES_META_KEY in envelope ? envelope[CLIENT_CAPABILITIES_META_KEY] : server.server.getClientCapabilities()
  ) as { elicitation?: unknown } | undefined;
  if (capabilities && !capabilities.elicitation) {
    return fail(
      'This server is set to ask the user before every write (SYTELINE_CONFIRM_WRITES), but this client cannot show that question, so nothing was written. Tell the user to approve writes in a client that supports elicitation, or to turn SYTELINE_CONFIRM_WRITES off.'
    );
  }
  return inputRequired({
    inputRequests: { confirm: inputRequired.elicit({ message, requestedSchema: confirmation }) }
  });
}
