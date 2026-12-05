import { appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './log.js';

/**
 * One JSON line per tool call, so a site can answer "who asked the assistant to
 * change what, and who approved it". Written to SYTELINE_AUDIT_LOG (a file path,
 * or "stderr"). File content and long values are summarized, never stored.
 */
export interface AuditRecord {
  time: string;
  user: string;
  tool: string;
  args: Record<string, unknown>;
  outcome: 'ok' | 'error' | 'denied' | 'declined' | 'awaiting_approval';
  approved?: boolean;
  ms: number;
  message?: string;
}

export interface AuditSink {
  write(record: AuditRecord): void;
}

const SECRET_KEY = /pass(word)?|secret|token|credential/i;

/** Copies args with file content and secrets replaced by a short note. */
export function redact(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    if (SECRET_KEY.test(key)) return '[redacted]';
    if (/base64/i.test(key)) return `[${Math.floor((value.replace(/\s+/g, '').length * 3) / 4)} bytes]`;
    return value.length > 500 ? `${value.slice(0, 500)}… (${value.length} chars)` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => redact(v, key));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    // A {name, value} pair (event parameters) is secret when its name says so.
    const pairName = (value as { name?: unknown; Name?: unknown }).name ?? (value as { Name?: unknown }).Name;
    if (typeof pairName === 'string' && SECRET_KEY.test(pairName)) {
      return Object.fromEntries(entries.map(([k, v]) => [k, /^value$/i.test(k) ? '[redacted]' : redact(v, k)]));
    }
    return Object.fromEntries(entries.map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

export function createAuditSink(target: string | undefined): AuditSink | undefined {
  if (!target) return undefined;
  if (target === 'stderr') {
    return { write: (record) => console.error(`[syteline-mcp:audit] ${JSON.stringify(record)}`) };
  }
  // "~/..." is not expanded by Node; without this the log would silently never be written.
  if (target === '~' || target.startsWith('~/')) target = join(homedir(), target.slice(1));
  // Appends are queued so lines never interleave, and a failing disk never fails a tool call.
  let queue = Promise.resolve();
  return {
    write(record) {
      const line = `${JSON.stringify(record)}\n`;
      queue = queue.then(() => appendFile(target, line, { mode: 0o600 })).catch((error) => log(`Could not write the audit log ${target}`, error));
    }
  };
}
