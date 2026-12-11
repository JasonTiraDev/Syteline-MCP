/**
 * The local settings page: a tiny HTTP server on 127.0.0.1 that only this machine can reach,
 * behind a random token in the link. It never sends a saved password or secret back to the browser.
 *
 * Guards, since any web page in the user's browser can try to reach localhost:
 * - binds 127.0.0.1 only, on a random port unless SYTELINE_SETTINGS_PORT says otherwise;
 * - every request needs the token (the page link carries it once; the page sends it in a header);
 * - the Host header must be 127.0.0.1 or localhost (stops DNS rebinding), and a request that
 *   carries an Origin must come from the page itself (stops cross-site form posts);
 * - JSON bodies only, at most 256 KB; a strict Content-Security-Policy on the page.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { log } from '../log.js';
import { cleanSpec, type ConnectionSpec, type ConnectionView } from './store.js';
import { settingsPage, type PageOptions } from './page.js';

export interface TestResult {
  ok: boolean;
  message: string;
  /** The Mongoose configuration the sign-in used (looked up through the gateway when not given). */
  configName?: string;
}

export interface SettingsState {
  connections: ConnectionView[];
  /** What the running server is connected to now, in one line. */
  status: string;
  connected: boolean;
  /** Where the settings are saved, for the page's footer. */
  savedTo: string;
}

/** What the page drives. Each server (business, developer) brings its own. */
export interface SettingsBackend {
  page: PageOptions;
  state(): Promise<SettingsState>;
  /** Signs in with these values and signs out again; changes nothing. */
  test(spec: ConnectionSpec, previousName?: string): Promise<TestResult>;
  /** Tests, saves, and switches the running server over. Saves nothing when the test fails. */
  save(spec: ConnectionSpec, previousName?: string): Promise<TestResult>;
  /** Removes a saved connection (for the business server: back to .env or the extension's settings). */
  remove(name: string): Promise<TestResult>;
}

export interface SettingsServer {
  url: string;
  close(): Promise<void>;
}

const MAX_BODY = 256 * 1024;

export async function startSettingsServer(backend: SettingsBackend, env: NodeJS.ProcessEnv = process.env, options: { keepAlive?: boolean } = {}): Promise<SettingsServer> {
  const token = randomBytes(24).toString('base64url');
  const wanted = Number.parseInt(env.SYTELINE_SETTINGS_PORT ?? '', 10);
  const port = Number.isFinite(wanted) && wanted > 0 && wanted < 65536 ? wanted : 0;
  let actualPort = 0;
  const html = (nonce: string) => settingsPage(backend.page, nonce);

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`Settings page error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) send(res, 500, { ok: false, message: 'The settings page hit an error; see the server log.' });
    });
  });

  const tokenOk = (given: string | null | undefined) => {
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) return send(res, 421, { ok: false, message: 'Wrong host.' });
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${actualPort}` && origin !== `http://localhost:${actualPort}`) return send(res, 403, { ok: false, message: 'Cross-site request refused.' });
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      if (!tokenOk(url.searchParams.get('t'))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('This link has expired. Ask Claude for the settings link again (it changes each time the server starts).');
      }
      const nonce = randomBytes(16).toString('base64');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
      });
      return res.end(html(nonce).replace('__TOKEN__', token));
    }

    if (!url.pathname.startsWith('/api/')) return send(res, 404, { ok: false, message: 'Not found.' });
    if (!tokenOk(req.headers['x-settings-token'] as string | undefined)) return send(res, 403, { ok: false, message: 'Missing or wrong token. Reload the page from the link Claude gave you.' });

    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await backend.state());
    if (req.method !== 'POST') return send(res, 405, { ok: false, message: 'Method not allowed.' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { ok: false, message: 'JSON only.' });
    const body = await readBody(req);
    if (body === undefined) return send(res, 413, { ok: false, message: 'Too large.' });
    let parsed: { spec?: unknown; previousName?: unknown; name?: unknown };
    try {
      parsed = JSON.parse(body);
    } catch {
      return send(res, 400, { ok: false, message: 'Not JSON.' });
    }

    try {
      if (url.pathname === '/api/remove') {
        if (typeof parsed.name !== 'string') return send(res, 400, { ok: false, message: 'Which connection?' });
        return send(res, 200, await backend.remove(parsed.name));
      }
      const spec = cleanSpec(parsed.spec, 'The connection');
      const previousName = typeof parsed.previousName === 'string' ? parsed.previousName : undefined;
      if (url.pathname === '/api/test') return send(res, 200, await backend.test(spec, previousName));
      if (url.pathname === '/api/save') return send(res, 200, await backend.save(spec, previousName));
    } catch (error) {
      return send(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    return send(res, 404, { ok: false, message: 'Not found.' });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : port;
  // The page is for one person at a time; don't let idle keep-alive sockets hold the process open.
  server.keepAliveTimeout = 2000;
  // Inside an MCP server the page must not keep the process alive; standalone (--settings) it is the process.
  if (!options.keepAlive) server.unref();
  return {
    url: `http://127.0.0.1:${actualPort}/?t=${token}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Opens a link in the default browser. Best effort: on a machine with no desktop it does nothing. */
export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // no browser here; the link is in the log and the tool's answer
  }
}

/** Whether to open the page by itself when there is no working connection (SYTELINE_SETTINGS_OPEN=false turns it off). */
export function autoOpenAllowed(env: NodeJS.ProcessEnv): boolean {
  return !/^(0|false|no|off)$/i.test(env.SYTELINE_SETTINGS_OPEN?.trim() ?? '');
}
