# SyteLine MCP: try it yourself

Build the server, add it to Claude Desktop (about two minutes), restart, and ask SyteLine questions in plain English.

Paths below use `<repo>` for the folder you cloned this repository into and `<node>` for the full path to Node 20 or later (`which node`).

## Build

```bash
cd <repo>
npm ci
npm run build
cp .env.example .env   # then fill in the URL, configuration and login
```

- **Server:** `<repo>/dist/index.js`. It reads `.env` from the repo folder by itself, so you don't copy credentials anywhere.
- **Desktop bundle (optional):** `npm run bundle` produces `syteline-mcp-server.mcpb`.

Option B reuses your `.env`, so there's nothing to retype. Option A is what a customer would see.

## Option A: one-click bundle (what a customer sees)

1. In Finder, double-click `syteline-mcp-server.mcpb`, or drag it onto Claude Desktop's **Settings → Extensions** page.
2. Fill in the form: IDO Request Service URL, Configuration, SyteLine user and Password. The password is stored in the OS keychain.
3. Leave **Profile** at `read-only` and **Ask before every change** on to start.
4. Turn the extension on, then start a new chat.

Don't install both options at once, or Claude will see every tool twice.

## Option B: config entry using your .env

1. In Claude Desktop, open **Settings → Developer → Edit Config**. On macOS that opens `~/Library/Application Support/Claude/claude_desktop_config.json`.
2. Add a `syteline` entry inside `mcpServers` (keep any servers already there):

```json
"mcpServers": {
  "syteline": {
    "command": "<node>",
    "args": ["<repo>/dist/index.js"],
    "env": {
      "SYTELINE_PROFILE": "read-only",
      "SYTELINE_CONFIRM_WRITES": "true",
      "SYTELINE_AUDIT_LOG": "~/Library/Logs/syteline-mcp-audit.jsonl"
    }
  }
}
```

3. Save, quit Claude Desktop fully (Cmd+Q), and reopen it.
4. In a new chat, open the tools menu (the slider icon under the message box) and check that **syteline** is listed with 9 tools. Read-only hides the five write tools.

The URL, configuration and login come from `.env`. Anything in the `env` block wins over `.env`, so that's where you switch profiles. Use an absolute path for the audit log if your client doesn't expand `~`; keep it outside the repo so it never gets committed.

## Claude Code (optional)

```bash
claude mcp add syteline --scope user -e SYTELINE_PROFILE=read-only -e SYTELINE_CONFIRM_WRITES=true -- <node> <repo>/dist/index.js
```

Run `claude mcp list` to check it connects. To remove it: `claude mcp remove syteline --scope user`.

## Read-only mode and write approval

Change these in the `env` block (Option B), the extension's settings (Option A), or the `-e` flags (Claude Code), then restart the client.

| Setting | Value | What you get |
| --- | --- | --- |
| `SYTELINE_PROFILE` | `read-only` (the default) | Reads only; the write, method and event tools disappear. Start here. |
| `SYTELINE_PROFILE` | `customer-service` | Writes to customer orders, order lines and customers only, `ue_` events, cost and margin hidden (including cost buckets such as AsmMatl and CgsTotal) |
| `SYTELINE_PROFILE` | `planner` | Writes to items, warehouses, jobs and POs |
| `SYTELINE_PROFILE` | `full` | Everything your SyteLine login allows, except user, password and security IDOs |
| `SYTELINE_CONFIRM_WRITES` | `true` | The client asks you to approve each change before it's sent to SyteLine |
| `SYTELINE_HIDE_PROPERTIES` | e.g. `*Cost*,*Margin*` | Those fields never leave the server |

To try a write safely, use `customer-service` or `full` with `SYTELINE_CONFIRM_WRITES=true`, and decline the first prompt to see that nothing is saved. If your client can't show approval prompts, writes come back as an error saying so, rather than going through. Clean up anything you create.

## Prompts to try

These use Infor's demo company data, which stops in January 2024, so the date-sensitive prompts say "as of 15 January 2024". Prompts 1 to 8 work in `read-only`.

1. **Order status.** `Where is Gilmore Two Wheelers' PO-941879? Treat today as 15 January 2024.`
2. **Customer on the phone.** `Gilmore Two Wheelers is on the phone. What's still open for them, and is anything stuck?` (Also try the built-in prompt: in the + menu choose **customer_order_review** and type "Gil" to see the customer number autocomplete.)
3. **Stock and promise date.** `Can we promise 61 more Model-50 bicycles (FA-20000)? Show stock in every warehouse and the supply coming, as of 15 January 2024.`
4. **Late orders.** `As of 15 January 2024, which customers have the most late order lines? Rank them by value and show the oldest due date for each.`
5. **Jobs.** `Which released jobs are past their scheduled end date with nothing completed, and which jobs are finished but still open? As of 15 January 2024.`
6. **Purchasing.** `List the open purchase order lines that are past due, grouped by vendor, with what's still to receive.`
7. **Credit.** `Which customers are over their credit limit or have past-due invoices, and which of them have large open orders?`
8. **Morning digest.** `Give me this morning's exceptions as of 15 January 2024: late customer orders, late jobs, late purchase orders and credit problems, most urgent first.`
9. **Hidden fields** (set `SYTELINE_PROFILE` to `customer-service`). `What's the unit cost of FA-20000? And list items with a unit cost over 100.` Claude should come back with no cost, and say the filter on cost was refused.
10. **An approved write** (set `SYTELINE_PROFILE` to `full`, keep approvals on). `Create item MCPTEST-01, "Test bike", set up like FA-20000. Then change its description to "Test bike 2". Then delete it and confirm it's gone.` Approve the create, decline the description change, approve the delete.

## If something goes wrong

- **syteline doesn't appear, or shows a red error:** open **Settings → Developer**, click **syteline** and read the log. The server's own lines start with `[syteline-mcp]`. On macOS the log is `~/Library/Logs/Claude/mcp-server-syteline.log`.
- **"Session count limit" or "session deleted":** too many sessions are open for that SyteLine user. Quit other clients using the server, wait a few minutes, and retry.
- **"Refused the sign-in":** check the URL, configuration and login in `.env`. If the login is right, the user is probably missing a license module or is disabled in SyteLine.
- **"Not allowed by this server's access policy":** the profile is doing its job. Switch profiles in the `env` block and restart.
- **What did it do?** Each call is one line in the audit log: who, which tool, outcome and timing.
- **After you've pulled new changes:** run `npm run build` in the repo folder, then restart the client.
