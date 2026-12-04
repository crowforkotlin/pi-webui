import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const LOOPBACK = '127.0.0.1';
const DEFAULT_PORT = 3431;
const PORT_COUNT = 10;
const BODY_LIMIT = 8 * 1024 * 1024;
const VERSION = 'pi-webui/1';
const require = createRequire(import.meta.url);
const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const textTypes = { html: 'text/html', css: 'text/css', js: 'text/javascript', woff2: 'font/woff2' };
const assetPaths = new Map([
  ['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js'],
  ['/i18n.js', 'i18n.js'], ['/icons.js', 'icons.js'], ['/chat.js', 'chat.js'],
  ['/markdown-it.js', 'markdown-it.js'], ['/chat.css', 'chat.css'],
  ['/native-settings.js', 'native-settings.js'], ['/mcp-settings.js', 'mcp-settings.js'],
  ['/library.js', 'library.js'], ['/fonts/ChillRoundM-SemiBold.woff2', 'fonts/ChillRoundM-SemiBold.woff2'],
]);

type Context = { cwd: string; hasUI: boolean; sessionManager?: { getSessionDir?(): string }; ui: { notify(text: string, kind?: 'info' | 'warning' | 'error'): void } };
type Extension = {
  registerCommand(name: string, command: {description: string; handler(args: string, ctx: Context): Promise<void>}): void;
  on(name: 'session_shutdown', handler: () => void): void;
  on(name: 'session_start', handler: (event: unknown, ctx: Context) => Promise<void>): void;
};
type Runtime = { agentDir: string; isOmp: boolean; cwd: string; terminalDir?: string; development?: boolean };
type Running = { url: string; port: number; owner: boolean; close(): void };

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) { super(message); this.statusCode = statusCode; }
}

function secureEqual(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.length === b.length && Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function proof(token: string, challenge: string) {
  return createHmac('sha256', token).update(`${VERSION}:${challenge}`).digest('hex');
}

function fail(res: ServerResponse, error: any) {
  const status = Number(error?.statusCode ?? error?.status);
  const exposed = Number.isInteger(status) && status >= 400 && status <= 599 && typeof error?.message === 'string';
  json(res, exposed ? status : 500, { error: exposed ? error.message : 'The WebUI could not complete this operation.' });
}

function json(res: ServerResponse, status: number, data: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Expected a JSON request.');
  }
  if (Number(req.headers['content-length']) > BODY_LIMIT) throw new HttpError(413, 'Request is too large.');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > BODY_LIMIT) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid JSON request.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected a JSON object.');
  return value;
}

const validPort = (port: unknown): port is number => typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;

function stateDir(agentDir: string) {
  const dir = resolve(agentDir, 'pi-webui');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) ||
      (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new HttpError(500, 'The WebUI state directory must be private to the current user.');
  }
  return dir;
}

function readPort(dir: string) {
  try {
    const { port } = JSON.parse(readFileSync(resolve(dir, 'preferences.json'), 'utf8'));
    if (validPort(port)) return port;
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw new HttpError(500, 'Could not read the WebUI port preference.');
  }
  return DEFAULT_PORT;
}

function atomicJson(path: string, value: unknown) {
  const temp = `${path}.${randomBytes(8).toString('hex')}`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, path); }
  catch (error) { unlinkSync(temp); throw error; }
}

function leasePath(dir: string, port: number) { return resolve(dir, `listener-${port}.json`); }

async function discover(dir: string, port: number, project: string): Promise<Running | undefined> {
  try {
    const lease = JSON.parse(readFileSync(leasePath(dir, port), 'utf8'));
    if (lease.project !== project || !/^[a-f0-9]{64}$/.test(lease.token)) return;
    const value = randomBytes(16).toString('hex');
    const origin = `http://${LOOPBACK}:${port}`;
    const response = await fetch(`${origin}/health?challenge=${value}`, {
      redirect: 'error', signal: AbortSignal.timeout(400),
    });
    if (response.ok && secureEqual(response.headers.get('x-pi-webui-proof'), proof(lease.token, value))) {
      return { url: `${origin}/#key=${lease.token}`, port, owner: false, close() {} };
    }
  } catch { /* The port does not belong to a reachable instance for this workspace. */ }
}

export async function startWebUI(runtime: Runtime, requestedPort?: number): Promise<Running> {
  const { agentDir, isOmp } = runtime;
  const cwd = realpathSync(runtime.cwd);
  const dir = stateDir(agentDir);
  if (requestedPort !== undefined && !validPort(requestedPort)) throw new HttpError(400, 'Port must be an integer from 1024 to 65535.');
  const preferred = requestedPort ?? readPort(dir);
  const ports = Array.from({ length: PORT_COUNT }, (_, i) => preferred + i).filter(validPort);
  const project = createHash('sha256').update(`${realpathSync(agentDir)}\0${cwd}`).digest('hex');
  // A port preference change does not move a running listener. Look for a
  // verified workspace instance at its recorded port as well as the new range.
  const recordedPorts = readdirSync(dir).flatMap(name => {
    const match = /^listener-(\d{4,5})\.json$/.exec(name);
    const port = Number(match?.[1]);
    return validPort(port) ? [port] : [];
  });
  for (const port of new Set([...ports, ...recordedPorts])) {
    const reused = await discover(dir, port, project);
    if (reused) {
      if (requestedPort !== undefined) atomicJson(resolve(dir, 'preferences.json'), { port: preferred });
      return reused;
    }
  }
  const [{ ConfigStore }, sessionsModule, pluginsModule, nativeSettings, mcpModule, libraryModule] = await Promise.all([
    import('./config.ts'), isOmp && import('./sessions.ts'), isOmp && import('./plugins.ts'),
    isOmp && import('./native-settings.ts'), isOmp && import('./mcp-settings.ts'), import('./library.ts'),
  ]);
  const config = new ConfigStore(agentDir, cwd, isOmp);
  const sessions = sessionsModule ? new sessionsModule.Sessions(agentDir, cwd, runtime.terminalDir) : undefined;
  const plugins = pluginsModule ? new pluginsModule.Plugins(agentDir, cwd) : undefined;
  const mcp = mcpModule ? new mcpModule.McpSettings(agentDir) : undefined;
  const library = new libraryModule.Library(agentDir);
  const token = randomBytes(32).toString('hex');
  const buffers = new Map<string, Buffer>();
  const markdownAsset = resolve(dirname(require.resolve('markdown-it/package.json')), 'dist', 'markdown-it.min.js');
  const readAsset = (route: string, file: string) => readFileSync(route === '/markdown-it.js' ? markdownAsset : resolve(webRoot, file));
  for (const [route, file] of assetPaths) buffers.set(route, readAsset(route, file));
  let boundPort = preferred;
  let origin = '';

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers.host !== `${LOOPBACK}:${boundPort}` ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        req.headers['sec-fetch-site'] === 'cross-site') {
      return json(res, 403, { error: 'Only the local WebUI origin is allowed.' });
    }
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw new HttpError(400, 'Invalid request target.');
      const url = new URL(req.url, origin);
      const path = url.pathname;
      if (req.method === 'GET' && path === '/health') {
        const challenge = url.searchParams.get('challenge');
        if (challenge && /^[a-f0-9]{32}$/.test(challenge)) res.setHeader('X-Pi-WebUI-Proof', proof(token, challenge));
        return json(res, 200, { service: VERSION });
      }
      if (req.method === 'GET' && assetPaths.has(path)) {
        const file = assetPaths.get(path)!;
        const ext = file.split('.').pop() as keyof typeof textTypes;
        const data = runtime.development ? readAsset(path, file) : buffers.get(path);
        res.writeHead(200, { 'Content-Type': `${textTypes[ext]}; charset=utf-8` });
        return res.end(data);
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, 'Page not found.');
      if (!secureEqual(req.headers.authorization, `Bearer ${token}`)) throw new HttpError(401, 'Open the private link from the OMP terminal.');
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      if (req.method === 'POST' && req.headers.origin !== origin) throw new HttpError(403, 'The WebUI origin is required for changes.');
      const scope = url.searchParams.get('scope') ?? 'global';
      if (scope !== 'global' && scope !== 'project') throw new HttpError(400, 'Invalid configuration scope.');
      if (scope !== 'global' && (path === '/api/native-settings' || path === '/api/mcp')) {
        throw new HttpError(400, 'This editor only supports the global OMP configuration.');
      }
      if (req.method === 'GET') {
        switch (path) {
          case '/api/status': return json(res, 200, { ...config.status(), cwd, port: boundPort, preferredPort: readPort(dir), omp: isOmp });
          case '/api/config': return json(res, 200, config.read(scope));
          case '/api/native-settings': {
            if (!nativeSettings) throw new HttpError(501, 'This page requires Oh My Pi.');
            return json(res, 200, nativeSettings.getNativeSettings(config));
          }
          case '/api/mcp': return json(res, 200, mcp ? mcp.read() : { servers: [], unavailable: true });
          case '/api/backups': return json(res, 200, config.backups());
          case '/api/export': return json(res, 200, config.export());
          case '/api/sessions': return json(res, 200, await sessions?.list(url.searchParams.get('hidden') === '1', url.searchParams.get('all') === '1') ?? { sessions: [], unavailable: true });
          case '/api/workspaces': return json(res, 200, await sessions?.workspaces() ?? { workspaces: [], unavailable: true });
          case '/api/session': {
            if (!sessions) throw new HttpError(501, 'Native Web Chat requires Oh My Pi.');
            return json(res, 200, await sessions.detail(url.searchParams.get('id') ?? ''));
          }
          case '/api/models': return json(res, 200, await sessions?.models() ?? { models: [], unavailable: true });
          case '/api/plugins': return json(res, 200, await plugins?.list() ?? { plugins: [], unavailable: true });
          case '/api/prompts': return json(res, 200, { prompts: library.listPrompts() });
          case '/api/resources': return json(res, 200, library.listResources(url.searchParams.get('kind')));
          case '/api/resource': return json(res, 200, library.readResource(
            url.searchParams.get('kind'), url.searchParams.get('name')));
          case '/api/keybindings': return json(res, 200, library.getKeybindings());
          default: throw new HttpError(404, 'API route not found.');
        }
      }
      const body = await readBody(req);
      switch (path) {
        case '/api/config': return json(res, 200, config.execute(body));
        case '/api/native-settings': {
          if (!nativeSettings) throw new HttpError(501, 'This page requires Oh My Pi.');
          return json(res, 200, nativeSettings.updateNativeSetting(config, body));
        }
        case '/api/mcp': {
          if (!mcp) throw new HttpError(501, 'This page requires Oh My Pi.');
          return json(res, 200, mcp.update(body));
        }
        case '/api/preferences': {
          if (!validPort(body.port)) throw new HttpError(400, 'Port must be an integer from 1024 to 65535.');
          atomicJson(resolve(dir, 'preferences.json'), { port: body.port });
          return json(res, 200, { preferredPort: body.port, port: boundPort });
        }
        case '/api/sessions': {
          if (!sessions) throw new HttpError(501, 'Native Web Chat requires Oh My Pi.');
          return json(res, 200, await sessions.action(body));
        }
        case '/api/chat': {
          if (!sessions) throw new HttpError(501, 'Native Web Chat requires Oh My Pi.');
          const write = (event: any) => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
            res.write(`${JSON.stringify(event)}\n`);
            if (res.writableLength > 1024 * 1024) res.destroy();
          };
          try { await sessions.stream(body, write); }
          catch (error: any) {
            if (!res.headersSent) throw error;
            write({ type: 'error', error: (error?.statusCode || error?.status) ? error.message : 'OMP Chat failed.' });
          }
          if (!res.headersSent) throw new HttpError(502, 'OMP did not return a Chat result.');
          return res.end();
        }
        case '/api/plugins': {
          if (!plugins) throw new HttpError(501, 'Plugin management requires Oh My Pi.');
          return json(res, 200, await plugins.execute(body));
        }
        case '/api/prompts': return json(res, 200, library.savePrompt(body));
        case '/api/resources': {
          if (body.action === 'create') return json(res, 200, library.createResource(body));
          if (body.action === 'save') return json(res, 200, library.saveResource(body));
          if (body.action === 'delete') return json(res, 200, library.deleteResource(body));
          throw new HttpError(400, 'Invalid resource action.');
        }
        case '/api/keybindings': {
          if (body.op === 'set') return json(res, 200, library.saveKeybinding(body));
          if (body.op === 'remove') return json(res, 200, library.removeKeybinding(body));
          throw new HttpError(400, 'Invalid keybinding action.');
        }
        default: throw new HttpError(404, 'API route not found.');
      }
    } catch (error) {
      if (res.headersSent) res.end();
      else fail(res, error);
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  for (const port of ports) {
    boundPort = port;
    origin = `http://${LOOPBACK}:${port}`;
    try {
      await new Promise<void>((ready, reject) => {
        const onError = (error: Error) => { server.off('listening', onListen); reject(error); };
        const onListen = () => { server.off('error', onError); ready(); };
        server.once('error', onError);
        server.once('listening', onListen);
        server.listen({ port, host: LOOPBACK, exclusive: true });
      });
    } catch (error: any) {
      if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') throw error;
      const same = await discover(dir, port, project);
      if (same) {
        if (requestedPort !== undefined) atomicJson(resolve(dir, 'preferences.json'), { port: preferred });
        return same;
      }
      continue;
    }
    const file = leasePath(dir, port);
    const close = () => {
      process.off('exit', close);
      server.close();
      server.closeAllConnections();
      sessions?.close();
      plugins?.close();
      try {
        if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file);
      } catch { /* Stale entries cannot pass the health proof. */ }
    };
    try {
      atomicJson(file, { project, token });
      if (requestedPort !== undefined) atomicJson(resolve(dir, 'preferences.json'), { port: preferred });
    } catch (error) { close(); throw error; }
    server.unref();
    process.once('exit', close);
    return { url: `${origin}/#key=${token}`, port, owner: true, close };
  }
  sessions?.close();
  plugins?.close();
  throw new HttpError(503, `No available loopback port in ${ports[0]}–${ports.at(-1)}.`);
}

function openBrowser(url: string, notify: (message: string) => void) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  const child = spawn(command, [url], { stdio: 'ignore', shell: false, windowsHide: true });
  child.once('error', () => notify('Could not open the browser; use the private link above.'));
  child.once('exit', code => { if (code && process.platform !== 'win32') notify('Could not open the browser; use the private link above.'); });
  child.unref();
}

export function registerWebUI(host: Extension, env: Omit<Runtime, 'cwd'>) {
  let running: Running | undefined;
  let starting: Promise<Running> | undefined;
  let generation = 0;
  const close = () => { generation++; running?.close(); running = undefined; starting = undefined; };
  host.on('session_shutdown', close);
  const start = async (ctx: Context, requested?: number) => {
    const current = generation;
    if (!running?.owner) {
      const pending = starting ??= startWebUI({ ...env, cwd: ctx.cwd, terminalDir: env.isOmp ? ctx.sessionManager?.getSessionDir?.() : undefined }, requested);
      try {
        const result = await pending;
        if (current !== generation) { result.close(); return; }
        running = result;
      } finally { if (starting === pending) starting = undefined; }
    } else if (requested !== undefined) atomicJson(resolve(stateDir(env.agentDir), 'preferences.json'), { port: requested });
    if (running) ctx.ui.notify(`${running.owner ? 'WebUI' : 'Reused WebUI'}: ${running.url}`, 'info');
    return running;
  };
  const describeError = (error: any) => error instanceof HttpError ? error.message : `WebUI failed to start (${error?.code ?? error?.name ?? 'unknown error'}).`;
  if (env.development) {
    let attempted = false;
    host.on('session_start', async (_event, ctx) => {
      if (attempted || !ctx.hasUI) return;
      attempted = true;
      try { await start(ctx); }
      catch (error) { ctx.ui.notify(describeError(error), 'error'); }
    });
  }
  host.registerCommand('pi-webui', {
    description: 'Open the private OMP WebUI (/pi-webui [--open] [--port PORT] | stop)',
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      const notify = (text: string, kind: 'info' | 'warning' | 'error' = 'info') => ctx.ui.notify(text, kind);
      try {
        if (args.trim() === 'stop') {
          const owned = running?.owner || starting !== undefined;
          close();
          notify(owned ? 'Stopped the WebUI owned by this terminal.' : 'This terminal does not own a running WebUI.');
          return;
        }
        let requested: number | undefined;
        let autoOpen = false;
        const flags = args.trim().split(/\s+/).filter(Boolean);
        while (flags.length) {
          const arg = flags.shift();
          if (arg === '--open') autoOpen = true;
          else if (arg === '--port' && /^\d+$/.test(flags[0] ?? '')) requested = Number(flags.shift());
          else throw new HttpError(400, 'Usage: /pi-webui [--open] [--port PORT] or /pi-webui stop');
        }
        if (requested !== undefined && !validPort(requested)) throw new HttpError(400, 'Port must be an integer from 1024 to 65535.');
        if (running?.owner && requested !== undefined && requested !== running.port) {
          throw new HttpError(409, 'Run /pi-webui stop before changing the running instance port.');
        }
        const listener = await start(ctx, requested);
        if (listener && autoOpen) openBrowser(listener.url, message => notify(message, 'warning'));
      } catch (error) { notify(describeError(error), 'error'); }
    },
  });
}
