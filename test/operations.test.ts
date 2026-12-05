import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { paddedKey, parseJob } from '../src/tools/operations.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

type Row = Record<string, string | null>;
const d = (iso: string) => `${iso.replace(/-/g, '')} 00:00:00.000`;

const DATA: Record<string, Row[]> = {
  SLCustomers: [
    { CustNum: '      4', CustSeq: '0', Name: 'Gilmore Two Wheelers', CreditLimit: '5000', CreditHold: '1', CreditHoldReason: 'PD', CreditHoldDate: d('2024-01-02'), TermsCode: 'N30', CurrCode: 'USD', DerOrderBal: '1500', DerOutstandingAR: '2600' }
  ],
  SLArtrans: [
    // Invoice 100: 1000 + 50 freight, 400 paid -> 650 open, due 2023-11-01 (75 days past due on 2024-01-15).
    { Type: 'I', InvNum: '         100', ApplyToInvNum: '         100', InvDate: d('2023-10-02'), DueDate: d('2023-11-01'), Amount: '1000', Freight: '50', MiscCharges: '0', SalesTax: '0', SalesTax2: '0', CoNum: 'DC00000001' },
    { Type: 'P', InvNum: '         900', ApplyToInvNum: '         100', InvDate: d('2023-11-20'), DueDate: null, Amount: '400', Freight: '0', MiscCharges: '0', SalesTax: '0', SalesTax2: '0', CoNum: null },
    // Invoice 101: 2000, not yet due.
    { Type: 'I', InvNum: '         101', ApplyToInvNum: '         101', InvDate: d('2024-01-05'), DueDate: d('2024-02-04'), Amount: '2000', Freight: '0', MiscCharges: '0', SalesTax: '0', SalesTax2: '0', CoNum: 'DC00000002' },
    // Unapplied payment on account.
    { Type: 'P', InvNum: '         901', ApplyToInvNum: '           0', InvDate: d('2024-01-10'), DueDate: null, Amount: '50', Freight: '0', MiscCharges: '0', SalesTax: '0', SalesTax2: '0', CoNum: null }
  ],
  SLPoitems: [
    { PoNum: 'DP00000010', PoLine: '1', PoRelease: '0', PoVendNum: '      5', PoBuyer: 'JT', Item: 'SEAT', Description: 'Seat', UM: 'EA', QtyOrdered: '100', QtyReceived: '40', DueDate: d('2024-01-05'), PromiseDate: null, Whse: 'MAIN', RefType: 'I', RefNum: null, RefLineSuf: '0', ItemCost: '2.5' },
    { PoNum: 'DP00000011', PoLine: '1', PoRelease: '0', PoVendNum: '      5', PoBuyer: 'JT', Item: 'BOLT', Description: 'Bolt', UM: 'EA', QtyOrdered: '10', QtyReceived: '0', DueDate: d('2024-01-01'), PromiseDate: d('2024-01-12'), Whse: 'MAIN', RefType: 'J', RefNum: '        77', RefLineSuf: '0', ItemCost: '1' }
  ],
  SLCoitems: [{ CoNum: 'DC00000003', Item: 'SEAT', QtyOrdered: '80', QtyShipped: '0', DueDate: d('2024-01-08'), PromiseDate: null, Stat: 'O' }],
  SLItemwhses: [
    { Item: 'SEAT', Whse: 'MAIN', QtyOnHand: '20', QtyAllocCo: '0' },
    { Item: 'TUBE', Whse: 'MAIN', QtyOnHand: '1', QtyAllocjob: '0' }
  ],
  SLVendors: [{ VendNum: '      5', Name: 'Vector Services, Inc.' }],
  SLJobs: [
    { Job: '        77', Suffix: '0', Type: 'J', Item: 'BIKE', ItemDescription: 'Bike', Stat: 'R', QtyReleased: '10', QtyComplete: '4', QtyScrapped: '1', JobDate: d('2023-12-01'), StartDate: d('2023-12-02'), JobschEndDate: d('2024-01-10'), Whse: 'MAIN', OrdType: 'O', OrdNum: 'DC00000003', OrdLine: '1', WipTotal: '900', WipMatlTotal: '500', WipLbrTotal: '400' }
  ],
  SLJobRoutes: [
    { OperNum: '10', Wc: 'CUT', WcDescription: 'Cutting', QtyReceived: '10', QtyComplete: '10', QtyMoved: '10', QtyScrapped: '0', Complete: '1' },
    { OperNum: '20', Wc: 'WELD', WcDescription: 'Welding', QtyReceived: '10', QtyComplete: '4', QtyMoved: '4', QtyScrapped: '1', Complete: '0' }
  ],
  SLJobmatls: [
    { OperNum: '10', Sequence: '1', Item: 'TUBE', Description: 'Tube', MatlQty: '2', Units: 'U', ScrapFact: '0', QtyIssued: '12', UM: 'FT' },
    { OperNum: '20', Sequence: '1', Item: 'SEAT', Description: 'Seat', MatlQty: '1', Units: 'U', ScrapFact: '0', QtyIssued: '10', UM: 'EA' }
  ],
  SLCos: [{ CoNum: 'DC00000003', CustNum: '      4', Cad0Name: 'Gilmore Two Wheelers', CustPo: 'PO-9', OrderDate: d('2024-01-01'), Stat: 'O', ShipCode: 'UPS' }],
  SLCoShips: [
    { CoNum: 'DC00000003', CoLine: '1', CoRelease: '0', ShipDate: d('2024-01-09'), QtyShipped: '5', ShipmentId: '12', PackNum: null, CoiItem: 'BIKE', CoiDescription: 'Bike', CoCustNum: '      4', CoCustPo: 'PO-9', TrackingNumber: null },
    { CoNum: 'DC00000003', CoLine: '2', CoRelease: '0', ShipDate: d('2024-01-03'), QtyShipped: '2', ShipmentId: '0', PackNum: '55', CoiItem: 'SEAT', CoiDescription: 'Seat', CoCustNum: '      4', CoCustPo: 'PO-9', TrackingNumber: null, CarrierName: 'UPS' }
  ],
  SLShipments: [{ ShipmentId: '12', Status: 'S', DerStatusFormatted: 'Shipped', ShipDate: d('2024-01-09'), CarrierName: 'Swift Transportation', TrackingNumber: '1Z999', TrackingURL: 'https://track.example/1Z999', ProNumber: 'PRO1', QtyPackages: '2', Weight: '40', WeightUM: 'LB', ConsigneeName: 'Gilmore', ConsigneeCity: 'Wayne', ConsigneeState: 'MI' }]
};

function fake() {
  const seen: Array<{ ido: string; filter: string; properties: string }> = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token/SL_TEST')) return Response.json({ Token: 'tok' });
    const ido = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const filter = url.searchParams.get('filter') ?? '';
    seen.push({ ido, filter, properties: url.searchParams.get('properties') ?? '' });
    let rows = DATA[ido] ?? [];
    if (ido === 'SLCustomers' && !/' {6}4'/.test(filter)) rows = /Name LIKE '%Gil/.test(filter) ? rows : [];
    if (ido === 'SLJobs' && /Job = '77'|LIKE '% 77'/.test(filter) === false && /Job/.test(filter) && !/Type = 'J'/.test(filter)) rows = [];
    return Response.json({ Items: rows.map((r) => ({ ...r })), MoreRowsExist: false });
  };
  return { fetchImpl, seen };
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

const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return result.structuredContent as any;
};

describe('helpers', () => {
  it('matches a right-justified key whatever its padding', () => {
    assert.equal(paddedKey('Job', ' 77 '), "(Job = '77' OR Job LIKE '% 77')");
  });
  it('splits job-suffix', () => {
    assert.deepEqual(parseJob('77-0001'), { job: '77', suffix: 1 });
    assert.deepEqual(parseJob('J-77', 2), { job: 'J-77', suffix: 2 });
  });
});

describe('customer credit', () => {
  it('ages open invoices, nets payments and unapplied cash, and compares exposure with the limit', async () => {
    const f = fake();
    const out = await call(await connect(f.fetchImpl), 'syteline_customer_credit', { customer: '4', asOf: '2024-01-15' });
    assert.equal(out.credit.creditHold, true);
    assert.equal(out.credit.holdReason, 'PD');
    assert.equal(out.credit.postedBalance, 2600);
    assert.equal(out.credit.exposure, 4100);
    assert.equal(out.credit.availableCredit, 900);
    assert.deepEqual(out.aging, { current: 2000, days1to30: 0, days31to60: 0, days61to90: 650, over90: 0, pastDue: 650, unappliedCredits: 50 });
    assert.deepEqual(out.openInvoices.map((i: any) => [i.invoice, i.balance, i.daysPastDue]), [['100', 650, 75], ['101', 2000, 0]]);
    assert.match(f.seen.find((s) => s.ido === 'SLArtrans')!.filter, /^CustNum = ' {6}4'$/);
  });

  it('finds a customer by name', async () => {
    const out = await call(await connect(fake().fetchImpl), 'syteline_customer_credit', { customer: 'Gilmore', asOf: '2024-01-15' });
    assert.equal(out.customer.customer, '4');
  });
});

describe('late purchase orders', () => {
  it('lists late PO lines, puts the ones holding up customer orders first, and names vendors', async () => {
    const f = fake();
    const out = await call(await connect(f.fetchImpl), 'syteline_late_purchase_orders', { asOf: '2024-01-15' });
    assert.equal(out.summary.lateLines, 2);
    assert.equal(out.summary.lateValue, 160);
    assert.deepEqual(out.lines.map((l: any) => [l.po, l.daysLate]), [['DP00000010', 10], ['DP00000011', 3]]);
    assert.equal(out.expediteFirst[0].po, 'DP00000010');
    assert.deepEqual(out.expediteFirst[0].holdingUp, { onHand: 20, openOrderQty: 80, overdueOrderQty: 80, earliestOrderDue: '2024-01-08', customerOrders: 1, shortForOrders: true });
    assert.equal(out.expediteFirst[1].boughtFor, 'job 77-0');
    assert.equal(out.byVendor[0].name, 'Vector Services, Inc.');
  });

  it('leaves out cost when the profile hides it', async () => {
    const f = fake();
    const out = await call(await connect(f.fetchImpl, { SYTELINE_PROFILE: 'customer-service' }), 'syteline_late_purchase_orders', { asOf: '2024-01-15' });
    assert.equal(out.summary.lateValue, undefined);
    assert.equal(JSON.stringify(out).includes('"value"'), false);
    assert.equal(f.seen.find((s) => s.ido === 'SLPoitems')!.properties.includes('ItemCost'), false);
  });
});

describe('job status', () => {
  it('shows progress, the current operation, shortages and WIP', async () => {
    const f = fake();
    const out = await call(await connect(f.fetchImpl), 'syteline_job_status', { job: '77', asOf: '2024-01-15' });
    assert.equal(out.job.status, 'released');
    assert.equal(out.job.remaining, 5);
    assert.equal(out.job.late, true);
    assert.equal(out.job.daysLate, 5);
    assert.equal(out.job.forCustomerOrder, 'DC00000003 line 1');
    assert.equal(out.job.wip.total, 900);
    assert.equal(out.currentOperation, 20);
    assert.deepEqual(out.shortages.map((m: any) => [m.item, m.required, m.toIssue]), [['TUBE', 20, 8]]);
    assert.match(f.seen.find((s) => s.ido === 'SLJobs')!.filter, /\(Job = '77' OR Job LIKE '% 77'\)/);
    assert.match(f.seen.find((s) => s.ido === 'SLJobRoutes')!.filter, /Job = ' {8}77' AND Suffix = 0/);
  });

  it('lists late jobs, and hides WIP from customer service', async () => {
    const f = fake();
    const out = await call(await connect(f.fetchImpl, { SYTELINE_PROFILE: 'customer-service' }), 'syteline_job_status', { lateOnly: true, asOf: '2024-01-15' });
    assert.equal(out.summary.lateJobs, 1);
    assert.equal(out.summary.wipValue, undefined);
    assert.equal(out.jobs[0].wip, undefined);
    assert.equal(/Wip/.test(f.seen.find((s) => s.ido === 'SLJobs')!.properties), false);
  });
});

describe('shipment tracking', () => {
  it('groups an order\'s shipments and adds carrier and tracking from the shipment record', async () => {
    const out = await call(await connect(fake().fetchImpl), 'syteline_shipment_tracking', { order: 'DC00000003', asOf: '2024-01-15' });
    assert.equal(out.summary.shipments, 2);
    assert.equal(out.summary.withTracking, 1);
    assert.deepEqual(
      { id: out.shipments[0].shipmentId, tracking: out.shipments[0].trackingNumber, carrier: out.shipments[0].carrier, shipTo: out.shipments[0].shipTo },
      { id: 12, tracking: '1Z999', carrier: 'Swift Transportation', shipTo: 'Gilmore, Wayne, MI' }
    );
    assert.equal(out.shipments[1].packSlip, '55');
    assert.equal(out.shipments[1].carrier, 'UPS');
  });
});

describe('order lookup by trailing digits', () => {
  it('prefers the order whose number is exactly those digits', async () => {
    const { byTrailingNumber } = await import('../src/tools/business.js');
    const rows = [{ CoNum: 'DC00000168' }, { CoNum: 'DC00001168' }, { CoNum: 'DC00002168' }];
    assert.deepEqual(byTrailingNumber(rows, '168'), [{ CoNum: 'DC00000168' }]);
    assert.equal(byTrailingNumber(rows, '68').length, 3);
  });
});
