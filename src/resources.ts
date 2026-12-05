import { ResourceTemplate } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { withRequestSignal, type SytelineClient } from './syteline/client.js';
import { policyRefusal } from './policy.js';
import { COMMON_IDOS, describeIdo, lookupValues } from './syteline/ido.js';

const IDO_NAME = /^[A-Za-z0-9_.]+$/;

/** IDO names starting with what the user typed: Mongoose's IDO metadata first, the common list as a fallback. */
export async function completeIdoName(client: SytelineClient, typed: string): Promise<string[]> {
  const fromServer = await lookupValues(client, 'IdoCollections', 'CollectionName', typed, { recordCap: 500 });
  const names = fromServer.length > 0 ? fromServer : COMMON_IDOS.filter((name) => name.toLowerCase().startsWith(typed.toLowerCase()));
  // Shortest names first, so typing "SLCo" offers SLCos before SLCoItems_FT; the _IDS copies are
  // internal duplicates. The SDK sends the first 100 and reports whether more matched.
  const policy = client.config.policy;
  return names
    .filter((name) => !/_IDS$/i.test(name))
    .filter((name) => !policy || !policyRefusal(policy, 'syteline_get_ido_info', { ido: name }))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * Read-only context a client can attach without a tool call: IDO metadata and
 * the configuration list. Metadata changes rarely, so results carry a cache hint.
 */
export function registerResources(server: McpServer, client: SytelineClient): void {
  server.registerResource(
    'ido-info',
    new ResourceTemplate('syteline://ido/{ido}', {
      list: async () => ({
        resources: COMMON_IDOS.map((ido) => ({
          uri: `syteline://ido/${ido}`,
          name: ido,
          title: `${ido} properties`,
          mimeType: 'application/json'
        }))
      }),
      complete: { ido: (value) => completeIdoName(client, value) }
    }),
    {
      title: 'IDO description',
      description: 'Properties, data types, keys and sub-collections of a SyteLine IDO, as JSON. The same data as syteline_get_ido_info.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 10 * 60_000, cacheScope: 'private' }
    },
    async (uri, { ido }, ctx) => {
      const name = String(Array.isArray(ido) ? ido[0] : ido);
      if (!IDO_NAME.test(name)) throw new Error(`"${name}" is not a valid IDO name.`);
      const refusal = policyRefusal(client.config.policy, 'syteline_get_ido_info', { ido: name });
      if (refusal) throw new Error(refusal);
      const info = await withRequestSignal(ctx?.mcpReq?.signal, () => describeIdo(client, name));
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(info, null, 2) }] };
    }
  );

  server.registerResource(
    'configurations',
    'syteline://configurations',
    {
      title: 'Mongoose configurations',
      description: 'The configuration this server is signed in to, and every configuration on the SyteLine server.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 10 * 60_000, cacheScope: 'private' }
    },
    async (uri, ctx) => {
      const result = await withRequestSignal(ctx?.mcpReq?.signal, () =>
        client.json<{ Configurations?: string[] } | string[]>('configurations', { anonymous: true })
      );
      const configurations = Array.isArray(result) ? result : result.Configurations ?? [];
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ current: client.config.configName, configurations }, null, 2)
          }
        ]
      };
    }
  );
}
