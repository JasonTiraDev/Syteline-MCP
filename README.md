# SyteLine MCP Server

An [MCP](https://modelcontextprotocol.io) server that lets AI assistants answer questions about, and work in, an Infor SyteLine / CloudSuite Industrial ERP through the Mongoose IDO REST API (`IDORequestService`).

- **Answers, not just tables.** "Where is order 3971?", "Can we ship 50 FA-20000 this week?" and "What's late for Gilmore?" are each one tool call, with SyteLine's quirks (right-justified keys, line statuses, item-level job allocations) handled for you. Generic tools cover every other IDO, method, event and attached document.
- **Each person acts as themselves.** Over HTTP, users sign in with their own SyteLine login, or Infor API Gateway / ION API passes their OAuth token through, so SyteLine's own permissions apply and changes carry their name.
- **Safe to hand write access to.** Read-only mode, role profiles, allow and deny lists for IDOs, methods and events, a cap on rows per write, approval before every change, and a JSON-lines audit log of who asked for what.
- **Runs anywhere.** Claude Desktop extension, Docker, or from source (an npm package for `npx` is set up to publish with the first release; until then, build from source). Speaks the stateless 2026-07-28 MCP protocol and older (2025) clients, over stdio or Streamable HTTP.

## Tools

| Tool | What it does | Kind |
|---|---|---|
| `syteline_order_status` | An order's header, customer, credit hold, every line with shipped, remaining, late and stock at its warehouse. Find it by order number (or its last digits) or customer PO | read |
| `syteline_stock_check` | An item's stock by warehouse, open order demand, PO and job supply, a dated availability projection, and the earliest date a quantity can be promised | read |
| `syteline_late_orders` | Past-due open order lines, most overdue first, with totals by customer and item; narrow by customer, item, warehouse, or look ahead N days | read |
| `syteline_customer_credit` | A customer's credit limit and hold, posted AR balance with aging buckets, open order balance, exposure against the limit, and open invoices oldest first. Find the customer by number or name | read |
| `syteline_late_purchase_orders` | Past-due open PO lines to expedite, with vendor, buyer, and what each is holding up (open customer-order demand vs stock, or the job or order it was bought for); narrow by vendor, item, warehouse, buyer, or look ahead N days | read |
| `syteline_job_status` | A job's status, quantities, schedule and lateness, operations with the current one, materials with shortages, and WIP by cost bucket; or a list of open (or late) jobs with totals | read |
| `syteline_shipment_tracking` | Shipments for an order, customer PO, shipment ID, or a customer over a date range: what shipped per line, carrier, tracking number and link, PRO number, packages and weight | read |
| `syteline_background_task_status` | Whether background tasks (reports and utilities) are queued, running, succeeded or failed, with run time, error message and report output; one task by number, or recent tasks by name or user | read |
| `syteline_load_collection` | Query rows from any IDO with filter, sort, paging | read |
| `syteline_get_ido_info` | Describe an IDO's properties, keys and sub-collections | read |
| `syteline_list_configurations` | List Mongoose configuration names | read |
| `syteline_list_documents` | List documents attached to a row | read |
| `syteline_download_document` | Download an attached document | read |
| `syteline_download_file` | Download a binary property | read |
| `syteline_update_collection` | Insert, update or delete rows | write |
| `syteline_invoke_method` | Call an IDO method | write |
| `syteline_fire_event` | Fire an AES event | write |
| `syteline_upload_document` | Attach a document to a row | write |
| `syteline_upload_file` | Replace a binary property | write |
| `syteline_submit_background_task` | Queue a report or utility on the task server (`SLJobQueues.BGTaskSubmitSp`) and return its task number | write |
| `syteline_settings` | Open the local settings page to change the connection (stdio only; see [Settings page](#settings-page-change-the-connection-without-editing-env)) | local |

**Your own methods as tools.** List extension class or stored-procedure methods in a tool registry (a JSON file in `SYTELINE_TOOLS_FILE`, an IDO such as `ue_McpTools` in `SYTELINE_TOOLS_IDO`, or both) and each becomes a typed tool, named as you choose, e.g. `ue_release_credit_hold`. See [Your own methods as tools](#your-own-methods-as-tools).

Read tools are marked read-only so clients can auto-approve them; write tools are marked destructive so clients ask first. Results come back as structured content and as JSON text. Errors come back as `isError` results that say what to fix.

## Resources and prompts

| Name | What it is |
|---|---|
| `syteline://ido/{ido}` | An IDO's properties, keys and sub-collections as JSON. IDO names complete as you type. |
| `syteline://configurations` | The configuration in use and every configuration on the server |
| `customer_order_review` prompt | Summarize a customer's open orders and lines. The customer number completes from SLCustomers. |
| `item_snapshot` prompt | Setup, stock by warehouse, and open demand and supply for an item. The item completes from SLItems. |

## Install

Pick one. All need a SyteLine IDO Request Service URL (ends in `/IDORequestService/ido`) and a Mongoose configuration name.

### Claude Desktop, one click

Download `syteline-mcp-server.mcpb` from the latest [GitHub release](https://github.com/JasonTiraDev/Syteline-MCP/releases) once one is published, or build it yourself with `npm run bundle` from a source checkout (below). Open the file to install it. Claude Desktop asks for the URL, configuration, your SyteLine login (the password goes to your system keychain), a profile (default `read-only`) and whether to approve every change (default on). The connection fields are optional: leave them empty and the settings page below opens the first time the server starts.

### Settings page: change the connection without editing .env

With a local (stdio) install, the server has a small settings page that only this computer can open. Ask Claude for "SyteLine settings" (the `syteline_settings` tool) and it opens in your browser. It also opens by itself when the server starts with no working connection. To set up before adding the server to Claude, run `node dist/index.js --settings`.

- Type or paste the URL, configuration, user and password, or paste the `SYTELINE_` lines from a .env file. For the ION API gateway, drop the `.ionapi` file on the page (or paste its contents).
- **Test connection** signs in and changes nothing. **Save and apply** signs in first and saves only if that works. Then the running server switches to the new connection by itself: no restart, and Claude is told the tool list changed. If the sign-in fails, the old connection keeps working.
- Saved settings go to `~/.syteline-mcp/connection.json` (`%APPDATA%\syteline-mcp` on Windows), with a dropped `.ionapi` file next to it as `default.ionapi`, both readable only by you. They take precedence over `.env` and the extension's settings. **Forget saved connection** goes back to those.
- The page never shows a saved password or secret. It listens on 127.0.0.1 only, behind a random link that changes each time the server starts, and it refuses other host names and other sites' requests. A saved password is only reused for the same user on the same server, so changing the URL can't send it somewhere else.
- `SYTELINE_SETTINGS_UI=false` turns the page and the tool off, for a managed install where the connection must stay as configured. The page isn't offered in HTTP (team) mode, where the connection belongs to whoever runs the server.

### Any MCP client, local (stdio)

From source (Node.js 20.3 or later):

```bash
git clone https://github.com/JasonTiraDev/Syteline-MCP && cd Syteline-MCP && npm install && npm run build
```

Then point your client at `node /path/to/Syteline-MCP/dist/index.js` with the environment variables below. Examples:

**Claude Code**

```bash
claude mcp add syteline -e SYTELINE_BASE_URL=https://erp.example.com/IDORequestService/ido -e SYTELINE_CONFIG=SL_PROD -e SYTELINE_USERNAME=jdoe -e SYTELINE_PASSWORD=... -e SYTELINE_PROFILE=read-only -- node /path/to/Syteline-MCP/dist/index.js
```

**Claude Desktop, Cursor (`.cursor/mcp.json`), and other `mcpServers` clients**

```json
{
  "mcpServers": {
    "syteline": {
      "command": "node",
      "args": ["/path/to/Syteline-MCP/dist/index.js"],
      "env": {
        "SYTELINE_BASE_URL": "https://erp.example.com/IDORequestService/ido",
        "SYTELINE_CONFIG": "SL_PROD",
        "SYTELINE_USERNAME": "jdoe",
        "SYTELINE_PASSWORD": "...",
        "SYTELINE_PROFILE": "read-only"
      }
    }
  }
}
```

**VS Code (`.vscode/mcp.json`)**: the same block under `"servers"` instead of `"mcpServers"`, with `"type": "stdio"`.

Settings can also live in a `.env` file next to `package.json` (see [.env.example](.env.example)).

### Direct or through the ION API gateway

The server reaches SyteLine one of two ways, chosen with `SYTELINE_CONNECTION`:

- **`direct`** (the default): the IDO Request Service itself (`SYTELINE_BASE_URL`), signing in as a SyteLine user with `SYTELINE_USERNAME` and `SYTELINE_PASSWORD`. Usual for on-premises SyteLine.
- **`ion`**: through the Infor ION API gateway, with the `.ionapi` file of an API Gateway authorized app. Usual for CloudSuite. Setting `SYTELINE_IONAPI_FILE` picks this mode on its own.

```bash
SYTELINE_IONAPI_FILE=/secure/path/syteline-mcp.ionapi   # chmod 600; never commit it (*.ionapi is gitignored)
SYTELINE_CONFIG=ACME_PRD_DALS                           # optional: looked up from the tenant if unset
```

In `ion` mode the server:

- builds the API address from the file: `{iu}/{ti}/CSI/IDORequestService/ido` (`SYTELINE_BASE_URL` overrides it);
- gets an OAuth 2.0 token from `pu` + `ot`. With a service account in the file (`saak`/`sask`, from **Create Service Account** when downloading) it uses the password grant Infor documents for backend-service apps; without one, client credentials;
- sends `Authorization: Bearer <token>` and `X-Infor-MongooseConfig` on every call, renews the token a minute before `expires_in` (with the refresh token when one was issued), gets a new one once on a 401, and revokes it at `pu` + `or` on shutdown;
- with no `SYTELINE_CONFIG`, asks the gateway for the tenant's configuration (`configurations?configGroup=<ti>`). The configuration is often the tenant ID plus a site suffix, and the bare tenant ID gives "Consumer Key is not found."

To make the file: in Infor OS, API Gateway > Authorized Apps, add a **Backend Service** app, then **Download Credentials** with **Create Service Account** on, for an Infor OS user linked to the SyteLine user whose rights the assistant should have. `SYTELINE_IONAPI_JSON` takes the file's contents instead of a path, for containers and secret stores. HTTP `user` sign-in is not available through the gateway (it needs a SyteLine password); `service`, `oauth` and `passthrough` are.

### Shared server for a team (Streamable HTTP)

Run one server; every user connects to `https://<host>/mcp` and signs in as themselves.

```bash
docker build -t syteline-mcp .
docker run -d -p 3000:3000 \
  -e SYTELINE_BASE_URL=https://erp.example.com/IDORequestService/ido \
  -e SYTELINE_CONFIG=SL_PROD \
  -e SYTELINE_HTTP_ALLOWED_HOSTS=mcp.example.com \
  -e SYTELINE_HTTP_ALLOW_INSECURE=true \
  -e SYTELINE_AUDIT_LOG=stderr \
  syteline-mcp
```

`SYTELINE_HTTP_ALLOW_INSECURE=true` is for a container behind a TLS proxy (nginx, a cloud load balancer, IIS ARR). To terminate TLS in the server instead, mount a certificate and set `SYTELINE_HTTP_TLS_CERT` and `SYTELINE_HTTP_TLS_KEY`. Without one or the other the server refuses to listen off localhost, so logins never cross the network in clear text. Without Docker: `node dist/index.js --http`. `GET /health` answers `{"status":"ok"}`.

Clients then add it as a remote server, for example `claude mcp add --transport http syteline https://mcp.example.com/mcp --header "Authorization: Basic <base64 user:password>"`, or as a custom connector in claude.ai.

How callers sign in (`SYTELINE_HTTP_AUTH`):

| Mode | Caller sends | SyteLine sees | Use for |
|---|---|---|---|
| `user` (default) | `Authorization: Basic` with their own SyteLine login | that user: their permissions, their name on changes | on-prem, most sites |
| `passthrough` | `Authorization: Bearer <token>`: a Mongoose or ION API token, sent on to SyteLine unchecked | that user | a gateway in front that has already signed the user in (see the note below) |
| `service` | `Authorization: Bearer <SYTELINE_HTTP_API_KEY>` | the one login in `SYTELINE_USERNAME` | unattended jobs |
| `oauth` | `Authorization: Bearer <token>` from your identity provider (Entra ID, Okta, Infor OS, Keycloak...), checked by this server | the user, through a token exchange (`exchange`), or a service login (`service`) | single sign-on with role-based access |

### Single sign-on (OAuth)

With `SYTELINE_HTTP_AUTH=oauth` the server is an OAuth 2.1 resource server, as the MCP specification describes. It publishes `/.well-known/oauth-protected-resource`, so MCP clients that support OAuth find your identity provider and sign the user in by themselves. Every request's token is checked against the provider's signing keys (found through its discovery document), issuer, audience (by default the server's public URL) and expiry. The user's name comes from `preferred_username`, `upn`, `email` or `sub`.

The user's roles or groups pick their access profile:

```bash
SYTELINE_HTTP_AUTH=oauth
SYTELINE_HTTP_PUBLIC_URL=https://mcp.example.com
SYTELINE_OAUTH_ISSUER=https://login.microsoftonline.com/<tenant>/v2.0
SYTELINE_OAUTH_AUDIENCE=api://syteline-mcp          # if your provider doesn't use the URL
SYTELINE_OAUTH_PROFILE_MAP=ERP.Admins=full,ERP.Planners=planner,ERP.OrderDesk=customer-service,ERP.Viewers=read-only
SYTELINE_OAUTH_SYTELINE=service                       # or exchange
```

List the strongest role first; the first one a user holds decides. A signed-in user with none of them is refused (403) unless `SYTELINE_OAUTH_DEFAULT_PROFILE` is set.

`SYTELINE_OAUTH_SYTELINE` says how SyteLine is reached:

- **`exchange`**: the server trades the user's token at the identity provider for a token SyteLine accepts, and SyteLine applies the user's own rights (the profile narrows them further). It uses RFC 8693 token exchange, or Entra ID's on-behalf-of grant (`SYTELINE_OAUTH_EXCHANGE_GRANT=on-behalf-of`). Set `SYTELINE_OAUTH_EXCHANGE_TOKEN_URL`, `_CLIENT_ID`, `_CLIENT_SECRET`, and `_SCOPE` or `_AUDIENCE` for the SyteLine side (ION API). Exchanged tokens are cached until a minute before they expire. The user's own token is never sent to SyteLine: the MCP specification forbids that ("token passthrough"), because it was issued for this server, not for SyteLine.
- **`service`** (default): one service login (`SYTELINE_USERNAME`) is shared by everyone, on a single SyteLine session. SyteLine sees the service user. The access profile, the audit log and the assistant's instructions see the person. This is the way to get SSO for an on-premises SyteLine that knows nothing about your identity provider.

Your identity provider has to let the MCP client get a token for this server: register the client, or allow client ID metadata documents or dynamic registration, whichever your provider supports.

What the server checks, per the [MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization): a missing or bad token gets `401` with `WWW-Authenticate: Bearer resource_metadata="…"` (and `scope="…"` when `SYTELINE_OAUTH_SCOPES` is set); a token missing a required scope gets `403 insufficient_scope`; the token's `aud` must be this server (with or without a trailing slash); tokens issued for anything else are refused and never passed on.

#### Microsoft Entra ID

1. Register an app for this server (**Expose an API**: set the Application ID URI, e.g. `api://syteline-mcp`, and add a scope such as `access`). In its manifest set `requestedAccessTokenVersion` to `2`, so tokens carry the v2 issuer.
2. Add **App roles** (`ERP.Viewers`, `ERP.OrderDesk`, ...) and assign users or groups to them in Enterprise applications. Prefer app roles to the `groups` claim: users in many groups get no `groups` claim at all (overage), and the server refuses those tokens with a message saying so.
3. Settings: `SYTELINE_OAUTH_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`, `SYTELINE_OAUTH_AUDIENCE=api://syteline-mcp,<application-client-id>` (v2 tokens may carry either), `SYTELINE_OAUTH_SCOPES=access` if you want the scope enforced.
4. Register the MCP client (Claude, VS Code...) as a client app with permission to that scope. Entra ID doesn't offer dynamic registration, so use the client ID in the client's connector settings.
5. For `exchange`, use `SYTELINE_OAUTH_EXCHANGE_GRANT=on-behalf-of`, the token URL `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`, this app's client ID and secret, and the downstream API's scope.

#### Okta

Use a **custom authorization server** (issuer `https://<your-okta-domain>/oauth2/default` or `/oauth2/<id>`); access tokens from the org authorization server (`https://<your-okta-domain>`) are not meant for your own APIs and can't be checked. Its default audience is `api://default`. Add a `groups` claim to access tokens (filtered to your ERP groups) and map those groups in `SYTELINE_OAUTH_PROFILE_MAP`.

#### Infor OS (CloudSuite)

For CloudSuite, two set-ups make sense. **Behind Infor API Gateway**: let the gateway sign users in and front this server, and run it in `passthrough` mode only if the gateway sends a token SyteLine accepts, never on a public address. **Infor OS as the identity provider**: use `oauth` with `exchange` so each user's own SyteLine rights apply. Check your tenant's ION API and API Gateway documentation for the issuer, token endpoint and supported grants; these settings could not be tested here, as the test sandbox is on-premises.

A note on `passthrough`: it hands whatever bearer token arrives to SyteLine. That is what the MCP specification calls token passthrough, and it is not MCP authorization. Use it only where a trusted gateway in front has already authenticated the user, and prefer `oauth`.

SyteLine allows one session per user, and a session answers one request at a time, so the shared login of `service` mode (and oauth with `SYTELINE_OAUTH_SYTELINE=service`) serves everyone in turn. For a team, prefer `user` sign-in, where each person has their own session. Each user's SyteLine session is cached and reused, and dropped after `SYTELINE_TOKEN_TTL_MINUTES` idle. The IDO Request Service has no sign-out call, so a dropped session stays open in SyteLine until Mongoose's own idle timeout ends it; count on one SyteLine session (and license seat) per active user plus that timeout. The server checks the `Host` and `Origin` headers against localhost plus `SYTELINE_HTTP_ALLOWED_HOSTS` / `SYTELINE_HTTP_ALLOWED_ORIGINS`, which stops DNS-rebinding attacks from web pages.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `SYTELINE_BASE_URL` | required | e.g. `https://erp.example.com/IDORequestService/ido`. Must be `https://` or `http://`, with no login in it. Plain `http://` on-prem works, but the server logs a warning at startup unless the host is this machine, because the password and token travel unencrypted (`BASE_URL` also accepted) |
| `SYTELINE_CONNECTION` | `direct` | `direct` or `ion` (through the ION API gateway). `ion` when `SYTELINE_IONAPI_FILE` is set. See [Direct or through the ION API gateway](#direct-or-through-the-ion-api-gateway) |
| `SYTELINE_IONAPI_FILE` | | path to the `.ionapi` file, for `ion` mode. Or `SYTELINE_IONAPI_JSON` with its contents |
| `SYTELINE_CONFIG` | `SL_PROD` | Mongoose configuration name. In `ion` mode, looked up from the tenant when unset |
| `SYTELINE_USERNAME`, `SYTELINE_PASSWORD` | | stdio and `service` mode. Or `SYTELINE_TOKEN` for a pre-issued token |
| `SYTELINE_PROFILE` | `read-only` | `read-only`, `customer-service`, `planner`, `full` (see below). Writes need one of the last three. Add `+personal` (e.g. `full+personal`) to allow personal and bank data for this profile |
| `SYTELINE_READ_ONLY` | `false` | `true` hides every write tool, whatever the profile |
| `SYTELINE_CONFIRM_WRITES` | `false` | `true` asks the user to approve each write. Needs a client that supports elicitation; others get an error instead of the write |
| `SYTELINE_ALLOW_IDOS`, `SYTELINE_DENY_IDOS` | all; plus the security deny list below | comma lists, `*` wildcards, case-insensitive; deny wins. `SYTELINE_DENY_IDOS` adds to the security list, it can't remove from it |
| `SYTELINE_WRITE_IDOS` | all | IDOs that writes may target |
| `SYTELINE_ALLOW_METHODS` | all | as `IDO.Method`, e.g. `SLCos.Credit*`. Also applies to custom load methods and post-query commands in `syteline_load_collection` |
| `SYTELINE_ALLOW_EVENTS` | all | e.g. `ue_*` |
| `SYTELINE_ALLOW_TASKS` | all | background tasks `syteline_submit_background_task` may submit, by `BGTaskDefinitions.TaskName`, e.g. `AccountsReceivableAging*,ItemAvailability*`. A task that runs an IDO method (type `IDOMTH`) must also pass `SYTELINE_ALLOW_METHODS` and the IDO deny list for that method |
| `SYTELINE_MAX_WRITE_ROWS` | `100` | most rows one update call may change |
| `SYTELINE_HIDE_PROPERTIES` | password, secret and token fields always; `customer-service` adds cost and margin | more properties nobody sees, as `Name` or `IDO.Name`, wildcards; adds to the profile's; see below |
| `SYTELINE_LOCK_PROPERTIES` | `customer-service`: customer credit limit and hold, terms, currency | properties that can be read but not changed, as `Name` or `IDO.Name`. Replaces the profile's list (empty lifts it); for an SSO role's profile it only adds |
| `SYTELINE_DELETE_IDOS` | all; none in `customer-service` and `planner` | IDOs whose rows may be deleted (must also be write IDOs) |
| `SYTELINE_ALLOW_PERSONAL_DATA` | `false` | `true` lifts the default deny on employee, payroll, bank, EFT and card data for everyone on this server (see below); security IDOs stay denied. To allow it for one role only, map that role to a `+personal` profile |
| `SYTELINE_TOOLS_FILE`, `SYTELINE_TOOLS_IDO` | | tool registry: a JSON file and/or an IDO listing your own methods to offer as tools (see below) |
| `SYTELINE_AUDIT_LOG` | off | a file path (created mode 600) or `stderr` |
| `SYTELINE_DEFAULT_RECORD_CAP`, `SYTELINE_MAX_RECORD_CAP` | `100`, `1000` | rows per query |
| `SYTELINE_TOKEN_TTL_MINUTES` | `20` | session refresh interval |
| `SYTELINE_SETTINGS_UI` | `true` | `false` turns off the settings page and `syteline_settings` (stdio only) |
| `SYTELINE_SETTINGS_DIR` | `~/.syteline-mcp` | where the settings page saves the connection |
| `SYTELINE_SETTINGS_PORT` | random | fixed port for the settings page (still 127.0.0.1 only) |
| `SYTELINE_SETTINGS_OPEN` | `true` | `false`: don't open the browser when there's no working connection (the link is still in the log) |
| `SYTELINE_TIMEOUT_SECONDS` | `60` | per request |
| `SYTELINE_MAX_DOWNLOAD_MB` | `10` | largest file download |
| `SYTELINE_AUTH_SCHEME` | none (`Bearer` in `ion` mode) | prefix for the `Authorization` header, if a gateway needs one |
| `SYTELINE_TRANSPORT` | `stdio` | `http` (same as `--http`) |
| `SYTELINE_HTTP_HOST`, `SYTELINE_HTTP_PORT`, `SYTELINE_HTTP_PATH` | `127.0.0.1`, `3000`, `/mcp` | |
| `SYTELINE_HTTP_AUTH` | `user` | `user`, `passthrough`, `service`, `oauth` |
| `SYTELINE_HTTP_PUBLIC_URL` | | public address of the server; required for `oauth` |
| `SYTELINE_OAUTH_ISSUER` | | identity provider issuer URL; required for `oauth` |
| `SYTELINE_OAUTH_PROFILE_MAP`, `SYTELINE_OAUTH_DEFAULT_PROFILE` | | role=profile pairs, strongest first; profile for users with none |
| `SYTELINE_OAUTH_SYTELINE` | `service` | `service`, or `exchange` (experimental: untested with a real identity provider and ION API; the exchanged token is sent as `Bearer` unless `SYTELINE_AUTH_SCHEME` says otherwise) |
| `SYTELINE_OAUTH_EXCHANGE_TOKEN_URL`, `_CLIENT_ID`, `_CLIENT_SECRET` | | token endpoint and this server's client credentials, for `exchange` |
| `SYTELINE_OAUTH_EXCHANGE_GRANT` | `token-exchange` | `token-exchange` (RFC 8693) or `on-behalf-of` (Entra ID) |
| `SYTELINE_OAUTH_EXCHANGE_SCOPE`, `SYTELINE_OAUTH_EXCHANGE_AUDIENCE` | | what to ask for on the SyteLine side |
| `SYTELINE_OAUTH_AUDIENCE` | public URL + path | accepted `aud` values, comma-separated |
| `SYTELINE_OAUTH_JWKS_URL` | discovered | signing keys, if discovery isn't available |
| `SYTELINE_OAUTH_SCOPES` | | scopes every token must carry |
| `SYTELINE_OAUTH_USER_CLAIM`, `SYTELINE_OAUTH_ROLES_CLAIM` | `preferred_username,upn,email,unique_name,sub`; `roles,groups` | claims to read |
| `SYTELINE_HTTP_API_KEY` | | required for `service` |
| `SYTELINE_HTTP_ALLOWED_HOSTS`, `SYTELINE_HTTP_ALLOWED_ORIGINS` | localhost | add your public host name |
| `SYTELINE_HTTP_TLS_CERT`, `SYTELINE_HTTP_TLS_KEY` | | PEM file paths |
| `SYTELINE_HTTP_ALLOW_INSECURE` | `false` | allow plain HTTP off localhost, behind a TLS proxy |
| `SYTELINE_HTTP_TRUST_PROXY` | `false` | take the caller's address from `X-Forwarded-For` (the right-most entry, the one your proxy adds), for sign-in throttling behind a proxy |

### Profiles

| Profile | Reads | Writes | Methods | Events | Background tasks | Hidden |
|---|---|---|---|---|---|---|
| `read-only` (default) | everything but the deny list | none (write tools hidden) | none | none | status only | security fields |
| `customer-service` | everything but the deny list | `SLCos`, `SLCoitems`, `SLCustomers` | none | `ue_*` | status only | security fields, cost and margin |
| `planner` | everything but the deny list | items, item warehouses, jobs, job materials and routes, POs | none | `ue_*` | status only | security fields |
| `full` | everything but the deny list | everything | all | all | all | security fields |

With no `SYTELINE_PROFILE` set the server is read-only; choose a profile to allow writes. Explicit allow lists (`SYTELINE_ALLOW_*`, `SYTELINE_WRITE_IDOS`, `SYTELINE_DELETE_IDOS`) replace the profile's; deny, hide and lock lists add to it. For a profile picked by a user's single sign-on role, allow lists can only narrow it, so a setting meant for the base configuration never widens what a role may do. The `customer-service` profile can edit customers but not their credit limit, credit hold, terms or currency, and neither role profile can delete rows. When a profile allows no methods, events or background tasks, that tool is left out of the tool list rather than offered and refused. To let a role run a few reports, add them, e.g. `SYTELINE_ALLOW_TASKS=AccountsReceivableAging*` with `planner`.

**Security deny list.** These IDOs are refused in every profile, because they hold sign-ins, password fields, security settings or connection details: `*UserNames*` (UserNames, SLUserNames, PortalUserNames...), `*UserPassword*`, `*Password*`, `*Credential*`, `*Secret*`, `*UserAccount*`, `*UserLogin*`, `*PushPass*`, `ESBSecurity*`, `ConnectionInformations`, `KeyValuePairs`. Properties named `*Password*`, `*Passwd*`, `*Secret*`, `*ApiKey*`, `*PrivateKey*`, `*Token*`, `*AuthCert*` (e-invoicing certificates such as SLPLKSeFUsers) and `*SyncHashKey*` are hidden in every IDO.

**Personal and bank data.** Unless the profile ends in `+personal` (for example `SYTELINE_OAUTH_PROFILE_MAP=ERP.HR=read-only+personal`) or `SYTELINE_ALLOW_PERSONAL_DATA=true` (the whole server), these IDOs are also refused in every profile: employees, applicants and payroll (`*Employee*`, `SLEmp*`, `SLApplicant*`, the `SLPr*` payroll tables, `*Payroll*`, `SLW2*`, `SL1099*`), bank accounts and statements (`*Bank*`), EFT and wire files, and card payments (`Cci*`, `*CreditCard*`). Fields such as SSN, `BirthDate`, `Salary`, bank account, routing, transit and IBAN numbers, card numbers, and on vendors `Account`, `AccountName` and `TaxRegNum*` (a 1099 vendor's tax ID can be a person's SSN) are hidden in every IDO. The names come from a CSI 10 demo database and the Solution SDK's privacy utility. Custom IDOs, user-defined fields and IDO methods can still carry such data, so give the assistant a SyteLine user with no HR, payroll or bank rights.

**Methods inside reads.** `syteline_load_collection` can name a custom load method or a post-query command, both of which run an IDO method on the server. Both are held to `SYTELINE_ALLOW_METHODS`. When the server is read-only, post-query commands are refused outright, and custom load methods run only when `SYTELINE_ALLOW_METHODS` names them. Filters and sorts with comments (`--`, `/* */`), semicolons or unbalanced quotes are refused before anything is sent.

**Super users.** The server logs a warning when it signs in to SyteLine as `sa` (or `admin`), because SyteLine then limits nothing and only the profile stands between the assistant and the data. The policy sits on top of the SyteLine user's own permissions; it never grants more. A refused call returns a message saying which setting to change, and is audited as `denied`.

### Hidden properties

`SYTELINE_HIDE_PROPERTIES` keeps fields such as cost, margin or price away from the assistant entirely, for example `*Cost*,*Margin*,SLCoitems.Price`. SyteLine keeps cost in fields that don't say "cost" (`AsmMatl`, `CompLbr`, `FrzSubFovhd` on items; `CgsTotal*` and `Der*Extended` on order lines; `Wip*` on jobs), so the `customer-service` profile hides `*Cost*,*Margin*,*Matl,*Lbr,*Fovhd,*Vovhd,*Outside,*FovhdCos,*VovhdCos,Cgs*,Der*Extended,Wip*,DerWip*`. Check the IDOs your site uses with `syteline_get_ido_info` and add any others. It applies under every tool, resource and completion:

- a hidden property is dropped from the properties asked for (and `syteline_load_collection` says which, so the model doesn't mistake a missing value for a blank one), and stripped from rows, write results and IDO descriptions if SyteLine returns it anyway (including `*` queries and custom load methods);
- a filter or sort that names one is refused, so its value can't be worked out by narrowing a query;
- a write or file upload or download that touches one is refused;
- the business tools leave out money figures when `SLCoitems.Price` is hidden, rather than report them as 0.

IDO methods (`syteline_invoke_method`) return whatever the method returns; keep methods that expose hidden data off the allow list. Like the rest of the policy this sits on top of SyteLine's own security, which remains the place to hide a field from a user everywhere.

### Audit log

One JSON line per tool call:

```json
{"time":"2026-12-03T13:00:11.745Z","user":"jdoe","tool":"syteline_update_collection","args":{"ido":"SLItems","changes":[...]},"outcome":"ok","approved":true,"ms":596}
```

`outcome` is `ok`, `error`, `denied` (policy), `declined` (the user said no) or `awaiting_approval`. Passwords, tokens and secrets are redacted; file content is replaced by its size; long values are cut to 500 characters.

### Your own methods as tools

Business logic that already lives in SyteLine (an extension class method that releases a credit hold with its own checks, a stored procedure that moves stock in one transaction) is safer to call than to rebuild from raw updates. List those methods in a registry and the server offers each one as a typed tool. Nothing is offered unless it is listed.

```json
{ "tools": [
  { "name": "ue_release_credit_hold", "ido": "ue_CreditTools", "method": "ReleaseHoldSp",
    "description": "Release a customer's credit hold after checking open AR against the limit.",
    "access": "write", "preview": "Preview", "profiles": ["full"],
    "parameters": { "CustNum": { "required": true, "description": "Customer number" } } }
] }
```

- At startup the server reads each method's parameters from `IdoMethodParameters`, so the tool passes them in the order and direction the deployed method declares. An entry whose method is missing, or whose name is not a plain identifier, is left out and logged.
- `access` is `read` or `write`; anything not `read` is treated as a write: hidden on read-only servers, limited to `SYTELINE_WRITE_IDOS`, and confirmed when `SYTELINE_CONFIRM_WRITES` is on. A custom load method can still write, so declare `read` only when you know it does not.
- `preview` names an input that, set to 1, makes the method report what it would change without committing. Such tools preview by default; the model passes `preview: false` to commit.
- `profiles` limits a tool to some profiles. The IDO allow and deny lists apply as for any other tool.
- `SYTELINE_TOOLS_IDO` reads the same fields from an IDO (`ToolName`, `IdoName`, `MethodName`, `Description`, `Access`, `Profiles`, `ParameterNotes` as JSON, `PreviewParameter`, `Active`), so the list can ship in an extension bundle with the methods. In HTTP `user` and `oauth` modes it needs the service login to read it at startup.
- Descriptions come from whoever writes the registry; the model is told to treat them as descriptions, not instructions.

## Security

What the server does to keep SyteLine and your credentials safe, and what is still open. Report a security problem privately to the maintainer rather than in a public issue.

**In place**

| Area | Protection | Since |
|---|---|---|
| Credentials | The SyteLine URL, login and token come only from the server's environment. No tool takes a URL, password or token, so the model never sees one and can't redirect the token to another host. The password goes in a header, never a URL; logs go to stderr and never include it. | v2.1.0 |
| Write safety | Read tools are marked read-only and write tools destructive. `SYTELINE_READ_ONLY` or the `read-only` profile removes every write tool. `SYTELINE_CONFIRM_WRITES` asks a person before each write, and a declined write saves nothing. | v2.1.0 |
| Per-user identity | Over HTTP, each person signs in as themselves: their own SyteLine login (`user`), an Infor bearer token (`passthrough`) or company single sign-on (`oauth`). SyteLine's own permissions apply per person. | this branch |
| Single sign-on | Tokens are checked against the identity provider's keys, issuer, audience and expiry; roles map to profiles, and a user with no mapped role is refused. The token is never forwarded to SyteLine: it is exchanged for a SyteLine token (RFC 8693 or Entra on-behalf-of) or a shared service session acts for the user, as the MCP 2026-07-28 authorization spec requires. The server publishes RFC 9728 protected-resource metadata. | this branch |
| Access policy | Allow and deny lists for IDOs, write IDOs, methods and events, a cap on rows per write, and role profiles. Read-only unless a profile allows writes. User, password, security and connection IDOs are always denied, and password, secret and token fields always hidden. | this branch |
| Hidden fields | `SYTELINE_HIDE_PROPERTIES` keeps fields such as cost out of every result, and refuses filters, sorts and writes that name them. | this branch |
| Audit log | One JSON line per call: user, tool, redacted arguments, outcome, approval and timing. | this branch |
| HTTP hardening | Host and Origin checks, optional TLS, plain HTTP refused off localhost unless allowed, API key required for `service` mode. Failed sign-ins are throttled (5 per user name and 20 per address in 15 minutes, then `429` without asking SyteLine) and written to stderr and the audit log as `http_sign_in`. | this branch |
| Desktop bundle | The password is kept in the OS keychain; the bundle defaults to the `read-only` profile with approval before every change. | this branch |

The server defaults to the `read-only` profile. Existing setups that write need `SYTELINE_PROFILE=full` (or a role profile) from v2.2.0 on.

**Still open**

- Single sign-on has been tested with a local identity provider, not yet with Entra ID or Okta. The Infor API Gateway path (`passthrough`) is untested without an Infor OS tenant.
- Least-privilege use has not been demonstrated on a live system: the test sandbox can't license a new user, so live tests ran as an administrator. Use a limited SyteLine user in production.
- Prompt injection: text stored in SyteLine (notes, descriptions, documents) reaches the model. Read-only profiles, approvals and write allowlists limit what it can do; they don't remove the risk.
- IDO methods return whatever they return, so field hiding can't cover them. Keep methods that expose hidden fields off the allow list.
- Field hiding matches property names. It is a convenience on top of SyteLine's own property security, not a replacement for it: check the IDOs your users reach for cost or other sensitive values under other names.
- Clients that can't show approval prompts can't write when approvals are on (writes fail safely).
- No releases are published yet. The release workflow adds npm provenance once they are; there is no SBOM yet.

## Hardening checklist

1. Give the assistant a SyteLine user (or each person their own) with only the permissions it needs. The policy narrows further; it cannot widen.
2. Start read-only (the default). Move to a role profile, and keep `SYTELINE_CONFIRM_WRITES=true`, once you trust the setup.
3. Turn on `SYTELINE_AUDIT_LOG` and ship it to your log system.
4. Over HTTP: TLS always, `SYTELINE_HTTP_ALLOWED_HOSTS` set to your host name, `oauth`, `user` or `passthrough` sign-in rather than `service`, and a long random `SYTELINE_HTTP_API_KEY` if you do use `service`.
5. Never commit `.env`. The Docker image and desktop bundle leave it out.

## Docs

- [Admin guide](docs/ADMIN-GUIDE.md): choosing a sign-in mode and profile, what is blocked and why, granting personal data, and what to check before go-live.
- [User guide](docs/USER-GUIDE.md): for the people asking the questions. What to ask, what the assistant can't see or change, and what to do when it says no.
- [Quickstart](docs/QUICKSTART.md): build it, add it to Claude Desktop or Claude Code, and prompts to try.
- [Overview](docs/overview.html): a plain-English page about what it does, for sharing.
- [Showcase](docs/showcase.html): ten SyteLine jobs run live against Infor's demo company.

## Development

```bash
npm run dev        # run from source with tsx
npm test           # in-memory MCP client tests against a mocked SyteLine
npm run typecheck
npm run inspect    # MCP Inspector against the built server
npm run bundle     # build syteline-mcp-server.mcpb
npm run eval       # evaluation cases against a live SyteLine, compared with evals/baseline.json
node scripts/call-tools.mjs syteline_list_configurations   # call tools on the built server (also takes a plan.json)
```

`src/syteline/client.ts` holds all HTTP, auth and error handling, and sends a session's requests one at a time (Mongoose ends a session that gets overlapping requests). Tools live in `src/tools/` (`business.ts`, `read.ts`, `write.ts`, `files.ts`); the access policy is `src/policy.ts`, the audit log `src/audit.ts`, the HTTP transport `src/http.ts`, OAuth token checks `src/oauth.ts`. `ReferenceDocs/` has the IDORequestService Swagger spec and a Postman collection. [ROADMAP.md](ROADMAP.md) tracks what's next.

**Evaluation set.** `evals/cases.json` holds business questions (order status, promise dates, late orders, credit, purchasing) and policy checks (refused user tables, hidden cost), each as a tool call with the answer fields worth pinning. `npm run eval` runs them against the SyteLine in `.env` and compares with `evals/baseline.json`; run it before a release, and after changing a tool or its description. `npm run eval -- --update` records new answers; review the diff before committing it. The baseline is for Infor's demo company (JTDEMO_DALS), so it only matches that data.

**Releasing.** Set the version in `package.json`, `manifest.json`, `server.json` and `src/server.ts` (`npm run check-version` checks they agree), then push a tag such as `v2.3.0`. The release workflow tests, builds the `.mcpb` bundle and attaches it to a GitHub release, publishes to npm with provenance when the `NPM_TOKEN` secret is set, and publishes `server.json` to the MCP registry when the `PUBLISH_MCP_REGISTRY` variable is `true`.

## License

MIT
