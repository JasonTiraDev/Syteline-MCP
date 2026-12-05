import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { anyDate } from '../src/tools/insights.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

function fake() {
  const seen: Array<{ path: string; query: URLSearchParams; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token/SL_TEST')) return Response.json({ Token: 'tok' });
    const path = url.pathname.replace('/IDORequestService/ido/', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ path, query: url.searchParams, body });
    const filter = url.searchParams.get('filter') ?? '';
    const clm = url.searchParams.get('clm');
    switch (path) {
      case 'load/SLParms':
        return Response.json({ Items: [{ Site: 'DALS' }] });
      case 'load/SLCustomers':
        return Response.json({ Items: /' {6}4'/.test(filter) || /Gil/.test(filter) ? [{ CustNum: '      4', Name: 'Gilmore Two Wheelers' }] : [] });
      case 'load/SLItems':
        return Response.json({ Items: /FA-20000/.test(filter) ? [{ Item: 'FA-20000', Description: 'Bike', UM: 'EA' }] : [] });
      case 'invoke/SLItems':
        return Response.json({ ReturnValue: '0', Parameters: [...(body as string[]).slice(0, 6), '413.6', 'USD', ''] });
      case 'invoke/SLCustomers':
        return Response.json({ ReturnValue: '0', Parameters: [...(body as string[]).slice(0, 3), '1', '150000', '-2471854.34', 'USD', '0', '', '0', ''] });
      case 'load/SLArtrans':
        return Response.json({ Items: clm ? [{ UbTransactionsSummaryCaption: 'Unposted Invoices', UbTransactionsSummaryCount: '12' }, { UbTransactionsSummaryCaption: null }] : [] });
      case 'load/SLFinanceHubAP':
        return Response.json({ Items: [{ UBVouchersSummaryCaption: 'Unvouchered Receipts', UBVouchersSummaryCount: '34' }] });
      case 'load/SLPlannedOrderNeedAttentionExceptionViews':
        return Response.json({
          Items: [
            { UbItem: 'BX-81000', UbExceptionMessage: 'Rcpt Projected Late 4 Days', UbReference: 'PO    DP00000328-1', UbDate: '01/05/2024', UbProjectedDate: '01/09/2024', UbPlannerCode: 'JT' },
            { UbItem: 'FA-10000', UbExceptionMessage: 'Rqmt Projected Late 6 Days', UbReference: 'CO    DC00000382-4', UbDate: '02/01/2024', UbPlannerCode: 'AB' },
            { UbItem: 'FA-10000', UbExceptionMessage: 'Receipt Not Needed', UbReference: 'JOB DJ00000095', UbDate: '02/03/2024', UbPlannerCode: 'AB' }
          ]
        });
      case 'load/SLBGTaskHistories':
        return Response.json({
          Items: [
            { TaskName: 'ue_LabDevExportJob', DerRunCount: '329', DerFailedCount: '0', DerAvgSeconds: '1', DerMaxSeconds: '11', UbDelayAvgSeconds: '235', UbDelayMaxSeconds: '18739' },
            { TaskName: 'ue_DWExportJobProof', DerRunCount: '1', DerFailedCount: '1', DerAvgSeconds: '0', DerMaxSeconds: '0' },
            { TaskName: null }
          ]
        });
    }
    return Response.json({ Items: [] });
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
const data = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

describe('insight tools', () => {
  it('reads MM/dd/yyyy and Mongoose dates', () => {
    assert.equal(anyDate('1/5/2024'), '2024-01-05');
    assert.equal(anyDate('20240105 00:00:00.000'), '2024-01-05');
    assert.equal(anyDate(''), undefined);
  });

  it('prices an item for a customer through PriceCalculationSp', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl);
    const r = data(await client.callTool({ name: 'syteline_price_lookup', arguments: { item: 'FA-20000', customer: '4', quantity: 10, date: '2026-12-05' } }));
    assert.equal(r.unitPrice, 413.6);
    assert.equal(r.extendedPrice, 4136);
    assert.equal(r.currency, 'USD');
    const call = seen.find((s) => s.path === 'invoke/SLItems')!;
    assert.equal(call.query.get('method'), 'PriceCalculationSp');
    assert.deepEqual(call.body, ['DALS', 'FA-20000', '      4', '20261205', '10', 'EA', '', '', '']);
  });

  it('says when an item does not exist', async () => {
    const client = await connect(fake().fetchImpl);
    const r = data(await client.callTool({ name: 'syteline_price_lookup', arguments: { item: 'NOPE', customer: '4' } }));
    assert.equal(r.found, false);
  });

  it('runs the order-entry credit check', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl);
    const r = data(await client.callTool({ name: 'syteline_credit_check', arguments: { customer: 'Gilmore', amount: 10000 } }));
    assert.equal(r.wouldExceedLimit, true);
    assert.equal(r.creditLimit, 150000);
    assert.match(r.summary, /WOULD exceed/);
    assert.equal(seen.find((s) => s.path === 'invoke/SLCustomers')!.query.get('method'), 'CustomerCreditCheckSp');
  });

  it('works in read-only and customer-service, which allow no methods', async () => {
    for (const profile of ['read-only', 'customer-service']) {
      const client = await connect(fake().fetchImpl, { SYTELINE_PROFILE: profile });
      const r = await client.callTool({ name: 'syteline_credit_check', arguments: { customer: '4', amount: 1 } });
      assert.equal(r.isError, undefined, profile);
    }
  });

  it('is refused when the IDO is denied', async () => {
    const client = await connect(fake().fetchImpl, { SYTELINE_DENY_IDOS: 'SLCustomers' });
    const r = await client.callTool({ name: 'syteline_credit_check', arguments: { customer: '4', amount: 1 } });
    assert.equal(r.isError, true);
  });

  it('summarises AR and AP counts, dropping empty rows', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl);
    const r = data(await client.callTool({ name: 'syteline_finance_summary', arguments: {} }));
    assert.deepEqual(r.receivable, [{ what: 'Unposted Invoices', count: 12 }]);
    assert.deepEqual(r.payable, [{ what: 'Unvouchered Receipts', count: 34 }]);
    assert.equal(seen.find((s) => s.path === 'load/SLArtrans')!.query.get('clm'), 'CLM_TransactionsSummaryDetails');
  });

  it('lists planning exceptions and narrows them', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl);
    const all = data(await client.callTool({ name: 'syteline_planning_exceptions', arguments: { from: '2018-01-01', to: '2026-12-31' } }));
    assert.equal(all.count, 3);
    assert.deepEqual(all.byMessage, { 'Rcpt Projected Late N Days': 1, 'Rqmt Projected Late N Days': 1, 'Receipt Not Needed': 1 });
    const none = data(await client.callTool({ name: 'syteline_planning_exceptions', arguments: { item: 'ZZ' } }));
    assert.match(none.message, /try an earlier from date/);
    assert.equal(all.exceptions[0].date, '2024-01-05');
    assert.equal(all.exceptions[0].reference, 'PO DP00000328-1');
    assert.equal(seen.find((s) => s.path.endsWith('ExceptionViews'))!.query.get('clmParam'), '20180101,20261231,');
    const late = data(await client.callTool({ name: 'syteline_planning_exceptions', arguments: { item: 'FA-*', contains: 'late' } }));
    assert.equal(late.count, 1);
  });

  it('reports background task health per task name', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl);
    const r = data(await client.callTool({ name: 'syteline_background_task_status', arguments: { health: true, from: '2026-11-01', to: '2026-12-05' } }));
    assert.deepEqual(r.tasks.map((t: { taskName: string }) => t.taskName), ['ue_DWExportJobProof', 'ue_LabDevExportJob']);
    assert.match(r.summary, /ran 330 times .* 1 failed/);
    assert.equal(seen.find((s) => s.path === 'load/SLBGTaskHistories')!.query.get('clmParam'), ',20261101,20261206,,DALS');
  });
});
