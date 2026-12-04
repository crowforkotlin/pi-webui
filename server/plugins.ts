import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

const JSON_LIMIT = 1024 * 1024;
const TARGET_LIMIT = 300;
const READ_TIMEOUT = 15_000;
const MUTATION_TIMEOUT = 120_000;
const REDACTED = '[redacted]';
const CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-((?:[0-9A-Za-z-]+\.)*[0-9A-Za-z-]+))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const GITHUB = /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})(?:#([A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*))?$/;
// These are the tags OMP 19.4.1 explicitly exempts from marketplace dispatch.
const DIST_TAGS = new Set(['latest', 'next', 'beta', 'alpha', 'canary', 'rc', 'dev', 'stable', 'nightly', 'experimental']);
const SECRET_KEY = /(?:token|secret|pass(?:word|phrase|wd)|credential|(?:api|access|private|signing|client|ssh)[_. -]*key|auth|cookie)/i;
const TOKEN = /(?:\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|npm_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]+|xox[baprs]-[A-Za-z0-9-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b|\b(?:bearer|basic)\s+\S+|-----BEGIN[^\n]*PRIVATE KEY-----)/i;
const URL = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:www\.|mailto:)|\b[^\s@]+@[^\s:]+:[^\s]+|\b(?:https?|wss?|ssh|git|file):[^\s])/i;
const SECRET_ASSIGNMENT = /(?:token|secret|password|credential|api[_. -]*key|authorization|cookie)\s*["']?\s*[:=]/i;

type JsonObject = Record<string, unknown>;
type NativeList = { npm: JsonObject[]; marketplace: JsonObject[] };
const mutationMessages = {
  install: 'OMP completed the plugin installation.',
  uninstall: 'OMP completed the plugin removal.',
  update: 'OMP completed the plugin update.',
  enable: 'OMP enabled the plugin.',
  disable: 'OMP disabled the plugin.',
} as const;
type Mutation = keyof typeof mutationMessages;
const isMutation = (action: unknown): action is Mutation => typeof action === 'string' && Object.hasOwn(mutationMessages, action);
type SettingType = 'string' | 'number' | 'boolean' | 'enum';

class PluginError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) { super(message); this.statusCode = statusCode; }
}

const record = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const own = (obj: JsonObject | undefined, key: string): unknown => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !CONTROLS.test(value);
const sensitive = (value: string): boolean => URL.test(value) || TOKEN.test(value) || SECRET_ASSIGNMENT.test(value);
const packageName = (value: unknown): value is string => text(value, 214) && PACKAGE.test(value) && !TOKEN.test(value);

function exactVersion(value: string): boolean {
  const match = SEMVER.exec(value);
  return !!match && !(match[1]?.split('.').some(part => /^0\d+$/.test(part)) ?? false);
}

function githubRef(value: unknown): value is string {
  if (!text(value, TARGET_LIMIT) || TOKEN.test(value)) return false;
  const match = GITHUB.exec(value);
  if (!match) return false;
  const [, owner, repo, ref] = match;
  return !owner.includes('--') && !repo.includes('..') && !repo.endsWith('.') && !/\.git$/i.test(repo) &&
    (!ref || (!ref.includes('..') && !ref.split('/').some(segment => segment.endsWith('.') || segment.endsWith('.lock'))));
}

function installTarget(value: unknown): string | undefined {
  if (githubRef(value)) return value;
  if (!text(value, TARGET_LIMIT) || TOKEN.test(value)) return;
  const spec = value.startsWith('npm:') ? value.slice(4) : value;
  const split = spec.indexOf('@', 1);
  // The version suffix makes the argument unambiguously a registry package to Bun.
  if (split === -1) return packageName(spec) ? `${spec}@latest` : undefined;
  const name = spec.slice(0, split);
  const version = spec.slice(split + 1);
  if (packageName(name) && (exactVersion(version) || DIST_TAGS.has(version))) return spec;
}

function installedSource(name: string, dep: unknown): { source: string; approved: boolean } {
  if (githubRef(dep)) return { source: dep, approved: true };
  if (text(dep, 80) && !sensitive(dep) &&
      (exactVersion(dep.replace(/^[~^]/, '')) || dep === '*' || DIST_TAGS.has(dep))) {
    return { source: `npm:${name}@${dep}`, approved: true };
  }
  if (dep === undefined || (typeof dep === 'string' && /^(?:file|link|workspace|portal):/i.test(dep))) {
    return { source: 'local', approved: false };
  }
  return { source: REDACTED, approved: false };
}

function displayText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string' || !value) return null;
  // Check the complete field before shortening it, so a clipped credential isn't exposed.
  const clean = value.trim();
  return CONTROLS.test(value) || sensitive(clean) ? REDACTED : clean.slice(0, limit) || null;
}

function marketplaceUses(rows: JsonObject[], name: string): boolean {
  // OMP resolves a bare uninstall/upgrade name to a marketplace entry first.
  return rows.some(({ id }) => typeof id === 'string' && id.slice(0, id.lastIndexOf('@')) === name);
}

const settingKey = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) &&
  !TOKEN.test(key) && !['constructor', 'prototype'].includes(key);
const privateSetting = (key: string, definition: JsonObject | undefined) => definition?.secret === true || SECRET_KEY.test(key) ||
  (typeof definition?.env === 'string' && SECRET_KEY.test(definition.env));

function settingRows(result: JsonObject) {
  const values = record(result.settings);
  const schema = record(result.schema);
  const keys = new Set([...Object.keys(schema ?? {}), ...Object.keys(values ?? {})]);
  return [...keys].filter(settingKey).slice(0, 128).map(key => {
      const definition = record(own(schema, key));
      const type = typeof definition?.type === 'string' && ['string', 'number', 'boolean', 'enum'].includes(definition.type)
        ? definition.type as SettingType : 'unknown';
      const configured = !!values && Object.hasOwn(values, key);
      const raw = own(values, key) ?? definition?.default;
      // Native config JSON contains unmasked values and defaults. Free-form strings (including
      // URLs and mislabeled credentials), unknown keys and non-scalars are never sent to the UI.
      const hidden = privateSetting(key, definition);
      const secret = hidden || (raw != null && !((type === 'number' && typeof raw === 'number' && Number.isFinite(raw)) ||
          (type === 'boolean' && typeof raw === 'boolean')));
      const editable = !hidden && (type === 'number' || type === 'boolean');
      return { key, type, secret, configured, editable, value: secret ? REDACTED : raw ?? null };
    });
}

async function readDependencies(path: string): Promise<JsonObject> {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > JSON_LIMIT) throw new Error();
      const buffer = Buffer.allocUnsafe(JSON_LIMIT + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > JSON_LIMIT) throw new Error();
      const pkg = record(JSON.parse(buffer.toString('utf8', 0, length)));
      if (!pkg || (pkg.dependencies !== undefined && !record(pkg.dependencies))) throw new Error();
      return record(pkg.dependencies) ?? {};
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new PluginError(502, 'Could not read OMP plugin dependency metadata.');
  }
}

function context(agentDir: string) {
  const home = homedir();
  const configDir = process.env.PI_CONFIG_DIR || '.omp';
  const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE ?? '').trim() || 'default';
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) || CONTROLS.test(profile) || profile.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(profile)) {
    throw new PluginError(503, 'The OMP profile is invalid.');
  }
  const root = profile === 'default' ? join(home, configDir) : join(home, configDir, 'profiles', profile);
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'WINDIR', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const binaries = paths.map(path => join(path, process.platform === 'win32' ? 'omp.exe' : 'omp'));
  const executable = binaries.find(path => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
  // OMP resolves plugins under its profile/data root, not PI_CODING_AGENT_DIR. Give directory
  // variables explicit values so the child cannot pick different roots from a workspace .env.
  Object.assign(env, { PATH: paths.join(delimiter), HOME: home, USERPROFILE: home, PI_CONFIG_DIR: configDir,
    PI_CODING_AGENT_DIR: agentDir, OMP_PROFILE: profile, NO_COLOR: '1', FORCE_COLOR: '0', GIT_TERMINAL_PROMPT: '0' });
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME']) {
    env[key] = process.env[key] && isAbsolute(process.env[key]!) ? process.env[key] : process.execPath;
  }
  const xdg = profile === 'default' ? join(env.XDG_DATA_HOME!, 'omp') : join(env.XDG_DATA_HOME!, 'omp', 'profiles', profile);
  const dataRoot = (process.platform === 'linux' || process.platform === 'darwin') &&
    (profile !== 'default' || agentDir === join(root, 'agent')) && existsSync(xdg) ? xdg : root;
  return { env, executable, dependencies: join(dataRoot, 'plugins', 'package.json') };
}

export class Plugins {
  readonly #cwd: string;
  readonly #context: ReturnType<typeof context>;
  #closed = false;
  #busy = false;
  #cancel?: () => void;

  constructor(agentDir: string, cwd: string) {
    this.#cwd = resolve(cwd);
    this.#context = context(resolve(agentDir));
  }

  async list(): Promise<any> {
    return this.#exclusive(async () => {
      const deps = await readDependencies(this.#context.dependencies);
      const native = await this.#list();
      const npm = native.npm.flatMap(row => {
        if (!packageName(row.name)) return [];
        const { source, approved } = installedSource(row.name, own(deps, row.name));
        return [{ name: row.name, version: displayText(row.version, 100), enabled: row.enabled === true,
          enabledFeatures: Array.isArray(row.enabledFeatures) ? row.enabledFeatures.slice(0, 64)
            .map(feature => displayText(feature, 80)).filter(feature => feature !== null) : null,
          description: displayText(record(row.manifest)?.description, 400), source,
          manageable: approved && !marketplaceUses(native.marketplace, row.name) }];
      });
      const marketplace = native.marketplace.flatMap(row => {
        if (!text(row.id, 128) || !/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.id) || TOKEN.test(row.id) ||
            (row.scope !== 'user' && row.scope !== 'project')) return [];
        const entry = Array.isArray(row.entries) ? record(row.entries[0]) : undefined;
        return [{ id: row.id, scope: row.scope, version: displayText(entry?.version, 100), enabled: entry?.enabled !== false,
          shadowedBy: row.shadowedBy === 'project' ? 'project' : null }];
      });
      return { ok: true, npm, marketplace };
    });
  }

  async execute(body: any): Promise<any> {
    const request = record(body);
    const action = own(request, 'action');
    const target = own(request, 'target');
    const fields = action === 'config-set' ? ['action', 'target', 'confirmed', 'key', 'value'] : ['action', 'target', 'confirmed'];
    if (!request || Object.keys(request).some(key => !fields.includes(key)) ||
        (!isMutation(action) && action !== 'config' && action !== 'config-set')) {
      throw new PluginError(400, 'Invalid plugin operation.');
    }
    if (action === 'config' || action === 'config-set') {
      if (!packageName(target)) throw new PluginError(400, 'Expected an installed plugin package name.');
      return this.#exclusive(async () => {
        const native = await this.#list();
        if (!native.npm.some(row => row.name === target)) throw new PluginError(404, 'The plugin is not installed.');
        const result = await this.#json(['config', 'list', target, '--json']);
        if (!record(result.settings) || !record(result.schema)) throw new PluginError(502, 'Unexpected OMP plugin config response.');
        const deps = await readDependencies(this.#context.dependencies);
        const source = installedSource(target, own(deps, target));
        const manageable = source.approved && !marketplaceUses(native.marketplace, target);
        const settings = settingRows(result).map(row => ({ ...row, editable: manageable && row.editable }));
        if (action === 'config') return { ok: true, action, target, source: source.source, settings };
        if (own(request, 'confirmed') !== true) throw new PluginError(403, 'This plugin operation requires explicit confirmation.');
        const key = own(request, 'key');
        const value = own(request, 'value');
        const setting = settingKey(key) ? settings.find(row => row.key === key && row.editable) : undefined;
        if (!setting || typeof key !== 'string' || !((setting.type === 'boolean' && typeof value === 'boolean') ||
            (setting.type === 'number' && typeof value === 'number' && Number.isFinite(value)))) {
          throw new PluginError(400, 'Only declared non-secret boolean and numeric plugin settings can be changed here.');
        }
        await this.#run(['config', 'set', '--', target, key, String(value)], false);
        return { ok: true, action, target, output: 'OMP saved the global plugin setting.' };
      });
    }

    const spec = action === 'install' ? installTarget(target) : packageName(target) ? target : undefined;
    if (!spec) throw new PluginError(400, action === 'install' ? 'Expected an npm package with an optional exact version or supported tag, or github:owner/repo with an optional #ref.' : 'Expected an installed plugin package name.');
    if (own(request, 'confirmed') !== true) throw new PluginError(403, 'This plugin operation requires explicit confirmation.');
    return this.#exclusive(() => this.#mutate(action, spec, target as string));
  }

  close(): void {
    this.#closed = true;
    this.#cancel?.();
  }

  async #exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.#closed) throw new PluginError(503, 'Plugin management is closed.');
    if (this.#busy) throw new PluginError(409, 'Another plugin operation is in progress.');
    this.#busy = true;
    try { return await run(); } finally { this.#busy = false; }
  }

  async #mutate(action: Mutation, spec: string, target: string) {
    if (action !== 'install') {
      const deps = await readDependencies(this.#context.dependencies);
      const native = await this.#list();
      if (!native.npm.some(row => row.name === spec)) throw new PluginError(404, 'The plugin is not installed.');
      if (marketplaceUses(native.marketplace, spec) || !installedSource(spec, own(deps, spec)).approved) {
        throw new PluginError(409, 'Only installed npm or approved GitHub plugins without marketplace name conflicts can be changed here.');
      }
    }
    await this.#run([action === 'update' ? 'upgrade' : action, spec], false);
    // OMP imports plugin extension code during install/upgrade. Its process output can contain
    // arbitrary credentials, and cannot be reliably sanitized. Never return or log those streams.
    return { ok: true, action, target, output: mutationMessages[action], truncated: false };
  }

  async #list(): Promise<NativeList> {
    const result = await this.#json(['list', '--json']);
    if (!Array.isArray(result.npm) || !Array.isArray(result.marketplace)) throw new PluginError(502, 'Unexpected OMP plugin list response.');
    return { npm: result.npm.map(record).filter((row): row is JsonObject => !!row),
      marketplace: result.marketplace.map(record).filter((row): row is JsonObject => !!row) };
  }

  async #json(argv: string[]): Promise<JsonObject> {
    const output = await this.#run(argv, true);
    try {
      const result = record(JSON.parse(output));
      if (result) return result;
    } catch { /* Native output is not safe to include in an error. */ }
    throw new PluginError(502, 'OMP returned an invalid plugin response.');
  }

  #run(argv: string[], capture: boolean): Promise<string> {
    if (this.#closed) throw new PluginError(503, 'Plugin management is closed.');
    const { executable, env } = this.#context;
    if (!executable) throw new PluginError(503, 'The omp executable is not available on PATH.');
    return new Promise((done, reject) => {
      const grouped = process.platform !== 'win32';
      let child: ChildProcess;
      try {
        child = spawn(executable, ['plugin', ...argv], { cwd: this.#cwd, env, shell: false, detached: grouped,
          stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'], windowsHide: true });
      } catch { reject(new PluginError(503, 'Could not start the omp executable.')); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      let settled = false;
      const finish = (error?: PluginError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#cancel = undefined;
        if (error) reject(error);
        else done(Buffer.concat(chunks, length).toString('utf8'));
      };
      const stop = (error: PluginError) => {
        if (settled) return;
        try { if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* Already gone. */ }
        child.stdout?.destroy();
        finish(error);
      };
      const timer = setTimeout(() => stop(new PluginError(504, 'The OMP plugin command timed out.')), capture ? READ_TIMEOUT : MUTATION_TIMEOUT);
      this.#cancel = () => stop(new PluginError(503, 'Plugin management is closed.'));
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        length += chunk.length;
        if (length > JSON_LIMIT) stop(new PluginError(502, 'The OMP plugin response exceeded the output limit.'));
        else chunks.push(chunk);
      });
      child.stdout?.on('error', () => stop(new PluginError(502, 'Could not read the OMP plugin response.')));
      child.on('error', () => finish(new PluginError(503, 'Could not start the omp executable.')));
      child.once('close', (code: number | null) => finish(code === 0 ? undefined : new PluginError(502,
        'The OMP plugin command failed. Run the same operation in a trusted terminal for native diagnostics.')));
    });
  }
}
