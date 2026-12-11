/**
 * The stdio server's live connection, and the settings page that changes it.
 *
 * A stdio server can't restart itself: the MCP client (Claude Desktop) started it and talks to it
 * over its stdin and stdout, so a new process would be a dead connection. Instead the connection is
 * switched in place. The new values are signed in with first; only when that works are the old
 * tools taken off and the new ones registered, and the client is told the tool list changed.
 * Until then the old connection keeps working.
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/server';
import { loadConfig, plainHttpWarning, type SytelineConfig } from '../config.js';
import { SytelineClient } from '../syteline/client.js';
import { createAuditSink } from '../audit.js';
import { initDiscoveredTools } from '../discovered.js';
import { log } from '../log.js';
import { registerAll, type Removable } from '../server.js';
import { cleanSpec, connectionEnv, mergeWithSaved, persistSpec, readJson, removeFile, settingsDir, viewOf, writePrivate, type ConnectionSpec, type ConnectionView } from './store.js';
import { autoOpenAllowed, openInBrowser, startSettingsServer, type SettingsBackend, type SettingsServer, type SettingsState, type TestResult } from './web.js';

export const SETTINGS_TOOL = 'syteline_settings';

interface Live {
  config: SytelineConfig;
  client: SytelineClient;
}

/** Builds the config for these values and signs in, so a wrong value fails here and not on a tool call. */
export async function connect(env: NodeJS.ProcessEnv, signInNow = true, fetchImpl: typeof fetch = globalThis.fetch): Promise<Live> {
  const config = loadConfig(env);
  const client = new SytelineClient(config, fetchImpl, { audit: createAuditSink(config.auditLog) });
  if (config.connection === 'ion' && !config.configName) {
    config.configName = await client.discoverConfiguration();
  } else if (signInNow) {
    await client.signIn();
  }
  return { config, client };
}

const describe = (c: SytelineConfig) => `${c.configName} at ${c.connection === 'ion' ? `${c.ion?.gatewayUrl} (ION API gateway, tenant ${c.ion?.tenant})` : c.baseUrl}`;

export class StdioRuntime implements SettingsBackend {
  readonly page = {
    title: 'SyteLine MCP connection',
    subtitle: 'Where this server connects. Saving signs in first, then switches the running server over; Claude keeps working.',
    multi: false,
    devFields: false,
    removeLabel: 'Forget saved connection'
  };
  private live: Live | undefined;
  private problem: string | undefined;
  private server: McpServer | undefined;
  private handles: Removable[] = [];
  private web: SettingsServer | undefined;
  private signedIn = false;
  readonly dir: string;
  readonly file: string;

  /** @param baseEnv the environment before saved settings: .env, or what Claude Desktop passes from the extension's settings. */
  constructor(
    private readonly baseEnv: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch = globalThis.fetch
  ) {
    this.dir = settingsDir(baseEnv, 'syteline-mcp');
    this.file = path.join(this.dir, 'connection.json');
  }

  get enabled(): boolean {
    return !/^(0|false|no|off)$/i.test(this.baseEnv.SYTELINE_SETTINGS_UI?.trim() ?? '');
  }

  /** The saved connection, if the settings page has saved one. */
  saved(): ConnectionSpec | undefined {
    if (!this.enabled) return undefined;
    const raw = readJson(this.file);
    return raw === undefined ? undefined : cleanSpec({ ...(raw as object), name: 'default' }, this.file);
  }

  /** The connection as .env (or the extension's settings) describes it, for the page and for keeping a password. */
  private envSpec(): ConnectionSpec {
    const e = this.baseEnv;
    const ion = e.SYTELINE_CONNECTION?.trim().toLowerCase() === 'ion' || (!e.SYTELINE_CONNECTION?.trim() && Boolean(e.SYTELINE_IONAPI_FILE?.trim() || e.SYTELINE_IONAPI_JSON?.trim()));
    return {
      name: 'default',
      connection: ion ? 'ion' : 'direct',
      baseUrl: e.SYTELINE_BASE_URL || e.BASE_URL || undefined,
      config: e.SYTELINE_CONFIG || undefined,
      username: e.SYTELINE_USERNAME || undefined,
      password: e.SYTELINE_PASSWORD || undefined,
      ionapiFile: e.SYTELINE_IONAPI_FILE || undefined,
      ionapiJson: e.SYTELINE_IONAPI_JSON || undefined
    };
  }

  /** The environment the server runs with: the base, with saved settings on top. */
  env(): NodeJS.ProcessEnv {
    const saved = this.saved();
    return saved ? connectionEnv(this.baseEnv, saved) : { ...this.baseEnv };
  }

  /**
   * First connection at startup. Never exits: with no working connection the server still starts,
   * offering only the settings tool, and opens the settings page.
   */
  async start(): Promise<Live | undefined> {
    let env: NodeJS.ProcessEnv;
    try {
      env = this.env();
    } catch (error) {
      this.problem = `Saved settings in ${this.file} can't be used: ${error instanceof Error ? error.message : String(error)}`;
      return undefined;
    }
    try {
      // Direct sign-in waits for the first tool call, as before; the gateway signs in now so a bad file shows at once.
      const live = await connect(env, false, this.fetchImpl);
      if (live.config.connection === 'ion') {
        await live.client.signIn();
        this.signedIn = true;
      }
      Object.assign(process.env, env);
      if (live.config.connection === 'ion') process.env.SYTELINE_CONFIG = live.config.configName;
      await initDiscoveredTools(env, live.client);
      this.live = live;
      const warning = plainHttpWarning(live.config.baseUrl);
      if (warning) log(warning);
      return live;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }

  get config(): SytelineConfig | undefined {
    return this.live?.config;
  }

  get startupProblem(): string | undefined {
    return this.problem;
  }

  /** Called once by the stdio factory with the server instance it serves. */
  attach(server: McpServer): void {
    this.server = server;
    if (this.enabled) this.registerSettingsTool(server);
    if (this.live) this.handles = registerAll(server, this.live.config, this.live.client);
  }

  private registerSettingsTool(server: McpServer) {
    server.registerTool(
      SETTINGS_TOOL,
      {
        title: 'SyteLine connection settings',
        description:
          'Opens the page where the user sets which SyteLine server this connects to: URL, configuration, user and password, or a .ionapi file for the ION API gateway. Use it when the user wants to change the connection, or when sign-in fails. It returns a private link for the user; give it to them and do not open it yourself.',
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async () => {
        const url = await this.openPage(autoOpenAllowed(this.baseEnv));
        return {
          content: [
            {
              type: 'text' as const,
              text: `The settings page is open in the user's browser. If it didn't open, give them this link: ${url}\nIt works only on this computer, until the server restarts. ${this.live ? `Now connected to ${describe(this.live.config)}.` : `No working connection yet${this.problem ? `: ${this.problem}` : ''}.`}`
            }
          ]
        };
      }
    );
  }

  /** Starts the page (once) and returns its link; opens it in the browser when asked. */
  async openPage(open: boolean): Promise<string> {
    this.web ??= await startSettingsServer(this, this.baseEnv);
    if (open) openInBrowser(this.web.url);
    return this.web.url;
  }

  /** `--settings`: only the page, for setting up before the server is added to Claude. Runs until stopped. */
  async serveStandalone(): Promise<string> {
    this.web = await startSettingsServer(this, this.baseEnv, { keepAlive: true });
    openInBrowser(this.web.url);
    return this.web.url;
  }

  /** At startup with no working connection: say where to fix it, and open the page unless told not to. */
  async offerSetup(): Promise<void> {
    if (!this.enabled) return;
    const url = await this.openPage(autoOpenAllowed(this.baseEnv));
    log(`No working SyteLine connection (${this.problem}). Set one up at ${url}`);
  }

  // ---- SettingsBackend ----

  async state(): Promise<SettingsState> {
    const saved = this.saved();
    const view: ConnectionView = { ...viewOf(saved ?? this.envSpec()), saved: Boolean(saved) };
    return {
      connections: [view],
      connected: Boolean(this.live),
      status: this.live
        ? `${this.signedIn ? 'Connected to' : 'Set to'} ${describe(this.live.config)}${this.signedIn ? '' : ' (signs in on first use)'}, from ${saved ? 'saved settings' : 'the .env file or the extension settings'}.`
        : `Not connected: ${this.problem ?? 'no connection set up yet'}`,
      savedTo: this.file
    };
  }

  private merged(spec: ConnectionSpec): ConnectionSpec {
    return mergeWithSaved({ ...spec, name: 'default' }, this.saved() ?? this.envSpec());
  }

  async test(spec: ConnectionSpec): Promise<TestResult> {
    try {
      const live = await connect(connectionEnv(this.baseEnv, this.merged(spec)), true, this.fetchImpl);
      await live.client.signOut();
      return { ok: true, message: `Signed in to ${describe(live.config)}. Nothing was saved yet.`, configName: live.config.configName };
    } catch (error) {
      return { ok: false, message: `Sign-in failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  async save(spec: ConnectionSpec): Promise<TestResult> {
    const merged = this.merged(spec);
    let live: Live;
    try {
      live = await connect(connectionEnv(this.baseEnv, merged), true, this.fetchImpl);
    } catch (error) {
      return { ok: false, message: `Not saved. Sign-in failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    const { name: _name, ...toSave } = persistSpec(merged, this.dir);
    writePrivate(this.file, `${JSON.stringify(toSave, null, 2)}\n`);
    await this.swap(live, connectionEnv(this.baseEnv, { ...toSave, name: 'default' }));
    return { ok: true, message: `Saved and applied. Claude is now connected to ${describe(live.config)}; no restart needed.`, configName: live.config.configName };
  }

  async remove(): Promise<TestResult> {
    const saved = this.saved();
    if (!saved) return { ok: false, message: 'There is no saved connection to forget.' };
    removeFile(this.file);
    const ionFile = path.join(this.dir, 'default.ionapi');
    if (saved.ionapiFile === ionFile && existsSync(ionFile)) removeFile(ionFile);
    try {
      const live = await connect({ ...this.baseEnv }, true, this.fetchImpl);
      await this.swap(live, { ...this.baseEnv });
      return { ok: true, message: `Forgot the saved connection. Back to the .env file or extension settings: ${describe(live.config)}.` };
    } catch (error) {
      await this.disconnect(error instanceof Error ? error.message : String(error));
      return { ok: true, message: `Forgot the saved connection. The .env file or extension settings don't give a working connection (${this.problem}), so set one up here.` };
    }
  }

  /** Takes the old connection's tools off, registers the new one's, and signs the old one out. */
  private async swap(live: Live, env: NodeJS.ProcessEnv): Promise<void> {
    const old = this.live;
    for (const h of this.handles) h.remove();
    this.handles = [];
    Object.assign(process.env, env);
    for (const key of ['SYTELINE_IONAPI_FILE', 'SYTELINE_IONAPI_JSON', 'SYTELINE_TOKEN', 'SYTELINE_CONFIG', 'SYTELINE_BASE_URL', 'BASE_URL']) if (env[key] === undefined) delete process.env[key];
    process.env.SYTELINE_CONFIG = live.config.configName;
    await initDiscoveredTools(env, live.client);
    this.live = live;
    this.signedIn = true;
    this.problem = undefined;
    if (this.server) this.handles = registerAll(this.server, live.config, live.client);
    await old?.client.signOut().catch(() => undefined);
    log(`Switched to ${describe(live.config)}${live.config.readOnly ? ', read-only' : ''}`);
  }

  private async disconnect(problem: string): Promise<void> {
    for (const h of this.handles) h.remove();
    this.handles = [];
    await this.live?.client.signOut().catch(() => undefined);
    this.live = undefined;
    this.problem = problem;
  }

  async close(): Promise<void> {
    await this.web?.close();
    await this.live?.client.signOut();
  }
}
