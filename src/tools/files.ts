import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { BinaryResult, SytelineClient } from '../syteline/client.js';
import { formatBytes } from '../syteline/client.js';
import { confirmWrite, fail, fromBase64, guarded, ok, toBase64 } from './common.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const UPLOAD = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const ido = z.string().min(1).describe('IDO collection name, case-sensitive.');
const rowPointer = z.string().min(1).describe('RowPointer of the row the file or document belongs to (load it with syteline_load_collection).');

/** Returns a downloaded file as an embedded resource, which clients can save or render. */
function fileResult(file: BinaryResult, uri: string, fallbackName: string): CallToolResult {
  const name = file.fileName ?? fallbackName;
  const contentType = sniffContentType(file.bytes, file.contentType);
  const summary = { name, contentType, size: file.bytes.byteLength, sizeText: formatBytes(file.bytes.byteLength) };
  return {
    content: [
      { type: 'text', text: `Downloaded ${name} (${summary.sizeText}, ${contentType}).` },
      { type: 'resource', resource: { uri, mimeType: contentType, blob: toBase64(file.bytes) } }
    ],
    structuredContent: summary
  };
}

/** Recognizes common file types by their first bytes, for servers that label everything application/octet-stream. */
export function sniffContentType(bytes: Uint8Array, declared: string): string {
  if (declared && !declared.startsWith('application/octet-stream')) return declared;
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  if (starts(0x25, 0x50, 0x44, 0x46)) return 'application/pdf';
  return declared || 'application/octet-stream';
}

/** Replaces each document's embedded content with its size, so a listing never pulls whole files into context. */
function withoutContent(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === 'DocumentObject') {
      out.DocumentSizeBytes = typeof value === 'string' ? Math.floor((value.replace(/\s+/g, '').replace(/=+$/, '').length * 3) / 4) : null;
    } else {
      out[key] = value;
    }
  }
  return out;
}

const fileSummary = z.object({ name: z.string(), contentType: z.string(), size: z.number(), sizeText: z.string() });

export function registerFileTools(server: McpServer, client: SytelineClient, options: { includeWrites: boolean }): void {
  server.registerTool(
    'syteline_list_documents',
    {
      title: 'List attached documents',
      description: 'List the document objects attached to a SyteLine row (GET /docobj/list), such as PDFs or drawings attached to an item or order. Returns names, types and sizes, not contents; use syteline_download_document for a file.',
      inputSchema: z.object({
        ido,
        rowPointer,
        docName: z.string().optional().describe('Only documents with this name.'),
        docExt: z.string().optional().describe('Only documents with this extension, e.g. "pdf".')
      }),
      outputSchema: z.object({ count: z.number(), documents: z.array(z.record(z.string(), z.unknown())) }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_list_documents', async (args) => {
      const result = await client.json<{ Documents?: Array<Record<string, unknown>> }>('docobj/list', {
        query: { ido: args.ido, rowPointer: args.rowPointer, docName: args.docName, docExt: args.docExt }
      });
      const documents = (result.Documents ?? []).map(withoutContent);
      return ok({ count: documents.length, documents });
    })
  );

  server.registerTool(
    'syteline_download_document',
    {
      title: 'Download an attached document',
      description: `Download a document object attached to a SyteLine row (GET /docobj/{ido}). Use syteline_list_documents to find the name and sequence. Files over ${formatBytes(client.config.maxDownloadBytes)} are refused.`,
      inputSchema: z.object({
        ido,
        rowPointer,
        name: z.string().optional().describe('Document name.'),
        refSeq: z.number().int().optional().describe('Reference sequence of the document, when a row has several with the same name.')
      }),
      outputSchema: fileSummary,
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_download_document', async (args) => {
      const which = [args.name ? `named "${args.name}"` : '', args.refSeq != null ? `with refSeq ${args.refSeq}` : '']
        .filter(Boolean)
        .join(' ');
      const missing = `No document ${which ? `${which} ` : ''}is attached to that row. Call syteline_list_documents to see what is there.`;
      let file: BinaryResult;
      try {
        file = await client.binary(`docobj/${encodeURIComponent(args.ido)}`, {
          query: { rowPointer: args.rowPointer, name: args.name, refSeq: args.refSeq }
        });
      } catch (error) {
        // SyteLine answers an unknown name or sequence with a raw .NET "Index was out of range" error.
        if (error instanceof Error && /index was out of range/i.test(error.message)) return fail(missing);
        throw error;
      }
      if (file.bytes.byteLength === 0) return fail(missing);
      return fileResult(file, `syteline://docobj/${args.ido}/${args.rowPointer}/${args.name ?? 'document'}`, args.name ?? 'document');
    })
  );

  server.registerTool(
    'syteline_download_file',
    {
      title: 'Download a file property',
      description: `Download the contents of a binary (file or image) property on a SyteLine row (GET /file/{ido}). Files over ${formatBytes(client.config.maxDownloadBytes)} are refused.`,
      inputSchema: z.object({
        ido,
        property: z.string().min(1).describe('Name of the binary property.'),
        rowPointer
      }),
      outputSchema: fileSummary,
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_download_file', async (args) => {
      const file = await client.binary(`file/${encodeURIComponent(args.ido)}`, {
        query: { property: args.property, rowPointer: args.rowPointer }
      });
      if (file.bytes.byteLength === 0) {
        return fail(`${args.ido}.${args.property} is empty on that row; there is no file to download.`);
      }
      return fileResult(file, `syteline://file/${args.ido}/${args.property}/${args.rowPointer}`, args.property);
    })
  );

  if (!options.includeWrites) return;

  server.registerTool(
    'syteline_upload_document',
    {
      title: 'Attach a document to a row',
      description: [
        'Attach a file as a document object to a SyteLine row (POST /docobj/{ido}). Content is base64.',
        'SyteLine files the upload under the default document type for its extension and may mark it external (Internal = 0), which can make it visible in customer or vendor portals.',
        'Tell the user that; if it must stay internal, check the new row in DocumentObjectAndRefViews with syteline_load_collection and correct it with syteline_update_collection.'
      ].join('\n'),
      inputSchema: z.object({
        ido,
        rowPointer,
        name: z.string().min(1).describe('Document name.'),
        description: z.string().optional(),
        extension: z.string().min(1).describe('File extension without the dot, e.g. "pdf".'),
        contentBase64: z.string().min(1).describe('File contents, base64-encoded.')
      }),
      outputSchema: z.object({ uploaded: z.boolean(), name: z.string(), size: z.number() }),
      annotations: { ...UPLOAD, destructiveHint: false, idempotentHint: false }
    },
    guarded(client, 'syteline_upload_document', async (args, ctx) => {
      const bytes = fromBase64(args.contentBase64);
      const pending = confirmWrite(
        server,
        client.config.confirmWrites,
        ctx,
        `Allow SyteLine to attach ${args.name}.${args.extension.replace(/^\./, '')} (${formatBytes(bytes.byteLength)}) to a ${args.ido} row?`
      );
      if (pending) return pending;
      await client.json(`docobj/${encodeURIComponent(args.ido)}`, {
        method: 'POST',
        query: { rowPointer: args.rowPointer, name: args.name, desc: args.description, ext: args.extension.replace(/^\./, '') },
        binary: bytes
      });
      return ok({ uploaded: true, name: args.name, size: bytes.byteLength });
    })
  );

  server.registerTool(
    'syteline_upload_file',
    {
      title: 'Replace a file property',
      description: 'Write a file into a binary (file or image) property on a SyteLine row (POST /file/{ido}), replacing what is there. Content is base64.',
      inputSchema: z.object({
        ido,
        property: z.string().min(1).describe('Name of the binary property.'),
        itemId: z.string().min(1).describe("The row's _ItemId from syteline_load_collection."),
        contentBase64: z.string().min(1).describe('File contents, base64-encoded.')
      }),
      outputSchema: z.object({ uploaded: z.boolean(), size: z.number() }),
      annotations: UPLOAD
    },
    guarded(client, 'syteline_upload_file', async (args, ctx) => {
      const bytes = fromBase64(args.contentBase64);
      const pending = confirmWrite(
        server,
        client.config.confirmWrites,
        ctx,
        `Allow SyteLine to replace ${args.ido}.${args.property} on a row with a ${formatBytes(bytes.byteLength)} file?`
      );
      if (pending) return pending;
      await client.json(`file/${encodeURIComponent(args.ido)}`, {
        method: 'POST',
        query: { property: args.property, itemId: args.itemId },
        binary: bytes
      });
      return ok({ uploaded: true, size: bytes.byteLength });
    })
  );
}
