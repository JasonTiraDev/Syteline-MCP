# SyteLine MCP Server

An [MCP](https://modelcontextprotocol.io) server that lets AI assistants query and update a SyteLine / CloudSuite Industrial ERP through the Mongoose IDO REST API (`IDORequestService`).

- Built on the MCP TypeScript SDK v2. It speaks the stateless 2026-07-28 protocol and older (2025) clients.
- Signs in on its own from environment variables. Credentials never pass through the model.
- Read tools are marked read-only, so clients can auto-approve them. Write tools are marked destructive, so clients ask first.
- Read-only mode (`SYTELINE_READ_ONLY=true`) removes every tool that writes. Confirm mode (`SYTELINE_CONFIRM_WRITES=true`) makes every write ask the user first.
- Cancelling a tool call in the client stops the SyteLine request behind it.

## Tools

| Tool | What it does | Kind |
|---|---|---|
| `syteline_load_collection` | Query rows from an IDO with filter, sort, paging | read |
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

Results come back as structured content (with an output schema) and as JSON text. Errors come back as `isError` results with a message saying what to fix. A method that returns a non-zero code is reported as an error with SyteLine's message.

## Resources and prompts

| Name | What it is |
|---|---|
| `syteline://ido/{ido}` | An IDO's properties, keys and sub-collections as JSON. IDO names complete as you type. |
| `syteline://configurations` | The configuration in use and every configuration on the server |
| `customer_order_review` prompt | Summarize a customer's open orders and lines. The customer number completes from SLCustomers. |
| `item_snapshot` prompt | Setup, stock by warehouse, and open demand and supply for an item. The item completes from SLItems. |

The prompts only read data. Resource results carry a 10-minute cache hint.

## Setup

Requires Node.js 20.3 or later.

```bash
npm install
npm run build
```

Configure with environment variables, either in a `.env` file (see [.env.example](.env.example)) or in your MCP client's config:

| Variable | Required | Default | Notes |
|---|---|---|---|
| `SYTELINE_BASE_URL` | yes | | e.g. `https://erp.example.com/IDORequestService/ido`. On-prem servers often serve plain `http://`, which works too (`BASE_URL` also accepted) |
| `SYTELINE_CONFIG` | yes | `SL_PROD` | Mongoose configuration name |
| `SYTELINE_USERNAME`, `SYTELINE_PASSWORD` | yes* | | *or `SYTELINE_TOKEN` |
| `SYTELINE_READ_ONLY` | | `false` | `true` hides all write tools |
| `SYTELINE_CONFIRM_WRITES` | | `false` | `true` asks the user to approve each write. Needs a client that supports elicitation; others get an error instead of the write |
| `SYTELINE_DEFAULT_RECORD_CAP` | | `100` | rows per query when none is given |
| `SYTELINE_MAX_RECORD_CAP` | | `1000` | upper limit per query |
| `SYTELINE_TOKEN_TTL_MINUTES` | | `20` | token refresh interval |
| `SYTELINE_TIMEOUT_SECONDS` | | `60` | per request |
| `SYTELINE_MAX_DOWNLOAD_MB` | | `10` | largest file download |
| `SYTELINE_AUTH_SCHEME` | | none | prefix for the `Authorization` header, if a gateway needs one |

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "syteline": {
      "command": "node",
      "args": ["/path/to/Syteline-MCP/dist/index.js"],
      "env": {
        "SYTELINE_BASE_URL": "https://erp.example.com/IDORequestService/ido",
        "SYTELINE_CONFIG": "SL_PROD",
        "SYTELINE_USERNAME": "svc_mcp",
        "SYTELINE_PASSWORD": "..."
      }
    }
  }
}
```

Use a SyteLine user with only the permissions the assistant should have. Start with `SYTELINE_READ_ONLY=true` until you trust the setup.

## Development

```bash
npm run dev        # run from source with tsx
npm test           # in-memory MCP client tests against a mocked SyteLine
npm run typecheck
npm run inspect    # MCP Inspector against the built server
node scripts/call-tools.mjs syteline_list_configurations   # call tools on the built server (also takes a plan.json)
```

`src/syteline/client.ts` holds all HTTP, auth and error handling. Tools live in `src/tools/` (`read.ts`, `write.ts`, `files.ts`). `ReferenceDocs/` has the IDORequestService Swagger spec and a Postman collection.

## License

MIT
