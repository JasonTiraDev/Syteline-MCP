#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, plainHttpWarning, type SytelineConfig } from './config.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { SytelineClient } from './syteline/client.js';
import { log } from './log.js';
import { createAuditSink } from './audit.js';
import { ClientPool, createHttpHandler, loadHttpOptions, serveHttp, type HttpOptions } from './http.js';

// Load .env from the package root, quietly: dotenv's banner would go to stdout.
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(packageRoot, '.env'), quiet: true });

const useHttp = process.argv.includes('--http') || process.env.SYTELINE_TRANSPORT?.trim().toLowerCase() === 'http';

/** HTTP modes where the server signs in to SyteLine with its own login. */
const usesServiceLogin = (o: HttpOptions) => o.auth === 'service' || (o.auth === 'oauth' && o.oauth?.syteline === 'service');

let config: SytelineConfig;
let httpOptions: HttpOptions | undefined;
try {
  httpOptions = useHttp ? loadHttpOptions(process.env) : undefined;
  config = loadConfig(process.env, { requireCredentials: !httpOptions || usesServiceLogin(httpOptions) });
} catch (error) {
  log(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const audit = createAuditSink(config.auditLog);
const httpWarning = plainHttpWarning(config.baseUrl);
if (httpWarning) log(httpWarning);
if (config.policy.hideProperties.patterns.length && config.policy.allowMethods.test('Any.Name') && !config.readOnly) {
  log('Note: every IDO method is allowed, and method results are not filtered for hidden properties. Set SYTELINE_ALLOW_METHODS to the methods the assistant needs.');
}
const policyNote = `${config.readOnly ? ', read-only' : ''}${config.policy.summary ? `, policy: ${config.policy.summary}` : ''}${config.auditLog ? `, audit: ${config.auditLog}` : ''}`;
let close: () => Promise<void>;

if (httpOptions) {
  const pool = new ClientPool(config, audit);
  const serviceClient = usesServiceLogin(httpOptions) ? new SytelineClient(config, globalThis.fetch, { audit }) : undefined;
  // Each access profile's policy, for oauth mode, where a user's roles pick the profile.
  const profileConfigs = new Map<string, SytelineConfig>();
  const configForProfile = (profile: string) => {
    let found = profileConfigs.get(profile);
    if (!found) {
      found = loadConfig({ ...process.env, SYTELINE_PROFILE: profile }, { requireCredentials: false, roleProfile: true });
      profileConfigs.set(profile, found);
    }
    return found;
  };
  const handler = createHttpHandler(config, httpOptions, { pool, serviceClient, configForProfile, audit });
  const served = await serveHttp(handler, httpOptions);
  if (httpOptions.oauth?.syteline === 'exchange') {
    log('Token exchange (SYTELINE_OAUTH_SYTELINE=exchange) is experimental: it has not been tested with a real identity provider and Infor ION API. SYTELINE_OAUTH_SYTELINE=service is the tested choice.');
  }
  if (httpOptions.auth === 'passthrough') {
    log('Passthrough sign-in sends callers\' tokens to SyteLine unchecked. Run it only behind a gateway that has already authenticated them; SYTELINE_HTTP_AUTH=oauth is the MCP-standard choice.');
  }
  close = served.close;
  const scheme = httpOptions.tlsCert ? 'https' : 'http';
  log(
    `${SERVER_NAME} v${SERVER_VERSION} on ${scheme}://${httpOptions.host}:${served.port}${httpOptions.path} (${httpOptions.auth} sign-in${httpOptions.oauth ? ` via ${httpOptions.oauth.issuer}, SyteLine by ${httpOptions.oauth.syteline}` : ''}), ${config.baseUrl} (${config.configName})${policyNote}`
  );
} else {
  // One client for the process so every connection shares the cached session token.
  const client = new SytelineClient(config, globalThis.fetch, { audit });
  const handle = serveStdio(() => createServer(config, { client }));
  close = () => handle.close();
  log(`${SERVER_NAME} v${SERVER_VERSION} on stdio, ${config.baseUrl} (${config.configName})${policyNote}`);
}

const shutdown = async () => {
  await close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
