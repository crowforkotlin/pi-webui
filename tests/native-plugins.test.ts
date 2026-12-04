import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Plugins } from '../server/plugins.ts';

const exec = promisify(execFile);
const packageName = 'pi-webui-native-plugin-fixture';
const versions = ['1.0.0', '1.1.0'];

function executable(name: string): string | undefined {
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(path => join(path, name)).find(path => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
}

async function runFixture(root: string, parentNetns: string, omp: string, ip: string, tar: string) {
  // The loopback bind alone would not constrain Bun's outbound traffic.
  assert.notEqual(await readlink('/proc/self/ns/net'), parentNetns);
  const links = JSON.parse(execFileSync(ip, ['-j', 'link', 'show'], { encoding: 'utf8' }));
  assert.deepEqual(links.map((link: { ifname: string }) => link.ifname), ['lo']);
  assert.ok(links[0].flags.includes('UP'));

  const agent = process.env.PI_CODING_AGENT_DIR!;
  const pack = join(root, 'fixture', 'package');
  await Promise.all([mkdir(agent, { recursive: true }), mkdir(pack, { recursive: true })]);
  const archives = new Map<string, Buffer>();
  for (const version of versions) {
    await writeFile(join(pack, 'package.json'), JSON.stringify({
      name: packageName,
      version,
      omp: {
        description: 'Inert native plugin test fixture',
        settings: {
          enabled: { type: 'boolean', default: true, secret: false },
          privateLabel: { type: 'string', default: 'local fixture value', secret: true },
        },
      },
    }));
    archives.set(version, execFileSync(tar, ['-czf', '-', '-C', dirname(pack), 'package']));
  }

  const fetched = new Set<string>();
  let registry: string;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === `/${packageName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        name: packageName,
        'dist-tags': { latest: versions[1] },
        versions: Object.fromEntries(versions.map(version => [version, {
          name: packageName,
          version,
          dist: {
            tarball: `${registry}/${packageName}/-/${packageName}-${version}.tgz`,
            integrity: `sha512-${createHash('sha512').update(archives.get(version)!).digest('base64')}`,
          },
        }])),
      }));
      return;
    }
    for (const [version, tarball] of archives) {
      if (req.method !== 'GET' || req.url !== `/${packageName}/-/${packageName}-${version}.tgz`) continue;
      fetched.add(version);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': tarball.length });
      res.end(tarball);
      return;
    }
    res.writeHead(404).end();
  });
  const plugins = new Plugins(agent, process.cwd());
  // Close the adapter first on timeout so it can kill its detached native process group.
  const deadline = setTimeout(() => plugins.close(), 45_000);
  try {
    await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    registry = `http://127.0.0.1:${address.port}`;
    await writeFile(join(process.env.XDG_CONFIG_HOME!, '.bunfig.toml'), `[install]\nregistry = "${registry}"\n`);
    const { stdout } = await exec(omp, ['--version'], { timeout: 5000 });
    assert.match(stdout.trim(), /^(?:omp\/)?\d+\.\d+\.\d+/);

    const readSettings = async () => {
      const { settings } = await plugins.execute({ action: 'config', target: packageName });
      assert.deepEqual(settings.find((row: { key: string }) => row.key === 'privateLabel'), {
        key: 'privateLabel', type: 'string', secret: true, configured: false, value: '[redacted]', editable: false,
      });
      return settings.find((row: { key: string }) => row.key === 'enabled');
    };

    assert.deepEqual(await plugins.list(), { ok: true, npm: [], marketplace: [] });
    const target = `${packageName}@${versions[0]}`;
    assert.equal((await plugins.execute({ action: 'install', target, confirmed: true })).ok, true);
    assert.deepEqual((await plugins.list()).npm, [{
      name: packageName, version: versions[0], enabled: true, enabledFeatures: null,
      description: 'Inert native plugin test fixture', source: `npm:${target}`, manageable: true,
    }]);
    const enabled = { key: 'enabled', type: 'boolean', secret: false, configured: false, value: true, editable: true };
    assert.deepEqual(await readSettings(), enabled);
    assert.equal((await plugins.execute({ action: 'config-set', target: packageName, key: 'enabled', value: false, confirmed: true })).ok, true);
    assert.deepEqual(await readSettings(), { ...enabled, configured: true, value: false });

    assert.equal((await plugins.execute({ action: 'update', target: packageName, confirmed: true })).ok, true);
    assert.equal((await plugins.list()).npm[0]?.version, versions[1]);
    assert.deepEqual(fetched, new Set(versions));
    assert.deepEqual(await readSettings(), { ...enabled, configured: true, value: false });

    await assert.rejects(plugins.execute({ action: 'disable', target: packageName }), /requires explicit confirmation/);
    assert.equal((await plugins.execute({ action: 'disable', target: packageName, confirmed: true })).ok, true);
    assert.equal((await plugins.list()).npm[0]?.enabled, false);
    assert.equal((await plugins.execute({ action: 'enable', target: packageName, confirmed: true })).ok, true);
    assert.equal((await plugins.list()).npm[0]?.enabled, true);

    assert.equal((await plugins.execute({ action: 'uninstall', target: packageName, confirmed: true })).ok, true);
    assert.deepEqual(await plugins.list(), { ok: true, npm: [], marketplace: [] });
  } finally {
    clearTimeout(deadline);
    plugins.close();
    server.close();
    server.closeAllConnections();
  }
}

if (process.argv[2] === '--isolated') {
  await runFixture(process.argv[3], process.argv[4], process.argv[5], process.argv[6], process.argv[7]);
} else {
  test('native OMP plugin lifecycle and settings with a loopback registry', { timeout: 60_000 }, async t => {
    const omp = executable('omp');
    if (!omp) { t.skip('omp is not installed on PATH'); return; }
    const unshare = executable('unshare'), ip = executable('ip'), tar = executable('tar');
    if (process.platform !== 'linux' || !unshare || !ip || !tar) {
      t.skip('requires Linux, unshare, ip and tar for the isolated registry fixture');
      return;
    }
    const root = await mkdtemp(join(tmpdir(), 'pi-webui-native-plugins-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = {
      PATH: `${dirname(omp)}:/usr/bin:/bin`,
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
      PI_CODING_AGENT_DIR: join(root, 'home', '.omp', 'agent'),
    };
    const cwd = join(root, 'project');
    await Promise.all([cwd, env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME]
      .map(path => mkdir(path)));
    const parentNetns = await readlink('/proc/self/ns/net');
    try {
      await exec(unshare, ['-Urn', '--', '/bin/sh', '-ec', '"$1" link set dev lo up; shift; exec "$@"', 'sh',
        ip, process.execPath, fileURLToPath(import.meta.url), '--isolated', root, parentNetns, omp, ip, tar],
      { cwd, env, timeout: 55_000 });
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      if (/^unshare: unshare failed: (?:Operation not permitted|Permission denied|Function not implemented)\s*$/.test(stderr)) {
        t.skip('this host does not allow an isolated user/network namespace');
        return;
      }
      throw error;
    }
  });
}
