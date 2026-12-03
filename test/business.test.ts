import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

type Row = Record<string, string | null>;
const d = (iso: string) => `${iso.replace(/-/g, '')} 00:00:00.000`;

/** Rows per IDO, filtered only by the few clauses the tools use, so tests stay readable. */
const DATA: Record<string, Row[]> = {
  SLCos: [
    { CoNum: 'DC00003971', CustNum: '      4', CustSeq: '0', Cad0Name: 'Gilmore Two Wheelers', OrderDate: d('2023-12-21'), Stat: 'O', Type: 'R', CustPo: 'PO-1', CreditHold: '0', Whse: 'MAIN' }
  ],
  SLCoitems: [
    { CoNum: 'DC00003971', CoLine: '1', CoRelease: '0', CoCustNum: '      4', Item: 'BIKE', Description: 'Bike', QtyOrdered: '10', QtyShipped: '10', DueDate: d('2024-01-02'), PromiseDate: null, Stat: 'O', Whse: 'MAIN', Price: '100' },
    { CoNum: 'DC00003971', CoLine: '2', CoRelease: '0', CoCustNum: '      4', Item: 'BIKE', Description: 'Bike', QtyOrdered: '20', QtyShipped: '5', DueDate: d('2024-01-05'), PromiseDate: null, Stat: 'O', Whse: 'MAIN', Price: '100' },
    { CoNum: 'DC00003971', CoLine: '3', CoRelease: '0', CoCustNum: '      4', Item: 'BIKE', Description: 'Bike', QtyOrdered: '30', QtyShipped: '0', DueDate: d('2024-02-01'), PromiseDate: null, Stat: 'O', Whse: 'MAIN', Price: '100' }
  ],
  SLItems: [{ Item: 'BIKE', Description: 'Bike', UM: 'EA', Stat: 'A', PMTCode: 'M', LeadTime: '5' }],
  SLItemwhses: [{ Item: 'BIKE', Whse: 'MAIN', WhseName: 'Main', QtyOnHand: '20', QtyAllocCo: '0', QtyAllocjob: '0', QtyOrdered: '0', QtyWip: '0' }],
  SLPoitems: [],
  SLJobs: [{ Job: '         7', Suffix: '0', Item: 'BIKE', QtyReleased: '40', QtyComplete: '0', QtyScrapped: '0', Stat: 'R', Whse: 'MAIN', JobschEndDate: d('2024-01-20') }],
  SLCustomers: [{ CustNum: '      4', Name: 'Gilmore Two Wheelers' }]
};

function fakeSyteline(options: { failOverlap?: boolean; deleteSessionOnce?: boolean } = {}) {
  const seen: Array<{ ido: string; filter: string }> = [];
  let inFlight = 0;
  let tokens = 0;
  let deleted = !options.deleteSessionOnce;
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token/SL_TEST')) return Response.json({ Token: `tok-${++tokens}` });
    const ido = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const filter = url.searchParams.get('filter') ?? '';
    seen.push({ ido, filter });
    inFlight += 1;
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (options.failOverlap && inFlight > 1) {
        return Response.json({ Success: false, Message: '[E=SessionDeleted] Your session has been deleted.' });
      }
      if (!deleted) {
        deleted = true;
        return Response.json({ Success: false, Message: '[E=SessionDeleted] Your session has been deleted.' });
      }
      let rows = DATA[ido] ?? [];
      const co = /CoNum = '([^']+)'/.exec(filter)?.[1];
      if (co) rows = rows.filter((r) => r.CoNum === co);
      if (/CoNum LIKE/.test(filter)) rows = [];
      if (/QtyShipped < QtyOrdered/.test(filter)) rows = rows.filter((r) => Number(r.QtyShipped) < Number(r.QtyOrdered));
      return Response.json({ Items: rows, MoreRowsExist: false });
    } finally {
      inFlight -= 1;
    }
  };
  return { fetchImpl, seen, tokens: () => tokens };
}

async function connect(fetchImpl: typeof fetch, env: Record<string, string> = {}) {
  const config = loadConfig({ ...ENV, ...env });
  const server = createServer(config, { client: new SytelineClient(config, fetchImpl) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(a);
  return client;
}

describe('business tools', () => {
  it('order status pads the order number and judges each line against asOf', async () => {
    const fake = fakeSyteline();
    const client = await connect(fake.fetchImpl);
    const result = await client.callTool({ name: 'syteline_order_status', arguments: { order: 'DC00003971', asOf: '2024-01-10' } });
    const out = result.structuredContent as {
      order: { customer: string; customerName: string };
      summary: { openLines: number; lateLines: number; openValue: number };
      lines: Array<{ status: string; remaining: number; daysLate?: number }>;
    };
    assert.equal(out.order.customer, '4');
    assert.deepEqual(
      out.lines.map((l) => l.status),
      ['shipped', 'late, partly shipped', 'open']
    );
    assert.equal(out.lines[1].daysLate, 5);
    assert.equal(out.summary.openLines, 2);
    assert.equal(out.summary.lateLines, 1);
    assert.equal(out.summary.openValue, 4500);
  });

  it('stock check projects availability by date and finds when a quantity can be promised', async () => {
    const fake = fakeSyteline();
    const client = await connect(fake.fetchImpl);
    const result = await client.callTool({ name: 'syteline_stock_check', arguments: { item: 'BIKE', asOf: '2024-01-10', quantity: 10 } });
    const out = result.structuredContent as {
      totals: { onHand: number; openOrderDemand: number; overdueDemand: number; openSupply: number };
      outlook: { firstShortDate?: string; shortBy: number; coveredAgainOn?: string };
      promise: { availableNow: boolean; earliestDate?: string };
      projection: Array<{ date: string; projectedAvailable: number }>;
    };
    // 20 on hand; 15 overdue lands today (5 left); job brings 40 on the 20th (45); 30 due Feb 1 (15).
    assert.equal(out.totals.openOrderDemand, 45);
    assert.equal(out.totals.overdueDemand, 15);
    assert.deepEqual(
      out.projection.map((p) => [p.date, p.projectedAvailable]),
      [
        ['2024-01-10', 5],
        ['2024-01-20', 45],
        ['2024-02-01', 15]
      ]
    );
    assert.equal(out.outlook.firstShortDate, undefined);
    assert.equal(out.promise.availableNow, false, 'only 5 free today');
    assert.equal(out.promise.earliestDate, '2024-01-20');
  });

  it('late orders lists overdue lines with totals and customer names', async () => {
    const fake = fakeSyteline();
    const client = await connect(fake.fetchImpl);
    const result = await client.callTool({ name: 'syteline_late_orders', arguments: { customer: '4', asOf: '2024-01-10' } });
    const out = result.structuredContent as {
      summary: { lateLines: number };
      byCustomer: Array<{ customer: string; name: string; quantity: number }>;
      lines: Array<{ order: string; line: number; daysLate: number }>;
    };
    assert.equal(out.summary.lateLines, 1);
    assert.deepEqual(out.byCustomer[0], { customer: '4', name: 'Gilmore Two Wheelers', lines: 1, quantity: 15, value: 1500, oldestDue: '2024-01-05' });
    assert.match(fake.seen.find((s) => s.ido === 'SLCoitems')!.filter, /CoCustNum = ' {6}4'/);
  });

  it('business tools respect the access policy for every IDO they read', async () => {
    const fake = fakeSyteline();
    const client = await connect(fake.fetchImpl, { SYTELINE_DENY_IDOS: 'SLCustomers' });
    const result = await client.callTool({ name: 'syteline_late_orders', arguments: { asOf: '2024-01-10' } });
    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ text: string }>)[0].text, /does not allow the IDO SLCustomers/);
  });
});

describe('SyteLine sessions', () => {
  it('never sends overlapping requests on one session', async () => {
    const fake = fakeSyteline({ failOverlap: true });
    const client = await connect(fake.fetchImpl);
    // stock check loads five IDOs at once, and the client calls two tools in parallel.
    const [a, b] = await Promise.all([
      client.callTool({ name: 'syteline_stock_check', arguments: { item: 'BIKE', asOf: '2024-01-10' } }),
      client.callTool({ name: 'syteline_order_status', arguments: { order: 'DC00003971', asOf: '2024-01-10' } })
    ]);
    assert.equal(a.isError, undefined, JSON.stringify(a.content));
    assert.equal(b.isError, undefined, JSON.stringify(b.content));
    assert.equal(fake.tokens(), 1);
  });

  it('signs in again once when SyteLine ends the session', async () => {
    const fake = fakeSyteline({ deleteSessionOnce: true });
    const client = await connect(fake.fetchImpl);
    const result = await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'] } });
    assert.equal(result.isError, undefined);
    assert.equal(fake.tokens(), 2);
  });
});

describe('sign-in errors', () => {
  it('explains the generic refusal Mongoose gives an unlicensed user', async () => {
    const fetchImpl: typeof fetch = async (input) =>
      String(input).includes('/token/')
        ? Response.json({ Success: false, Message: 'Please contact the system administrator for further assistance.' })
        : Response.json({ Items: [] });
    const client = await connect(fetchImpl);
    const result = await client.callTool({ name: 'syteline_load_collection', arguments: { ido: 'SLItems', properties: ['Item'] } });
    assert.match((result.content as Array<{ text: string }>)[0].text, /no license module assigned/);
  });
});
