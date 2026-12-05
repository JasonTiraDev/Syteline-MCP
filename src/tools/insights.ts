import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SytelineError, type SytelineClient } from '../syteline/client.js';
import { isHidden, policyRefusal } from '../policy.js';
import { guarded, normalizeItems, ok } from './common.js';
import { READ_ONLY, isoDate, loadRows, num, quote, resolveParty, rightJustify, today, type Row } from './business.js';

/**
 * Tools that wrap SyteLine's own read-only methods, found in the 2026.10 Solution SDK and checked
 * against the IDO method metadata of a live CSI 10 (JTDEMO_DALS):
 * - SLItems.PriceCalculationSp: the price order entry would charge a customer.
 * - SLCustomers.CustomerCreditCheckSp: order entry's "would this order exceed the credit limit".
 * - SLArtrans.CLM_TransactionsSummaryDetails and SLFinanceHubAP.CLM_TransactionSummaryAlerts: the
 *   AR and AP hub counts (unposted invoices, unvouchered receipts...).
 * - SLPlannedOrderNeedAttentionExceptionViews.GetPlanningExceptions: planning exception messages.
 * None of these change data. They are fixed, known methods, so they are held to the IDO allow and
 * deny lists like a read, not to SYTELINE_ALLOW_METHODS.
 */

const trim = (v: unknown) => String(v ?? '').trim();

/** Calls a read-only IDO method; a non-zero return value comes back as an error with SyteLine's message. */
export async function invokeRead(client: SytelineClient, ido: string, method: string, parameters: string[]): Promise<string[]> {
  const refusal = policyRefusal(client.config.policy, 'syteline_load_collection', { ido });
  if (refusal) throw new SytelineError(refusal);
  const result = await client.json<{ ReturnValue?: string; Parameters?: unknown[] }>(`invoke/${encodeURIComponent(ido)}`, {
    method: 'POST',
    query: { method },
    json: parameters
  });
  const out = (result.Parameters ?? []).map((p) => (p == null ? '' : String(p)));
  const rv = trim(result.ReturnValue);
  if (rv && rv !== '0') {
    const message = out.filter((p) => /[a-z]{2,}\s/i.test(p)).join(' | ');
    throw new SytelineError(`SyteLine's ${method} returned ${rv}: ${message || 'no message'}`);
  }
  return out;
}

/** Loads rows through a custom load method (a stored procedure that returns rows). */
export async function loadThroughMethod(
  client: SytelineClient,
  ido: string,
  method: string,
  parameters: string[],
  properties: string[],
  recordCap = client.config.maxRecordCap
): Promise<{ rows: Row[]; moreRowsExist: boolean }> {
  const refusal = policyRefusal(client.config.policy, 'syteline_load_collection', { ido });
  if (refusal) throw new SytelineError(refusal);
  const result = await client.json<{ Items?: unknown; MoreRowsExist?: boolean }>(`load/${encodeURIComponent(ido)}`, {
    query: {
      properties: properties.filter((p) => !isHidden(client.config.policy, ido, p)).join(','),
      clm: method,
      clmParam: parameters.join(','),
      recordCap,
      readOnly: true
    }
  });
  return { rows: normalizeItems(result.Items), moreRowsExist: Boolean(result.MoreRowsExist) };
}

const sites = new WeakMap<SytelineClient, Promise<string>>();

/** The site of the configuration the server signs in to (SLParms.Site), looked up once. */
export function currentSite(client: SytelineClient): Promise<string> {
  let site = sites.get(client);
  if (!site) {
    site = loadRows(client, 'SLParms', ['Site'], '', { max: 1 }).then(({ rows }) => {
      const s = trim(rows[0]?.Site);
      if (!s) throw new SytelineError('Could not read the site from SLParms.');
      return s;
    });
    site.catch(() => sites.delete(client));
    sites.set(client, site);
  }
  return site;
}

/** "MM/dd/yyyy" or Mongoose "yyyyMMdd hh:mm..." -> "yyyy-MM-dd". */
export function anyDate(value: unknown): string | undefined {
  const s = trim(value);
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
}

const flag = (v: unknown) => trim(v) === '1';

export function registerInsightTools(server: McpServer, client: SytelineClient): void {
  server.registerTool(
    'syteline_price_lookup',
    {
      title: 'Price for a customer',
      description: [
        'What would this customer pay for this item? Runs SyteLine\'s own order-entry price calculation (SLItems.PriceCalculationSp) for a customer, quantity and date, so customer price lists, contract prices and quantity breaks apply. Returns the unit price and currency.',
        'Find the customer by number or part of the name. Nothing is saved.'
      ].join('\n'),
      inputSchema: z.object({
        item: z.string().min(1).max(30).describe('Item number, e.g. "FA-20000".'),
        customer: z.string().min(1).max(60).describe('Customer number, e.g. "4", or part of the name.'),
        quantity: z.number().positive().optional().describe('Quantity ordered. Default 1.'),
        date: isoDate.optional().describe('Order date (YYYY-MM-DD). Default today.'),
        uom: z.string().min(1).max(3).optional().describe('Unit of measure. Default the item\'s own.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_price_lookup', async ({ item, customer, quantity = 1, date = today(), uom }) => {
      const party = await resolveParty(client, 'customer', customer);
      if ('answer' in party) return party.answer;
      const { rows } = await loadRows(client, 'SLItems', ['Item', 'Description', 'UM'], `Item = ${quote(item.trim())}`, { max: 1 });
      if (!rows[0]) return ok({ found: false, message: `Item ${item} does not exist.` });
      const um = uom?.trim() || trim(rows[0].UM);
      const site = await currentSite(client);
      const out = await invokeRead(client, 'SLItems', 'PriceCalculationSp', [site, item.trim(), rightJustify(party.number, 7), date.replace(/-/g, ''), String(quantity), um, '', '', '']);
      const unitPrice = num(out[6]);
      return ok({
        found: true,
        item: item.trim(),
        description: trim(rows[0].Description) || undefined,
        customer: party.number,
        customerName: party.name?.trim(),
        quantity,
        uom: um,
        date,
        unitPrice,
        extendedPrice: Math.round(unitPrice * quantity * 100) / 100,
        currency: trim(out[7]) || undefined,
        message: trim(out[8]) || undefined
      });
    })
  );

  server.registerTool(
    'syteline_credit_check',
    {
      title: 'Would an order exceed credit?',
      description: [
        'Would an order of this amount put the customer over their credit limit? Runs SyteLine\'s order-entry credit check (SLCustomers.CustomerCreditCheckSp), the same check that warns a user entering an order.',
        'Returns whether the limit would be exceeded, the limit, what SyteLine counts as left under it (the limit less posted AR, not counting open orders), credit hold and its reason, and whether a letter of credit is required. For the AR aging and open invoices behind it, use syteline_customer_credit; the two can differ, because this check uses SyteLine\'s own balance rules.'
      ].join('\n'),
      inputSchema: z.object({
        customer: z.string().min(1).max(60).describe('Customer number, e.g. "4", or part of the name.'),
        amount: z.number().nonnegative().describe('Order amount in the customer\'s currency.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_credit_check', async ({ customer, amount }) => {
      const party = await resolveParty(client, 'customer', customer);
      if ('answer' in party) return party.answer;
      const site = await currentSite(client);
      const out = await invokeRead(client, 'SLCustomers', 'CustomerCreditCheckSp', [site, rightJustify(party.number, 7), String(amount), '', '', '', '', '', '', '', '']);
      const hidden = (p: string) => isHidden(client.config.policy, 'SLCustomers', p);
      const wouldExceed = flag(out[3]);
      const onHold = flag(out[7]);
      return ok({
        found: true,
        customer: party.number,
        customerName: party.name?.trim(),
        amount,
        wouldExceedLimit: wouldExceed,
        creditLimit: hidden('CreditLimit') ? undefined : num(out[4]),
        leftUnderLimit: hidden('CreditLimit') ? undefined : num(out[5]),
        currency: trim(out[6]) || undefined,
        onCreditHold: onHold,
        creditHoldReason: onHold ? trim(out[8]) || undefined : undefined,
        letterOfCreditRequired: flag(out[9]),
        message: trim(out[10]) || undefined,
        summary: `${party.name?.trim() ?? party.number}: an order of ${amount} ${wouldExceed ? 'WOULD exceed' : 'would not exceed'} the credit limit${onHold ? '; the customer is on credit hold' : ''}.`
      });
    })
  );

  server.registerTool(
    'syteline_finance_summary',
    {
      title: 'AR and AP to-do counts',
      description:
        'What is waiting in accounts receivable and payable? The counts SyteLine\'s AR and AP hubs show: unpaid and unposted invoices, unposted payments, RMAs, customers over their credit limit, unpaid and unposted vouchers, unvouchered receipts and landed costs, approved requisition lines. Counts only; use syteline_load_collection on SLArtrans or SLAptrxs for the rows. "Customers over credit limit" is SyteLine\'s own count and can differ from syteline_credit_check (which adds the order amount) and syteline_customer_credit (which adds open orders); say which one an answer comes from.',
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_finance_summary', async () => {
      const read = async (ido: string, method: string, caption: string, count: string) => {
        try {
          const { rows } = await loadThroughMethod(client, ido, method, [], [caption, count], 100);
          return rows.filter((r) => trim(r[caption])).map((r) => ({ what: trim(r[caption]), count: num(r[count]) }));
        } catch (error) {
          if (error instanceof SytelineError) return { error: error.message };
          throw error;
        }
      };
      const [receivable, payable] = await Promise.all([
        read('SLArtrans', 'CLM_TransactionsSummaryDetails', 'UbTransactionsSummaryCaption', 'UbTransactionsSummaryCount'),
        read('SLFinanceHubAP', 'CLM_TransactionSummaryAlerts', 'UBVouchersSummaryCaption', 'UBVouchersSummaryCount')
      ]);
      return ok({ receivable, payable });
    })
  );

  server.registerTool(
    'syteline_planning_exceptions',
    {
      title: 'Planning exceptions',
      description: [
        'What does the plan say needs attention? SyteLine\'s planning exception messages (SLPlannedOrderNeedAttentionExceptionViews.GetPlanningExceptions): receipts or requirements projected late, receipts not needed, and the like, each with the item, the order it concerns, its date and projected date, and the planner.',
        'Narrow by item, planner or message text. It can take half a minute on a large plan.'
      ].join('\n'),
      inputSchema: z.object({
        from: isoDate.optional().describe('Earliest exception date (YYYY-MM-DD). Default 5 years ago.'),
        to: isoDate.optional().describe('Latest exception date (YYYY-MM-DD). Default one year ahead.'),
        item: z.string().min(1).optional().describe('Only this item ("*" wildcards allowed).'),
        planner: z.string().min(1).optional().describe('Only this planner code.'),
        contains: z.string().min(1).optional().describe('Only messages containing this text, e.g. "Late".'),
        limit: z.number().int().min(1).max(500).optional().describe('Most exceptions to list. Default 100.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_planning_exceptions', async ({ from, to, item, planner, contains, limit = 100 }) => {
      const shift = (years: number) => {
        const d = new Date();
        d.setFullYear(d.getFullYear() + years);
        return d.toISOString().slice(0, 10);
      };
      const start = from ?? shift(-5);
      const end = to ?? shift(1);
      const props = ['UbItem', 'UbItemDescription', 'UbExceptionMessage', 'UbAction', 'UbReference', 'UbDate', 'UbEndDate', 'UbProjectedDate', 'UbOnHand', 'UbPlannerCode'];
      const { rows, moreRowsExist } = await loadThroughMethod(
        client,
        'SLPlannedOrderNeedAttentionExceptionViews',
        'GetPlanningExceptions',
        [start.replace(/-/g, ''), end.replace(/-/g, ''), ''],
        props,
        client.config.maxRecordCap
      );
      const itemPattern = item ? new RegExp(`^${item.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i') : undefined;
      const matching = rows.filter(
        (r) =>
          (!itemPattern || itemPattern.test(trim(r.UbItem))) &&
          (!planner || trim(r.UbPlannerCode).toLowerCase() === planner.trim().toLowerCase()) &&
          (!contains || trim(r.UbExceptionMessage).toLowerCase().includes(contains.trim().toLowerCase()))
      );
      const exceptions = matching.slice(0, limit).map((r) => {
        const e: Record<string, unknown> = {
          item: trim(r.UbItem),
          description: trim(r.UbItemDescription) || undefined,
          message: trim(r.UbExceptionMessage),
          action: trim(r.UbAction) || undefined,
          reference: trim(r.UbReference).replace(/\s+/g, ' ') || undefined,
          date: anyDate(r.UbDate),
          projectedDate: anyDate(r.UbProjectedDate),
          onHand: trim(r.UbOnHand) ? num(r.UbOnHand) : undefined,
          planner: trim(r.UbPlannerCode) || undefined
        };
        return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined));
      });
      const byMessage: Record<string, number> = {};
      for (const r of matching) {
        const kind = trim(r.UbExceptionMessage).replace(/\d+/g, 'N').replace(/\bDay\b/g, 'Days');
        byMessage[kind] = (byMessage[kind] ?? 0) + 1;
      }
      return ok({
        from: start,
        to: end,
        count: matching.length,
        byMessage,
        exceptions,
        ...(matching.length > limit ? { truncated: `${matching.length - limit} more not listed; narrow by item, planner or message.` } : {}),
        ...(matching.length === 0
          ? {
              message: `No planning exceptions${rows.length ? ' match' : ''} between ${start} and ${end}. That does not prove the plan is clean: if the plan was last run earlier, try an earlier from date.`
            }
          : {}),
        ...(moreRowsExist ? { note: `SyteLine returned only the first ${rows.length} exceptions; narrow the dates for the rest.` } : {})
      });
    })
  );
}
