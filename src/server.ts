import { McpServer } from '@modelcontextprotocol/server';
import type { SytelineConfig } from './config.js';
import { SytelineClient } from './syteline/client.js';
import { registerReadTools } from './tools/read.js';
import { registerWriteTools } from './tools/write.js';
import { registerFileTools } from './tools/files.js';
import { registerBusinessTools } from './tools/business.js';
import { registerOperationsTools } from './tools/operations.js';
import { registerTaskTools } from './tools/tasks.js';
import { registerInsightTools } from './tools/insights.js';
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';
import { discoveredTools, registerDiscoveredTools } from './discovered.js';

export const SERVER_NAME = 'syteline-mcp-server';
export const SERVER_VERSION = '2.10.0';

// A small ledger-and-gear mark, inline so the server needs no hosting for its icon.
const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f4e79"/>' +
  '<path d="M16 18h24M16 28h18M16 38h12" stroke="#fff" stroke-width="5" stroke-linecap="round"/>' +
  '<circle cx="45" cy="44" r="9" fill="none" stroke="#9fd3ff" stroke-width="5"/></svg>';
const ICON = { src: `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString('base64')}`, mimeType: 'image/svg+xml', sizes: ['any'] };

const INSTRUCTIONS = `Tools for a SyteLine / CloudSuite Industrial ERP through its Mongoose IDO REST API.
The server signs in by itself; there is no login step.

Common questions have their own tools, which take care of the IDOs and their quirks: syteline_order_status (where is an order), syteline_stock_check (can we ship an item, and when), syteline_late_orders (what is late), syteline_customer_credit (credit, AR balance and aging), syteline_late_purchase_orders (which POs to expedite), syteline_job_status (job progress, shortages and WIP), syteline_shipment_tracking (what shipped and its tracking), syteline_background_task_status (did a report or utility run, and did it fail; health for failure rates and run times), syteline_price_lookup (what a customer pays), syteline_credit_check (would an order exceed credit), syteline_finance_summary (AR and AP to-do counts), syteline_planning_exceptions (what the plan says is late or not needed). Prefer them, and use the IDO tools below for anything else.

Working with IDOs:
- Data lives in IDO collections. Standard ones are prefixed SL: SLItems, SLItemwhses, SLCustomers, SLVendors, SLCos (order headers), SLCoitems (order lines), SLPos, SLPoitems, SLJobs, SLJobmatls, SLItemLocs. IDO and property names are case-sensitive.
- Unsure of property names? Call syteline_get_ido_info before querying.
- syteline_load_collection takes a SQL WHERE fragment over property names. Quote strings with single quotes, use 1/0 for flags and 'YYYYMMDD' for dates. No comments or semicolons.
- Key fields such as CustNum, VendNum, CoNum, PoNum and Job are stored right-justified with leading spaces, so CoNum = '3971' finds nothing. Match them with (CoNum = '3971' OR CoNum LIKE '% 3971'). A row that "doesn't exist" usually means the key wasn't padded.
- Ask only for the properties you need and page with the bookmark rather than raising recordCap.
- IDO descriptions are also available as resources (syteline://ido/{ido}), and the prompts customer_order_review and item_snapshot cover common lookups.

Changing data:
- Load the row first. syteline_update_collection needs each row's _ItemId to update or delete it.
- Writes run IDO business logic and table triggers, but not the form's own scripts (defaults such as price lookup or converted quantities that the form fills in). Prefer changing existing rows to inserting new ones. Confirm with the user before deleting, changing many rows, or calling a method or event you are unsure about.
- syteline_submit_background_task queues a report or utility on the task server and returns a task number at once; follow it with syteline_background_task_status. Utilities can post or purge data, so say what a task does before submitting it.`;

export interface CreateServerOptions {
  /** Override the client, e.g. with a mocked fetch in tests. */
  client?: SytelineClient;
}

/** Something registered on the server that can be taken off again (a tool, resource or prompt). */
export interface Removable {
  remove(): void;
}

/** The server's identity and instructions, without any tools yet. */
export function createBareServer(config: SytelineConfig | undefined, extraInstructions: string[] = []): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'SyteLine ERP',
      description: 'Query and update Infor SyteLine / CloudSuite Industrial through the Mongoose IDO REST API.',
      websiteUrl: 'https://github.com/JasonTiraDev/Syteline-MCP',
      icons: [ICON]
    },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true }, completions: {} },
      instructions: [
        INSTRUCTIONS,
        config?.readOnly ? 'This server is in read-only mode; tools that change data are not available.' : '',
        config?.policy.summary
          ? `An access policy limits what you can use (${config.policy.summary}). A refusal from it is final; tell the user rather than working around it.`
          : '',
        ...extraInstructions
      ]
        .filter(Boolean)
        .join('\n\n')
    }
  );
  // Tools, resources and prompt handlers are set up by the capabilities above. Completions are
  // otherwise set up on the first completable resource, which after a connection switch comes too
  // late (capabilities can't change once connected), so set them up now.
  (server as unknown as { setCompletionRequestHandler?: () => void }).setCompletionRequestHandler?.();
  return server;
}

export function createServer(config: SytelineConfig, options: CreateServerOptions = {}): McpServer {
  const client = options.client ?? new SytelineClient(config);
  const server = createBareServer(config);
  registerAll(server, config, client);
  return server;
}

/**
 * Registers every SyteLine tool, resource and prompt for this connection, and returns handles to
 * take them all off again: how the settings page switches a running server to a new connection.
 */
export function registerAll(server: McpServer, config: SytelineConfig, client: SytelineClient): Removable[] {
  const handles: Removable[] = [];
  const recording = new Proxy(server, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function' && (prop === 'registerTool' || prop === 'registerResource' || prop === 'registerPrompt')) {
        return (...args: unknown[]) => {
          const handle = (value as (...a: unknown[]) => Removable).apply(target, args);
          handles.push(handle);
          return handle;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  registerOn(recording, config, client);
  return handles;
}

function registerOn(server: McpServer, config: SytelineConfig, client: SytelineClient): void {
  registerReadTools(server, client);
  registerBusinessTools(server, client);
  registerOperationsTools(server, client);
  registerInsightTools(server, client);
  registerFileTools(server, client, { includeWrites: !config.readOnly });
  registerTaskTools(server, client, { includeSubmit: !config.readOnly });
  if (!config.readOnly) registerWriteTools(server, client);
  registerDiscoveredTools(server, client, discoveredTools());
  registerResources(server, client);
  registerPrompts(server, client);
}
