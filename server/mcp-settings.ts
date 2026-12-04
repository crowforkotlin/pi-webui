import { createHmac, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

type JsonObject = Record<string, unknown>;
type Transport = 'stdio' | 'http' | 'sse' | 'unknown';
type Snapshot = { target: string; raw: Buffer | null; revision: string };
type Config = { root: JsonObject; servers: JsonObject; disabled: string[]; enabled: string[] };

const FILE = 'mcp.json';
const MAX_BYTES = 2 * 1024 * 1024;
const BLOCKED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const MUTABLE_FIELDS = new Set(['type', 'url', 'auth', 'enabled', 'timeout', 'requestIdFormat', 'instructions']);
const SECRET_TEXT = /(?:github_pat_|gh[pousr]_|npm_|sk-(?:proj-)?[a-z0-9_-]{8,}|xox[baprs]-|eyJ[a-z0-9_-]+\.eyJ|(?:AKIA|ASIA)[A-Z0-9]{16})/i;
const CHANGED = 'The MCP configuration changed. Reload it before saving.';
const UNSAFE = 'The MCP configuration is not at a safe local path.';
const INVALID = 'The MCP configuration must be a valid JSON object with a server map and name lists.';

class McpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) { super(message); this.statusCode = statusCode; }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const own = (object: JsonObject, key: string) => Object.hasOwn(object, key) ? object[key] : undefined;
function record(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== 'object') return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as JsonObject;
}
function nameOk(value: unknown): value is string {
  // OMP also permits single spaces and colons in names. Don't expose names that resemble credentials.
  return typeof value === 'string' && value.length <= 100 && value === value.trim() &&
    /^[a-z0-9_.:-]+(?: [a-z0-9_.:-]+)*$/i.test(value) && !BLOCKED_NAMES.has(value) &&
    !SECRET_TEXT.test(value) && !/^(?:basic|bearer) /i.test(value);
}
function urlOk(value: unknown): value is string {
  // Only literal endpoint URLs: no userinfo, query, fragments, escapes, or OMP variable expansion.
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() || SECRET_TEXT.test(value) ||
      !/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?(?:\/[a-z0-9._~/-]*)?$/i.test(value)) return false;
  try { return !!new URL(value).hostname; } catch { return false; }
}
function transportOf(entry: JsonObject | undefined): Transport {
  if (!entry) return 'unknown';
  const type = own(entry, 'type');
  // Match OMP discovery's transport inference. Do not infer from an unexpanded command template.
  if (type === 'stdio' || type === 'http' || type === 'sse') return type;
  if (type == null) return own(entry, 'command') ? 'stdio' : own(entry, 'url') ? 'http' : 'unknown';
  return 'unknown';
}
function disabledEntry(entry: JsonObject) {
  return entry.enabled === false || (typeof entry.enabled === 'string' && /^(?:false|0)$/i.test(entry.enabled));
}
function isRemoved(entry: JsonObject | undefined) {
  return !!entry && Object.keys(entry).length === 1 && own(entry, 'enabled') === false;
}
function canEdit(entry: JsonObject | undefined) {
  if (!entry || !Object.keys(entry).every(key => MUTABLE_FIELDS.has(key))) return false;
  const auth = record(own(entry, 'auth'));
  const type = transportOf(entry);
  // OMP 19.4.1's OAuth lookup falls back to the profile vault by URL even with no auth block.
  // Its native apikey mode opts out; the marker alone supplies no credentials to the transport.
  return (type === 'http' || type === 'sse') && urlOk(own(entry, 'url')) &&
    !!auth && Object.keys(auth).length === 1 && own(auth, 'type') === 'apikey';
}

function safeOwner(stat: Stats, privateMode = false) {
  return (process.getuid === undefined || stat.uid === process.getuid()) &&
    (process.platform === 'win32' || !(Number(stat.mode) & (privateMode ? 0o077 : 0o022)));
}
function directory(path: string, privateMode = false) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !safeOwner(stat, privateMode) || realpathSync(path) !== path) throw new McpError(409, UNSAFE);
}
function readBytes(path: string): Buffer | null {
  directory(dirname(path));
  let fd: number;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || !safeOwner(stat)) throw new McpError(409, UNSAFE);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    if (errno(error) === 'ELOOP') throw new McpError(409, UNSAFE);
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !safeOwner(stat)) throw new McpError(409, UNSAFE);
    if (stat.size > MAX_BYTES) throw new McpError(413, 'The MCP configuration file is too large.');
    const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_BYTES) throw new McpError(413, 'The MCP configuration file is too large.');
    return buffer.subarray(0, size);
  } finally { closeSync(fd); }
}
function saveExclusive(path: string, bytes: Buffer) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  catch (error) { unlinkSync(path); throw error; }
  finally { closeSync(fd); }
}
function parse(raw: Buffer | null): Config {
  try {
    const root = raw === null ? {} : record(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)));
    if (!root) throw new Error();
    // Bound serialization and don't rewrite unrelated non-representable numeric values.
    const check = (value: unknown, depth: number) => {
      if (depth > 64 || (typeof value === 'number' && (!Number.isFinite(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value))))) throw new Error();
      if (value && typeof value === 'object') for (const child of Object.values(value)) check(child, depth + 1);
    };
    check(root, 0);
    const servers = Object.hasOwn(root, 'mcpServers') ? record(root.mcpServers) : {};
    if (!servers) throw new Error();
    const names = (key: string): string[] => {
      if (!Object.hasOwn(root, key)) return [];
      const list = root[key];
      if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) throw new Error();
      return list;
    };
    return { root, servers, disabled: names('disabledServers'), enabled: names('enabledServers') };
  } catch { throw new McpError(422, INVALID); }
}

export class McpSettings {
  readonly #agentDir: string;
  readonly #key = randomBytes(32);
  constructor(agentDir: string) { this.#agentDir = resolve(agentDir); }

  #snapshot(): Snapshot {
    directory(this.#agentDir);
    const path = join(this.#agentDir, FILE);
    let target = path;
    let linkStat;
    try { linkStat = lstatSync(path); }
    catch (error) { if (errno(error) !== 'ENOENT') throw error; }
    if (linkStat?.isSymbolicLink()) {
      // omp-ctl manages this one fixed per-user path. Never follow other links or replace this link.
      const store = join(realpathSync(homedir()), '.omp-ctl');
      target = join(store, FILE);
      if (process.getuid === undefined || linkStat.uid !== process.getuid() ||
          resolve(this.#agentDir, readlinkSync(path)) !== target) throw new McpError(409, UNSAFE);
    }
    const raw = readBytes(target);
    if (target !== path && raw === null) throw new McpError(409, UNSAFE);
    const digest = createHmac('sha256', this.#key).update(target);
    const revision = (raw === null ? digest.update('\0missing') : digest.update('\0present\0').update(raw)).digest('hex');
    return { target, raw, revision };
  }

  #view(revision: string, { servers, disabled, enabled }: Config) {
    const deny = new Set(disabled), allow = new Set(enabled);
    const rows = Object.keys(servers).sort().flatMap(name => {
      const entry = record(servers[name]);
      if (isRemoved(entry)) return [];
      const safeName = nameOk(name) ? name : null;
      const transport = transportOf(entry);
      const editable = safeName !== null && canEdit(entry);
      const configuredEnabled = deny.has(name) ? false : !entry || transport === 'unknown' ? null :
        allow.has(name) ? true : typeof entry.enabled === 'string' && entry.enabled.includes('${') ? null : !disabledEntry(entry);
      return [{ name: safeName, transport, enabled: configuredEnabled, editable, url: editable ? own(entry!, 'url') as string : null }];
    });
    return { path: join(this.#agentDir, FILE), revision, servers: rows };
  }

  #fileOperation<T>(operation: () => T): T {
    try { return operation(); }
    catch (error) {
      if (error instanceof McpError) throw error;
      if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR' || errno(error) === 'ELOOP') throw new McpError(409, UNSAFE);
      throw new McpError(500, 'Could not access the MCP configuration or its local backup.');
    }
  }

  read() {
    return this.#fileOperation(() => {
      const snapshot = this.#snapshot();
      return this.#view(snapshot.revision, parse(snapshot.raw));
    });
  }

  update(body: unknown) {
    const data = record(body);
    const action = data && own(data, 'action');
    const name = data && own(data, 'name');
    const isEndpointWrite = action === 'add' || action === 'update';
    const keys = isEndpointWrite ? ['action', 'revision', 'name', 'transport', 'url'] : ['action', 'revision', 'name'];
    if (!data || (!isEndpointWrite && action !== 'delete') || !nameOk(name) ||
        Object.keys(data).length !== keys.length || !keys.every(key => Object.hasOwn(data, key))) {
      throw new McpError(400, 'Invalid MCP configuration operation.');
    }
    const url = own(data, 'url'), transport = own(data, 'transport');
    if (isEndpointWrite && ((transport !== 'http' && transport !== 'sse') || !urlOk(url))) {
      throw new McpError(400, 'Use a literal HTTP(S) URL without credentials, query parameters, fragments, or variables.');
    }
    return this.#fileOperation(() => {
      const before = this.#snapshot();
      if (before.revision !== own(data, 'revision')) throw new McpError(409, CHANGED);
      const config = parse(before.raw);
      const entry = record(own(config.servers, name));
      if (action === 'add') {
        if ((Object.hasOwn(config.servers, name) && !isRemoved(entry)) || config.enabled.includes(name) || config.disabled.includes(name)) {
          throw new McpError(409, 'This MCP server name is already configured or reserved by an OMP override.');
        }
        config.servers[name] = { type: transport, url, auth: { type: 'apikey' } };
        config.root.mcpServers = config.servers;
      } else {
        if (!Object.hasOwn(config.servers, name)) throw new McpError(404, 'The MCP server is not in this configuration file.');
        if (!canEdit(entry)) throw new McpError(409, 'This MCP server is read-only in the Web UI.');
        if (action === 'delete') {
          // OMP dedupes disabled entries by name before validation. Remove the endpoint but keep its place,
          // so a lower-priority stdio server cannot take over and higher-priority sources are unaffected.
          config.servers[name] = { enabled: false };
        } else if (transportOf(entry) === transport && entry!.url === url) {
          return this.#view(before.revision, config);
        } else {
          config.servers[name] = { ...entry, type: transport, url };
        }
      }
      const next = Buffer.from(`${JSON.stringify(config.root, null, 2)}\n`);
      if (next.length > MAX_BYTES) throw new McpError(413, 'The MCP configuration file is too large.');
      this.#commit(before, next);
      return this.read();
    });
  }

  #commit(before: Snapshot, next: Buffer) {
    const directories = [...new Set([this.#agentDir, dirname(before.target)])].sort();
    const locks: string[] = [];
    let temporary: string | undefined;
    try {
      for (const path of directories) {
        directory(path);
        const lock = join(path, '.pi-webui-mcp.lock');
        try { closeSync(openSync(lock, 'wx', 0o600)); }
        catch (error) {
          if (errno(error) === 'EEXIST') throw new McpError(409, 'The MCP configuration is locked by another WebUI writer.');
          throw error;
        }
        locks.push(lock);
      }
      const ensureUnchanged = () => { if (this.#snapshot().revision !== before.revision) throw new McpError(409, CHANGED); };
      ensureUnchanged();
      if (before.raw !== null) {
        const backupDir = join(this.#agentDir, '.pi-webui-mcp-backups');
        try { mkdirSync(backupDir, { mode: 0o700 }); }
        catch (error) { if (errno(error) !== 'EEXIST') throw error; }
        directory(backupDir, true);
        saveExclusive(join(backupDir, `mcp-${Date.now()}-${randomBytes(16).toString('hex')}.json`), before.raw);
      }
      const staged = join(dirname(before.target), `.pi-webui-mcp-${randomBytes(16).toString('hex')}.tmp`);
      saveExclusive(staged, next);
      temporary = staged;
      ensureUnchanged();
      if (before.raw === null) {
        try { linkSync(staged, before.target); }
        catch (error) { if (errno(error) === 'EEXIST') throw new McpError(409, CHANGED); throw error; }
      } else {
        renameSync(staged, before.target);
        temporary = undefined;
      }
    } finally {
      if (temporary) unlinkSync(temporary);
      for (const lock of locks.reverse()) unlinkSync(lock);
    }
  }
}
