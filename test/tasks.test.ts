import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { SytelineClient } from '../src/syteline/client.js';
import { describeTask, timestamp } from '../src/tools/tasks.js';

const BASE = 'https://erp.example.com/IDORequestService/ido';
const ENV = { SYTELINE_BASE_URL: BASE, SYTELINE_CONFIG: 'SL_TEST', SYTELINE_USERNAME: 'test-user', SYTELINE_PASSWORD: 'not-a-real-password' };

type Row = Record<string, string | null>;
const DEFINITIONS: Row[] = [
  { TaskName: 'AccountsReceivableAgingReport', TaskDescription: 'AR Aging', TaskTypeCode: 'RPT', ReportType: 'FORM', TaskExecutable: 'AccountsReceivableAgingReportViewer' },
  { TaskName: 'ue_LabDevExportJob', TaskDescription: 'Saved export jobs', TaskTypeCode: 'IDOMTH', ReportType: null, TaskExecutable: 'ue_LabDevBundles.RunSavedExport' },
  { TaskName: 'PurgePayroll', TaskDescription: 'Purge', TaskTypeCode: 'IDOMTH', ReportType: null, TaskExecutable: 'SLPrtrxs.PurgeSp' }
];
const ACTIVE: Row[] = [{ TaskNumber: '401', TaskName: 'AccountsReceivableAgingReport', TaskTypeCode: 'RPT', TaskStatusCode: 'RUNNING', RequestingUser: 'sa', SubmissionDate: '20261205 08:00:00.000', StartDate: '20261205 08:00:02.000' }];
const HISTORY: Row[] = [
  // SyteLine writes the history row at submit time, with no completion until the task finishes.
  { TaskNumber: '401', TaskName: 'AccountsReceivableAgingReport', TaskTypeCode: 'RPT', RequestingUser: 'sa', SubmissionDate: '20261205 08:00:00.000', StartDate: null, CompletionDate: null, CompletionStatus: null },
  { TaskNumber: '400', TaskName: 'ue_LabDevExportJob', TaskTypeCode: 'IDOMTH', RequestingUser: 'sa', SubmissionDate: '20261205 07:59:00.000', StartDate: '20261205 07:59:01.000', CompletionDate: '20261205 07:59:11.000', CompletionStatus: '0', TaskParms1: 'abc,export' },
  { TaskNumber: '399', TaskName: 'AccountsReceivableAgingReport', TaskTypeCode: 'RPT', RequestingUser: 'sa', SubmissionDate: '20261205 07:00:00.000', StartDate: '20261205 07:00:01.000', CompletionDate: '20261205 07:00:03.000', CompletionStatus: '16', TaskErrorMsg: 'Invalid date' }
];

function fake() {
  const seen: Array<{ path: string; filter: string; method?: string; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token/SL_TEST')) return Response.json({ Token: 'tok' });
    const path = url.pathname.replace('/IDORequestService/ido/', '');
    const filter = url.searchParams.get('filter') ?? '';
    seen.push({ path, filter, method: url.searchParams.get('method') ?? undefined, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === 'invoke/SLJobQueues') {
      return Response.json({ ReturnValue: '0', Parameters: ['AccountsReceivableAgingReport', 'x', '', 'Task submitted', '402'] });
    }
    const pick = (rows: Row[]) => {
      const name = /TaskName = '([^']+)'/.exec(filter)?.[1];
      const number = /TaskNumber = (\d+)/.exec(filter)?.[1];
      return rows.filter((r) => (!name || r.TaskName === name) && (!number || r.TaskNumber === number) && (!/CompletionStatus <> 0/.test(filter) || (r.CompletionStatus !== null && r.CompletionStatus !== '0')));
    };
    if (path === 'load/BGTaskDefinitions') return Response.json({ Items: /LIKE/.test(filter) ? DEFINITIONS.slice(0, 1) : pick(DEFINITIONS) });
    if (path === 'load/ActiveBGTasks') return Response.json({ Items: pick(ACTIVE) });
    if (path === 'load/BGTaskHistories') return Response.json({ Items: pick(HISTORY) });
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
const text = (r: { content?: unknown }) => ((r.content as Array<{ text?: string }>) ?? []).map((c) => c.text ?? '').join(' ');

describe('background task helpers', () => {
  it('reads Mongoose timestamps', () => {
    assert.equal(timestamp('20261113 07:54:59.120'), '2026-11-13T07:54:59');
    assert.equal(timestamp(null), undefined);
  });
  it('treats a history row with no completion as not finished', () => {
    assert.equal(describeTask({ TaskNumber: '5', TaskName: 'x', CompletionStatus: null, CompletionDate: null }, false).status, 'queued');
  });
  it('reports failures with their message and run time', () => {
    const t = describeTask(HISTORY[2]!, true);
    assert.equal(t.status, 'failed');
    assert.equal(t.error, 'Invalid date');
    assert.equal(t.runSeconds, 2);
    assert.equal(describeTask(ACTIVE[0]!, false).status, 'running');
  });
});

describe('syteline_background_task_status', () => {
  it('lists running and finished tasks, newest first', async () => {
    const { fetchImpl } = fake();
    const client = await connect(fetchImpl);
    const r = await client.callTool({ name: 'syteline_background_task_status', arguments: {} });
    const out = r.structuredContent as { tasks: Array<{ taskNumber: number; status: string }>; summary: string };
    assert.deepEqual(out.tasks.map((t) => [t.taskNumber, t.status]), [[401, 'running'], [400, 'succeeded'], [399, 'failed']]);
    assert.match(out.summary, /1 queued or running, 2 finished/);
  });
  it('reports a queued task once and keeps to the limit', async () => {
    const { fetchImpl } = fake();
    const client = await connect(fetchImpl);
    const r = await client.callTool({ name: 'syteline_background_task_status', arguments: { limit: 2 } });
    const out = r.structuredContent as { tasks: Array<{ taskNumber: number; status: string }> };
    assert.deepEqual(out.tasks.map((t) => [t.taskNumber, t.status]), [[401, 'running'], [400, 'succeeded']]);
  });
  it('finds one task by number and lists only failures when asked', async () => {
    const { fetchImpl } = fake();
    const client = await connect(fetchImpl);
    const one = await client.callTool({ name: 'syteline_background_task_status', arguments: { taskNumber: 400 } });
    assert.match((one.structuredContent as { summary: string }).summary, /Task 400 \(ue_LabDevExportJob\) succeeded/);
    const failed = await client.callTool({ name: 'syteline_background_task_status', arguments: { failedOnly: true } });
    assert.deepEqual((failed.structuredContent as { tasks: Array<{ taskNumber: number }> }).tasks.map((t) => t.taskNumber), [399]);
    const missing = await client.callTool({ name: 'syteline_background_task_status', arguments: { taskNumber: 9 } });
    assert.equal(missing.isError, true);
  });
  it('is available in read-only mode', async () => {
    const { fetchImpl } = fake();
    const client = await connect(fetchImpl);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('syteline_background_task_status'));
    assert.equal(names.includes('syteline_submit_background_task'), false);
  });
});

describe('syteline_submit_background_task', () => {
  it('submits through SLJobQueues.BGTaskSubmitSp and returns the task number', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl, { SYTELINE_PROFILE: 'full' });
    const r = await client.callTool({ name: 'syteline_submit_background_task', arguments: { taskName: 'AccountsReceivableAgingReport', parameters: 'x' } });
    assert.equal(r.isError, undefined, text(r));
    assert.equal((r.structuredContent as { taskNumber: number }).taskNumber, 402);
    const call = seen.find((s) => s.path === 'invoke/SLJobQueues')!;
    assert.equal(call.method, 'BGTaskSubmitSp');
    assert.deepEqual(call.body, ['AccountsReceivableAgingReport', 'x', '', '', '']);
  });
  it('suggests names for an unknown task and sends nothing', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl, { SYTELINE_PROFILE: 'full' });
    const r = await client.callTool({ name: 'syteline_submit_background_task', arguments: { taskName: 'ARAging' } });
    assert.equal(r.isError, true);
    assert.match(text(r), /Similar names: AccountsReceivableAgingReport/);
    assert.equal(seen.some((s) => s.path.startsWith('invoke/')), false);
  });
  it('holds tasks to SYTELINE_ALLOW_TASKS', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl, { SYTELINE_PROFILE: 'full', SYTELINE_ALLOW_TASKS: 'Accounts*' });
    const r = await client.callTool({ name: 'syteline_submit_background_task', arguments: { taskName: 'ue_LabDevExportJob' } });
    assert.equal(r.isError, true);
    assert.match(text(r), /SYTELINE_ALLOW_TASKS/);
    assert.equal(seen.length, 0);
  });
  it('holds an IDO-method task to the method allow list and the IDO deny list', async () => {
    const { fetchImpl, seen } = fake();
    const client = await connect(fetchImpl, { SYTELINE_PROFILE: 'full', SYTELINE_ALLOW_METHODS: 'SLItems.*' });
    const r = await client.callTool({ name: 'syteline_submit_background_task', arguments: { taskName: 'ue_LabDevExportJob' } });
    assert.equal(r.isError, true);
    assert.match(text(r), /runs ue_LabDevBundles\.RunSavedExport.*SYTELINE_ALLOW_METHODS/);
    const payroll = await client.callTool({ name: 'syteline_submit_background_task', arguments: { taskName: 'PurgePayroll' } });
    assert.match(text(payroll), /personal, payroll or bank data/);
    assert.equal(seen.some((s) => s.path.startsWith('invoke/')), false);
  });
  it('is left out of read-only and role profiles that allow no tasks', async () => {
    for (const profile of ['read-only', 'customer-service', 'planner']) {
      const client = await connect(fake().fetchImpl, { SYTELINE_PROFILE: profile });
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.equal(names.includes('syteline_submit_background_task'), false, profile);
    }
    const client = await connect(fake().fetchImpl, { SYTELINE_PROFILE: 'planner', SYTELINE_ALLOW_TASKS: 'MrpPlanning*' });
    assert.ok((await client.listTools()).tools.some((t) => t.name === 'syteline_submit_background_task'));
  });
});
