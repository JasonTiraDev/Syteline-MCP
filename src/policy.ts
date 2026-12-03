/**
 * Access policy: which IDOs, methods and events the assistant may touch, on top of
 * whatever the SyteLine user itself is allowed. Read once from the environment.
 *
 * Lists are comma-separated names with `*` wildcards, matched case-insensitively.
 * An empty allow list means "everything"; a deny list always wins.
 */
export interface AccessPolicy {
  allowIdos: Matcher;
  denyIdos: Matcher;
  /** IDOs that writes (update, upload) may target. Must also pass allowIdos and denyIdos. */
  writeIdos: Matcher;
  /** Methods as "IDO.Method". */
  allowMethods: Matcher;
  allowEvents: Matcher;
  /** Most rows one syteline_update_collection call may change. */
  maxWriteRows: number;
  /** Properties never read, filtered on or written: "Prop" or "IDO.Prop" patterns. */
  hideProperties: Matcher;
  /** A short description for logs and the server instructions, or undefined when nothing is restricted. */
  summary?: string;
}

export interface Matcher {
  /** The patterns as given, for messages. Empty means "matches everything". */
  patterns: string[];
  test(name: string): boolean;
}

export function matcher(list: string | undefined, emptyMatchesAll = true): Matcher {
  const patterns = (list ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const regexes = patterns.map(
    (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')
  );
  return {
    patterns,
    test: (name) => (regexes.length === 0 ? emptyMatchesAll : regexes.some((r) => r.test(name)))
  };
}

/** IDOs nobody should reach through an assistant unless the policy says so explicitly. */
export const DEFAULT_DENY_IDOS = 'UserNames,UserPasswords*,*Password*,*Credential*,*Secret*';

/**
 * Named presets, so a site can pick a role instead of writing lists. Explicit
 * SYTELINE_* list settings override the preset's.
 */
export const PROFILES: Record<string, Partial<Record<PolicyEnvKey, string>> & { readOnly?: boolean }> = {
  // Everything the SyteLine user can do (still subject to the deny list).
  full: {},
  // Look anything up, change nothing.
  'read-only': { readOnly: true },
  // Order desk: read everything, attach documents and update order headers and lines.
  'customer-service': {
    SYTELINE_WRITE_IDOS: 'SLCos,SLCoitems,SLCustomers',
    // Prices yes, costs and margins no.
    SYTELINE_HIDE_PROPERTIES: '*Cost*,*Margin*',
    SYTELINE_ALLOW_METHODS: '',
    SYTELINE_ALLOW_EVENTS: 'ue_*'
  },
  // Planning: items, warehouses, jobs and purchase orders.
  planner: {
    SYTELINE_WRITE_IDOS: 'SLItems,SLItemwhses,SLJobs,SLJobmatls,SLJobRoutes,SLPos,SLPoitems',
    SYTELINE_ALLOW_METHODS: '',
    SYTELINE_ALLOW_EVENTS: 'ue_*'
  }
};

type PolicyEnvKey =
  | 'SYTELINE_ALLOW_IDOS'
  | 'SYTELINE_DENY_IDOS'
  | 'SYTELINE_WRITE_IDOS'
  | 'SYTELINE_ALLOW_METHODS'
  | 'SYTELINE_ALLOW_EVENTS'
  | 'SYTELINE_HIDE_PROPERTIES';

export function loadPolicy(env: NodeJS.ProcessEnv, maxWriteRows: number): AccessPolicy {
  const profileName = env.SYTELINE_PROFILE?.trim() || 'full';
  const profile = PROFILES[profileName];
  if (!profile) {
    throw new Error(`SYTELINE_PROFILE "${profileName}" is not known. Use one of: ${Object.keys(PROFILES).join(', ')}.`);
  }
  const pick = (key: PolicyEnvKey): string | undefined => env[key] ?? profile[key];

  // Methods and events: an empty value in a profile means "none"; unset everywhere means "all".
  const methods = pick('SYTELINE_ALLOW_METHODS');
  const events = pick('SYTELINE_ALLOW_EVENTS');
  const policy: AccessPolicy = {
    allowIdos: matcher(pick('SYTELINE_ALLOW_IDOS')),
    denyIdos: matcher(pick('SYTELINE_DENY_IDOS') ?? DEFAULT_DENY_IDOS, false),
    writeIdos: matcher(pick('SYTELINE_WRITE_IDOS')),
    allowMethods: methods === undefined ? matcher(undefined) : matcher(methods, false),
    allowEvents: events === undefined ? matcher(undefined) : matcher(events, false),
    maxWriteRows,
    hideProperties: matcher(pick('SYTELINE_HIDE_PROPERTIES'), false)
  };
  const parts = [
    profileName !== 'full' ? `profile ${profileName}` : '',
    policy.allowIdos.patterns.length ? `IDOs ${policy.allowIdos.patterns.join(', ')}` : '',
    policy.writeIdos.patterns.length ? `writes to ${policy.writeIdos.patterns.join(', ')}` : '',
    methods !== undefined ? `methods ${policy.allowMethods.patterns.join(', ') || 'none'}` : '',
    events !== undefined ? `events ${policy.allowEvents.patterns.join(', ') || 'none'}` : '',
    policy.hideProperties.patterns.length ? `hidden properties ${policy.hideProperties.patterns.join(', ')}` : ''
  ].filter(Boolean);
  policy.summary = parts.length ? parts.join('; ') : undefined;
  return policy;
}

export function profileIsReadOnly(env: NodeJS.ProcessEnv): boolean {
  return Boolean(PROFILES[env.SYTELINE_PROFILE?.trim() || 'full']?.readOnly);
}

/** Why a call is refused, or undefined when the policy allows it. */
export function policyRefusal(policy: AccessPolicy, tool: string, args: Record<string, unknown>): string | undefined {
  const ido = typeof args.ido === 'string' ? args.ido : undefined;
  const writes = WRITE_TOOLS.has(tool);
  if (ido) {
    if (policy.denyIdos.test(ido) || !policy.allowIdos.test(ido)) {
      return `This server's access policy does not allow the IDO ${ido}. Tell the user; an administrator can change SYTELINE_ALLOW_IDOS or SYTELINE_DENY_IDOS.`;
    }
    if (writes && tool !== 'syteline_invoke_method' && !policy.writeIdos.test(ido)) {
      return `This server's access policy does not allow changes to ${ido} (allowed: ${policy.writeIdos.patterns.join(', ')}). Reading it is fine. Tell the user; an administrator can change SYTELINE_WRITE_IDOS.`;
    }
  }
  if (tool === 'syteline_invoke_method' && ido && typeof args.method === 'string') {
    const name = `${ido}.${args.method}`;
    if (!policy.allowMethods.test(name)) {
      return `This server's access policy does not allow the method ${name}. Tell the user; an administrator can change SYTELINE_ALLOW_METHODS.`;
    }
  }
  if (tool === 'syteline_fire_event' && typeof args.eventName === 'string' && !policy.allowEvents.test(args.eventName)) {
    return `This server's access policy does not allow firing ${args.eventName}. Tell the user; an administrator can change SYTELINE_ALLOW_EVENTS.`;
  }
  if (tool === 'syteline_update_collection' && Array.isArray(args.changes) && args.changes.length > policy.maxWriteRows) {
    return `This call changes ${args.changes.length} rows; the server allows at most ${policy.maxWriteRows} per call (SYTELINE_MAX_WRITE_ROWS). Split it, and confirm the larger change with the user first.`;
  }
  return undefined;
}

export const WRITE_TOOLS = new Set([
  'syteline_update_collection',
  'syteline_invoke_method',
  'syteline_fire_event',
  'syteline_upload_document',
  'syteline_upload_file'
]);

/** Whether a property of an IDO is hidden by the policy ("Prop" or "IDO.Prop" patterns). */
export function isHidden(policy: AccessPolicy, ido: string, property: string): boolean {
  return policy.hideProperties.patterns.length > 0 && (policy.hideProperties.test(property) || policy.hideProperties.test(`${ido}.${property}`));
}

/** Property names used in a filter or sort expression, ignoring quoted strings. */
export function referencedProperties(expression: string | undefined): string[] {
  if (!expression) return [];
  return expression.replace(/'(?:[^']|'')*'/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
}
