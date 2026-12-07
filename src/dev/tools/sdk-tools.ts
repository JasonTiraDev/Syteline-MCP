import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SytelineError, type SytelineClient } from '../../syteline/client.js';
import { fail, guarded, ok } from '../../tools/common.js';
import { diffSdks, invokeTemplate, loadSdkIndex, signatureOf, traceCallChain, type SdkIndex, type SdkMethod } from '../sdk.js';
import { matcher } from '../../policy.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

/** The SDK index, built on first use and kept for the process. */
export class SdkSource {
  private index?: Promise<SdkIndex>;
  constructor(
    readonly root: string | undefined,
    private readonly cacheDir?: string
  ) {}

  get configured(): boolean {
    return Boolean(this.root);
  }

  get(): Promise<SdkIndex> {
    if (!this.root) return Promise.reject(new SytelineError('No SDK is configured. Set SYTELINE_SDK_PATH to the folder of an unzipped SL10 Solution SDK.'));
    this.index ??= loadSdkIndex(this.root, { cacheDir: this.cacheDir }).catch((error) => {
      this.index = undefined;
      throw new SytelineError(error instanceof Error ? error.message : String(error));
    });
    return this.index;
  }
}

/** A method as the tools report it: typed parameters, where it lives, and an invoke body to start from. */
export function describeSdkMethod(index: SdkIndex, m: SdkMethod) {
  return {
    sdkRelease: index.release,
    ido: m.ido,
    method: m.method,
    kind: /CustomLoad/i.test(m.flags) ? 'custom load method (returns rows)' : 'method',
    flags: m.flags,
    messageParameter: m.messageParameter,
    returnType: m.returnType,
    parameters: m.parameters.map((p, i) => ({ position: i + 1, ...p })),
    signature: `${m.returnType} ${m.method}(${m.parameters.map((p) => `${p.output ? 'ref ' : ''}${p.type} ${p.name}${p.defaultValue ? ` = ${p.defaultValue}` : p.optional ? ' (optional)' : ''}`).join(', ')})`,
    invokeBody: invokeTemplate(m.parameters),
    source: `${m.file}:${m.line} (${m.className}, ${m.language === 'cs' ? 'C#' : 'VB'})`,
    services: m.services,
    obsolete: m.obsolete
  };
}

export function registerSdkTools(server: McpServer, client: SytelineClient, sdk: SdkSource): void {
  server.registerTool(
    'sldev_sdk_method',
    {
      title: 'Typed IDO method signature from the SDK',
      description: [
        'Look up an IDO method in the local SL10 Solution SDK (SYTELINE_SDK_PATH): its real C# or VB types, which parameters are output (ref/ByRef), optional parameters and their defaults, and whether it is a custom load method. The live tenant only reports VARIANT for every parameter.',
        'Leave method out to list every method the SDK declares for the IDO.',
        'The SDK shows what Infor shipped in that release, not what a tenant runs; compare with sldev_method_signature for the live registration.'
      ].join('\n'),
      inputSchema: z.object({
        ido: z.string().min(1).regex(/^\w+$/).describe('IDO name, e.g. SLCos. Case-insensitive here.'),
        method: z.string().regex(/^\w+$/).optional().describe('Method name, e.g. CalcUpdCOFreightChargeSp. Leave out to list all.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_sdk_method', async ({ ido, method }) => {
      const index = await sdk.get();
      const methods = index.methodsOf(ido);
      if (!methods.length) {
        const near = index.idoNames().filter((n) => n.toLowerCase().includes(ido.toLowerCase().replace(/^sl/, ''))).slice(0, 15);
        return fail(`SDK ${index.release} has no extension class for ${ido}. It may be a SQL-only IDO with no IDOExtensionClass, or a custom one.${near.length ? ` Similar names: ${near.join(', ')}.` : ''}`);
      }
      if (!method) {
        const seen = new Set<string>();
        const list = methods
          .filter((m) => !seen.has(m.method) && seen.add(m.method))
          .map((m) => ({ method: m.method, parameters: m.parameters.length, kind: /CustomLoad/i.test(m.flags) ? 'custom load' : 'method', obsolete: m.obsolete ? true : undefined }))
          .sort((a, b) => a.method.localeCompare(b.method));
        return ok({ sdkRelease: index.release, ido: methods[0]!.ido, className: methods[0]!.className, source: methods[0]!.file, count: list.length, methods: list });
      }
      const found = index.find(ido, method);
      if (!found) {
        const near = methods.filter((m) => m.method.toLowerCase().includes(method.toLowerCase().slice(0, 6))).map((m) => m.method).slice(0, 15);
        return fail(`SDK ${index.release} declares no ${method} on ${methods[0]!.ido}.${near.length ? ` Similar: ${[...new Set(near)].join(', ')}.` : ''} It may be registered only in the tenant (a stored-procedure method or a custom one); sldev_method_signature reads the live registration.`);
      }
      return ok(describeSdkMethod(index, found));
    })
  );

  server.registerTool(
    'sldev_sdk_trace',
    {
      title: 'Trace where an IDO method\'s logic runs',
      description: [
        'Follow an IDO method through the local SDK source: the extension class method, the interfaces it gets with GetService, where each is registered (CompositionRoot or a module registrar), the class that implements it, and whether that class is real C# or a bounce that still runs a stored procedure.',
        'Answers "where does this logic actually run, and is it SQL underneath?" before you override or replace it. Every hop has a file and line in the SDK.'
      ].join('\n'),
      inputSchema: z.object({
        ido: z.string().min(1).regex(/^\w+$/),
        method: z.string().min(1).regex(/^\w+$/),
        depth: z.number().int().min(0).max(5).optional().describe('How many interface hops to follow past the first. Default 3.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_sdk_trace', async ({ ido, method, depth }) => {
      const index = await sdk.get();
      const found = index.find(ido, method);
      if (!found) return fail(`SDK ${index.release} declares no ${ido}.${method}. Check the names with sldev_sdk_method.`);
      const chain = await traceCallChain(index, found, { depth });
      const procs = chain.filter((h) => h.kind === 'stored-procedure').map((h) => h.name);
      const impls = chain.filter((h) => h.kind === 'implementation');
      const summary = !found.services.length && !found.directCalls.length
        ? 'The extension class method does the work itself (no GetService call or direct stored procedure found).'
        : procs.length
          ? `The logic still ends in SQL: stored procedure ${[...new Set(procs)].join(', ')}.`
          : impls.length
            ? 'The logic is C# in the implementing class; no stored procedure call was found on the path.'
            : 'The interface has no registration in this SDK; the implementation may be supplied at runtime.';
      return ok({
        sdkRelease: index.release,
        entry: `${found.ido}.${found.method} in ${found.file}:${found.line} (${found.className})`,
        summary,
        chain
      });
    })
  );

  server.registerTool(
    'sldev_sdk_diff',
    {
      title: 'Compare IDO method signatures between two SDK releases',
      description: [
        'Upgrade impact: compare the configured SDK (SYTELINE_SDK_PATH) with another unzipped SDK release on this machine and list IDO methods added, removed and whose signatures changed (parameter types, order, output flags).',
        'Narrow it with idos (comma-separated, * wildcards), e.g. "SLCo*,SLItems". Pass assembly to also flag which of those methods a deployed custom assembly calls (its source is read from the tenant).'
      ].join('\n'),
      inputSchema: z.object({
        otherSdkPath: z.string().min(1).describe('Folder of the other SDK release, e.g. the older one being upgraded from.'),
        otherIsOlder: z.boolean().optional().describe('True (default) when otherSdkPath is the older release.'),
        idos: z.string().optional().describe('Only these IDOs: comma-separated names with * wildcards.'),
        assembly: z.string().regex(/^\w+$/).optional().describe('A custom assembly in the tenant whose source to check for calls to changed or removed methods.'),
        limit: z.number().int().min(1).max(1000).optional().describe('Most rows per list. Default 200.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_sdk_diff', async ({ otherSdkPath, otherIsOlder = true, idos, assembly, limit = 200 }) => {
      const current = await sdk.get();
      const other = await loadSdkIndex(otherSdkPath).catch((error) => {
        throw new SytelineError(error instanceof Error ? error.message : String(error));
      });
      const filter = idos ? matcher(idos, true) : undefined;
      const diff = otherIsOlder ? diffSdks(other, current, filter?.test) : diffSdks(current, other, filter?.test);
      let affected: Array<{ method: string; change: string }> | undefined;
      if (assembly) {
        const { assemblySourceText } = await import('./assembly-tools.js');
        const source = await assemblySourceText(client, assembly);
        affected = [
          ...diff.changed.map((c) => ({ method: `${c.ido}.${c.method}`, name: c.method, change: `signature changed: ${c.before} -> ${c.after}` })),
          ...diff.removed.map((c) => ({ method: `${c.ido}.${c.method}`, name: c.method, change: 'removed' }))
        ]
          .filter((c) => new RegExp(`\\b${c.name}\\b`).test(source))
          .map(({ method, change }) => ({ method, change }));
      }
      const cap = <T>(list: T[]) => list.slice(0, limit);
      return ok({
        from: diff.from,
        to: diff.to,
        counts: { added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length, idosAdded: diff.idosAdded.length, idosRemoved: diff.idosRemoved.length },
        changed: cap(diff.changed),
        removed: cap(diff.removed),
        added: cap(diff.added),
        idosAdded: cap(diff.idosAdded),
        idosRemoved: cap(diff.idosRemoved),
        ...(assembly ? { assembly, callsAffected: affected } : {}),
        truncated: [diff.changed, diff.removed, diff.added].some((l) => l.length > limit) || undefined
      });
    })
  );
}

export { signatureOf };
