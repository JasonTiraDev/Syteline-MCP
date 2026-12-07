#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { plainHttpWarning, type SytelineConfig } from '../config.js';
import { SytelineClient } from '../syteline/client.js';
import { SERVER_VERSION } from '../server.js';
import { createAuditSink } from '../audit.js';
import { log } from '../log.js';
import { configRefusal, createDevServer, DEV_SERVER_NAME, isSandbox, loadDevConfig, loadDevSettings, type DevSettings } from './server.js';

// The same .env as the business server, from the package root. dotenv stays quiet: stdout is the protocol.
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
dotenv.config({ path: path.join(packageRoot, '.env'), quiet: true });

let config: SytelineConfig;
let settings: DevSettings;
try {
  settings = loadDevSettings(process.env);
  config = loadDevConfig(process.env);
} catch (error) {
  log(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const audit = createAuditSink(config.auditLog);
const client = new SytelineClient(config, globalThis.fetch, { audit });

// Direct: a SyteLine user and password. ION: the .ionapi file, with the configuration looked up when not set.
try {
  if (config.connection === 'ion' && !config.configName) {
    config.configName = await client.discoverConfiguration();
    log(`Using Mongoose configuration ${config.configName}, the one the gateway lists for tenant ${config.ion?.tenant}`);
  }
  const refusal = configRefusal(settings, config.configName);
  if (refusal) {
    log(`Configuration error: ${refusal}`);
    process.exit(1);
  }
  await client.signIn();
} catch (error) {
  log(`Sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const warning = plainHttpWarning(config.baseUrl);
if (warning) log(warning);
const writes = isSandbox(settings, config.configName);
const handle = serveStdio(() => createDevServer(config, settings, { client }));
log(
  `${DEV_SERVER_NAME} v${SERVER_VERSION} on stdio, ${config.baseUrl} (${config.configName}${config.connection === 'ion' ? ', via ION API gateway' : ''}), ${writes ? 'sandbox: write tools on' : 'read-only (not in SYTELINE_DEV_SANDBOX)'}, SDK ${settings.sdkPath ?? 'not set'}, work folder ${settings.workdir}`
);

const shutdown = async () => {
  await handle.close();
  await client.signOut();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
