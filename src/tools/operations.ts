import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../syteline/client.js';
import { isHidden, type AccessPolicy } from '../policy.js';
import { guarded, ok } from './common.js';
import {
  READ_ONLY,
  asOfDate,
  byTrailingNumber,
  customerNames,
  day,
  daysBetween,
  inList,
  loadRows,
  num,
  quote,
  rightJustify,
  resolveParty,
  likeText,
  sqlDate,
  isoDate,
  today,
  type Row
} from './business.js';

/**
 * Business tools for finance, purchasing, the shop floor and shipping: customer credit and AR,
 * late purchase orders to expedite, job status and WIP, and shipment tracking. Like the order
 * tools in business.ts, each answers one question in one call and only reads.
 *
 * Property names were checked against the IDO metadata of a live SyteLine 10 (JTDEMO_DALS).
 * Some IDOs (SLCustomers, SLPoitems, SLCoShips) fail on properties=* because a derived property's
 * column doesn't resolve, so these tools always name the properties they need.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
const trim = (v: unknown) => String(v ?? '').trim();

/** Drops properties the access policy hides, so a tool never asks for them. */
const visible = (policy: AccessPolicy | undefined, ido: string, properties: string[]) =>
  policy ? properties.filter((p) => !isHidden(policy, ido, p)) : properties;
const hidden = (policy: AccessPolicy | undefined, ido: string, property: string) => !!policy && isHidden(policy, ido, property);

/**
 * Matches a right-justified key whatever its padding: SyteLine pads Job, CustNum, VendNum and
 * InvNum with leading spaces to different widths, and Mongoose filters can't call LTRIM.
 */
export const paddedKey = (property: string, value: string) => {
  const v = value.trim();
  return `(${property} = ${quote(v)} OR ${property} LIKE ${quote(`% ${likeText(v)}`)})`;
};

/** "123-0001" or "123" (suffix separate) -> job and suffix. */
export function parseJob(job: string, suffix?: number): { job: string; suffix?: number } {
  const m = /^(.*\S)-(\d{1,4})$/.exec(job.trim());
  if (m && suffix === undefined) return { job: m[1], suffix: Number(m[2]) };
  return { job: job.trim(), suffix };
}

const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);

/** Finds one customer by number, or by name when the number doesn't match. */
async function findCustomer(client: SytelineClient, customer: string, properties: string[]) {
  const c = customer.trim();
  let { rows } = await loadRows(client, 'SLCustomers', properties, `CustNum = ${quote(rightJustify(c, 7))} AND CustSeq = 0`, { max: 2 });
  if (rows.length === 0) {
    ({ rows } = await loadRows(client, 'SLCustomers', properties, `Name LIKE ${quote(`%${likeText(c)}%`)} AND CustSeq = 0`, { orderBy: 'Name', max: 11 }));
  }
  return rows;
}

/** Finds one customer order header by number (or its trailing digits) or customer PO. */
async function findOrders(client: SytelineClient, order: string | undefined, customerPo: string | undefined) {
  const props = ['CoNum', 'CustNum', 'Cad0Name', 'CustPo', 'OrderDate', 'Stat', 'ShipCode', 'ShipCodeDesc'];
  let { rows } = await loadRows(client, 'SLCos', props, order ? `CoNum = ${quote(rightJustify(order, 10))}` : `CustPo = ${quote(customerPo!)}`, { max: 10 });
  if (rows.length === 0 && order) {
    ({ rows } = await loadRows(client, 'SLCos', props, `CoNum LIKE ${quote(`%${likeText(order.trim())}`)}`, { max: 10 }));
    rows = byTrailingNumber(rows, order);
  }
  return rows;
}

/** AR transaction types that raise what the customer owes; C (credit memo) and P (payment) lower it. */
const AR_DEBITS = new Set(['I', 'D', 'F']);
const AR_TYPE: Record<string, string> = { I: 'invoice', D: 'debit memo', F: 'finance charge', C: 'credit memo', P: 'payment' };

const AGING = [
  { key: 'current', label: 'Not yet due', max: 0 },
  { key: 'days1to30', label: '1-30 days past due', max: 30 },
  { key: 'days31to60', label: '31-60 days past due', max: 60 },
  { key: 'days61to90', label: '61-90 days past due', max: 90 },
  { key: 'over90', label: 'Over 90 days past due', max: Infinity }
] as const;

/** Job Stat codes. */
const JOB_STAT: Record<string, string> = { F: 'firm', R: 'released', C: 'complete', H: 'history', S: 'stopped', W: 'scheduled (planned)' };

export function registerOperationsTools(server: McpServer, client: SytelineClient): void {
  const policy = () => client.config.policy;

  server.registerTool(
    'syteline_customer_credit',
    {
      title: 'Customer credit and receivables',
      description: [
        'Can this customer buy more, and what do they owe? One call returns a customer\'s credit limit, credit hold and its reason, posted AR balance with an aging (current, 1-30, 31-60, 61-90, over 90 days past due), open order balance, total exposure against the limit, and their open invoices, oldest first.',
        'Find the customer by number (e.g. "4") or by part of the name.',
        'Balances come from posted AR transactions (SLArtrans): invoices, debit memos and finance charges less payments and credit memos applied to them. Amounts are in the customer\'s currency.'
      ].join('\n'),
      inputSchema: z.object({
        customer: z.string().min(1).max(60).describe('Customer number (CustNum), e.g. "4", or part of the customer name.'),
        asOf: asOfDate,
        limit: z.number().int().min(1).max(500).optional().describe('Most open invoices to list. Default 50; totals cover all of them.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_customer_credit', async ({ customer, asOf = today(), limit = 50 }) => {
      const props = ['CustNum', 'Name', 'CreditLimit', 'OrderCreditLimit', 'CreditHold', 'CreditHoldReason', 'CreditHoldDate', 'TermsCode', 'CurrCode', 'LastPaid', 'AvgDaysOs', 'DerOrderBal', 'DerOutstandingAR'];
      const customers = await findCustomer(client, customer, props);
      if (customers.length === 0) return ok({ found: false, message: `No customer matches "${customer}".` });
      if (customers.length > 1) {
        return ok({
          found: false,
          message: 'More than one customer matches; ask the user which one and call again with its number.',
          candidates: customers.slice(0, 10).map((c) => ({ customer: trim(c.CustNum), name: c.Name }))
        });
      }
      const cust = customers[0];
      const custNum = String(cust.CustNum);

      // Every posted AR row for the customer: SLArtrans.Active does not mark open items (open
      // invoices on the demo company have Active = 0), so balances are netted here instead.
      const { rows, truncated } = await loadRows(
        client,
        'SLArtrans',
        ['Type', 'InvNum', 'ApplyToInvNum', 'InvDate', 'DueDate', 'Amount', 'Freight', 'MiscCharges', 'SalesTax', 'SalesTax2', 'CoNum', 'Description'],
        `CustNum = ${quote(custNum)}`,
        { orderBy: 'InvDate', max: 20000 }
      );

      type Invoice = { invoice: string; type: string; invoiceDate?: string; dueDate?: string; order?: string; original: number; applied: number; balance: number; daysPastDue: number };
      const invoices = new Map<string, Invoice>();
      let unapplied = 0;
      // Debits first, then credits, so a payment dated before its invoice still finds it.
      const unappliedRows: Array<{ type: string; reference: string; appliesTo?: string; date?: string; amount: number }> = [];
      const isDebit = (r: Row) => AR_DEBITS.has(trim(r.Type));
      for (const r of [...rows.filter(isDebit), ...rows.filter((r) => !isDebit(r))]) {
        const type = trim(r.Type);
        const total = num(r.Amount) + num(r.Freight) + num(r.MiscCharges) + num(r.SalesTax) + num(r.SalesTax2);
        const key = trim(r.ApplyToInvNum) || trim(r.InvNum);
        const own = key === trim(r.InvNum);
        if (isDebit(r)) {
          // An invoice, or a debit memo / finance charge added to the invoice it applies to.
          const inv = invoices.get(key) ?? { invoice: key, type: AR_TYPE[type] ?? type, original: 0, applied: 0, balance: 0, daysPastDue: 0 };
          if (own || !inv.invoiceDate) {
            inv.type = AR_TYPE[type] ?? type;
            inv.invoiceDate = day(r.InvDate);
            inv.dueDate = day(r.DueDate);
            inv.order = trim(r.CoNum) || undefined;
          }
          inv.original += total;
          invoices.set(key, inv);
          continue;
        }
        // Payments and credit memos carry a positive amount and reduce the invoice they apply to.
        const inv = key !== '0' ? invoices.get(key) : undefined;
        if (inv) inv.applied += total;
        else {
          unapplied += total;
          unappliedRows.push({ type: AR_TYPE[type] ?? type, reference: trim(r.InvNum), appliesTo: key !== trim(r.InvNum) ? key : undefined, date: day(r.InvDate), amount: round2(total) });
        }
      }
      const open = [...invoices.values()]
        .map((inv) => {
          const balance = round2(inv.original - inv.applied);
          const due = inv.dueDate ?? inv.invoiceDate ?? asOf;
          return { ...inv, original: round2(inv.original), applied: round2(inv.applied), balance, daysPastDue: Math.max(daysBetween(due, asOf), 0) };
        })
        .filter((inv) => Math.abs(inv.balance) >= 0.005)
        .sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));

      const aging = Object.fromEntries(AGING.map((b) => [b.key, 0])) as Record<(typeof AGING)[number]['key'], number>;
      for (const inv of open) {
        const bucket = AGING.find((b) => inv.daysPastDue <= b.max)!;
        aging[bucket.key] = round2(aging[bucket.key] + inv.balance);
      }
      const postedBalance = round2(open.reduce((s, i) => s + i.balance, 0) - unapplied);
      const orderBalance = round2(num(cust.DerOrderBal));
      const creditLimit = num(cust.CreditLimit);
      const exposure = round2(postedBalance + orderBalance);
      const pastDue = round2(open.filter((i) => i.daysPastDue > 0).reduce((s, i) => s + i.balance, 0));
      const onHold = num(cust.CreditHold) === 1;

      return ok({
        found: true,
        asOf,
        customer: {
          customer: trim(custNum),
          name: cust.Name,
          currency: cust.CurrCode,
          terms: cust.TermsCode,
          lastPaid: day(cust.LastPaid),
          averageDaysToPay: cust.AvgDaysOs === undefined ? undefined : num(cust.AvgDaysOs)
        },
        credit: {
          creditHold: onHold,
          holdReason: onHold ? cust.CreditHoldReason || undefined : undefined,
          holdDate: onHold ? day(cust.CreditHoldDate) : undefined,
          creditLimit,
          orderCreditLimit: num(cust.OrderCreditLimit) || undefined,
          postedBalance,
          openOrderBalance: orderBalance,
          exposure,
          availableCredit: creditLimit > 0 ? round2(creditLimit - exposure) : undefined,
          overLimit: creditLimit > 0 && exposure > creditLimit,
          summary: [
            onHold ? `On credit hold${cust.CreditHoldReason ? ` (${cust.CreditHoldReason})` : ''}.` : 'Not on credit hold.',
            creditLimit > 0
              ? exposure > creditLimit
                ? `Over the ${creditLimit} limit by ${round2(exposure - creditLimit)}.`
                : `${round2(creditLimit - exposure)} of the ${creditLimit} limit is available.`
              : 'No credit limit set.',
            pastDue > 0 ? `${pastDue} is past due.` : 'Nothing is past due.'
          ].join(' ')
        },
        // SyteLine's own outstanding AR, which postedBalance should equal. (SLCustomers.DerPostedBal is a
        // stored running total that can drift; on the demo company it disagrees with the open items.)
        syteLineOutstandingAR: cust.DerOutstandingAR === undefined ? undefined : round2(num(cust.DerOutstandingAR)),
        aging: { ...aging, pastDue, unappliedCredits: round2(unapplied) },
        unappliedCredits: unappliedRows.length ? unappliedRows.slice(0, 20) : undefined,
        openInvoices: open.slice(0, limit),
        truncated: truncated || open.length > limit
      });
    })
  );

  server.registerTool(
    'syteline_late_purchase_orders',
    {
      title: 'Late purchase orders to expedite',
      description: [
        'Which purchase orders should we chase? Lists open PO lines past their promise or due date with quantity still to receive, most overdue first, with the vendor, buyer, and what the late material is holding up: open customer-order demand for the item, stock on hand, and whether the line was bought for a specific job or customer order.',
        'Lines whose item can\'t cover its open customer orders from stock are listed first under expediteFirst.',
        'Narrow it to a vendor, item, warehouse or buyer, or look ahead to lines falling due in the next N days.'
      ].join('\n'),
      inputSchema: z.object({
        vendor: z.string().min(1).max(60).optional().describe('Vendor number (VendNum), e.g. "5", or part of the vendor name.'),
        item: z.string().min(1).max(30).optional(),
        warehouse: z.string().min(1).max(4).optional(),
        buyer: z.string().min(1).max(30).optional().describe('Buyer on the PO header.'),
        daysAhead: z.number().int().min(0).max(365).optional().describe('Also include lines due within this many days after asOf. Default 0 (only late lines).'),
        asOf: asOfDate,
        limit: z.number().int().min(1).max(500).optional().describe('Most lines to list. Default 100; totals still cover every line found.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_late_purchase_orders', async ({ vendor, item, warehouse, buyer, daysAhead = 0, asOf = today(), limit = 100 }) => {
      let vendNum: string | undefined;
      if (vendor) {
        const party = await resolveParty(client, 'vendor', vendor);
        if ('answer' in party) return party.answer;
        vendNum = party.number;
      }
      const cutoff = addDays(asOf, daysAhead);
      const filter = [
        "Stat = 'O'",
        'QtyReceived < QtyOrdered',
        `(DueDate < ${sqlDate(cutoff)} OR PromiseDate < ${sqlDate(cutoff)})`,
        vendNum ? `PoVendNum = ${quote(rightJustify(vendNum, 7))}` : '',
        item ? `Item = ${quote(item)}` : '',
        warehouse ? `Whse = ${quote(warehouse)}` : '',
        buyer ? `PoBuyer = ${quote(buyer)}` : ''
      ]
        .filter(Boolean)
        .join(' AND ');
      const showCost = !hidden(policy(), 'SLPoitems', 'ItemCost');
      const { rows, truncated } = await loadRows(
        client,
        'SLPoitems',
        visible(policy(), 'SLPoitems', ['PoNum', 'PoLine', 'PoRelease', 'PoVendNum', 'PoBuyer', 'Item', 'Description', 'UM', 'QtyOrdered', 'QtyReceived', 'DueDate', 'PromiseDate', 'Whse', 'RefType', 'RefNum', 'RefLineSuf', 'ItemCost']),
        filter,
        { orderBy: 'DueDate', max: 5000 }
      );
      const lines = rows
        .map((r) => {
          const due = day(r.PromiseDate) ?? day(r.DueDate) ?? asOf;
          const remaining = num(r.QtyOrdered) - num(r.QtyReceived);
          const refType = trim(r.RefType);
          return {
            po: trim(r.PoNum),
            line: num(r.PoLine),
            release: num(r.PoRelease),
            vendor: trim(r.PoVendNum),
            buyer: trim(r.PoBuyer) || undefined,
            item: trim(r.Item),
            description: r.Description,
            um: r.UM,
            ordered: num(r.QtyOrdered),
            received: num(r.QtyReceived),
            remaining,
            value: showCost ? round2(remaining * num(r.ItemCost)) : undefined,
            dueDate: due,
            daysLate: daysBetween(due, asOf),
            warehouse: r.Whse,
            boughtFor:
              (refType === 'J' || refType === 'O') && trim(r.RefNum)
                ? `${refType === 'J' ? 'job' : 'customer order'} ${trim(r.RefNum)}${refType === 'J' ? `-${num(r.RefLineSuf)}` : ` line ${num(r.RefLineSuf)}`}`
                : undefined
          };
        })
        .filter((l) => l.dueDate < cutoff && l.remaining > 0)
        .sort((a, b) => b.daysLate - a.daysLate);

      // What the late material is holding up: open customer-order demand and stock, per item.
      const items = [...new Set(lines.map((l) => l.item).filter(Boolean))].slice(0, 200);
      const checked = new Set(items);
      // Items whose demand or stock didn't load in full: their impact is unknown, not zero.
      const partial = new Set<string>();
      const demand = new Map<string, { openOrderQty: number; overdueOrderQty: number; earliestOrderDue?: string; orders: Set<string> }>();
      const onHand = new Map<string, number>();
      // 40 items a batch keeps the query string well under IIS's default 2,048-character limit.
      for (let i = 0; i < items.length; i += 40) {
        const batch = items.slice(i, i + 40);
        const [co, stock] = await Promise.all([
          loadRows(client, 'SLCoitems', ['CoNum', 'Item', 'QtyOrdered', 'QtyShipped', 'DueDate', 'PromiseDate'], `Item IN (${inList(batch)}) AND Stat = 'O' AND QtyShipped < QtyOrdered`, { max: 5000 }),
          loadRows(client, 'SLItemwhses', ['Item', 'QtyOnHand', 'QtyAllocCo'], `Item IN (${inList(batch)})`, { max: 2000 })
        ]);
        for (const r of co.rows) {
          const k = trim(r.Item);
          const d = demand.get(k) ?? { openOrderQty: 0, overdueOrderQty: 0, orders: new Set<string>() };
          const qty = num(r.QtyOrdered) - num(r.QtyShipped);
          const due = day(r.PromiseDate) ?? day(r.DueDate);
          d.openOrderQty += qty;
          if (due && due < asOf) d.overdueOrderQty += qty;
          if (due && (!d.earliestOrderDue || due < d.earliestOrderDue)) d.earliestOrderDue = due;
          d.orders.add(trim(r.CoNum));
          demand.set(k, d);
        }
        for (const r of stock.rows) onHand.set(trim(r.Item), (onHand.get(trim(r.Item)) ?? 0) + num(r.QtyOnHand));
        if (co.truncated || stock.truncated) for (const it of batch) partial.add(String(it));
      }
      const impact = (itemNum: string) => {
        if (!checked.has(itemNum) || partial.has(itemNum)) return { unknown: true as const, note: 'Too many lines to check what this item is holding up; look it up with syteline_stock_check.' };
        const d = demand.get(itemNum);
        const stock = onHand.get(itemNum) ?? 0;
        if (!d) return { onHand: stock, openOrderQty: 0, shortForOrders: false };
        return {
          onHand: stock,
          openOrderQty: d.openOrderQty,
          overdueOrderQty: d.overdueOrderQty,
          earliestOrderDue: d.earliestOrderDue,
          customerOrders: d.orders.size,
          shortForOrders: d.openOrderQty > stock
        };
      };
      const withImpact = lines.map((l) => ({ ...l, holdingUp: impact(l.item) }));
      const expediteFirst = withImpact
        .filter((l) => l.holdingUp.shortForOrders || l.boughtFor)
        .sort((a, b) => {
          const sa = a.holdingUp.shortForOrders ? 0 : 1;
          const sb = b.holdingUp.shortForOrders ? 0 : 1;
          if (sa !== sb) return sa - sb;
          return (a.holdingUp.earliestOrderDue ?? a.dueDate).localeCompare(b.holdingUp.earliestOrderDue ?? b.dueDate);
        });

      const vendorTotals = new Map<string, { lines: number; value: number; oldestDue: string }>();
      for (const l of lines) {
        const t = vendorTotals.get(l.vendor) ?? { lines: 0, value: 0, oldestDue: l.dueDate };
        t.lines += 1;
        t.value = round2(t.value + (l.value ?? 0));
        if (l.dueDate < t.oldestDue) t.oldestDue = l.dueDate;
        vendorTotals.set(l.vendor, t);
      }
      const vendorNums = [...vendorTotals.keys()].slice(0, 100);
      const vendorNames = new Map<string, string>();
      for (let i = 0; i < vendorNums.length; i += 60) {
        const batch = vendorNums.slice(i, i + 60).map((v) => rightJustify(v, 7));
        const { rows: vrows } = await loadRows(client, 'SLVendors', ['VendNum', 'Name', 'Phone', 'Contact'], `VendNum IN (${inList(batch)})`, { max: batch.length });
        for (const v of vrows) vendorNames.set(trim(v.VendNum), String(v.Name ?? ''));
      }
      const late = lines.filter((l) => l.daysLate > 0);
      const name = (v: string) => vendorNames.get(v);
      return ok({
        asOf,
        dueBy: cutoff,
        summary: {
          lines: lines.length,
          lateLines: late.length,
          lateValue: showCost ? round2(late.reduce((s, l) => s + (l.value ?? 0), 0)) : undefined,
          vendors: vendorTotals.size,
          mostDaysLate: lines[0]?.daysLate ?? 0,
          linesHoldingUpOrders: withImpact.filter((l) => l.holdingUp.shortForOrders).length
        },
        byVendor: [...vendorTotals.entries()]
          .map(([vendorNum, t]) => ({ vendor: vendorNum, name: name(vendorNum), ...t, value: showCost ? t.value : undefined }))
          .sort((a, b) => b.lines - a.lines)
          .slice(0, 25),
        expediteFirst: expediteFirst.slice(0, 25).map((l) => ({ ...l, vendorName: name(l.vendor) })),
        lines: withImpact.slice(0, limit).map((l) => ({ ...l, vendorName: name(l.vendor) })),
        truncated: truncated || lines.length > limit
      });
    })
  );

  server.registerTool(
    'syteline_job_status',
    {
      title: 'Job status and WIP',
      description: [
        'Where is this job, and what is it waiting on? Given a job, returns its status, quantities released, complete and scrapped, start and scheduled end dates, whether it is late, the customer order it feeds, each operation with work center and quantities through it, the current operation, materials with required, issued and still-to-issue quantities and any shortage against stock, and WIP value by cost bucket.',
        'Without a job, lists open jobs (firm and released, or the status asked for), latest first, with totals; narrow by item or warehouse, or ask only for jobs past their scheduled end.',
        'A job can be given as "123", "123-0001" or with a separate suffix.'
      ].join('\n'),
      inputSchema: z.object({
        job: z.string().min(1).max(25).optional().describe('Job number, e.g. "137" or "137-0000". Leave out to list jobs.'),
        suffix: z.number().int().min(0).max(9999).optional(),
        item: z.string().min(1).max(30).optional().describe('List mode: only jobs that make this item.'),
        warehouse: z.string().min(1).max(4).optional().describe('List mode: only this warehouse.'),
        status: z.array(z.enum(['firm', 'released', 'complete', 'stopped'])).optional().describe("List mode: statuses to include. Default ['firm', 'released']."),
        lateOnly: z.boolean().optional().describe('List mode: only jobs past their scheduled end date with quantity still to make.'),
        asOf: asOfDate,
        limit: z.number().int().min(1).max(500).optional().describe('List mode: most jobs to list. Default 100.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_job_status', async ({ job, suffix, item, warehouse, status, lateOnly = false, asOf = today(), limit = 100 }) => {
      const showWip = !hidden(policy(), 'SLJobs', 'WipTotal');
      const wipProps = ['WipTotal', 'WipMatlTotal', 'WipLbrTotal', 'WipFovhdTotal', 'WipVovhdTotal', 'WipOutTotal', 'WipComplete'];
      const headerProps = visible(policy(), 'SLJobs', [
        'Job', 'Suffix', 'Type', 'Item', 'ItemDescription', 'Stat', 'QtyReleased', 'QtyComplete', 'QtyScrapped', 'JobDate', 'StartDate', 'JobschEndDate', 'Whse', 'OrdType', 'OrdNum', 'OrdLine', 'OrdRelease', 'CustNum', 'Revision',
        ...wipProps
      ]);
      const summarize = (h: Row) => {
        const released = num(h.QtyReleased);
        const complete = num(h.QtyComplete);
        const scrapped = num(h.QtyScrapped);
        const remaining = Math.max(released - complete - scrapped, 0);
        const end = day(h.JobschEndDate);
        const stat = trim(h.Stat);
        const open = stat === 'F' || stat === 'R';
        const late = open && remaining > 0 && !!end && end < asOf;
        return {
          job: trim(h.Job),
          suffix: num(h.Suffix),
          item: trim(h.Item),
          description: h.ItemDescription,
          status: JOB_STAT[stat] ?? stat,
          released,
          complete,
          scrapped,
          remaining,
          percentComplete: released > 0 ? Math.round((complete / released) * 1000) / 10 : 0,
          jobDate: day(h.JobDate),
          startDate: day(h.StartDate),
          scheduledEnd: end,
          late,
          daysLate: late ? daysBetween(end!, asOf) : undefined,
          warehouse: h.Whse,
          forCustomerOrder: trim(h.OrdType) === 'O' && trim(h.OrdNum) ? `${trim(h.OrdNum)} line ${num(h.OrdLine)}` : undefined,
          wip: showWip
            ? {
                total: round2(num(h.WipTotal)),
                material: round2(num(h.WipMatlTotal)),
                labor: round2(num(h.WipLbrTotal)),
                fixedOverhead: round2(num(h.WipFovhdTotal)),
                variableOverhead: round2(num(h.WipVovhdTotal)),
                outside: round2(num(h.WipOutTotal)),
                relievedToFinished: round2(num(h.WipComplete))
              }
            : undefined
        };
      };

      if (!job) {
        const codes = (status ?? ['firm', 'released']).map((s) => ({ firm: 'F', released: 'R', complete: 'C', stopped: 'S' })[s]);
        const filter = [
          "Type = 'J'",
          `Stat IN (${inList(codes)})`,
          item ? `Item = ${quote(item)}` : '',
          warehouse ? `Whse = ${quote(warehouse)}` : '',
          lateOnly ? `JobschEndDate < ${sqlDate(asOf)}` : ''
        ]
          .filter(Boolean)
          .join(' AND ');
        const { rows, truncated } = await loadRows(client, 'SLJobs', headerProps, filter, { orderBy: 'JobDate DESC', max: 5000 });
        const jobs = rows.map(summarize).filter((j) => !lateOnly || j.late);
        const late = jobs.filter((j) => j.late).sort((a, b) => (b.daysLate ?? 0) - (a.daysLate ?? 0));
        return ok({
          asOf,
          summary: {
            jobs: jobs.length,
            lateJobs: late.length,
            quantityRemaining: jobs.reduce((s, j) => s + j.remaining, 0),
            wipValue: showWip ? round2(jobs.reduce((s, j) => s + (j.wip?.total ?? 0), 0)) : undefined,
            byStatus: Object.fromEntries([...new Set(jobs.map((j) => j.status))].map((s) => [s, jobs.filter((j) => j.status === s).length]))
          },
          mostLate: late.slice(0, 10),
          jobs: (lateOnly ? late : jobs).slice(0, limit),
          truncated: truncated || jobs.length > limit
        });
      }

      const parsed = parseJob(job, suffix);
      const { rows: headers } = await loadRows(
        client,
        'SLJobs',
        headerProps,
        `${paddedKey('Job', parsed.job)}${parsed.suffix !== undefined ? ` AND Suffix = ${parsed.suffix}` : ''}`,
        { orderBy: 'Suffix', max: 20 }
      );
      if (headers.length === 0) return ok({ found: false, message: `No job ${job}${suffix !== undefined ? ` suffix ${suffix}` : ''} exists.` });
      if (headers.length > 1) {
        return ok({
          found: false,
          message: 'That job has more than one suffix; ask the user which one and call again with suffix.',
          candidates: headers.map((h) => ({ job: trim(h.Job), suffix: num(h.Suffix), item: trim(h.Item), status: JOB_STAT[trim(h.Stat)] ?? h.Stat }))
        });
      }
      const header = headers[0];
      const keyFilter = `Job = ${quote(String(header.Job))} AND Suffix = ${num(header.Suffix)}`;
      const [routes, matls] = await Promise.all([
        loadRows(
          client,
          'SLJobRoutes',
          ['OperNum', 'Wc', 'WcDescription', 'QtyReceived', 'QtyComplete', 'QtyMoved', 'QtyScrapped', 'Complete', 'JshStartDate', 'JshEndDate', 'CntrlPoint'],
          keyFilter,
          { orderBy: 'OperNum', max: 500 }
        ),
        loadRows(client, 'SLJobmatls', ['OperNum', 'Sequence', 'Item', 'Description', 'MatlType', 'MatlQty', 'Units', 'ScrapFact', 'QtyIssued', 'UM'], keyFilter, {
          orderBy: 'OperNum, Sequence',
          max: 1000
        })
      ]);
      const job0 = summarize(header);

      const operations = routes.rows.map((r) => ({
        operation: num(r.OperNum),
        workCenter: trim(r.Wc),
        workCenterName: r.WcDescription,
        received: num(r.QtyReceived),
        complete: num(r.QtyComplete),
        moved: num(r.QtyMoved),
        scrapped: num(r.QtyScrapped),
        done: num(r.Complete) === 1,
        scheduledStart: day(r.JshStartDate),
        scheduledEnd: day(r.JshEndDate)
      }));
      const current = operations.find((o) => !o.done && (o.received > 0 || o.complete > 0)) ?? operations.find((o) => !o.done);

      const matlItems = [...new Set(matls.rows.map((m) => trim(m.Item)).filter(Boolean))];
      const stock = new Map<string, number>();
      if (matlItems.length) {
        // In batches, to keep each query string under IIS's default length limit.
        for (let i = 0; i < Math.min(matlItems.length, 500); i += 40) {
          const { rows } = await loadRows(client, 'SLItemwhses', ['Item', 'Whse', 'QtyOnHand'], `Item IN (${inList(matlItems.slice(i, i + 40))}) AND Whse = ${quote(String(header.Whse ?? ''))}`, {
            max: 1000
          });
          for (const r of rows) stock.set(trim(r.Item), num(r.QtyOnHand));
        }
      }
      const materials = matls.rows.map((m) => {
        // Units U = per unit made, L = per lot (the job); scrap factor inflates what must be issued.
        const per = num(m.MatlQty);
        const scrap = num(m.ScrapFact);
        const base = trim(m.Units) === 'L' ? per : per * job0.released;
        const required = Math.round((scrap > 0 && scrap < 1 ? base / (1 - scrap) : base) * 10000) / 10000;
        const issued = num(m.QtyIssued);
        const toIssue = Math.max(Math.round((required - issued) * 10000) / 10000, 0);
        const onHand = stock.get(trim(m.Item));
        return {
          operation: num(m.OperNum),
          sequence: num(m.Sequence),
          item: trim(m.Item),
          description: m.Description,
          um: m.UM,
          required,
          issued,
          toIssue,
          onHandAtJobWarehouse: onHand,
          short: toIssue > 0 && (onHand ?? 0) < toIssue
        };
      });
      const shortages = materials.filter((m) => m.short);

      const waitingOn = [
        job0.status === 'firm' ? 'The job is firm, not yet released to the floor.' : '',
        shortages.length ? `${shortages.length} material${shortages.length > 1 ? 's are' : ' is'} short at warehouse ${header.Whse}.` : '',
        current && job0.remaining > 0 ? `Work is at operation ${current.operation} (${current.workCenter}${current.workCenterName ? `, ${current.workCenterName}` : ''}).` : '',
        job0.late ? `Past its scheduled end of ${job0.scheduledEnd} by ${job0.daysLate} days.` : ''
      ].filter(Boolean);

      return ok({
        found: true,
        asOf,
        job: job0,
        summary: waitingOn.join(' ') || (job0.remaining === 0 ? 'Nothing left to make.' : 'On schedule.'),
        currentOperation: current?.operation,
        operations,
        materials: materials.slice(0, 200),
        shortages,
        truncated: routes.truncated || matls.truncated || materials.length > 200
      });
    })
  );

  server.registerTool(
    'syteline_shipment_tracking',
    {
      title: 'Shipment tracking',
      description: [
        'Has it shipped, and how do I track it? Returns the shipments for a customer order (or a customer PO, a shipment ID, or a customer over a date range): ship date, what shipped on each order line, carrier, tracking number and link, PRO number, packages and weight, and where it was sent.',
        'Uses order shipment history (SLCoShips) for every shipment and adds the shipment record (SLShipments) where the site uses shipping/packing, which is where carrier and tracking live.'
      ].join('\n'),
      inputSchema: z
        .object({
          order: z.string().min(1).max(10).optional().describe('Customer order number (CoNum), or its trailing digits.'),
          customerPo: z.string().min(1).max(25).optional(),
          shipmentId: z.number().int().positive().optional().describe('Shipment ID from the Shipping form.'),
          customer: z.string().min(1).max(60).optional().describe('Customer number, or part of the name: shipments to this customer between since and asOf.'),
          since: isoDate.optional().describe('With customer: earliest ship date (YYYY-MM-DD). Default 30 days before asOf.'),
          asOf: asOfDate,
          limit: z.number().int().min(1).max(500).optional().describe('Most shipments to list. Default 50.')
        })
        .refine((a) => a.order || a.customerPo || a.shipmentId || a.customer, 'Give order, customerPo, shipmentId or customer.'),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_shipment_tracking', async ({ order, customerPo, shipmentId, customer, since, asOf = today(), limit = 50 }) => {
      const shipProps = [
        'ShipmentId', 'Status', 'DerStatusFormatted', 'ShipDate', 'PickupDate', 'CarrierCode', 'CarrierName', 'ProNumber', 'TrackingNumber', 'TrackingURL', 'ShipCode', 'ShipCodeDesc',
        'QtyPackages', 'Weight', 'WeightUM', 'CustNum', 'CustSeq', 'ConsigneeName', 'ConsigneeCity', 'ConsigneeState', 'Whse'
      ];
      const lineProps = ['CoNum', 'CoLine', 'CoRelease', 'ShipDate', 'DateSeq', 'QtyShipped', 'QtyReturned', 'ShipmentId', 'PackNum', 'DoNum', 'TrackingNumber', 'TrackingURL', 'CarrierName', 'CoiItem', 'CoiDescription', 'CoCustNum', 'CoCustPo'];

      let header: Row | undefined;
      let coShips: Row[] = [];
      let truncated = false;
      if (shipmentId !== undefined) {
        ({ rows: coShips, truncated } = await loadRows(client, 'SLCoShips', lineProps, `ShipmentId = ${shipmentId}`, { orderBy: 'CoNum, CoLine', max: 2000 }));
      } else if (customer) {
        const party = await resolveParty(client, 'customer', customer);
        if ('answer' in party) return party.answer;
        const custNum = party.number;
        const from = since ?? addDays(asOf, -30);
        ({ rows: coShips, truncated } = await loadRows(
          client,
          'SLCoShips',
          lineProps,
          `CoCustNum = ${quote(rightJustify(custNum, 7))} AND ShipDate >= ${sqlDate(from)} AND ShipDate < ${sqlDate(addDays(asOf, 1))}`,
          { orderBy: 'ShipDate DESC', max: 5000 }
        ));
      } else {
        const orders = await findOrders(client, order, customerPo);
        if (orders.length === 0) return ok({ found: false, message: `No customer order matches ${order ? `order ${order}` : `customer PO ${customerPo}`}.` });
        if (orders.length > 1) {
          return ok({
            found: false,
            message: 'More than one order matches; ask the user which one and call again with its full number.',
            candidates: orders.map((h) => ({ order: trim(h.CoNum), customer: h.Cad0Name, orderDate: day(h.OrderDate), customerPo: h.CustPo }))
          });
        }
        header = orders[0];
        ({ rows: coShips, truncated } = await loadRows(client, 'SLCoShips', lineProps, `CoNum = ${quote(String(header.CoNum))}`, { orderBy: 'ShipDate DESC', max: 2000 }));
      }

      const ids = [...new Set(coShips.map((r) => num(r.ShipmentId)).filter((n) => n > 0))];
      if (shipmentId !== undefined && !ids.includes(shipmentId)) ids.push(shipmentId);
      const shipments = new Map<number, Row>();
      for (let i = 0; i < ids.length; i += 100) {
        const { rows } = await loadRows(client, 'SLShipments', shipProps, `ShipmentId IN (${ids.slice(i, i + 100).join(',')})`, { max: 100 });
        for (const r of rows) shipments.set(num(r.ShipmentId), r);
      }
      if (shipmentId !== undefined && coShips.length === 0 && !shipments.has(shipmentId)) {
        return ok({ found: false, message: `No shipment ${shipmentId} exists.` });
      }

      // One entry per physical shipment: the shipment record when there is one, else ship date + pack slip.
      type Group = { key: string; shipmentId?: number; shipDate?: string; packSlip?: string; tracking?: string; trackingUrl?: string; carrier?: string; lines: Row[] };
      const groups = new Map<string, Group>();
      for (const r of coShips) {
        const id = num(r.ShipmentId);
        const key = id > 0 ? `S${id}` : `${day(r.ShipDate)}|${trim(r.PackNum)}|${trim(r.DoNum)}`;
        const g = groups.get(key) ?? { key, shipmentId: id > 0 ? id : undefined, shipDate: day(r.ShipDate), packSlip: trim(r.PackNum) || undefined, lines: [] };
        g.tracking ??= trim(r.TrackingNumber) || undefined;
        g.trackingUrl ??= trim(r.TrackingURL) || undefined;
        g.carrier ??= trim(r.CarrierName) || undefined;
        g.lines.push(r);
        groups.set(key, g);
      }
      if (shipmentId !== undefined && !groups.has(`S${shipmentId}`)) groups.set(`S${shipmentId}`, { key: `S${shipmentId}`, shipmentId, lines: [] });

      const list = [...groups.values()]
        .map((g) => {
          const s = g.shipmentId ? shipments.get(g.shipmentId) : undefined;
          return {
            shipmentId: g.shipmentId,
            shipDate: day(s?.ShipDate) ?? g.shipDate,
            status: s ? (trim(s.DerStatusFormatted) || trim(s.Status)) : 'shipped',
            carrier: (s && (trim(s.CarrierName) || trim(s.CarrierCode))) || g.carrier,
            shipVia: s ? trim(s.ShipCodeDesc) || trim(s.ShipCode) || undefined : undefined,
            trackingNumber: (s && trim(s.TrackingNumber)) || g.tracking,
            trackingUrl: (s && trim(s.TrackingURL)) || g.trackingUrl,
            proNumber: s ? trim(s.ProNumber) || undefined : undefined,
            pickupDate: s ? day(s.PickupDate) : undefined,
            packages: s ? num(s.QtyPackages) || undefined : undefined,
            weight: s && num(s.Weight) ? `${num(s.Weight)}${s.WeightUM ? ` ${trim(s.WeightUM)}` : ''}` : undefined,
            shipTo: s ? [trim(s.ConsigneeName), [trim(s.ConsigneeCity), trim(s.ConsigneeState)].filter(Boolean).join(', ')].filter(Boolean).join(', ') || undefined : undefined,
            packSlip: g.packSlip,
            lines: g.lines.map((r) => ({
              order: trim(r.CoNum),
              line: num(r.CoLine),
              release: num(r.CoRelease),
              item: trim(r.CoiItem),
              description: r.CoiDescription,
              shipped: num(r.QtyShipped),
              returned: num(r.QtyReturned) || undefined,
              customerPo: trim(r.CoCustPo) || undefined
            }))
          };
        })
        .sort((a, b) => (b.shipDate ?? '').localeCompare(a.shipDate ?? ''));

      const custNums = [...new Set(coShips.map((r) => trim(r.CoCustNum)).filter(Boolean))];
      const names = custNums.length && !header ? await customerNames(client, custNums.slice(0, 50)) : new Map<string, string>();
      const withTracking = list.filter((s) => s.trackingNumber).length;
      return ok({
        found: true,
        asOf,
        order: header ? { order: trim(header.CoNum), customer: trim(header.CustNum), customerName: header.Cad0Name, customerPo: header.CustPo, status: header.Stat, shipVia: header.ShipCodeDesc || header.ShipCode } : undefined,
        customers: names.size ? [...names.entries()].map(([c, n]) => ({ customer: c, name: n })) : undefined,
        summary: {
          shipments: list.length,
          withTracking,
          quantityShipped: coShips.reduce((s, r) => s + num(r.QtyShipped), 0),
          lastShipDate: list[0]?.shipDate,
          note:
            list.length === 0
              ? 'Nothing has shipped yet.'
              : withTracking === 0
                ? 'Shipped, but SyteLine holds no tracking number for these shipments; the carrier and ship date are what is recorded.'
                : undefined
        },
        shipments: list.slice(0, limit),
        truncated: truncated || list.length > limit
      });
    })
  );
}
