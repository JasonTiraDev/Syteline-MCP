#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, plainHttpWarning, type SytelineConfig } from './config.js';
import { createBareServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { SETTINGS_TOOL, StdioRuntime } from './settings/runtime.js';
import { initDiscoveredTools } from './discovered.js';
import { SytelineClient } from './syteline/client.js';
import { log } from './log.js';
import { createAuditSink } from './audit.js';
import { ClientPool, createHttpHandler, loadHttpOptions, serveHttp, type HttpOptions } from './http.js';

// Load .env from the package root, quietly: dotenv's banner would go to stdout.
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(packageRoot, '.env'), quiet: true });

const useHttp = process.argv.includes('--http') || process.env.SYTELINE_TRANSPORT?.trim().toLowerCase() === 'http';

if (process.argv.includes('--settings')) {
  // Only the settings page: set up or change the connection without Claude running the server.
  const runtime = new StdioRuntime({ ...process.env });
  await runtime.start();
  const url = await runtime.serveStandalone();
  log(`Settings page: ${url}  (Ctrl+C to stop)`);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
} else if (!useHttp) {
  await runStdio();
} else {
  await runHttp();
}

/**
 * stdio (Claude Desktop, Claude Code): the connection comes from saved settings, else .env or the
 * extension's settings, and the settings page can switch it while the server runs. With no working
 * connection the server still starts, offering only syteline_settings, and opens the page.
 */
async function runStdio() {
  const runtime = new StdioRuntime({ ...process.env });
  const live = await runtime.start();
  if (!live && !runtime.enabled) {
    log(`Configuration error: ${runtime.startupProblem}`);
    process.exit(1);
  }
  const config = live?.config;
  if (config?.policy.hideProperties.patterns.length && config.policy.allowMethods.test('Any.Name') && !config.readOnly) {
    log('Note: every IDO method is allowed, and method results are not filtered for hidden properties. Set SYTELINE_ALLOW_METHODS to the methods the assistant needs.');
  }
  const handle = serveStdio(() => {
    const server = createBareServer(config, [
      runtime.enabled
        ? `The connection is set on a local settings page: call ${SETTINGS_TOOL} when the user wants to change it, or when sign-in fails, and give them the link it returns.`
        : '',
      live ? '' : `No SyteLine connection works yet, so only ${SETTINGS_TOOL} is available. Call it and give the user the link; the other tools appear once they save a connection.`
    ]);
    runtime.attach(server);
    return server;
  });
  if (!live) await runtime.offerSetup();
  else log(`${SERVER_NAME} v${SERVER_VERSION} on stdio, ${config!.baseUrl} (${config!.configName}${config!.connection === 'ion' ? ', via ION API gateway' : ''})${policyNote(config!)}`);
  const shutdown = async () => {
    await handle.close();
    await runtime.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function policyNote(config: SytelineConfig) {
  return `${config.readOnly ? ', read-only' : ''}${config.policy.summary ? `, policy: ${config.policy.summary}` : ''}${config.auditLog ? `, audit: ${config.auditLog}` : ''}`;
}

async function runHttp() {
  /** HTTP modes where the server signs in to SyteLine with its own login. */
  const usesServiceLogin = (o: HttpOptions) => o.auth === 'service' || (o.auth === 'oauth' && o.oauth?.syteline === 'service');

  let config: SytelineConfig;
  let httpOptions: HttpOptions;
  try {
    httpOptions = loadHttpOptions(process.env);
    config = loadConfig(process.env, { requireCredentials: !httpOptions || usesServiceLogin(httpOptions) });
    if (config.connection === 'ion' && httpOptions?.auth === 'user') {
      throw new Error(
        'SYTELINE_HTTP_AUTH=user signs people in with their SyteLine password, which the ION API gateway does not accept. Through the gateway use service, oauth or passthrough.'
      );
    }
  } catch (error) {
    log(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const audit = createAuditSink(config.auditLog);

  // Through the gateway, the server's own login is the .ionapi file. Sign in now so a bad file fails
  // at startup, and look up the Mongoose configuration name when SYTELINE_CONFIG isn't set.
  let ionClient: SytelineClient | undefined;
  if (config.connection === 'ion' && (!httpOptions || usesServiceLogin(httpOptions))) {
    ionClient = new SytelineClient(config, globalThis.fetch, { audit });
    try {
      if (!config.configName) {
        config.configName = await ionClient.discoverConfiguration();
        process.env.SYTELINE_CONFIG = config.configName;
        log(`Using Mongoose configuration ${config.configName}, the one the gateway lists for tenant ${config.ion?.tenant}`);
      } else {
        await ionClient.signIn();
      }
    } catch (error) {
      log(`ION API sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else if (config.connection === 'ion' && !config.configName) {
    log('Configuration error: set SYTELINE_CONFIG when callers bring their own ION API tokens.');
    process.exit(1);
  }
  const httpWarning = plainHttpWarning(config.baseUrl);
  if (httpWarning) log(httpWarning);
  if (config.policy.hideProperties.patterns.length && config.policy.allowMethods.test('Any.Name') && !config.readOnly) {
    log('Note: every IDO method is allowed, and method results are not filtered for hidden properties. Set SYTELINE_ALLOW_METHODS to the methods the assistant needs.');
  }
  let close: () => Promise<void> = async () => undefined;

  if (httpOptions) {
    const pool = new ClientPool(config, audit);
    const serviceClient = usesServiceLogin(httpOptions) ? (ionClient ?? new SytelineClient(config, globalThis.fetch, { audit })) : undefined;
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
    // Customer tools from the registry; read with the service login when there is one.
    await initDiscoveredTools(process.env, serviceClient);
    const handler = createHttpHandler(config, httpOptions, { pool, serviceClient, configForProfile, audit });
    const served = await serveHttp(handler, httpOptions);
    if (httpOptions.oauth?.syteline === 'exchange') {
      log('Token exchange (SYTELINE_OAUTH_SYTELINE=exchange) is experimental: it has not been tested with a real identity provider and Infor ION API. SYTELINE_OAUTH_SYTELINE=service is the tested choice.');
    }
    if (httpOptions.auth === 'passthrough') {
      log('Passthrough sign-in sends callers\' tokens to SyteLine unchecked. Run it only behind a gateway that has already authenticated them; SYTELINE_HTTP_AUTH=oauth is the MCP-standard choice.');
    }
    close = async () => {
      await served.close();
      await serviceClient?.signOut();
    };
    const scheme = httpOptions.tlsCert ? 'https' : 'http';
    log(
      `${SERVER_NAME} v${SERVER_VERSION} on ${scheme}://${httpOptions.host}:${served.port}${httpOptions.path} (${httpOptions.auth} sign-in${httpOptions.oauth ? ` via ${httpOptions.oauth.issuer}, SyteLine by ${httpOptions.oauth.syteline}` : ''}), ${config.baseUrl} (${config.configName}${config.connection === 'ion' ? ', via ION API gateway' : ''})${policyNote(config)}`
    );
  }

  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
