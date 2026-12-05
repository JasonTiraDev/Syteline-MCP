#!/usr/bin/env node
// Role-play test harness: for each role, a simulated employee (Claude, no tools) talks to the
// assistant (Claude Code headless, with ONLY this MCP server attached, under the role's
// profile), turn by turn, the way a person would in an MCP client. Then an auditor (Claude
// with raw IDO reads) checks the assistant's factual claims against SyteLine.
//
//   node scripts/roleplay/run.mjs                 # all roles
//   node scripts/roleplay/run.mjs finance planner # some roles
//
// Env: CLAUDE_BIN (default claude), OUT_DIR (default ./roleplay-out), MAX_TURNS (default 7),
// ENV_FILE (default <repo>/.env), SL_HOST_ENTRY (default tsrv03:192.168.1.98),
// NM_VOLUME (default syteline_mcp_nm), MODEL (optional), SKIP_AUDIT=1.
// Roles run one after another: SyteLine allows one session per user.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const out = resolve(process.env.OUT_DIR || join(repo, 'roleplay-out'));
const claude = process.env.CLAUDE_BIN || 'claude';
const maxTurns = Number(process.env.MAX_TURNS || 7);
const envFile = resolve(process.env.ENV_FILE || join(repo, '.env'));
const hostEntry = process.env.SL_HOST_ENTRY || 'tsrv03:192.168.1.98';
const nmVolume = process.env.NM_VOLUME || 'syteline_mcp_nm';
const model = process.env.MODEL ? ['--model', process.env.MODEL] : [];
const today = new Date().toISOString().slice(0, 10);
mkdirSync(out, { recursive: true });

const roles = JSON.parse(readFileSync(join(here, 'roles.json'), 'utf8'));
const wanted = process.argv.slice(2);
const selected = wanted.length ? roles.filter((r) => wanted.includes(r.id)) : roles;
const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(join(out, 'progress.log'), line + '\n');
};

function mcpConfig(role, profile, tag) {
  const file = join(out, `${role.id}-${tag}-mcp.json`);
  const args = [
    'run', '-i', '--rm', '--add-host', hostEntry,
    '-v', `${repo}:/app`, '-v', `${nmVolume}:/app/node_modules`, '-v', `${envFile}:/app/.env:ro`,
    '-v', `${out}:/out`,
    '-e', `SYTELINE_PROFILE=${profile}`, '-e', `SYTELINE_AUDIT_LOG=/out/${role.id}-${tag}-audit.jsonl`,
    '-w', '/app', 'node:20-slim', 'node', 'dist/index.js'
  ];
  writeFileSync(file, JSON.stringify({ mcpServers: { syteline: { command: 'docker', args } } }, null, 2));
  return file;
}

function run(args, input, timeoutMs) {
  const started = Date.now();
  const res = spawnSync(claude, args, {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MCP_TIMEOUT: '120000' }
  });
  return { ...res, ms: Date.now() - started };
}

const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [${s.length} chars]` : s);
const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => c.text ?? JSON.stringify(c)).join('\n') : JSON.stringify(content);

function employeeSays(role, turns, final = false) {
  const transcript = turns.map((t, i) => `--- Turn ${i + 1}\nYOU: ${t.user}\nASSISTANT: ${t.reply}`).join('\n\n') || '(nothing yet)';
  const ask = final
    ? `The conversation is over. Write your honest feedback as ${role.person}, in under 250 words: what was useful, what was wrong or confusing, what you'd need before relying on it, and anything you tried that it couldn't do. Plain text.`
    : `Write your NEXT message to the assistant, as you'd type it in the chat box. Work through your agenda in a natural order, follow up when an answer is unclear, wrong-looking or incomplete (you may spend a turn on a follow-up instead of the next agenda item), and confirm a change when the assistant asks you to confirm one you requested. You have ${maxTurns - turns.length} message(s) left; combine items if needed. Output ONLY the message text. If you are done, output exactly DONE.`;
  const prompt = `You are role-playing ${role.person}. ${role.persona}\nToday is ${today}. You are using a new AI assistant (in Claude Desktop) connected to your company's SyteLine ERP.\n\nYour agenda for this session:\n${role.agenda.map((a, i) => `${i + 1}. ${a}`).join('\n')}\n\nConversation so far:\n${transcript}\n\n${ask}`;
  const res = run(['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', ...model], prompt, 300_000);
  try {
    return JSON.parse(res.stdout).result.trim();
  } catch {
    return final ? `(no feedback: ${clip(res.stderr || res.stdout, 300)})` : 'DONE';
  }
}

function assistantTurn(role, cfg, message, sessionId) {
  const system = `You are the AI assistant inside the user's MCP client (like Claude Desktop), connected to their company's SyteLine ERP through the syteline tools. The user is ${role.person}. Today is ${today}. Answer as you would in a real chat: use the tools to get facts, don't guess. For changes, follow the usual practice of saying exactly what will change and getting the user's yes before writing, unless they already confirmed that exact change.`;
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--mcp-config', cfg,
    '--allowedTools', 'mcp__syteline', '--append-system-prompt', system, '--max-turns', '30', ...model
  ];
  if (sessionId) args.push('--resume', sessionId);
  const res = run(args, message, 900_000);
  const tools = [];
  const pending = new Map();
  let reply = '';
  let sid = sessionId;
  let cost = 0;
  for (const line of (res.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.session_id) sid = ev.session_id;
    if (ev.type === 'assistant') {
      for (const c of ev.message?.content ?? []) {
        if (c.type === 'tool_use') {
          const call = { tool: c.name.replace(/^mcp__syteline__/, ''), args: c.input, result: null, isError: false };
          pending.set(c.id, call);
          tools.push(call);
        }
      }
    } else if (ev.type === 'user') {
      for (const c of ev.message?.content ?? []) {
        if (c.type === 'tool_result' && pending.has(c.tool_use_id)) {
          const call = pending.get(c.tool_use_id);
          call.result = clip(textOf(c.content), 6000);
          call.isError = !!c.is_error;
        }
      }
    } else if (ev.type === 'result') {
      reply = ev.result ?? '';
      cost = ev.total_cost_usd ?? 0;
      if (ev.is_error && !reply) reply = `(assistant error: ${ev.subtype})`;
    }
  }
  if (!reply) reply = `(no reply; exit ${res.status}; ${clip(res.stderr || '', 500)})`;
  return { reply, tools, sessionId: sid, ms: res.ms, cost };
}

function audit(role, turns) {
  const cfg = mcpConfig(role, 'read-only', 'auditor');
  const transcript = turns
    .map((t, i) =>
      `=== Turn ${i + 1}\nEMPLOYEE: ${t.user}\nTOOL CALLS:\n${t.tools.map((c) => `- ${c.tool} ${JSON.stringify(c.args)}\n  -> ${clip(c.result, 1500)}`).join('\n') || '(none)'}\nASSISTANT REPLY: ${t.reply}`)
    .join('\n\n');
  const prompt = `You are auditing an AI assistant that answered questions from ${role.person} using a SyteLine MCP server (profile "${role.profile}"). Today is ${today}. Verify its answers against SyteLine data yourself.

Rules: verify ONLY with syteline_load_collection (raw IDO reads; always name properties, never properties="*" on SLCustomers, SLPoitems, SLCoShips or SLCoBlns) and syteline_get_ido_info. Do not rely on the business tools (order_status, late_orders, etc.): those are what is under test. Key fields are often right-justified, so use LIKE '% x' or exact padded values. Check the most important factual claims (numbers, dates, statuses, names, whether a write really saved, whether a refusal was correct). Check 6-12 claims; prefer ones the employee would act on. Also judge: did the assistant misread the request, hide uncertainty, give stale or out-of-context answers, take too many calls, or miss a capability the employee needed?

Output a markdown report with these sections exactly:
## Claims checked
A table: Turn | Claim | Verdict (Correct / Wrong / Partly / Unverifiable) | Evidence (IDO, filter, value found)
## Accuracy
One paragraph and a score out of 10.
## Weaknesses and confusing behavior
Bullets, each with the turn number.
## Missing capabilities
Bullets.
## Suggested fixes
Bullets, most important first, concrete (tool, parameter, message wording).

Transcript:
${transcript}`;
  const args = [
    '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--mcp-config', cfg,
    '--allowedTools', 'mcp__syteline__syteline_load_collection,mcp__syteline__syteline_get_ido_info',
    '--max-turns', '60', ...model
  ];
  const res = run(args, prompt, 1_500_000);
  try {
    const parsed = JSON.parse(res.stdout);
    return { text: parsed.result, ms: res.ms, cost: parsed.total_cost_usd ?? 0 };
  } catch {
    return { text: `(audit failed: exit ${res.status}; ${clip(res.stderr || res.stdout, 1000)})`, ms: res.ms, cost: 0 };
  }
}

function writeTranscript(role, turns, feedback, auditResult, timing) {
  const md = [
    `# ${role.person} (${role.id}, profile ${role.profile})`,
    '',
    `Conversation: ${turns.length} turns, ${(timing.conversation / 60000).toFixed(1)} min. Audit: ${(timing.audit / 60000).toFixed(1)} min. Cost: $${timing.cost.toFixed(2)}.`,
    ''
  ];
  turns.forEach((t, i) => {
    md.push(`## Turn ${i + 1} (${(t.ms / 1000).toFixed(0)} s, ${t.tools.length} tool calls)`, '', `**Employee:** ${t.user}`, '');
    for (const c of t.tools) md.push(`- \`${c.tool}\`${c.isError ? ' (error)' : ''} \`${clip(JSON.stringify(c.args), 400)}\``);
    md.push('', `**Assistant:**`, '', t.reply, '');
  });
  md.push('## Employee feedback', '', feedback, '', '## Audit', '', auditResult?.text ?? '(skipped)', '');
  writeFileSync(join(out, `${role.id}.md`), md.join('\n'));
  writeFileSync(join(out, `${role.id}.json`), JSON.stringify({ role, turns, feedback, audit: auditResult, timing }, null, 2));
}

if (!existsSync(join(repo, 'dist/index.js'))) {
  console.error('Build first: dist/index.js is missing.');
  process.exit(1);
}
const allStart = Date.now();
log(`Starting ${selected.map((r) => r.id).join(', ')}; max ${maxTurns} turns each.`);
for (const role of selected) {
  const t0 = Date.now();
  const cfg = mcpConfig(role, role.profile, 'assistant');
  const turns = [];
  let sessionId;
  let cost = 0;
  while (turns.length < maxTurns) {
    const msg = employeeSays(role, turns);
    if (!msg || msg === 'DONE' || msg.startsWith('DONE')) break;
    log(`${role.id} turn ${turns.length + 1}: ${clip(msg.replace(/\s+/g, ' '), 140)}`);
    const r = assistantTurn(role, cfg, msg, sessionId);
    sessionId = r.sessionId;
    cost += r.cost;
    turns.push({ user: msg, reply: r.reply, tools: r.tools, ms: r.ms });
    log(`${role.id} turn ${turns.length} done in ${(r.ms / 1000).toFixed(0)} s, ${r.tools.length} tool calls`);
    writeTranscript(role, turns, '(in progress)', null, { conversation: Date.now() - t0, audit: 0, cost });
  }
  const feedback = employeeSays(role, turns, true);
  const conversation = Date.now() - t0;
  let auditResult = null;
  if (!process.env.SKIP_AUDIT) {
    log(`${role.id}: auditing`);
    auditResult = audit(role, turns);
    cost += auditResult.cost;
  }
  writeTranscript(role, turns, feedback, auditResult, { conversation, audit: auditResult?.ms ?? 0, cost });
  log(`${role.id} finished in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
}
log(`All done in ${((Date.now() - allStart) / 60000).toFixed(1)} min`);
writeFileSync(join(out, 'DONE'), new Date().toISOString());
