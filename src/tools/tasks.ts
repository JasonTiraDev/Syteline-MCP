import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from '../syteline/client.js';
import { isHidden, policyRefusal } from '../policy.js';
import { confirmWrite, fail, guarded, ok } from './common.js';
import { READ_ONLY, isoDate, likeText, loadRows, num, quote, type Row } from './business.js';
import { currentSite, loadThroughMethod } from './insights.js';

/**
 * Background tasks: the reports and utilities SyteLine runs on its task server (TaskMan).
 *
 * Names come from the 2026.10 Solution SDK and the IDO metadata of a live CSI 10 (JTDEMO_DALS):
 * - SLJobQueues.BGTaskSubmitSp (stored procedure BGTaskSubmitSp) queues a task. Its 20 parameters
 *   start TaskName, TaskParms1, TaskParms2, Infobar (in/out), TaskID (in/out); the rest (status,
 *   requesting user, preview, schedule) have defaults the procedure fills in when they are left out.
 * - BGTaskDefinitions (key TaskName) says what a task is: TaskTypeCode RPT (a report; ReportType
 *   FORM or DATAVIEW) or IDOMTH (TaskExecutable is the "Ido.Method" it runs).
 * - ActiveBGTasks holds queued and running tasks (TaskStatusCode READY, WAITING, RUNNING...).
 * - BGTaskHistories holds finished ones: CompletionStatus 0 is success, TaskErrorMsg the error.
 */

const SUBMIT_IDO = 'SLJobQueues';
const SUBMIT_METHOD = 'BGTaskSubmitSp';

const DEFINITION_PROPS = ['TaskName', 'TaskDescription', 'TaskTypeCode', 'ReportType', 'TaskExecutable'];
const ACTIVE_PROPS = ['TaskNumber', 'TaskName', 'TaskDescription', 'TaskTypeCode', 'TaskStatusCode', 'RequestingUser', 'SubmissionDate', 'StartDate', 'TaskParms1', 'TaskParms2'];
const HISTORY_PROPS = [
  'TaskNumber',
  'TaskName',
  'TaskDescription',
  'TaskTypeCode',
  'RequestingUser',
  'SubmissionDate',
  'StartDate',
  'CompletionDate',
  'CompletionStatus',
  'TaskErrorMsg',
  'ReportOutputPath',
  'TaskParms1',
  'TaskParms2'
];

const trim = (v: unknown) => String(v ?? '').trim();

/** "20261113 07:54:59.120" -> "2026-11-13T07:54:59" (SyteLine server local time), or undefined. */
export const timestamp = (value: unknown): string | undefined => {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(value ?? ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : undefined;
};

const seconds = (from?: string, to?: string) => (from && to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)) : undefined);

const ACTIVE_STATUS: Record<string, string> = {
  READY: 'queued',
  WAITING: 'waiting (scheduled or held for another task)',
  RUNNING: 'running',
  STOPPING: 'stopping',
  KILLED: 'cancelled'
};

/** One task as the status tool reports it, from either ActiveBGTasks or BGTaskHistories. */
export function describeTask(row: Row, finished: boolean) {
  const submitted = timestamp(row.SubmissionDate);
  const started = timestamp(row.StartDate);
  const completed = timestamp(row.CompletionDate);
  const code = trim(row.TaskStatusCode).toUpperCase();
  const failed = finished && trim(row.CompletionStatus) !== '' && num(row.CompletionStatus) !== 0;
  const status = finished
    ? failed
      ? 'failed'
      : 'succeeded'
    : (ACTIVE_STATUS[code] ?? (code.toLowerCase() || (started ? 'running' : 'queued')));
  const task: Record<string, unknown> = {
    taskNumber: num(row.TaskNumber),
    taskName: trim(row.TaskName),
    description: trim(row.TaskDescription) || undefined,
    type: trim(row.TaskTypeCode) === 'RPT' ? 'report' : trim(row.TaskTypeCode) === 'IDOMTH' ? 'IDO method' : trim(row.TaskTypeCode) || undefined,
    status,
    statusCode: finished ? undefined : code || undefined,
    requestedBy: trim(row.RequestingUser) || undefined,
    submitted,
    started,
    completed,
    runSeconds: seconds(started, completed),
    error: failed ? trim(row.TaskErrorMsg) || `Completion status ${trim(row.CompletionStatus)}, with no message.` : undefined,
    reportOutput: trim(row.ReportOutputPath) || undefined,
    parameters: trim(row.TaskParms1) || undefined,
    parameters2: trim(row.TaskParms2) || undefined
  };
  return Object.fromEntries(Object.entries(task).filter(([, v]) => v !== undefined));
}

export function registerTaskTools(server: McpServer, client: SytelineClient, options: { includeSubmit: boolean }): void {
  const policy = () => client.config.policy;
  const visible = (ido: string, props: string[]) => props.filter((p) => !isHidden(policy(), ido, p));

  server.registerTool(
    'syteline_background_task_status',
    {
      title: 'Background task status',
      description: [
        'Check SyteLine background tasks (reports and utilities run by the task server): whether a task is queued, running, succeeded or failed, how long it took, its error message and report output.',
        'Give taskNumber (from syteline_submit_background_task) for one task, or leave it out to list recent tasks, optionally narrowed by taskName or requestedBy.',
        'Times are the SyteLine server\'s local time. To find a task name, load BGTaskDefinitions with syteline_load_collection.'
      ].join('\n'),
      inputSchema: z.object({
        taskNumber: z.number().int().positive().optional().describe('Task number returned when the task was submitted.'),
        taskName: z.string().min(1).optional().describe('Only tasks with this name (BGTaskDefinitions.TaskName). "*" wildcards allowed.'),
        requestedBy: z.string().min(1).optional().describe('Only tasks submitted by this SyteLine user.'),
        failedOnly: z.boolean().optional().describe('Only finished tasks that failed.'),
        limit: z.number().int().min(1).max(100).optional().describe('Most finished tasks to list, newest first. Default 20.'),
        health: z
          .boolean()
          .optional()
          .describe('Instead of single runs, per task name: how often it ran and failed, run times, and how long it waited in the queue (SyteLine\'s Background Task Analysis). Uses from and to.'),
        from: isoDate.optional().describe('With health: first day (YYYY-MM-DD). Default 30 days ago.'),
        to: isoDate.optional().describe('With health: last day (YYYY-MM-DD). Default today.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'syteline_background_task_status', async ({ taskNumber, taskName, requestedBy, failedOnly = false, limit = 20, health = false, from, to }) => {
      if (health) {
        const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA');
        const start = from ?? day(-30);
        const end = to ?? day(0);
        // The procedure's end date is exclusive of that day's runs unless pushed one day on.
        const endExclusive = new Date(Date.parse(end) + 86_400_000).toISOString().slice(0, 10);
        const { rows } = await loadThroughMethod(
          client,
          'SLBGTaskHistories',
          'Home_BGTaskAnalysisSp',
          ['', start.replace(/-/g, ''), endExclusive.replace(/-/g, ''), '', await currentSite(client)],
          ['TaskName', 'DerRunCount', 'DerFailedCount', 'DerAvgSeconds', 'DerMinSeconds', 'DerMaxSeconds', 'DerTotalSeconds', 'UbDelayAvgSeconds', 'UbDelayMaxSeconds']
        );
        const namePattern = taskName ? new RegExp(`^${taskName.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i') : undefined;
        const tasks = rows
          .filter((r) => trim(r.TaskName) && (!namePattern || namePattern.test(trim(r.TaskName))))
          .map((r) => ({
            taskName: trim(r.TaskName),
            runs: num(r.DerRunCount),
            failed: num(r.DerFailedCount),
            avgSeconds: num(r.DerAvgSeconds),
            maxSeconds: num(r.DerMaxSeconds),
            avgQueueSeconds: num(r.UbDelayAvgSeconds),
            maxQueueSeconds: num(r.UbDelayMaxSeconds)
          }))
          .filter((t) => !failedOnly || t.failed > 0)
          .sort((a, b) => b.failed - a.failed || b.runs - a.runs)
          .slice(0, limit);
        const failures = tasks.reduce((n, t) => n + t.failed, 0);
        const runs = tasks.reduce((n, t) => n + t.runs, 0);
        return ok({
          from: start,
          to: end,
          tasks,
          summary: `${tasks.length} task name${tasks.length === 1 ? '' : 's'} ran ${runs} time${runs === 1 ? '' : 's'} from ${start} to ${end}; ${failures} failed.`
        });
      }
      const filters: string[] = [];
      if (taskNumber !== undefined) filters.push(`TaskNumber = ${taskNumber}`);
      if (taskName) filters.push(taskName.includes('*') ? `TaskName LIKE ${quote(likeText(taskName.trim()).replace(/\*/g, '%'))}` : `TaskName = ${quote(taskName.trim())}`);
      if (requestedBy) filters.push(`RequestingUser = ${quote(requestedBy.trim())}`);
      const where = filters.join(' AND ');
      const active = failedOnly
        ? []
        : (await loadRows(client, 'ActiveBGTasks', visible('ActiveBGTasks', ACTIVE_PROPS), where, { orderBy: 'TaskNumber DESC', max: 50 })).rows;
      const historyWhere = [where, failedOnly ? 'CompletionStatus <> 0' : ''].filter(Boolean).join(' AND ');
      const finished = (await loadRows(client, 'BGTaskHistories', visible('BGTaskHistories', HISTORY_PROPS), historyWhere, { orderBy: 'TaskNumber DESC', max: taskNumber ? 1 : limit + active.length })).rows;
      // SyteLine writes a task's history row when it is submitted, with no completion date until it
      // finishes. A queued or running task is reported once, from ActiveBGTasks.
      const activeNumbers = new Set(active.map((r) => num(r.TaskNumber)));
      const history = finished.filter((r) => !activeNumbers.has(num(r.TaskNumber)));
      const tasks = [
        ...active.map((r) => describeTask(r, false)),
        ...history.map((r) => describeTask(r, trim(r.CompletionDate) !== ''))
      ]
        .sort((a, b) => Number(b.taskNumber) - Number(a.taskNumber))
        .slice(0, taskNumber !== undefined ? 1 : limit);
      const running = tasks.filter((t) => !['succeeded', 'failed'].includes(String(t.status))).length;
      if (taskNumber !== undefined && tasks.length === 0) {
        return fail(`No background task ${taskNumber} was found, queued, running or finished. Check the number; finished tasks can also be purged from the history.`);
      }
      return ok({
        tasks,
        summary:
          taskNumber !== undefined
            ? `Task ${taskNumber} (${tasks[0]!.taskName}) ${tasks[0]!.status}.`
            : `${running} queued or running, ${tasks.length - running} finished shown${tasks.length === limit ? ` (newest ${limit})` : ''}.${
                tasks.some((t) => t.status === 'queued') ? ' A task that stays queued for minutes usually means the task server (TaskMan) is not picking up work.' : ''
              }`
      });
    })
  );

  if (!options.includeSubmit) return;
  const tasks = policy().allowTasks;
  if (tasks.patterns.length === 0 && !tasks.test('Any.Name')) return;

  server.registerTool(
    'syteline_submit_background_task',
    {
      title: 'Submit a background task',
      description: [
        'Queue a SyteLine background task: a report or a utility the task server runs, the same as the Background Task form or a report form\'s Print button (SLJobQueues.BGTaskSubmitSp).',
        'taskName is the BGTaskDefinitions.TaskName, e.g. "AccountsReceivableAgingReport". parameters is the task\'s TaskParms string: values separated by commas, in the order the task expects. For a report that is the report\'s criteria; the easiest way to get it right is to copy TaskParms1 from an earlier run of the same task (syteline_background_task_status with taskName).',
        'Returns the task number at once; the task runs later. Check it with syteline_background_task_status.',
        'Utilities can post, purge or change many rows. Say what the task does and confirm with the user before submitting it.'
      ].join('\n'),
      inputSchema: z.object({
        taskName: z.string().min(1).max(50).describe('BGTaskDefinitions.TaskName, case-sensitive.'),
        parameters: z.string().max(4000).optional().describe('TaskParms1: the task\'s parameters, comma-separated. Leave out for none.'),
        parameters2: z.string().max(4000).optional().describe('TaskParms2: rarely used overflow of parameters.')
      }),
      outputSchema: z.object({
        taskNumber: z.number().optional(),
        taskName: z.string(),
        description: z.string().optional(),
        type: z.string().optional(),
        message: z.string().optional()
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    guarded(client, 'syteline_submit_background_task', async ({ taskName, parameters = '', parameters2 = '' }, ctx) => {
      const name = taskName.trim();
      const { rows } = await loadRows(client, 'BGTaskDefinitions', DEFINITION_PROPS, `TaskName = ${quote(name)}`, { max: 1 });
      const definition = rows[0];
      if (!definition) {
        const { rows: near } = await loadRows(client, 'BGTaskDefinitions', ['TaskName', 'TaskDescription'], `TaskName LIKE ${quote(`%${likeText(name)}%`)}`, { orderBy: 'TaskName', max: 10 });
        const allowed = near.filter((r) => policy().allowTasks.test(trim(r.TaskName)));
        return fail(
          allowed.length
            ? `There is no background task named ${name}. Similar names: ${allowed.map((r) => trim(r.TaskName)).join(', ')}.`
            : `There is no background task named ${name}. Load BGTaskDefinitions with syteline_load_collection to find the right name.`
        );
      }
      const type = trim(definition.TaskTypeCode);
      const executable = trim(definition.TaskExecutable);
      // An IDO-method task runs that method on the task server, so hold it to the same IDO and
      // method lists as syteline_invoke_method; otherwise a task would be a way around them.
      if (type === 'IDOMTH') {
        const [ido = '', method = ''] = executable.split('.');
        const refusal = policyRefusal(policy(), 'syteline_invoke_method', { ido, method });
        if (refusal) return fail(`The task ${name} runs ${executable}. ${refusal}`);
      }
      const description = trim(definition.TaskDescription) || undefined;
      const what = type === 'RPT' ? 'report' : type === 'IDOMTH' ? `utility (runs ${executable})` : `task (${type})`;
      const pending = confirmWrite(
        server,
        client.config.confirmWrites,
        ctx,
        `Allow SyteLine to run the background ${what} ${name}${description ? ` (${description})` : ''}${parameters ? ` with parameters ${JSON.stringify(parameters)}` : ''}?`
      );
      if (pending) return pending;
      // TaskName, TaskParms1, TaskParms2, Infobar (out), TaskID (out). The other 15 parameters are left to
      // the procedure's defaults: status READY, the signed-in user as requester, no preview, no schedule.
      const result = await client.json<{ ReturnValue?: string; Parameters?: unknown[] }>(`invoke/${SUBMIT_IDO}`, {
        method: 'POST',
        query: { method: SUBMIT_METHOD },
        json: [name, parameters, parameters2, '', '']
      });
      const out = result.Parameters ?? [];
      const message = trim(out[3]) || undefined;
      const returnValue = trim(result.ReturnValue);
      const taskNumber = num(out[4]);
      if ((returnValue && returnValue !== '0') || !taskNumber) {
        return fail(`SyteLine did not queue ${name}${returnValue && returnValue !== '0' ? ` (return value ${returnValue})` : ''}. ${message ?? 'It gave no message.'}`);
      }
      return ok({
        taskNumber,
        taskName: name,
        description,
        type: type === 'RPT' ? `report (${trim(definition.ReportType) || 'FORM'})` : type === 'IDOMTH' ? `IDO method ${executable}` : type,
        message: message ?? `Queued as task ${taskNumber}. Check it with syteline_background_task_status.`
      });
    })
  );
}
