import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { McpSettings } from '../server/mcp-settings.ts';

const url = 'https://mcp.example.test/v1/mcp';
const anonymous = { type: 'http', url, auth: { type: 'apikey' } };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'pi-webui-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, 'agent');
  mkdirSync(agent, { mode: 0o700 });
  const path = join(agent, 'mcp.json');
  const backupDir = join(agent, '.pi-webui-mcp-backups');
  const store = new McpSettings(agent);
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  const raw = () => readFileSync(path, 'utf8');
  const add = (name: string, revision = store.read().revision) => store.update({ action: 'add', name, revision, transport: 'http', url });
  return { root, agent, path, backupDir, store, write, raw, add };
}

const status = (statusCode: number) => ({ statusCode });

test('adds a literal HTTP endpoint in native format without headers or vault OAuth', t => {
  const { path, backupDir, store, raw, add } = fixture(t);
  const initial = store.read();
  assert.deepEqual(initial, { path, revision: initial.revision, servers: [] });
  assert.equal(existsSync(path), false);
  const result = add('demo: Main', initial.revision);
  assert.notEqual(result.revision, initial.revision);
  assert.deepEqual(result.servers, [{ name: 'demo: Main', transport: 'http', enabled: true, editable: true, url }]);
  assert.deepEqual(JSON.parse(raw()), { mcpServers: { 'demo: Main': anonymous } });
  assert.equal(existsSync(backupDir), false);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('edits transport and URL without dropping unrelated JSON; backs up original bytes privately', t => {
  const { path, backupDir, store, raw } = fixture(t);
  const existing = {
    $schema: 'local schema', extra: { retained: [0, null, false, {}] }, disabledServers: ['other'], enabledServers: ['legacy'],
    mcpServers: {
      demo: { ...anonymous, timeout: 2300, enabled: false, instructions: false, requestIdFormat: 'string' },
      shell: { type: 'stdio', command: 'existing-tool', args: ['command argument'], env: { KEY: 'sensitive value' } },
    },
  };
  const original = `\n${JSON.stringify(existing, null, 3)}\n`;
  writeFileSync(path, original);
  const revision = store.read().revision;
  const nextUrl = 'http://[::1]:3000/events';
  const saved = store.update({ action: 'update', name: 'demo', revision, transport: 'sse', url: nextUrl });
  assert.deepEqual(JSON.parse(raw()), {
    ...existing, mcpServers: { ...existing.mcpServers, demo: { ...existing.mcpServers.demo, type: 'sse', url: nextUrl } },
  });
  assert.deepEqual(saved.servers[0], { name: 'demo', transport: 'sse', enabled: false, editable: true, url: nextUrl });
  const files = readdirSync(backupDir);
  assert.equal(files.length, 1);
  const backup = join(backupDir, files[0]);
  assert.equal(readFileSync(backup, 'utf8'), original);
  if (process.platform !== 'win32') {
    assert.equal(statSync(backupDir).mode & 0o777, 0o700);
    assert.equal(statSync(backup).mode & 0o777, 0o600);
  }
  assert.equal(store.update({ action: 'update', name: 'demo', revision: saved.revision, transport: 'sse', url: nextUrl }).revision, saved.revision);
  assert.deepEqual(readdirSync(backupDir), files);
});

test('removes endpoint data but leaves an inert same-priority entry without changing OMP override lists', t => {
  const { store, write, raw, add } = fixture(t);
  write({ disabledServers: ['other'], enabledServers: ['legacy'], mcpServers: { demo: anonymous } });
  const { revision } = store.read();
  const removed = store.update({ action: 'delete', name: 'demo', revision });
  assert.deepEqual(removed.servers, []);
  assert.deepEqual(JSON.parse(raw()), { disabledServers: ['other'], enabledServers: ['legacy'], mcpServers: { demo: { enabled: false } } });
  for (const name of ['other', 'legacy']) assert.throws(() => add(name), status(409));
  assert.equal(add('demo', removed.revision).servers[0].url, url);
});

test('projects metadata without revealing stdio commands, raw fields, or credential-bearing endpoints', t => {
  const { store, write, raw, backupDir } = fixture(t);
  write({
    disabledServers: ['local'], enabledServers: ['explicit'],
    mcpServers: {
      local: { command: 'private-command', args: ['private-arg'], env: { PRIVATE_ENV: 'private-env' }, cwd: '/private-dir', enabled: true },
      explicit: { type: 'stdio', command: 'another-private-command', enabled: '0' },
      normal: { url: 'https://vault.example.test/mcp' },
      keyed: { ...anonymous, headers: { Authorization: 'Bearer private-header' } },
      direct: { ...anonymous, url: 'https://private-user@mcp.example.test/v1' },
      query: { ...anonymous, url: `${url}?token=private-query` },
      oa: { ...anonymous, auth: { type: 'oauth', credentialId: 'private-credential' } },
      oauth: { ...anonymous, oauth: { clientSecret: 'private-oauth' } },
      unknown: { ...anonymous, extra: { 'fixture-field': 'private-unknown' } },
      template: { ...anonymous, url: 'https://${MCP_SECRET}.example.test/mcp' },
      'github_pat_private123': null,
    },
  });
  const before = raw();
  const view = store.read();
  assert.deepEqual(view.servers.find(server => server.name === 'local'), { name: 'local', transport: 'stdio', enabled: false, editable: false, url: null });
  assert.deepEqual(view.servers.find(server => server.name === 'explicit'), { name: 'explicit', transport: 'stdio', enabled: true, editable: false, url: null });
  assert.deepEqual(view.servers.find(server => server.name === 'normal'), { name: 'normal', transport: 'http', enabled: true, editable: false, url: null });
  assert.equal(view.servers.some(server => server.name === null), true);
  assert.doesNotMatch(JSON.stringify(view.servers), /private|command|Authorization|MCP_SECRET|vault\.example/i);
  for (const row of view.servers.filter(row => row.name !== null)) {
    assert.throws(() => store.update({ action: 'update', name: row.name, revision: view.revision, transport: 'http', url }), status(409));
    assert.throws(() => store.update({ action: 'delete', name: row.name, revision: view.revision }), status(409));
  }
  assert.equal(raw(), before);
  assert.equal(existsSync(backupDir), false);
});

test('rejects unsupported actions and credential or command fields in requests', t => {
  const { store, path } = fixture(t);
  const revision = store.read().revision;
  const base = { action: 'add', name: 'new', transport: 'http', url, revision };
  for (const patch of [
    { action: 'enable' }, { action: 'disable' }, { action: 'test' }, { action: 'connect' }, { transport: 'stdio' },
    { name: '__proto__' }, { name: 'constructor' }, { name: 'invalid/name' }, { name: 'valid\n' },
    { command: 'another-process' }, { args: [] }, { env: {} }, { headers: {} }, { auth: {} }, { apiKey: 'key' },
    { path }, { enabled: true }, { url: 'file:///tmp/private' }, { url: 'https://private-user@mcp.example.test/v1' },
    { url: `${url}?token=secret` }, { url: `${url}#` }, { url: `${url}%2ftoken` }, { url: `${url}\n` },
    { url: `${url}/\${KEY}` }, { url: `${url}/sk-abcDEFijk123` }, { url: 'https:///mcp.example.test' },
  ]) {
    assert.throws(() => store.update({ ...base, ...patch }), status(400));
  }
  assert.equal(existsSync(path), false);
});

test('rejects stale revisions, non-object config, and external modification before saving', t => {
  const { store, agent, path, backupDir, raw, write, add } = fixture(t);
  const missing = store.read().revision;
  write({ arbitrary: 'already on disk' });
  assert.throws(() => add('new', missing), status(409));
  assert.equal(raw(), '{"arbitrary":"already on disk"}');
  const revision = store.read().revision;
  assert.notEqual(new McpSettings(agent).read().revision, revision);
  writeFileSync(join(agent, '.pi-webui-mcp.lock'), 'other writer', { mode: 0o600 });
  assert.throws(() => add('new', revision), status(409));
  assert.equal(existsSync(backupDir), false);
  for (const malformed of ['', 'not JSON', 'null', '[]', '{"mcpServers":[]}', '{"disabledServers":{}}', '{"extra":1e400}']) {
    writeFileSync(path, malformed);
    assert.throws(() => store.read(), status(422));
  }
  writeFileSync(path, Buffer.from([0xc0, 0xaf]));
  assert.throws(() => store.read(), status(422));
  writeFileSync(path, Buffer.alloc(2 * 1024 * 1024 + 1, 32));
  assert.throws(() => store.read(), status(413));
});

test('rejects arbitrary symlinks, hard links, and unsafe backup paths', { skip: process.platform === 'win32' }, t => {
  const { root, agent, path, backupDir, store, add } = fixture(t);
  const other = join(root, 'other.json');
  writeFileSync(other, '{}', { mode: 0o600 });
  symlinkSync(other, path);
  assert.throws(() => store.read(), status(409));
  rmSync(path);
  linkSync(other, path);
  assert.throws(() => store.read(), status(409));
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => store.read(), status(409));
  rmSync(path, { recursive: true });
  writeFileSync(path, '{}', { mode: 0o600 });
  chmodSync(path, 0o622);
  assert.throws(() => store.read(), status(409));
  chmodSync(path, 0o600);
  const backupTarget = join(root, 'outside');
  mkdirSync(backupTarget, { mode: 0o700 });
  symlinkSync(backupTarget, backupDir);
  assert.throws(() => add('new'), status(409));
  assert.deepEqual(readdirSync(backupTarget), []);
  assert.deepEqual(readdirSync(agent).sort(), ['.pi-webui-mcp-backups', 'mcp.json']);
  assert.equal(readFileSync(path, 'utf8'), '{}');
  assert.equal(readFileSync(other, 'utf8'), '{}');
});

test('writes through the fixed omp-ctl link without replacing it', { skip: process.platform === 'win32' }, t => {
  const { root, path, backupDir, add } = fixture(t);
  const priorHome = process.env.HOME;
  process.env.HOME = root;
  try {
    assert.equal(homedir(), root);
    const dir = join(root, '.omp-ctl');
    const target = join(dir, 'mcp.json');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(target, '{}', { mode: 0o600 });
    symlinkSync(target, path);
    assert.equal(add('demo').servers[0].url, url);
    assert.equal(readlinkSync(path), target);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { mcpServers: { demo: anonymous } });
    assert.equal(readFileSync(join(backupDir, readdirSync(backupDir)[0]), 'utf8'), '{}');
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  }
});
