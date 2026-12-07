import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../log.js';

/**
 * A local index of the SyteLine Solution SDK (the SL10 extension class source an Infor partner
 * downloads). Read from the developer's own disk (SYTELINE_SDK_PATH) and never bundled or sent
 * anywhere but the model: the SDK is Infor's licensed code. Every answer names the SDK release it
 * came from, because the SDK shows what Infor shipped, not what a tenant runs.
 */

export interface SdkParam {
  name: string;
  /** The declared type as written: string, int?, DateTime?, Decimal, Object... */
  type: string;
  /** ref / out (C#) or ByRef (VB): an output parameter the method writes back. */
  output: boolean;
  optional: boolean;
  defaultValue?: string;
}

export interface SdkMethod {
  ido: string;
  method: string;
  /** The extension class (C# or VB) that serves the IDO. */
  className: string;
  /** Path from the SDK root, with forward slashes. */
  file: string;
  line: number;
  language: 'cs' | 'vb';
  /** The IDOMethod attribute's flags, e.g. MethodFlags.None or MethodFlags.CustomLoad. */
  flags: string;
  /** The parameter the attribute names for messages, usually Infobar. */
  messageParameter?: string;
  returnType: string;
  parameters: SdkParam[];
  /** Interfaces the method body asks for with GetService, in order: the next hop of the call chain. */
  services: string[];
  /** Stored procedures and other IDO methods the body calls itself (legacy VB classes do). */
  directCalls: string[];
  obsolete?: string;
}

export interface SdkIndexData {
  version: 2;
  root: string;
  release: string;
  builtAt: string;
  fileCount: number;
  methods: SdkMethod[];
}

const SOURCE = /\.(cs|vb)$/i;
const INDEX_VERSION = 2;

/** The release a folder holds, from names like 2026.10.01.12_SL10SolutionSDK. */
export function releaseOf(root: string): string {
  const match = /(\d{4}\.\d{2}\.\d{2}\.\d+)/.exec(root);
  return match ? match[1]! : path.basename(root);
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'bin' || entry.name === 'obj') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (SOURCE.test(entry.name)) out.push(full);
  }
}

/** Splits a parameter list at top-level commas (not inside <>, (), [] or quotes). */
export function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  let quote: string | undefined;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ('<([{'.includes(ch)) depth++;
    else if ('>)]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** The text between the parenthesis at `open` and its match, and the index after the match. */
function balanced(text: string, open: number): { inner: string; end: number } | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { inner: text.slice(open + 1, i), end: i + 1 };
    }
  }
  return undefined;
}

const stripNamespace = (name: string) => name.replace(/^global::/, '').split('.').pop()!.trim();
const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

function parseCsParam(raw: string): SdkParam {
  let text = raw.replace(/\[[^\]]*\]\s*/g, '').trim();
  let optional = /\[\s*Optional/i.test(raw);
  let defaultValue: string | undefined;
  const eq = text.indexOf('=');
  if (eq >= 0) {
    defaultValue = text.slice(eq + 1).trim();
    text = text.slice(0, eq).trim();
    optional = true;
  }
  let output = false;
  const mod = /^(ref|out|in|params|this)\s+/.exec(text);
  if (mod) {
    output = mod[1] === 'ref' || mod[1] === 'out';
    text = text.slice(mod[0].length);
  }
  const lastSpace = text.lastIndexOf(' ');
  return {
    name: lastSpace >= 0 ? text.slice(lastSpace + 1) : text,
    type: lastSpace >= 0 ? text.slice(0, lastSpace).replace(/\s+/g, '') : 'object',
    output,
    optional,
    ...(defaultValue !== undefined ? { defaultValue } : {})
  };
}

function parseVbParam(raw: string): SdkParam {
  let text = raw.replace(/(^|\s)_(\s|$)/g, ' ').replace(/<[^>]*>\s*/g, '').trim();
  let optional = /<\s*\[?Optional/i.test(raw) || /^Optional\s/i.test(text);
  text = text.replace(/^Optional\s+/i, '');
  let defaultValue: string | undefined;
  const eq = text.indexOf('=');
  if (eq >= 0) {
    defaultValue = text.slice(eq + 1).trim();
    text = text.slice(0, eq).trim();
    optional = true;
  }
  const output = /^ByRef\s/i.test(text);
  text = text.replace(/^(ByRef|ByVal|ParamArray)\s+/i, '');
  const [name = '', type = 'Object'] = text.split(/\s+As\s+/i);
  return { name: name.replace(/\(\)$/, '').trim(), type: type.trim(), output, optional, ...(defaultValue !== undefined ? { defaultValue } : {}) };
}

/** Names of the interfaces a method body asks for: GetService<IFoo>() in C#, GetService(Of IFoo)() in VB. */
function servicesIn(body: string): string[] {
  const names = new Set<string>();
  for (const m of body.matchAll(/GetService\s*<\s*([\w.]+)\s*>/g)) names.add(stripNamespace(m[1]!));
  for (const m of body.matchAll(/GetService\s*\(\s*Of\s+([\w.]+)\s*\)/gi)) names.add(stripNamespace(m[1]!));
  return [...names];
}

/** Stored procedures and IDO methods a body calls directly. */
export function directCallsIn(body: string): string[] {
  const calls = new Set<string>();
  for (const m of body.matchAll(/CommandText\s*=\s*"([^"]+)"/g)) calls.add(`sql:${m[1]}`);
  for (const m of body.matchAll(/\.Invoke\s*\(\s*"(\w+)"\s*,\s*"(\w+)"/g)) calls.add(`ido:${m[1]}.${m[2]}`);
  for (const m of body.matchAll(/new\s+InvokeRequestData\s*\(\s*"(\w+)"\s*,\s*"(\w+)"/gi)) calls.add(`ido:${m[1]}.${m[2]}`);
  for (const m of body.matchAll(/New\s+InvokeRequestData\s*\(\s*"(\w+)"\s*,\s*"(\w+)"/g)) calls.add(`ido:${m[1]}.${m[2]}`);
  for (const m of body.matchAll(/\.LoadCollection\s*\(\s*"(\w+)"/g)) calls.add(`load:${m[1]}`);
  return [...calls];
}

/** Every [IDOMethod] in one extension class file. Exported for tests. */
export function parseExtensionClass(text: string, file: string): SdkMethod[] {
  const language: 'cs' | 'vb' = file.toLowerCase().endsWith('.vb') ? 'vb' : 'cs';
  const classMatch = language === 'cs' ? /\[\s*IDOExtensionClass\s*\(\s*"([^"]+)"\s*\)\s*\]/.exec(text) : /<\s*IDOExtensionClass\s*\(\s*"([^"]+)"\s*\)\s*>/i.exec(text);
  if (!classMatch) return [];
  const ido = classMatch[1]!;
  const classNameMatch = (language === 'cs' ? /\bclass\s+(\w+)/ : /\bClass\s+(\w+)/i).exec(text.slice(classMatch.index));
  const className = classNameMatch?.[1] ?? ido;
  const attr = language === 'cs' ? /\[\s*IDOMethod\s*\(([^)]*)\)\s*\]/g : /<\s*IDOMethod\s*\(([^)]*)\)\s*>/gi;
  const starts = [...text.matchAll(attr)];
  const methods: SdkMethod[] = [];
  for (let n = 0; n < starts.length; n++) {
    const m = starts[n]!;
    const args = splitTopLevel(m[1]!);
    const flags = args[0] ?? 'MethodFlags.None';
    const messageParameter = args[1]?.replace(/"/g, '') || undefined;
    const after = m.index! + m[0].length;
    const next = starts[n + 1]?.index ?? text.length;
    const segment = text.slice(after, next);
    const header =
      language === 'cs'
        ? /\bpublic\s+(?:static\s+|virtual\s+|override\s+|new\s+)*([\w.<>?,\s\[\]()]+?)\s+(\w+)\s*\(/.exec(segment)
        : /\bPublic\s+(?:Overridable\s+|Overrides\s+|Shared\s+)*(Function|Sub)\s+(\w+)\s*\(/i.exec(segment);
    if (!header) continue;
    const open = after + header.index + header[0].length - 1;
    const params = balanced(text, open);
    if (!params) continue;
    let returnType: string;
    let bodyStart = params.end;
    if (language === 'cs') {
      returnType = header[1]!.replace(/\s+/g, ' ').trim();
    } else {
      const asMatch = /^\s*As\s+([\w.()?,\s]+?)\s*(\r?\n|$)/i.exec(text.slice(params.end, params.end + 200));
      returnType = header[1]!.toLowerCase() === 'sub' ? 'Void' : (asMatch?.[1]?.replace(/\s+(Implements|Handles)\b.*$/i, '').trim() ?? 'Object');
      if (asMatch) bodyStart += asMatch[0].length;
    }
    const body = text.slice(bodyStart, next);
    // Attributes written between [IDOMethod] and the method, such as [Obsolete("...")].
    const between = text.slice(Math.max(0, m.index! - 300), after + header.index);
    const obsolete = /Obsolete\s*\(\s*"([^"]*)"/.exec(between)?.[1];
    methods.push({
      ido,
      method: header[2]!,
      className,
      file,
      line: lineAt(text, after + header.index),
      language,
      flags: flags.trim(),
      messageParameter,
      returnType,
      parameters: splitTopLevel(params.inner).map(language === 'cs' ? parseCsParam : parseVbParam),
      services: servicesIn(body),
      directCalls: directCallsIn(body),
      ...(obsolete ? { obsolete } : {})
    });
  }
  return methods;
}

/** A signature string for comparing releases: types, order and output flags, not names' case. */
export function signatureOf(method: SdkMethod): string {
  const p = method.parameters.map((x) => `${x.output ? 'ref ' : ''}${x.type.toLowerCase()} ${x.name.toLowerCase()}${x.optional ? '?' : ''}`);
  return `${method.returnType.toLowerCase()}(${p.join(', ')})`;
}

export class SdkIndex {
  private readonly byIdo = new Map<string, SdkMethod[]>();
  /** Lower-cased file name -> full paths, for finding an interface or class by name. */
  private files?: Map<string, string[]>;

  constructor(readonly data: SdkIndexData) {
    for (const m of data.methods) {
      const key = m.ido.toLowerCase();
      const list = this.byIdo.get(key) ?? [];
      list.push(m);
      this.byIdo.set(key, list);
    }
  }

  get release(): string {
    return this.data.release;
  }

  get root(): string {
    return this.data.root;
  }

  idoCount(): number {
    return this.byIdo.size;
  }

  methodsOf(ido: string): SdkMethod[] {
    return this.byIdo.get(ido.toLowerCase()) ?? [];
  }

  /** The method, preferring the customer-facing CSI tree over CSI_Internal and samples. */
  find(ido: string, method: string): SdkMethod | undefined {
    const matches = this.methodsOf(ido).filter((m) => m.method.toLowerCase() === method.toLowerCase());
    return matches.sort((a, b) => rank(a.file) - rank(b.file))[0];
  }

  idoNames(): string[] {
    return [...new Set(this.data.methods.map((m) => m.ido))].sort();
  }

  /** Every source file whose name (without extension) is `name`, case-insensitive. */
  async filesNamed(name: string): Promise<string[]> {
    if (!this.files) {
      const all: string[] = [];
      await walk(this.root, all);
      this.files = new Map();
      for (const f of all) {
        const key = path.basename(f).replace(SOURCE, '').toLowerCase();
        const list = this.files.get(key) ?? [];
        list.push(f);
        this.files.set(key, list);
      }
    }
    return (this.files.get(name.toLowerCase()) ?? []).sort((a, b) => rank(a) - rank(b));
  }

  /** Files that register services (CompositionRoot and the module registrars). */
  async registrarFiles(): Promise<string[]> {
    await this.filesNamed('');
    const out: string[] = [];
    for (const paths of this.files!.values()) for (const p of paths) if (/(Registrar|CompositionRoot)[^/\\]*\.cs$/i.test(p)) out.push(p);
    return out;
  }

  relative(file: string): string {
    return path.relative(this.root, file).split(path.sep).join('/');
  }
}

/** Customer-facing source first: CSI/ before CSI_Internal/ and CSI_Common/, samples last. */
function rank(file: string): number {
  const f = file.replace(/\\/g, '/');
  if (/\/CustomCode\//.test(f)) return 3;
  if (/\/CSI_Internal\//.test(f)) return 2;
  if (/\/CSI_Common\//.test(f)) return 1;
  return 0;
}

function defaultCacheDir(): string {
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'syteline-dev');
}

/**
 * Builds (or reads from cache) the index of IDO extension classes under an SDK folder. Only files
 * that can hold an entry point are read: VB classes, C# under an MG folder, and the ICSL libraries,
 * about 2,300 of the 48,000 files in the 2026.10 SDK.
 */
export async function loadSdkIndex(root: string, options: { cacheDir?: string; refresh?: boolean } = {}): Promise<SdkIndex> {
  const resolved = path.resolve(root);
  const stat = await fs.stat(resolved).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`SYTELINE_SDK_PATH "${root}" is not a folder.`);
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const cacheFile = path.join(cacheDir, `sdk-${createHash('sha256').update(resolved).digest('hex').slice(0, 16)}.json`);
  const all: string[] = [];
  await walk(resolved, all);
  if (!options.refresh) {
    try {
      const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as SdkIndexData;
      if (cached.version === INDEX_VERSION && cached.root === resolved && cached.fileCount === all.length) return new SdkIndex(cached);
    } catch {
      // no cache yet
    }
  }
  const started = Date.now();
  const candidates = all.filter((f) => {
    const p = f.replace(/\\/g, '/');
    return /\.vb$/i.test(p) || /\/MG\//.test(p) || /\/ICSL/i.test(p) || /\/CustomCode\//.test(p);
  });
  const methods: SdkMethod[] = [];
  for (const file of candidates) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    if (!/IDOExtensionClass/.test(text)) continue;
    methods.push(...parseExtensionClass(text, path.relative(resolved, file).split(path.sep).join('/')));
  }
  const data: SdkIndexData = { version: INDEX_VERSION, root: resolved, release: releaseOf(resolved), builtAt: new Date().toISOString(), fileCount: all.length, methods };
  log(`Indexed SDK ${data.release}: ${methods.length} IDO methods from ${candidates.length} files in ${Date.now() - started} ms`);
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cacheFile, JSON.stringify(data));
  } catch (error) {
    log(`Could not cache the SDK index in ${cacheDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return new SdkIndex(data);
}

export interface ChainHop {
  kind: 'interface' | 'implementation' | 'stored-procedure' | 'ido-method' | 'note';
  name: string;
  file?: string;
  line?: number;
  detail?: string;
}

/**
 * Follows a method's call chain through the SDK source: the IDO method, the interfaces it asks
 * for with GetService, where each interface is registered and which class implements it, and
 * whether that class is real C# or a "bounce" that still runs a stored procedure.
 */
export async function traceCallChain(index: SdkIndex, method: SdkMethod, options: { depth?: number } = {}): Promise<ChainHop[]> {
  const hops: ChainHop[] = [];
  for (const call of method.directCalls) {
    const [kind, name] = call.split(/:(.*)/s) as [string, string];
    hops.push({ kind: kind === 'sql' ? 'stored-procedure' : kind === 'ido' ? 'ido-method' : 'note', name, detail: kind === 'load' ? 'loads this IDO' : 'called directly by the extension class' });
  }
  const registrations = await registrationsOf(index);
  const seen = new Set<string>();
  const visit = async (iface: string, depth: number, member: string) => {
    if (seen.has(iface) || depth > (options.depth ?? 3)) return;
    seen.add(iface);
    const declFile = (await index.filesNamed(iface))[0];
    const declLine = declFile ? await lineOf(declFile, new RegExp(`\\b${member}\\s*\\(`)) : undefined;
    hops.push({ kind: 'interface', name: iface, file: declFile ? index.relative(declFile) : undefined, line: declLine, detail: depth > 0 ? `depth ${depth}` : undefined });
    const impls = registrations.get(iface) ?? [];
    if (!impls.length) {
      // No registration found: look for a class that names the interface in its base list.
      hops.push({ kind: 'note', name: iface, detail: 'No service registration found in CompositionRoot or a module registrar.' });
      return;
    }
    for (const reg of impls) {
      const implFile = (await index.filesNamed(reg.impl))[0];
      const text = implFile ? await fs.readFile(implFile, 'utf8').catch(() => '') : '';
      const procs = [...text.matchAll(/CommandText\s*=\s*"([^"]+)"/g)].map((m) => m[1]!);
      const isStoredProc = /CommandType\.StoredProcedure/.test(text);
      const obsolete = /\[\s*(System\.)?Obsolete\s*\(\s*"([^"]*)"/.exec(text)?.[2];
      hops.push({
        kind: 'implementation',
        name: reg.impl,
        file: implFile ? index.relative(implFile) : undefined,
        line: implFile ? await lineOf(implFile, new RegExp(`\\b${member}\\s*\\(`)) : undefined,
        detail: [
          `registered in ${index.relative(reg.file)}:${reg.line}`,
          isStoredProc && procs.length ? `bounce: runs stored procedure ${[...new Set(procs)].join(', ')}` : 'C# implementation (no stored procedure call)',
          obsolete ? `obsolete: ${obsolete}` : ''
        ]
          .filter(Boolean)
          .join('; ')
      });
      for (const p of new Set(procs)) if (isStoredProc) hops.push({ kind: 'stored-procedure', name: p, file: implFile ? index.relative(implFile) : undefined });
      // Constructor-injected interfaces are the next hops (adapters forward to a V2 interface, App classes call helpers).
      // A bounce ends the chain: what it injects is data-access plumbing.
      if (isStoredProc && procs.length) continue;
      const ctor = new RegExp(`\\b(?:public|internal)\\s+${reg.impl}\\s*\\(([^)]*)\\)`).exec(text);
      if (ctor) {
        for (const p of splitTopLevel(ctor[1]!)) {
          const type = stripNamespace(p.trim().split(/\s+/)[0] ?? '');
          if (/^I[A-Z]\w+$/.test(type) && registrations.has(type) && !/^I(ApplicationDB|AppDBProvider|CSIFeatureActiveChecker|IDOInvoker|Logger)\b/.test(type)) {
            await visit(type, depth + 1, member);
          }
        }
      }
    }
  };
  for (const iface of method.services) await visit(iface, 0, method.method);
  return hops;
}

const registrationCache = new WeakMap<SdkIndex, Map<string, Array<{ impl: string; file: string; line: number }>>>();

/** Interface -> implementing classes, from AddScoped<I, C>() style registrations. */
export async function registrationsOf(index: SdkIndex): Promise<Map<string, Array<{ impl: string; file: string; line: number }>>> {
  const cached = registrationCache.get(index);
  if (cached) return cached;
  const map = new Map<string, Array<{ impl: string; file: string; line: number }>>();
  for (const file of await index.registrarFiles()) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    for (const m of text.matchAll(/\b\w*(?:Add|Register|Bind)\w*\s*<\s*([\w.]+)\s*,\s*([\w.]+)\s*>/g)) {
      const iface = stripNamespace(m[1]!);
      const impl = stripNamespace(m[2]!);
      const list = map.get(iface) ?? [];
      if (!list.some((r) => r.impl === impl)) list.push({ impl, file, line: lineAt(text, m.index!) });
      map.set(iface, list);
    }
  }
  registrationCache.set(index, map);
  return map;
}

async function lineOf(file: string, pattern: RegExp): Promise<number | undefined> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const m = pattern.exec(text);
  return m ? lineAt(text, m.index) : undefined;
}

export interface SdkDiff {
  from: string;
  to: string;
  added: Array<{ ido: string; method: string; signature: string }>;
  removed: Array<{ ido: string; method: string; signature: string }>;
  changed: Array<{ ido: string; method: string; before: string; after: string }>;
  idosAdded: string[];
  idosRemoved: string[];
}

/** What changed in IDO method signatures between two SDK releases. */
export function diffSdks(before: SdkIndex, after: SdkIndex, filter?: (ido: string) => boolean): SdkDiff {
  const flatten = (index: SdkIndex) => {
    const map = new Map<string, SdkMethod>();
    for (const ido of index.idoNames()) {
      if (filter && !filter(ido)) continue;
      for (const m of index.methodsOf(ido)) {
        const key = `${m.ido.toLowerCase()}.${m.method.toLowerCase()}`;
        const existing = map.get(key);
        if (!existing || rank(m.file) < rank(existing.file)) map.set(key, m);
      }
    }
    return map;
  };
  const a = flatten(before);
  const b = flatten(after);
  const diff: SdkDiff = { from: before.release, to: after.release, added: [], removed: [], changed: [], idosAdded: [], idosRemoved: [] };
  for (const [key, m] of b) {
    const old = a.get(key);
    if (!old) diff.added.push({ ido: m.ido, method: m.method, signature: signatureOf(m) });
    else if (signatureOf(old) !== signatureOf(m)) diff.changed.push({ ido: m.ido, method: m.method, before: signatureOf(old), after: signatureOf(m) });
  }
  for (const [key, m] of a) if (!b.has(key)) diff.removed.push({ ido: m.ido, method: m.method, signature: signatureOf(m) });
  const idosA = new Set([...a.values()].map((m) => m.ido));
  const idosB = new Set([...b.values()].map((m) => m.ido));
  diff.idosAdded = [...idosB].filter((i) => !idosA.has(i)).sort();
  diff.idosRemoved = [...idosA].filter((i) => !idosB.has(i)).sort();
  return diff;
}

/** A positional invoke body for POST /invoke/{ido}?method=..., with placeholders typed from the SDK. */
export function invokeTemplate(parameters: Array<{ name: string; type?: string; output?: boolean }>): string[] {
  return parameters.map((p) => (p.output ? '' : `<${p.name}${p.type ? `: ${p.type}` : ''}>`));
}
