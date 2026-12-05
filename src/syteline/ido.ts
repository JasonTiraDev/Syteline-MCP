import { policyRefusal } from '../policy.js';
import type { SytelineClient } from './client.js';
import { normalizeItems } from '../tools/common.js';
import { log } from '../log.js';

export interface IdoProperty {
  name: string;
  dataType?: string;
  length?: number;
  decimals?: number;
  required?: boolean;
  readOnly?: boolean;
  propertyClass?: string;
}

export interface IdoInfo {
  ido: string;
  keys: string[];
  primaryBaseTable?: string;
  properties: IdoProperty[];
  subCollections: Array<Record<string, unknown>>;
}

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);

/** Describes an IDO from GET /info/{ido}: its properties, keys and sub-collections. */
export async function describeIdo(client: SytelineClient, ido: string): Promise<IdoInfo> {
  const info = await client.json<{
    Properties?: Array<Record<string, unknown>>;
    Keys?: string[];
    SubCollections?: Array<Record<string, unknown>>;
    PrimaryBaseTable?: string;
  }>(`info/${encodeURIComponent(ido)}`);
  return {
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
  };
}

/** Loads a few rows; used for completions, so it stays small and never throws. */
export async function lookupValues(
  client: SytelineClient,
  ido: string,
  property: string,
  typed: string,
  options: { alsoMatch?: string; recordCap?: number; rightJustified?: boolean } = {}
): Promise<string[]> {
  // Completions follow the access policy like every other read (IdoCollections holds only IDO names,
  // and its results are filtered by the caller).
  if (ido !== 'IdoCollections' && client.config.policy && policyRefusal(client.config.policy, 'syteline_load_collection', { ido })) return [];
  // Completion input comes from the user as they type: keep it to characters that are safe in a LIKE filter.
  const prefix = typed.replace(/[^A-Za-z0-9 .\-]/g, '');
  // Some keys (CustNum, CoNum, ...) are stored right-justified with leading spaces, and Mongoose
  // filters do not allow functions such as LTRIM, so also match the prefix after a space.
  const keyMatch = options.rightJustified
    ? `(${property} LIKE '${prefix}%' OR ${property} LIKE '% ${prefix}%')`
    : `${property} LIKE '${prefix}%'`;
  const filter = [keyMatch, options.alsoMatch && prefix ? `${options.alsoMatch} LIKE '%${prefix}%'` : '']
    .filter(Boolean)
    .join(' OR ');
  try {
    const result = await client.json<{ Items?: unknown }>(`load/${encodeURIComponent(ido)}`, {
      query: { properties: property, filter, orderBy: property, recordCap: options.recordCap ?? 25, distinct: true }
    });
    return normalizeItems(result.Items)
      .map((row) => String(row[property] ?? '').trim())
      .filter(Boolean);
  } catch (error) {
    // A completion must never fail the user's typing, but a rejected filter should still be visible.
    log(`Completion lookup on ${ido}.${property} failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** Standard IDOs worth offering by name, also used when the metadata lookup is not available. */
export const COMMON_IDOS = [
  'SLItems',
  'SLItemwhses',
  'SLItemLocs',
  'SLCustomers',
  'SLCos',
  'SLCoitems',
  'SLVendors',
  'SLPos',
  'SLPoitems',
  'SLJobs',
  'SLJobmatls',
  'SLJobRoutes'
];
