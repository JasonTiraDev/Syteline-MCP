#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { SytelineClient } from './syteline/client.js';
import { log } from './log.js';
import { createAuditSink } from './audit.js';

// Load .env from the package root, quietly: dotenv's banner would go to stdout.
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(packageRoot, '.env'), quiet: true });

let config;
try {
  config = loadConfig();
} catch (error) {
  log(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// One client for the process so every connection shares the cached session token.
const client = new SytelineClient(config, globalThis.fetch, { audit: createAuditSink(config.auditLog) });
const handle = serveStdio(() => createServer(config, { client }));
log(`${SERVER_NAME} v${SERVER_VERSION} on stdio, ${config.baseUrl} (${config.configName})${config.readOnly ? ', read-only' : ''}`);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
