import type { McpServer } from '@modelcontextprotocol/server';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod';
import type { SytelineClient } from '../../syteline/client.js';
import { confirmWrite, fail, guarded, ok } from '../../tools/common.js';
import { describeTask } from '../../tools/tasks.js';
import { invoke, quote, rows, trim } from '../live.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

const ACTIVE_PROPS = ['TaskNumber', 'TaskName', 'TaskDescription', 'TaskTypeCode', 'TaskStatusCode', 'RequestingUser', 'SubmissionDate', 'StartDate', 'TaskParms1', 'TaskParms2'];
const HISTORY_PROPS = ['TaskNumber', 'TaskName', 'TaskDescription', 'TaskTypeCode', 'RequestingUser', 'SubmissionDate', 'StartDate', 'CompletionDate', 'CompletionStatus', 'TaskErrorMsg', 'ReportOutputPath', 'TaskParms1', 'TaskParms2', 'TaskParm', 'Initiator', 'TaskServerName'];

/** A task by number: finished (BGTaskHistories) or still queued or running (ActiveBGTasks). */
async function taskByNumber(client: SytelineClient, taskNumber: number) {
  // A history row is written when the task is submitted; it is finished only once CompletionDate is set.
  const history = await rows(client, 'BGTaskHistories', HISTORY_PROPS, `TaskNumber = ${taskNumber}`, { max: 1 });
  const done = history.filter((r) => trim(r.CompletionDate) !== '');
  if (done[0]) return { ...describeTask(done[0], true), taskParm: trim(done[0].TaskParm) || undefined, server: trim(done[0].TaskServerName) || undefined, finished: true };
  const active = await rows(client, 'ActiveBGTasks', ACTIVE_PROPS, `TaskNumber = ${taskNumber}`, { max: 1 });
  if (active[0]) return { ...describeTask(active[0], false), finished: false };
  if (history[0]) return { ...describeTask(history[0], false), taskParm: trim(history[0].TaskParm) || undefined, finished: false };
  return undefined;
}

export function registerDevTaskTools(server: McpServer, client: SytelineClient, options: { writes: boolean }): void {
  server.registerTool(
    'sldev_task_history',
    {
      title: 'Background task runs and their errors',
      description: [
        'For the report and task loop: one task by number (queued, running or finished, with its error text, TaskParm and output path), or the recent runs of a task name with their status.',
        'A finished report\'s ReportOutputPath is where TaskMan wrote the file on the server; reading the file itself over REST is not proven.'
      ].join('\n'),
      inputSchema: z.object({
        taskNumber: z.number().int().positive().optional(),
        taskName: z.string().min(1).max(50).optional().describe('BGTaskDefinitions.TaskName, for its recent runs.'),
        limit: z.number().int().min(1).max(100).optional().describe('Most runs when listing by name. Default 10.')
      }),
      annotations: READ_ONLY
    },
    guarded(client, 'sldev_task_history', async ({ taskNumber, taskName, limit = 10 }) => {
      if (taskNumber) {
        const task = await taskByNumber(client, taskNumber);
        return task ? ok({ task }) : fail(`There is no background task ${taskNumber} in the queue or the history.`);
      }
      if (!taskName) return fail('Give taskNumber or taskName.');
      const active = await rows(client, 'ActiveBGTasks', ACTIVE_PROPS, `TaskName = ${quote(taskName)}`, { orderBy: 'TaskNumber DESC', max: limit });
      const done = await rows(client, 'BGTaskHistories', HISTORY_PROPS, `TaskName = ${quote(taskName)}`, { orderBy: 'TaskNumber DESC', max: limit });
      return ok({
        taskName,
        queuedOrRunning: active.map((r) => describeTask(r, false)),
        finished: done.map((r) => ({ ...describeTask(r, true), taskParm: trim(r.TaskParm) || undefined }))
      });
    })
  );

  if (!options.writes) return;

  server.registerTool(
    'sldev_run_report',
    {
      title: 'Run a report or task in the sandbox and wait for it',
      description: [
        'Submit a background task (a report, or a utility you are developing) through SLJobQueues.BGTaskSubmitSp and, with waitSeconds, poll until TaskMan finishes it. Returns the task number, status, error text and output path. Only on configurations listed in SYTELINE_DEV_SANDBOX.',
        'parameters is TaskParms1, the comma-separated values the task expects. For a report built with criteria variables, copy TaskParm from an earlier run (sldev_task_history) to see the shape, e.g. SETVARVALUES(ItemStarting=~LIT~(A),ItemEnding=~LIT~(B)).',
        'If TaskMan is stopped on the server the task stays queued; the result says so rather than waiting forever.'
      ].join('\n'),
      inputSchema: z.object({
        taskName: z.string().min(1).max(50).describe('BGTaskDefinitions.TaskName, case-sensitive.'),
        parameters: z.string().max(4000).optional().describe('TaskParms1.'),
        parameters2: z.string().max(4000).optional().describe('TaskParms2, rarely used.'),
        waitSeconds: z.number().int().min(0).max(300).optional().describe('Wait up to this long for the task to finish. Default 60; 0 returns at once.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    guarded(client, 'sldev_run_report', async ({ taskName, parameters = '', parameters2 = '', waitSeconds = 60 }, ctx) => {
      const name = taskName.trim();
      const definition = (await rows(client, 'BGTaskDefinitions', ['TaskName', 'TaskDescription', 'TaskTypeCode', 'ReportType', 'TaskExecutable'], `TaskName = ${quote(name)}`, { max: 1 }))[0];
      if (!definition) return fail(`There is no background task named ${name}. sldev_find_idos won't list tasks; load BGTaskDefinitions to find the name.`);
      const pending = confirmWrite(server, client.config.confirmWrites, ctx, `Run the background task ${name} (${trim(definition.TaskTypeCode)} ${trim(definition.TaskExecutable)}) on ${client.config.configName}?`);
      if (pending) return pending;
      // TaskName, TaskParms1, TaskParms2, Infobar (out), TaskID (out); the procedure defaults the rest.
      const submitted = await invoke(client, 'SLJobQueues', 'BGTaskSubmitSp', [name, parameters, parameters2, '', '']);
      const taskNumber = Number(submitted.parameters[4]);
      if (!taskNumber) return fail(`SyteLine did not queue ${name}. ${submitted.parameters[3] || 'It gave no message.'}`);
      const deadline = Date.now() + waitSeconds * 1000;
      let task = await taskByNumber(client, taskNumber);
      while (waitSeconds > 0 && !task?.finished && Date.now() < deadline) {
        await delay(3000);
        task = await taskByNumber(client, taskNumber);
      }
      const note = task?.finished
        ? undefined
        : waitSeconds > 0
          ? `Not finished after ${waitSeconds} seconds (status ${String((task as Record<string, unknown> | undefined)?.status ?? 'unknown')}). If it stays "queued", TaskMan may be stopped on the server. Check again with sldev_task_history.`
          : 'Queued. Check it with sldev_task_history.';
      return ok({ taskNumber, taskName: name, task, note });
    })
  );
}
