import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SytelineError, type SytelineClient } from '../syteline/client.js';
import { isHidden, policyRefusal, type AccessPolicy } from '../policy.js';
import type { CallToolResult } from '@modelcontextprotocol/server';

const PRICE_FIELDS = new Set(['unitPrice', 'value', 'openValue', 'lateValue']);
/** When the profile hides SLCoitems.Price, drop the money figures rather than report them as 0. */
export function withoutHiddenPrices<T>(policy: AccessPolicy | undefined, result: T): T {
  if (!policy || !isHidden(policy, 'SLCoitems', 'Price')) return result;
  const strip = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(strip)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).filter(([k]) => !PRICE_FIELDS.has(k)).map(([k, x]) => [k, strip(x)]))
        : v;
  return strip(result) as T;
}
import { guarded, normalizeItems, ok } from './common.js';

/**
 * Business-level tools: one call answers a question a person actually asks
 * ("where is my order?", "can we ship this?", "what's late?"), so the model
 * doesn't have to know which IDOs, keys and quirks are involved. They only read.
 */

export const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export type Row = Record<string, unknown>;

/** SQL string literal for a Mongoose filter. */
export const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Escapes LIKE wildcards ([, %, _) in a value, so "Acme [West]" or "10%" match literally. */
export const likeText = (value: string) => value.replace(/[[%_]/g, (c) => `[${c}]`);

/**
 * A date for a Mongoose filter. SQL Server reads 'YYYYMMDD' the same way under every language
 * and DATEFORMAT setting; 'YYYY-MM-DD' is read as year-day-month on a datetime column for some.
 */
export const sqlDate = (iso: string) => quote(iso.replace(/-/g, ''));

/** SyteLine stores keys such as CustNum (7) and CoNum, Job, PoNum (10) right-justified with spaces. */
export const rightJustify = (value: string, length: number) => value.trim().padStart(length);

export const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : 0;
};

/** Mongoose dates arrive as "20231221 00:00:00.000"; returns "2023-12-21", or undefined. */
export const day = (value: unknown): string | undefined => {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(value ?? ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
};

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

// The server's local date: after 6 PM in the Americas the UTC date is already tomorrow.
export const today = () => new Date().toLocaleDateString('en-CA');

/** A real calendar date as YYYY-MM-DD (2026-02-30 is refused rather than rolled over). */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(Date.parse(v)).toISOString().slice(0, 10) === v, 'Not a real date');

export const asOfDate = isoDate.optional().describe('Judge lateness as of this date (YYYY-MM-DD). Default today.');

/**
 * Turns what the user typed for a customer or vendor into its number: the number itself, or a
 * unique match on part of the name. Otherwise returns a result to hand back (no match, or a list
 * of candidates to ask the user about), so an unknown name never reads as "nothing found".
 */
export async function resolveParty(
  client: SytelineClient,
  kind: 'customer' | 'vendor',
  value: string
): Promise<{ number: string; name?: string } | { answer: CallToolResult }> {
  const v = value.trim();
  const [ido, key, extra] = kind === 'customer' ? ['SLCustomers', 'CustNum', ' AND CustSeq = 0'] : ['SLVendors', 'VendNum', ''];
  if (v.length <= 7) {
    const { rows } = await loadRows(client, ido, [key, 'Name'], `${key} = ${quote(rightJustify(v, 7))}${extra}`, { max: 1 });
    if (rows[0]) return { number: String(rows[0][key]).trim(), name: rows[0].Name as string | undefined };
  }
  if (/^\d+$/.test(v)) return { answer: ok({ found: false, message: `No ${kind} number ${v}. Check the number with the user.` }) };
  const { rows } = await loadRows(client, ido, [key, 'Name'], `Name LIKE ${quote(`%${likeText(v)}%`)}${extra}`, { orderBy: 'Name', max: 11 });
  if (rows.length === 1) return { number: String(rows[0]![key]).trim(), name: rows[0]!.Name as string | undefined };
  if (rows.length === 0) return { answer: ok({ found: false, message: `No ${kind} has the number or a name containing "${v}". Ask the user for the ${kind} number.` }) };
  return {
    answer: ok({
      found: false,
      message: `More than one ${kind} matches "${v}"; ask the user which one and call again with its number.`,
      candidates: rows.slice(0, 10).map((r) => ({ [kind]: String(r[key]).trim(), name: r.Name }))
    })
  };
}

/**
 * Loads rows, following bookmarks up to `max` rows. Each IDO is checked against the
 * access policy first, so a business tool never reads what syteline_load_collection couldn't.
 */
export async function loadRows(
  client: SytelineClient,
  ido: string,
  properties: string[],
  filter: string,
  options: { orderBy?: string; max?: number } = {}
): Promise<{ rows: Row[]; truncated: boolean }> {
  const refusal = policyRefusal(client.config.policy, 'syteline_load_collection', { ido });
  if (refusal) throw new SytelineError(refusal);
  const max = options.max ?? 1000;
  const rows: Row[] = [];
  let bookmark: string | undefined;
  for (;;) {
    const result = await client.json<{ Items?: unknown; Bookmark?: string; MoreRowsExist?: boolean }>(
      `load/${encodeURIComponent(ido)}`,
      {
        query: {
          properties: properties.join(','),
          filter,
          orderBy: options.orderBy,
          recordCap: Math.min(max - rows.length, client.config.maxRecordCap),
          loadType: bookmark ? 'NEXT' : undefined,
          bookmark,
          // These rows are never written back, so SyteLine needn't build an _ItemId for each.
          readOnly: true
        }
      }
    );
    const page = normalizeItems(result.Items);
    rows.push(...page);
    if (!result.MoreRowsExist || !result.Bookmark) return { rows, truncated: false };
    if (rows.length >= max) return { rows, truncated: true };
    // An empty page or a repeated bookmark would loop forever; stop and say the list is incomplete.
    if (page.length === 0 || result.Bookmark === bookmark) return { rows, truncated: true };
    bookmark = result.Bookmark;
  }
}

/**
 * Trailing digits match more than one order ("168" ends DC00000168 and DC00001168); keep the one
 * whose number is exactly those digits, when there is one.
 */
export function byTrailingNumber<T extends Record<string, unknown>>(rows: T[], digits: string): T[] {
  if (rows.length < 2 || !/^\d+$/.test(digits.trim())) return rows;
  const exact = rows.filter((r) => Number(/(\d+)\s*$/.exec(String(r.CoNum ?? ''))?.[1] ?? NaN) === Number(digits.trim()));
  return exact.length === 1 ? exact : rows;
}

export const inList = (values: string[]) => values.map(quote).join(',');

/** Customer names (bill-to, sequence 0), by trimmed CustNum. */
export async function customerNames(client: SytelineClient, custNums: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const unique = [...new Set(custNums.map((c) => c.trim()).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 60) {
    const batch = unique.slice(i, i + 60).map((c) => rightJustify(c, 7));
    const { rows } = await loadRows(client, 'SLCustomers', ['CustNum', 'Name'], `CustNum IN (${inList(batch)}) AND CustSeq = 0`, {
      max: batch.length
    });
    for (const row of rows) names.set(String(row.CustNum ?? '').trim(), String(row.Name ?? ''));
  }
  return names;
}

/** Order line Stat: P planned, O ordered, F filled, C complete (closed). */
function lineStatus(stat: unknown, ordered: number, shipped: number, due: string | undefined, asOf: string) {
  if (shipped >= ordered && ordered > 0) return 'shipped';
  if (stat === 'C') return 'closed';
  if (stat === 'F') return 'filled';
  if (stat === 'P') return 'planned';
  if (due && due < asOf) return shipped > 0 ? 'late, partly shipped' : 'late';
  return shipped > 0 ? 'partly shipped' : 'open';
}

export function registerBusinessTools(server: McpServer, client: SytelineClient): void {
  server.registerTool(
    'syteline_order_status',
    {
      title: 'Customer order status',
      description: [
        'Where is this order? One call returns a customer order header, its customer and credit hold, every line with ordered, shipped and remaining quantities, due dates, whether each line is late, and stock at the line\'s warehouse.',
        'Find the order by its number (a partial number such as "3971" also works) or by the customer\'s PO number.',
        'Prefer this to assembling the same answer from SLCos, SLCoitems and SLItemwhses yourself.'
      ].join('\n'),
      inputSchema: z
        .object({
          order: z.string().min(1).max(10).optional().describe('Customer order number (CoNum), e.g. "DC00003971", or its trailing digits.'),
          customerPo: z.string().min(1).max(25).optional().describe("The customer's PO number (CustPo)."),
          asOf: asOfDate
        })
        .refine((a) => a.order || a.customerPo, 'Give order or customerPo.'),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_order_status', async ({ order, customerPo, asOf = today() }) => {
      const headerProps = ['CoNum', 'CustNum', 'CustSeq', 'Cad0Name', 'OrderDate', 'Stat', 'Type', 'CustPo', 'CreditHold', 'Whse', 'Slsman', 'TakenBy'];
      const filter = order
        ? `CoNum = ${quote(rightJustify(order, 10))}`
        : `CustPo = ${quote(customerPo!)}`;
      let { rows: headers } = await loadRows(client, 'SLCos', headerProps, filter, { max: 10 });
      if (headers.length === 0 && order) {
        // A partial number, e.g. "3971" for DC00003971.
        ({ rows: headers } = await loadRows(client, 'SLCos', headerProps, `CoNum LIKE ${quote(`%${likeText(order.trim())}`)}`, { max: 10 }));
        headers = byTrailingNumber(headers, order);
      }
      if (headers.length === 0) {
        return ok({ found: false, message: `No customer order matches ${order ? `order ${order}` : `customer PO ${customerPo}`}.` });
      }
      if (headers.length > 1) {
        return ok({
          found: false,
          message: 'More than one order matches; ask the user which one and call again with its full number.',
          candidates: headers.map((h) => ({ order: String(h.CoNum).trim(), customer: h.Cad0Name, orderDate: day(h.OrderDate), customerPo: h.CustPo, status: h.Stat }))
        });
      }
      const header = headers[0];
      const coNum = String(header.CoNum);
      const { rows: lines, truncated } = await loadRows(
        client,
        'SLCoitems',
        ['CoLine', 'CoRelease', 'Item', 'Description', 'QtyOrdered', 'QtyShipped', 'QtyInvoiced', 'DueDate', 'PromiseDate', 'ShipDate', 'Stat', 'Whse', 'Price', 'RefType', 'RefNum'],
        `CoNum = ${quote(coNum)}`,
        { orderBy: 'CoLine, CoRelease', max: 500 }
      );

      // Stock for each item at the warehouses these lines ship from, in one query.
      const items = [...new Set(lines.map((l) => String(l.Item ?? '')).filter(Boolean))];
      const stock = new Map<string, Row>();
      if (items.length) {
        const { rows } = await loadRows(client, 'SLItemwhses', ['Item', 'Whse', 'QtyOnHand', 'QtyAllocCo', 'QtyAllocjob'], `Item IN (${inList(items)})`, {
          max: 2000
        });
        for (const r of rows) stock.set(`${r.Item}|${r.Whse}`, r);
      }

      const outLines = lines.map((l) => {
        const ordered = num(l.QtyOrdered);
        const shipped = num(l.QtyShipped);
        const due = day(l.PromiseDate) ?? day(l.DueDate);
        const s = stock.get(`${l.Item}|${l.Whse}`);
        const status = lineStatus(l.Stat, ordered, shipped, due, asOf);
        return {
          line: num(l.CoLine),
          release: num(l.CoRelease),
          item: l.Item,
          description: l.Description,
          ordered,
          shipped,
          remaining: Math.max(ordered - shipped, 0),
          invoiced: num(l.QtyInvoiced),
          dueDate: day(l.DueDate),
          promiseDate: day(l.PromiseDate),
          lastShipDate: day(l.ShipDate),
          lineStat: l.Stat,
          status,
          daysLate: status.startsWith('late') && due ? daysBetween(due, asOf) : undefined,
          unitPrice: num(l.Price),
          warehouse: l.Whse,
          suppliedBy: l.RefType && l.RefType !== 'I' && l.RefNum ? `${l.RefType} ${String(l.RefNum).trim()}` : undefined,
          stockAtWarehouse: s
            ? { onHand: num(s.QtyOnHand), allocatedToOrders: num(s.QtyAllocCo) }
            : undefined
        };
      });

      const open = outLines.filter((l) => l.remaining > 0 && (l.lineStat === 'O' || l.lineStat === 'P'));
      return ok(withoutHiddenPrices(client.config.policy, {
        found: true,
        asOf,
        order: {
          order: coNum.trim(),
          customer: String(header.CustNum ?? '').trim(),
          shipTo: num(header.CustSeq),
          customerName: header.Cad0Name,
          customerPo: header.CustPo,
          orderDate: day(header.OrderDate),
          status: header.Stat,
          type: header.Type,
          creditHold: num(header.CreditHold) === 1,
          warehouse: header.Whse,
          salesperson: header.Slsman,
          takenBy: header.TakenBy
        },
        summary: {
          lines: outLines.length,
          openLines: open.length,
          lateLines: open.filter((l) => l.status.startsWith('late')).length,
          fullyShippedLines: outLines.filter((l) => l.status === 'shipped').length,
          openValue: Math.round(open.reduce((sum, l) => sum + l.remaining * l.unitPrice, 0) * 100) / 100,
          nextDue: open.map((l) => l.promiseDate ?? l.dueDate).filter((d): d is string => !!d && d >= asOf).sort()[0]
        },
        lines: outLines,
        truncated
      }));
    })
  );

  server.registerTool(
    'syteline_stock_check',
    {
      title: 'Stock and availability check',
      description: [
        'Can we ship it, and when? One call returns an item\'s stock by warehouse (on hand, allocated, available), its open customer-order demand, open purchase-order and job supply, and a dated projection that shows when available stock first goes short and when supply catches up.',
        'Optionally limit it to one warehouse, or ask whether a quantity can be promised by a date.',
        'Demand counted: open customer order lines, and stock allocated to jobs (SyteLine tracks that per item, so it is left out of a single-warehouse view). Not counted: forecasts, transfer orders and planned (MRP) orders.'
      ].join('\n'),
      inputSchema: z.object({
        item: z.string().min(1).max(30).describe('Item number, e.g. "FA-20000".'),
        warehouse: z.string().min(1).max(4).optional().describe('Only this warehouse (Whse). Default: all warehouses.'),
        quantity: z.number().positive().optional().describe('A quantity the user wants to promise; the answer says if and when it is available.'),
        asOf: asOfDate
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_stock_check', async ({ item, warehouse, quantity, asOf = today() }) => {
      const itemFilter = `Item = ${quote(item)}`;
      const whseFilter = warehouse ? ` AND Whse = ${quote(warehouse)}` : '';
      const [itemRows, whses, demand, poSupply, jobSupply] = await Promise.all([
        loadRows(client, 'SLItems', ['Item', 'Description', 'UM', 'Stat', 'PMTCode', 'ProductCode', 'LeadTime', 'ReorderPoint', 'OrderMin', 'OrderMult'], itemFilter, { max: 1 }),
        loadRows(client, 'SLItemwhses', ['Whse', 'WhseName', 'QtyOnHand', 'QtyAllocCo', 'QtyAllocjob', 'QtyRsvdCo', 'QtyOrdered', 'QtyWip', 'QtyReorder'], itemFilter + whseFilter, {
          max: 200
        }),
        loadRows(
          client,
          'SLCoitems',
          ['CoNum', 'CoLine', 'CoRelease', 'CoCustNum', 'QtyOrdered', 'QtyShipped', 'DueDate', 'PromiseDate', 'Whse'],
          `${itemFilter}${whseFilter} AND Stat = 'O' AND QtyShipped < QtyOrdered`,
          { orderBy: 'DueDate', max: 5000 }
        ),
        loadRows(
          client,
          'SLPoitems',
          ['PoNum', 'PoLine', 'PoRelease', 'PoVendNum', 'QtyOrdered', 'QtyReceived', 'DueDate', 'PromiseDate', 'Whse'],
          `${itemFilter}${whseFilter} AND Stat = 'O' AND QtyReceived < QtyOrdered`,
          { orderBy: 'DueDate', max: 2000 }
        ),
        loadRows(
          client,
          'SLJobs',
          ['Job', 'Suffix', 'QtyReleased', 'QtyComplete', 'QtyScrapped', 'Stat', 'Whse', 'JobschEndDate', 'StartDate', 'JobDate'],
          // Job orders (J) and production-schedule releases (R) only, as APS counts fixed job supply
          // (ApsFixedJobSupplyCRUD). Standard (S), estimate (E) and costing-alternative (A) jobs can be
          // Firm too, but nothing is built from them.
          `${itemFilter}${whseFilter} AND Type IN ('J','R') AND Stat IN ('F','R')`,
          { max: 2000 }
        )
      ]);
      const info = itemRows.rows[0];
      if (!info) return ok({ found: false, message: `Item ${item} does not exist.` });

      const warehouses = whses.rows.map((w) => {
        const onHand = num(w.QtyOnHand);
        const allocatedToOrders = num(w.QtyAllocCo);
        return {
          warehouse: w.Whse,
          name: w.WhseName,
          onHand,
          allocatedToOrders,
          available: onHand - allocatedToOrders,
          onPurchaseOrder: num(w.QtyOrdered),
          inProduction: num(w.QtyWip)
        };
      });

      const demandLines = demand.rows.map((d) => ({
        date: day(d.PromiseDate) ?? day(d.DueDate) ?? asOf,
        order: String(d.CoNum).trim(),
        line: num(d.CoLine),
        customer: String(d.CoCustNum ?? '').trim(),
        warehouse: d.Whse,
        remaining: num(d.QtyOrdered) - num(d.QtyShipped)
      }));
      const supplyLines = [
        ...poSupply.rows.map((p) => ({
          date: day(p.PromiseDate) ?? day(p.DueDate) ?? asOf,
          source: `PO ${String(p.PoNum).trim()}-${num(p.PoLine)}${num(p.PoRelease) ? `-${num(p.PoRelease)}` : ''}`,
          warehouse: p.Whse,
          quantity: num(p.QtyOrdered) - num(p.QtyReceived)
        })),
        ...jobSupply.rows
          .map((j) => ({
            date: day(j.JobschEndDate) ?? day(j.StartDate) ?? day(j.JobDate) ?? asOf,
            source: `Job ${String(j.Job).trim()}-${num(j.Suffix)} (${j.Stat === 'R' ? 'released' : 'firm'})`,
            warehouse: j.Whse,
            quantity: num(j.QtyReleased) - num(j.QtyComplete) - num(j.QtyScrapped)
          }))
          .filter((j) => j.quantity > 0)
      ].sort((a, b) => a.date.localeCompare(b.date));

      // Time-phased projection: start from on hand less job allocations, then walk demand and supply by date.
      // Anything dated before asOf is overdue and lands on asOf.
      const totalOnHand = warehouses.reduce((s, w) => s + w.onHand, 0);
      // SyteLine keeps job allocations per item, not per warehouse (SLItemwhses repeats the item's figure
      // on every row), so count it once, and only when looking at all warehouses.
      const itemJobAllocations = whses.rows.reduce((max, w) => Math.max(max, num(w.QtyAllocjob)), 0);
      const jobAllocations = warehouse ? 0 : itemJobAllocations;
      const events = new Map<string, { demand: number; supply: number }>();
      const bump = (date: string, key: 'demand' | 'supply', qty: number) => {
        const d = date < asOf ? asOf : date;
        const e = events.get(d) ?? { demand: 0, supply: 0 };
        e[key] += qty;
        events.set(d, e);
      };
      demandLines.forEach((d) => bump(d.date, 'demand', d.remaining));
      supplyLines.forEach((s) => bump(s.date, 'supply', s.quantity));
      let running = totalOnHand - jobAllocations;
      const projection = [...events.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, e]) => {
          running += e.supply - e.demand;
          return { date, demand: e.demand, supply: e.supply, projectedAvailable: running };
        });
      const firstShort = projection.find((p) => p.projectedAvailable < 0);
      const recovered = firstShort ? projection.find((p) => p.date > firstShort.date && p.projectedAvailable >= 0) : undefined;
      const lowest = projection.reduce((min, p) => Math.min(min, p.projectedAvailable), totalOnHand - jobAllocations);

      let promise: { quantity: number; availableNow: boolean; earliestDate?: string; note: string } | undefined;
      if (quantity !== undefined) {
        // Quantity is promisable on a date if, after adding it as demand then, the projection never dips below zero afterwards.
        const start = totalOnHand - jobAllocations;
        const candidates = [asOf, ...projection.map((p) => p.date).filter((d) => d > asOf)];
        const fits = (date: string) => {
          const before = projection.filter((p) => p.date < date).at(-1)?.projectedAvailable ?? start;
          const fromThen = projection.filter((p) => p.date >= date).map((p) => p.projectedAvailable);
          // Between date and its first event (if none falls on date itself) the level is still `before`.
          if (!projection.some((p) => p.date === date)) fromThen.push(before);
          return Math.min(...fromThen) - quantity >= 0;
        };
        const earliest = candidates.find(fits);
        promise = {
          quantity,
          availableNow: earliest === asOf,
          earliestDate: earliest,
          note: earliest
            ? earliest === asOf
              ? `${quantity} can be promised now without shorting existing orders.`
              : `${quantity} can be promised from ${earliest}, when scheduled supply covers it without shorting existing orders.`
            : `${quantity} cannot be promised from scheduled supply without shorting existing orders; more supply is needed.`
        };
      }

      const names = await customerNames(client, demandLines.slice(0, 50).map((d) => d.customer));
      return ok({
        found: true,
        asOf,
        item: {
          item: info.Item,
          description: info.Description,
          um: info.UM,
          status: info.Stat,
          source: info.PMTCode === 'P' ? 'purchased' : info.PMTCode === 'M' ? 'manufactured' : info.PMTCode === 'T' ? 'transferred' : info.PMTCode,
          productCode: info.ProductCode,
          leadTimeDays: num(info.LeadTime),
          reorderPoint: num(info.ReorderPoint)
        },
        warehouse: warehouse ?? 'all',
        warehouses,
        totals: {
          onHand: totalOnHand,
          allocatedToOrders: warehouses.reduce((s, w) => s + w.allocatedToOrders, 0),
          allocatedToJobs: itemJobAllocations,
          available: warehouses.reduce((s, w) => s + w.available, 0) - jobAllocations,
          openOrderDemand: demandLines.reduce((s, d) => s + d.remaining, 0),
          overdueDemand: demandLines.filter((d) => d.date < asOf).reduce((s, d) => s + d.remaining, 0),
          openSupply: supplyLines.reduce((s, x) => s + x.quantity, 0)
        },
        outlook: {
          firstShortDate: firstShort?.date,
          shortBy: firstShort ? -firstShort.projectedAvailable : 0,
          coveredAgainOn: recovered?.date,
          lowestProjected: lowest,
          summary: firstShort
            ? `Short ${-firstShort.projectedAvailable} on ${firstShort.date}${recovered ? `; supply covers it again on ${recovered.date}` : '; scheduled supply does not cover it'}.`
            : 'Stock and scheduled supply cover all open orders.'
        },
        promise,
        demand: demandLines.slice(0, 50).map((d) => ({ ...d, customerName: names.get(d.customer) })),
        supply: supplyLines.slice(0, 50),
        projection: projection.slice(0, 60),
        truncated: demand.truncated || poSupply.truncated || jobSupply.truncated || demandLines.length > 50 || supplyLines.length > 50 || projection.length > 60
      });
    })
  );

  server.registerTool(
    'syteline_late_orders',
    {
      title: 'Late customer orders',
      description: [
        'What is late? Lists open customer order lines past their promise or due date with quantity still to ship, most overdue first, with totals by customer and by item.',
        'Narrow it to a customer, an item or a warehouse, or look ahead to lines falling due in the next N days.'
      ].join('\n'),
      inputSchema: z.object({
        customer: z.string().min(1).max(60).optional().describe('Customer number (CustNum), e.g. "4", or part of the customer name.'),
        item: z.string().min(1).max(30).optional(),
        warehouse: z.string().min(1).max(4).optional(),
        daysAhead: z.number().int().min(0).max(365).optional().describe('Also include lines due within this many days after asOf. Default 0 (only late lines).'),
        asOf: asOfDate,
        limit: z.number().int().min(1).max(500).optional().describe('Most lines to list. Default 100; totals still cover every line found.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_late_orders', async ({ customer, item, warehouse, daysAhead = 0, asOf = today(), limit = 100 }) => {
      let custNum: string | undefined;
      let custLabel: { customer: string; name?: string } | undefined;
      if (customer) {
        const party = await resolveParty(client, 'customer', customer);
        if ('answer' in party) return party.answer;
        custNum = party.number;
        custLabel = { customer: party.number, name: party.name };
      }
      const cutoff = new Date(Date.parse(asOf) + daysAhead * 86_400_000).toISOString().slice(0, 10);
      // DueDate is always set; PromiseDate, when present, wins below.
      const filter = [
        "Stat = 'O'",
        'QtyShipped < QtyOrdered',
        `(DueDate < ${sqlDate(cutoff)} OR PromiseDate < ${sqlDate(cutoff)})`,
        custNum ? `CoCustNum = ${quote(rightJustify(custNum, 7))}` : '',
        item ? `Item = ${quote(item)}` : '',
        warehouse ? `Whse = ${quote(warehouse)}` : ''
      ]
        .filter(Boolean)
        .join(' AND ');
      const { rows, truncated } = await loadRows(
        client,
        'SLCoitems',
        ['CoNum', 'CoLine', 'CoRelease', 'CoCustNum', 'CoCustPo', 'Item', 'Description', 'QtyOrdered', 'QtyShipped', 'DueDate', 'PromiseDate', 'Price', 'Whse'],
        filter,
        { orderBy: 'DueDate', max: 5000 }
      );
      const lines = rows
        .map((r) => {
          const due = day(r.PromiseDate) ?? day(r.DueDate) ?? asOf;
          const remaining = num(r.QtyOrdered) - num(r.QtyShipped);
          return {
            order: String(r.CoNum).trim(),
            line: num(r.CoLine),
            release: num(r.CoRelease),
            customer: String(r.CoCustNum ?? '').trim(),
            customerPo: r.CoCustPo,
            item: r.Item,
            description: r.Description,
            remaining,
            value: Math.round(remaining * num(r.Price) * 100) / 100,
            dueDate: due,
            daysLate: daysBetween(due, asOf),
            warehouse: r.Whse
          };
        })
        .filter((l) => l.dueDate < cutoff)
        .sort((a, b) => b.daysLate - a.daysLate);

      const group = (key: 'customer' | 'item') => {
        const totals = new Map<string, { lines: number; quantity: number; value: number; oldestDue: string }>();
        for (const l of lines) {
          const k = String(l[key]);
          const t = totals.get(k) ?? { lines: 0, quantity: 0, value: 0, oldestDue: l.dueDate };
          t.lines += 1;
          t.quantity += l.remaining;
          t.value = Math.round((t.value + l.value) * 100) / 100;
          if (l.dueDate < t.oldestDue) t.oldestDue = l.dueDate;
          totals.set(k, t);
        }
        return [...totals.entries()].map(([k, t]) => ({ key: k, ...t })).sort((a, b) => b.value - a.value);
      };
      const byCustomer = group('customer');
      const names = await customerNames(client, byCustomer.slice(0, 100).map((c) => c.key));
      const late = lines.filter((l) => l.daysLate > 0);
      return ok(withoutHiddenPrices(client.config.policy, {
        asOf,
        dueBy: cutoff,
        // Which customer a name was matched to, so the answer can say so.
        ...(custLabel ? { forCustomer: custLabel } : {}),
        summary: {
          lines: lines.length,
          lateLines: late.length,
          lateValue: Math.round(late.reduce((s, l) => s + l.value, 0) * 100) / 100,
          customers: byCustomer.length,
          mostDaysLate: lines[0]?.daysLate ?? 0
        },
        byCustomer: byCustomer.slice(0, 25).map(({ key, ...t }) => ({ customer: key, name: names.get(key), ...t })),
        byItem: group('item').slice(0, 25).map(({ key, ...t }) => ({ item: key, ...t })),
        lines: lines.slice(0, limit).map((l) => ({ ...l, customerName: names.get(l.customer) })),
        truncated: truncated || lines.length > limit
      }));
    })
  );
}
