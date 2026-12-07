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
  /** Background tasks (BGTaskDefinitions.TaskName) syteline_submit_background_task may submit. */
  allowTasks: Matcher;
  /** Most rows one syteline_update_collection call may change. */
  maxWriteRows: number;
  /** Properties never read, filtered on or written: "Prop" or "IDO.Prop" patterns. */
  hideProperties: Matcher;
  /** Properties that can be read but not changed: "Prop" or "IDO.Prop" patterns. */
  lockProperties: Matcher;
  /** IDOs whose rows may be deleted. Must also pass writeIdos. */
  deleteIdos: Matcher;
  /** A short description for logs and the server instructions, or undefined when nothing is restricted. */
  summary?: string;
  /** The profile's base name (full, read-only, customer-service...), for tools limited to some profiles. */
  profile?: string;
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

/** Passes only what both matchers pass. Patterns, for messages, are the narrower side's. */
function both(a: Matcher, b: Matcher): Matcher {
  return {
    patterns: a.patterns.length === 0 ? b.patterns : b.patterns.length === 0 ? a.patterns : [...new Set([...a.patterns, ...b.patterns])],
    test: (name) => a.test(name) && b.test(name)
  };
}

/**
 * IDOs that hold sign-ins, passwords, security settings or connection details. Always denied,
 * whatever the profile or SYTELINE_DENY_IDOS says: no business question needs them, and several
 * (SLUserNames, PortalUserNames, SLPortalUserAccountDetails) carry password properties.
 */
export const SECURITY_DENY_IDOS =
  '*UserNames*,*UserPassword*,*Password*,*Credential*,*Secret*,*UserAccount*,*UserLogin*,*PushPass*,ESBSecurity*,ConnectionInformations,KeyValuePairs';
/** Kept for callers of the old name; the security list is now always applied. */
export const DEFAULT_DENY_IDOS = SECURITY_DENY_IDOS;

/** Properties never read, filtered on or written in any IDO, whatever the profile says. */
export const ALWAYS_HIDDEN_PROPERTIES = '*Password*,*Passwd*,*Secret*,*ApiKey*,*PrivateKey*,*Token*,*AuthCert*,*SyncHashKey*';

/**
 * Personal and payment data no business question here needs: employees, applicants and payroll,
 * bank accounts and statements, EFT and wire files, and card payments. Denied in every profile
 * unless SYTELINE_ALLOW_PERSONAL_DATA=true. Names checked against the IDO list of a live CSI 10
 * (JTDEMO_DALS) and the Solution SDK's privacy utility (Rpt_*Privacy), which names the tables
 * SyteLine itself treats as personal. SLPr* is spelled out because SLPrices, SLProjs and
 * SLProdcodes share the prefix.
 */
export const SENSITIVE_DENY_IDOS = [
  // Employees, self service, HR (SLEmpSalaries, SLEmpPrBanks, SLEmpI9s...) and applicants
  '*Employee*',
  'SLEmp*',
  'SLApplicant*',
  'SLAppRefs*',
  // Payroll: employee bank deposits, checks, hours, deductions, transactions, tax forms
  'SLPrbanks*',
  'SLPrChecks*',
  'SLPrHrss*',
  'SLPrLogs*',
  'SLPrdecds*',
  'SLPrparms*',
  'SLPrtaxts*',
  'SLPrtrx*',
  '*Payroll*',
  'SLW2*',
  'SL1099*',
  // Bank accounts, statements and reconciliation; EFT and wire files
  '*Bank*',
  'EFT*',
  'JPEFT*',
  'SLEFT*',
  'SLArEftImport*',
  '*WirePost*',
  // Card payments (CCITrans holds expiry dates and signatures; CCIParms and CCISystems the gateway setup)
  'Cci*',
  '*CreditCard*'
].join(',');

/**
 * Personal and bank fields hidden in every IDO unless SYTELINE_ALLOW_PERSONAL_DATA=true. They also
 * turn up in IDOs that stay readable: bank account and routing numbers on SLCustomers and SLVendors,
 * and a 1099 vendor's tax ID can be a person's SSN. Narrow on purpose, so inventory "in transit"
 * fields, GL accounts, credit limits and customer tax numbers stay visible.
 */
export const SENSITIVE_HIDDEN_PROPERTIES = [
  'Ssn*',
  '*Ssn',
  'BirthDate',
  'Salary',
  '*BankAcct*',
  '*BankAccount*',
  '*BankTransit*',
  '*BankRouting*',
  '*Iban*',
  'EFTBankNum',
  'TransitReference',
  'DepAccount',
  'PrbankTransit',
  'BaBankNumber',
  '*Zengin*',
  'JPAccountRef*',
  'JPAccountOwnerName',
  'JpAccountHolderName',
  '*CardNum*',
  // On vendors "Account" and "AccountName" are the EFT bank account (vendor.account in the SDK's EftPostCreateTT).
  'SLVendor*.Account',
  'SLVendor*.AccountName',
  'SLVendor*.TaxRegNum*'
].join(',');

const SENSITIVE_IDOS = matcher(SENSITIVE_DENY_IDOS, false);
const SECURITY_IDOS = matcher(SECURITY_DENY_IDOS, false);

/** Customer fields the order desk must not change: credit limit and hold, terms, currency. */
export const CUSTOMER_SERVICE_LOCKED = 'SLCustomers.Credit*,SLCustomers.*CreditHold*,SLCustomers.TermsCode,SLCustomers.CurrCode,SLCustomers.Corp*';

/** Default profile when SYTELINE_PROFILE is not set: look things up, change nothing. */
export const DEFAULT_PROFILE = 'read-only';

/** Cost and margin properties hidden from the customer-service profile. */
export const CUSTOMER_SERVICE_HIDDEN = '*Cost*,*Margin*,*Matl,*Lbr,*Fovhd,*Vovhd,*Outside,*FovhdCos,*VovhdCos,Cgs*,Der*Extended,Wip*,DerWip*';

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
    // Prices yes, costs and margins no. SyteLine keeps cost in buckets that don't say "Cost":
    // AsmMatl, CompLbr, FrzSubFovhd... on items, CgsTotal* and Der*Extended on order lines.
    SYTELINE_HIDE_PROPERTIES: CUSTOMER_SERVICE_HIDDEN,
    // Contacts and addresses yes; credit limit, credit hold, terms and currency no (segregation of duties).
    SYTELINE_LOCK_PROPERTIES: CUSTOMER_SERVICE_LOCKED,
    SYTELINE_DELETE_IDOS: '',
    SYTELINE_ALLOW_METHODS: '',
    SYTELINE_ALLOW_EVENTS: 'ue_*',
    SYTELINE_ALLOW_TASKS: ''
  },
  // Planning: items, warehouses, jobs and purchase orders.
  planner: {
    SYTELINE_WRITE_IDOS: 'SLItems,SLItemwhses,SLJobs,SLJobmatls,SLJobRoutes,SLPos,SLPoitems',
    SYTELINE_DELETE_IDOS: '',
    SYTELINE_ALLOW_METHODS: '',
    SYTELINE_ALLOW_EVENTS: 'ue_*',
    SYTELINE_ALLOW_TASKS: ''
  }
};

type PolicyEnvKey =
  | 'SYTELINE_ALLOW_IDOS'
  | 'SYTELINE_DENY_IDOS'
  | 'SYTELINE_WRITE_IDOS'
  | 'SYTELINE_ALLOW_METHODS'
  | 'SYTELINE_ALLOW_EVENTS'
  | 'SYTELINE_ALLOW_TASKS'
  | 'SYTELINE_HIDE_PROPERTIES'
  | 'SYTELINE_LOCK_PROPERTIES'
  | 'SYTELINE_DELETE_IDOS';

/**
 * A profile name as written in settings: a preset, optionally with "+personal" to also allow
 * personal and bank data, e.g. "full+personal" for an HR or payroll role. Undefined if unknown.
 */
export function parseProfile(name: string | undefined): { name: string; base: string; personal: boolean } | undefined {
  const written = name?.trim() || DEFAULT_PROFILE;
  const [base = '', ...extras] = written.split('+').map((p) => p.trim());
  if (!PROFILES[base] || extras.some((e) => e.toLowerCase() !== 'personal')) return undefined;
  return { name: written, base, personal: extras.length > 0 };
}

/** The accepted profile names, for messages. */
export const PROFILE_NAMES = `${Object.keys(PROFILES).join(', ')} (add "+personal" to also allow personal and bank data, e.g. full+personal)`;

export function loadPolicy(env: NodeJS.ProcessEnv, maxWriteRows: number, options: { roleProfile?: boolean } = {}): AccessPolicy {
  const parsed = parseProfile(env.SYTELINE_PROFILE);
  if (!parsed) {
    throw new Error(`SYTELINE_PROFILE "${env.SYTELINE_PROFILE?.trim()}" is not known. Use one of: ${PROFILE_NAMES}.`);
  }
  const profileName = parsed.base;
  const profile = PROFILES[profileName]!;
  // Deny, hide and lock lists always add to the profile's, so a site-wide SYTELINE_HIDE_PROPERTIES
  // can't undo a profile's cost masking. Allow lists set alongside SYTELINE_PROFILE replace the
  // profile's; for a profile picked by a signed-in user's role they can only narrow it (both must
  // pass), so settings meant for the base configuration never widen what a role may do.
  const joined = (key: PolicyEnvKey): string => [profile[key], env[key]].filter(Boolean).join(',');
  /** An allow list: unset means "all"; an empty value means "none". */
  const allow = (key: PolicyEnvKey): Matcher => {
    const fromProfile = profile[key] === undefined ? undefined : matcher(profile[key], false);
    const fromEnv = env[key] === undefined ? undefined : matcher(env[key], false);
    if (fromProfile && fromEnv) return options.roleProfile ? both(fromProfile, fromEnv) : fromEnv;
    return fromProfile ?? fromEnv ?? matcher(undefined);
  };
  // Personal and bank data: per profile ("full+personal", e.g. for an HR role), or for the whole server.
  const sensitive = parsed.personal || /^(1|true|yes|on)$/i.test(env.SYTELINE_ALLOW_PERSONAL_DATA?.trim() ?? '');
  const policy: AccessPolicy = {
    allowIdos: allow('SYTELINE_ALLOW_IDOS'),
    // The security list always applies; the sensitive list unless allowed; SYTELINE_DENY_IDOS adds to them.
    denyIdos: matcher([SECURITY_DENY_IDOS, sensitive ? '' : SENSITIVE_DENY_IDOS, joined('SYTELINE_DENY_IDOS')].filter(Boolean).join(','), false),
    writeIdos: allow('SYTELINE_WRITE_IDOS'),
    deleteIdos: allow('SYTELINE_DELETE_IDOS'),
    allowMethods: allow('SYTELINE_ALLOW_METHODS'),
    allowEvents: allow('SYTELINE_ALLOW_EVENTS'),
    allowTasks: allow('SYTELINE_ALLOW_TASKS'),
    maxWriteRows,
    hideProperties: matcher(
      [ALWAYS_HIDDEN_PROPERTIES, sensitive ? '' : SENSITIVE_HIDDEN_PROPERTIES, joined('SYTELINE_HIDE_PROPERTIES')].filter(Boolean).join(','),
      false
    ),
    // Like an allow list, a SYTELINE_LOCK_PROPERTIES set with SYTELINE_PROFILE replaces the profile's
    // (an empty value lifts the lock); for a profile picked by a signed-in user's role it can only add.
    lockProperties: matcher(
      options.roleProfile || env.SYTELINE_LOCK_PROPERTIES === undefined ? joined('SYTELINE_LOCK_PROPERTIES') : env.SYTELINE_LOCK_PROPERTIES,
      false
    )
  };
  const methods = env.SYTELINE_ALLOW_METHODS ?? profile.SYTELINE_ALLOW_METHODS;
  const events = env.SYTELINE_ALLOW_EVENTS ?? profile.SYTELINE_ALLOW_EVENTS;
  const tasks = env.SYTELINE_ALLOW_TASKS ?? profile.SYTELINE_ALLOW_TASKS;
  const extraHidden = matcher(joined('SYTELINE_HIDE_PROPERTIES'), false).patterns;
  const parts = [
    profileName !== 'full' && profileName !== 'read-only' ? `profile ${profileName}` : '',
    policy.allowIdos.patterns.length ? `IDOs ${policy.allowIdos.patterns.join(', ')}` : '',
    policy.writeIdos.patterns.length ? `writes to ${policy.writeIdos.patterns.join(', ')}` : '',
    methods !== undefined ? `methods ${policy.allowMethods.patterns.join(', ') || 'none'}` : '',
    events !== undefined ? `events ${policy.allowEvents.patterns.join(', ') || 'none'}` : '',
    tasks !== undefined ? `background tasks ${policy.allowTasks.patterns.join(', ') || 'none'}` : '',
    extraHidden.length ? `hidden properties ${extraHidden.join(', ')}` : '',
    policy.lockProperties.patterns.length ? `locked properties ${policy.lockProperties.patterns.join(', ')}` : '',
    policy.deleteIdos.patterns.length || !policy.deleteIdos.test('Any') ? `deletes ${policy.deleteIdos.patterns.join(', ') || 'none'}` : '',
    sensitive ? 'personal and bank data allowed' : ''
  ].filter(Boolean);
  policy.summary = parts.length ? parts.join('; ') : undefined;
  policy.profile = profileName;
  return policy;
}

export function profileIsReadOnly(env: NodeJS.ProcessEnv): boolean {
  const parsed = parseProfile(env.SYTELINE_PROFILE);
  return Boolean(parsed && PROFILES[parsed.base]?.readOnly);
}

/** Why a call is refused, or undefined when the policy allows it. */
export function policyRefusal(
  policy: AccessPolicy,
  tool: string,
  args: Record<string, unknown>,
  options: { readOnly?: boolean } = {}
): string | undefined {
  const ido = typeof args.ido === 'string' ? args.ido : undefined;
  const writes = WRITE_TOOLS.has(tool);
  if (ido) {
    if (policy.denyIdos.test(ido) || !policy.allowIdos.test(ido)) {
      const personal = SENSITIVE_IDOS.test(ido) && !SECURITY_IDOS.test(ido);
      return personal
        ? `${ido} holds personal, payroll or bank data, which this server keeps from the assistant. Tell the user; an administrator can set SYTELINE_ALLOW_PERSONAL_DATA=true for an HR or payroll assistant.`
        : `This server's access policy does not allow the IDO ${ido}. Tell the user; an administrator can change SYTELINE_ALLOW_IDOS or SYTELINE_DENY_IDOS.`;
    }
    if (writes && tool !== 'syteline_invoke_method' && !policy.writeIdos.test(ido)) {
      return `This server's access policy does not allow changes to ${ido} (allowed: ${policy.writeIdos.patterns.join(', ')}). Reading it is fine. Tell the user; an administrator can change SYTELINE_WRITE_IDOS.`;
    }
  }
  if (tool === 'syteline_update_collection' && ido && Array.isArray(args.changes)) {
    const changes = args.changes as Array<{ action?: string; properties?: Record<string, unknown> }>;
    if (changes.some((c) => c.action === 'delete') && !policy.deleteIdos.test(ido)) {
      return `This server's access policy does not allow deleting rows in ${ido}. Tell the user; an administrator can change SYTELINE_DELETE_IDOS.`;
    }
    for (const c of changes) {
      for (const name of Object.keys(c.properties ?? {})) {
        if (policy.lockProperties.test(name) || policy.lockProperties.test(`${ido}.${name}`)) {
          return `This server's access policy lets the assistant read ${ido}.${name} but not change it. Tell the user to change it in SyteLine; an administrator can change SYTELINE_LOCK_PROPERTIES.`;
        }
      }
    }
  }
  // A custom load method or post-query command runs an IDO method on the server during a load, so
  // it is held to the method allow list. Post-query commands run once per row and can change data,
  // so they are refused when the server is read-only.
  if (tool === 'syteline_load_collection' && ido) {
    for (const [key, label] of [['customLoadMethod', 'custom load method'], ['postQueryCommand', 'post-query command']] as const) {
      const value = args[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      const name = `${ido}.${value.trim().replace(/\(.*$/s, '').trim()}`;
      if (key === 'postQueryCommand' && options.readOnly) {
        return `Post-query commands run IDO methods on every row and can change data, so this read-only server does not send them. Load the rows without postQueryCommand.`;
      }
      // A custom load method is a stored procedure, which could change data too. A read-only server
      // runs only those an administrator named in SYTELINE_ALLOW_METHODS.
      if (key === 'customLoadMethod' && options.readOnly && policy.allowMethods.patterns.length === 0) {
        return `Custom load methods run a stored procedure on the server, so this read-only server runs only those named in SYTELINE_ALLOW_METHODS. Load the rows without customLoadMethod, or tell the user; an administrator can add ${name} to SYTELINE_ALLOW_METHODS.`;
      }
      if (!policy.allowMethods.test(name)) {
        return `This server's access policy does not allow the method ${name}, used here as a ${label}. Tell the user; an administrator can change SYTELINE_ALLOW_METHODS.`;
      }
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
  if (tool === 'syteline_submit_background_task') {
    if (options.readOnly) {
      return 'Background tasks run reports and utilities that can change data, so this read-only server does not submit them. Tell the user.';
    }
    if (typeof args.taskName === 'string' && !policy.allowTasks.test(args.taskName.trim())) {
      return `This server's access policy does not allow submitting the background task ${args.taskName}. Tell the user; an administrator can change SYTELINE_ALLOW_TASKS.`;
    }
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
  'syteline_upload_file',
  'syteline_submit_background_task'
]);

/** Whether a property of an IDO is hidden by the policy ("Prop" or "IDO.Prop" patterns). */
export function isHidden(policy: AccessPolicy, ido: string, property: string): boolean {
  return policy.hideProperties.patterns.length > 0 && (policy.hideProperties.test(property) || policy.hideProperties.test(`${ido}.${property}`));
}

/** The requested properties the policy hides, so a tool can say they were left out rather than drop them silently. */
export function hiddenOf(policy: AccessPolicy, ido: string, properties: string[]): string[] {
  return properties.map((p) => p.trim()).filter((p) => p !== '*' && isHidden(policy, ido, p));
}

/** Property names used in a filter or sort expression, ignoring quoted strings. */
export function referencedProperties(expression: string | undefined): string[] {
  if (!expression) return [];
  return expression.replace(/'(?:[^']|'')*'/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
}

/**
 * Why a filter or sort expression is refused, or undefined. Comments, statement separators and
 * unbalanced quotes have no place in a WHERE or ORDER BY fragment, and they would let text the
 * hidden-property check reads as a string literal reach SQL as live code.
 */
export function unsafeExpression(expression: string | undefined): string | undefined {
  if (!expression) return undefined;
  const outsideQuotes = expression.replace(/'(?:[^']|'')*'/g, "''");
  if ((outsideQuotes.match(/'/g)?.length ?? 0) % 2 !== 0 || /'(?!')/.test(outsideQuotes.replace(/''/g, ''))) {
    return 'it has an unbalanced quote';
  }
  if (/--|\/\*|\*\/|;/.test(outsideQuotes)) return 'it has a comment (-- or /* */) or a semicolon';
  return undefined;
}
