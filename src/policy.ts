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
  /** Whether SYTELINE_ALLOW_PERSONAL_DATA lifted the personal and bank data lists. */
  personalDataAllowed?: boolean;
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
 * IDOs that hold people's personal, payroll or bank data: HR and employee records (SSN, birth date,
 * salary, deductions, garnishments, injuries, dependants), job applicants, payroll, direct-deposit
 * and EFT files, credit card transactions, and customer and vendor bank accounts. Denied unless
 * SYTELINE_ALLOW_PERSONAL_DATA=true. Names checked against a live SyteLine 10 (IdoCollections) and
 * the Solution SDK's privacy utility (Rpt_*Privacy), which lists the tables SyteLine itself treats as
 * personal. SLPr* is spelled out because SLPrices, SLProjs and SLProdcodes share the prefix.
 */
export const PERSONAL_DATA_DENY_IDOS = [
  // Employees, self service, HR (SLEmpSalaries, SLEmpPrBanks, SLEmpinssDependents, SLEmpI9s...)
  'SLEmp*',
  '*Employee*',
  'SLApplicant*',
  'SLAppRefs',
  // Payroll: employee bank deposits, checks, hours, deductions, transactions, tax forms
  'SLPrbanks',
  'SLPrChecks',
  'SLPrHrss',
  'SLPrLogs',
  'SLPrdecds',
  'SLPrtaxts',
  'SLPrtrx*',
  '*Payroll*',
  'SLW2*',
  'SL1099*',
  // Card payments (CCITrans holds expiry dates and signatures; CCIParms and CCISystems the gateway setup)
  'Cci*',
  '*CreditCard*',
  // Bank accounts of customers and vendors, EFT and wire files
  'SLARCustomerBankAccounts',
  'SLPLVendorBankAccounts',
  'SLPLVoucherBankAccounts',
  '*EInv_*BankAccounts',
  'EFTFile*',
  'JPEFTFiles',
  'SLEFTOutputFileReport',
  '*WirePost*'
].join(',');

const PERSONAL_DATA_IDOS = matcher(PERSONAL_DATA_DENY_IDOS, false);

/**
 * Personal and bank fields hidden in every IDO unless SYTELINE_ALLOW_PERSONAL_DATA=true. They also
 * turn up in IDOs that stay readable: bank account and routing numbers on SLCustomers, SLVendors,
 * SLBankHdrs and SLBankAddrs; a 1099 vendor's tax ID can be a person's SSN. Deliberately narrow so
 * inventory "in transit" fields and GL "Acct" fields stay visible.
 */
export const PERSONAL_DATA_HIDDEN_PROPERTIES = [
  'Ssn',
  '*Ssn',
  'Ssn*',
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
  '*ZenginAcct*',
  'JPAccountRef*',
  'JPAccountOwnerName',
  'JpAccountHolderName',
  '*CardNum*',
  'BaBankNumber',
  'SLBankAddrs.BankNumber',
  // On vendors "Account" and "AccountName" are the EFT bank account (vendor.account in EftPostCreateTT).
  'SLVendor*.Account',
  'SLVendor*.AccountName',
  'SLVendor*.TaxRegNum*'
].join(',');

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
  const profileName = env.SYTELINE_PROFILE?.trim() || DEFAULT_PROFILE;
  const profile = PROFILES[profileName];
  if (!profile) {
    throw new Error(`SYTELINE_PROFILE "${profileName}" is not known. Use one of: ${Object.keys(PROFILES).join(', ')}.`);
  }
  const pick = (key: PolicyEnvKey): string | undefined => env[key] ?? profile[key];
  // Personal and bank data is off limits unless the site says otherwise; no profile turns it on.
  const personalData = /^(1|true|yes)$/i.test(env.SYTELINE_ALLOW_PERSONAL_DATA?.trim() ?? '');

  // Methods and events: an empty value in a profile means "none"; unset everywhere means "all".
  const methods = pick('SYTELINE_ALLOW_METHODS');
  const events = pick('SYTELINE_ALLOW_EVENTS');
  const policy: AccessPolicy = {
    allowIdos: matcher(pick('SYTELINE_ALLOW_IDOS')),
    // The security list always applies; SYTELINE_DENY_IDOS adds to it.
    denyIdos: matcher(
      [SECURITY_DENY_IDOS, personalData ? '' : PERSONAL_DATA_DENY_IDOS, pick('SYTELINE_DENY_IDOS')].filter(Boolean).join(','),
      false
    ),
    writeIdos: matcher(pick('SYTELINE_WRITE_IDOS')),
    allowMethods: methods === undefined ? matcher(undefined) : matcher(methods, false),
    allowEvents: events === undefined ? matcher(undefined) : matcher(events, false),
    maxWriteRows,
    personalDataAllowed: personalData,
    hideProperties: matcher(
      [ALWAYS_HIDDEN_PROPERTIES, personalData ? '' : PERSONAL_DATA_HIDDEN_PROPERTIES, pick('SYTELINE_HIDE_PROPERTIES')].filter(Boolean).join(','),
      false
    )
  };
  const extraHidden = matcher(pick('SYTELINE_HIDE_PROPERTIES'), false).patterns;
  const parts = [
    profileName !== 'full' && profileName !== 'read-only' ? `profile ${profileName}` : '',
    policy.allowIdos.patterns.length ? `IDOs ${policy.allowIdos.patterns.join(', ')}` : '',
    policy.writeIdos.patterns.length ? `writes to ${policy.writeIdos.patterns.join(', ')}` : '',
    methods !== undefined ? `methods ${policy.allowMethods.patterns.join(', ') || 'none'}` : '',
    events !== undefined ? `events ${policy.allowEvents.patterns.join(', ') || 'none'}` : '',
    extraHidden.length ? `hidden properties ${extraHidden.join(', ')}` : '',
    personalData ? 'personal and bank data allowed (SYTELINE_ALLOW_PERSONAL_DATA)' : ''
  ].filter(Boolean);
  policy.summary = parts.length ? parts.join('; ') : undefined;
  return policy;
}

export function profileIsReadOnly(env: NodeJS.ProcessEnv): boolean {
  return Boolean(PROFILES[env.SYTELINE_PROFILE?.trim() || DEFAULT_PROFILE]?.readOnly);
}

/** Why a call is refused, or undefined when the policy allows it. */
export function policyRefusal(policy: AccessPolicy, tool: string, args: Record<string, unknown>): string | undefined {
  const ido = typeof args.ido === 'string' ? args.ido : undefined;
  const writes = WRITE_TOOLS.has(tool);
  if (ido) {
    if (policy.denyIdos.test(ido) || !policy.allowIdos.test(ido)) {
      if (policy.personalDataAllowed || !PERSONAL_DATA_IDOS.test(ido)) {
        return `This server's access policy does not allow the IDO ${ido}. Tell the user; an administrator can change SYTELINE_ALLOW_IDOS or SYTELINE_DENY_IDOS.`;
      }
      return `${ido} holds personal, payroll or bank data, which this server keeps from the assistant. Tell the user; an administrator can set SYTELINE_ALLOW_PERSONAL_DATA=true if the assistant should see it.`;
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

/** The requested properties the policy hides, so a tool can say they were left out rather than drop them silently. */
export function hiddenOf(policy: AccessPolicy, ido: string, properties: string[]): string[] {
  return properties.map((p) => p.trim()).filter((p) => p !== '*' && isHidden(policy, ido, p));
}

/** Property names used in a filter or sort expression, ignoring quoted strings. */
export function referencedProperties(expression: string | undefined): string[] {
  if (!expression) return [];
  return expression.replace(/'(?:[^']|'')*'/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
}
