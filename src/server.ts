import { McpServer } from '@modelcontextprotocol/server';
import type { SytelineConfig } from './config.js';
import { SytelineClient } from './syteline/client.js';
import { registerReadTools } from './tools/read.js';
import { registerWriteTools } from './tools/write.js';
import { registerFileTools } from './tools/files.js';

export const SERVER_NAME = 'syteline-mcp-server';
export const SERVER_VERSION = '2.0.0';

const INSTRUCTIONS = `Tools for a SyteLine / CloudSuite Industrial ERP through its Mongoose IDO REST API.
The server signs in by itself; there is no login step.

Working with IDOs:
- Data lives in IDO collections. Standard ones are prefixed SL: SLItems, SLItemwhses, SLCustomers, SLVendors, SLCos (order headers), SLCoitems (order lines), SLPos, SLPoitems, SLJobs, SLJobmatls, SLItemLocs. IDO and property names are case-sensitive.
- Unsure of property names? Call syteline_get_ido_info before querying.
- syteline_load_collection takes a SQL WHERE fragment over property names. Quote strings with single quotes, use 1/0 for flags and 'YYYY-MM-DD' for dates.
- Ask only for the properties you need and page with the bookmark rather than raising recordCap.

Changing data:
- Load the row first. syteline_update_collection needs each row's _ItemId to update or delete it.
- Writes run IDO business logic, as if the user saved the form. Confirm with the user before deleting, changing many rows, or calling a method or event you are unsure about.`;

export interface CreateServerOptions {
  /** Override the client, e.g. with a mocked fetch in tests. */
  client?: SytelineClient;
}

export function createServer(config: SytelineConfig, options: CreateServerOptions = {}): McpServer {
  const client = options.client ?? new SytelineClient(config);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, title: 'SyteLine ERP' },
    {
      capabilities: { tools: {} },
      instructions: config.readOnly
        ? `${INSTRUCTIONS}\n\nThis server is in read-only mode (SYTELINE_READ_ONLY); tools that change data are not available.`
        : INSTRUCTIONS
    }
  );

  registerReadTools(server, client);
  registerFileTools(server, client, { includeWrites: !config.readOnly });
  if (!config.readOnly) registerWriteTools(server, client);

  return server;
}
