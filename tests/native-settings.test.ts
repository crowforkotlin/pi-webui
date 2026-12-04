import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";
import { ConfigStore } from "../server/config.ts";
import { getNativeSettings, updateNativeSetting } from "../server/native-settings.ts";
import { startWebUI } from "../server/extension.ts";

function fixture(t: TestContext, raw?: string, isOmp = true) {
	const root = mkdtempSync(join(tmpdir(), "pi-webui-native-settings-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent"), cwd = join(root, "project"), path = join(agent, "config.yml");
	mkdirSync(agent);
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	if (raw !== undefined) writeFileSync(path, raw);
	const store = new ConfigStore(agent, cwd, isOmp);
	return { store, agent, cwd, path };
}

const entries = (catalog: ReturnType<typeof getNativeSettings>) => catalog.groups.flatMap(group => group.entries);
function entry(catalog: ReturnType<typeof getNativeSettings>, key: string) {
	const found = entries(catalog).find(entry => entry.key === key);
	assert.ok(found, `missing metadata for ${key}`);
	return found;
}
const status = (expected: number) => (error: unknown) => (error as { statusCode?: number })?.statusCode === expected;

const seeded = `# Keep this heading
startup:
  checkUpdate: false # Keep this sibling comment
  quiet: true # Keep this comment when setting
  unknown: preserve-me

auth:
  broker:
    token: fixture-secret-never-return
    url: https://fixture.invalid/private-path
modelRoles: { default: fixture/model }
unknown: ["!fixture-never-run", { bar: retained }]
`;

test("native tabs contain OMP metadata without raw credentials, commands, or unrelated values", t => {
	const { store, cwd, path } = fixture(t, `${seeded}tui: { motion: '!fixture-command-in-enum' }\n`);
	writeFileSync(join(cwd, ".omp", "config.yml"), "startup: { quiet: false }\n");
	const catalog = getNativeSettings(store);
	assert.match(catalog.revision, /^[\da-f]{64}$/);
	assert.equal(catalog.groups.length, 11);
	assert.equal(entries(catalog).length, 649);
	assert.equal(new Set(entries(catalog).map(row => row.key)).size, entries(catalog).length);
	assert.equal(entries(catalog).filter(row => row.editable).length, 42);
	assert.deepEqual(entry(catalog, "memory.backend"), {
		key: "memory.backend", label: "Memory Backend", description: "Off, local summary pipeline, Mnemopi SQLite, Hindsight remote memory, or Sharpshooter",
		type: "enum", configured: false, editable: true, options: ["off", "local", "hindsight", "mnemopi", "sharpshooter"], defaultValue: "off",
	});
	assert.equal(catalog.groups.find(group => group.id === "interaction")?.entries.some(row => row.key === "startup.quiet"), true);
	assert.deepEqual(entry(catalog, "startup.quiet"), {
		key: "startup.quiet", label: "Quiet Startup", description: "Skip welcome screen and startup status messages",
		type: "boolean", configured: true, editable: true, defaultValue: false, value: true,
	});
	for (const key of ["auth.broker.token", "auth.broker.url", "startup.checkUpdate"]) {
		const row = entry(catalog, key);
		assert.equal(row.configured, true);
		assert.equal(row.editable, false);
		assert.equal(Object.hasOwn(row, "value"), false);
	}
	const motion = entry(catalog, "tui.motion");
	assert.deepEqual(motion.options, ["full", "reduced", "none"]);
	assert.equal(motion.configured, true);
	assert.equal(Object.hasOwn(motion, "value"), false);
	assert.equal(entry(catalog, "statusLine.contextLine").defaultValue, "embedded");
	assert.equal(entries(catalog).some(row => /^(modelRoles|cycleOrder|mcp\.|keybindings\.)/.test(row.key)), false);
	assert.doesNotMatch(JSON.stringify(catalog), /fixture-secret-never-return|private-path|preserve-me|!fixture-|fixture\/model/);
	assert.match(readFileSync(path, "utf8"), /!fixture-command-in-enum/);
	assert.equal(store.backups().backups.length, 0);
});

test("native set and reset change only a single global YAML leaf and back up prior content", t => {
	const { store, agent, cwd, path } = fixture(t, seeded);
	const project = join(cwd, ".omp", "config.yml");
	writeFileSync(project, "startup: { quiet: true }\n");
	const initial = getNativeSettings(store);
	const body = { revision: initial.revision, key: "startup.quiet", action: "set", value: false };
	const changed = updateNativeSetting(store, body);
	assert.notEqual(changed.revision, initial.revision);
	assert.equal(entry(changed, body.key).value, false);
	const edited = readFileSync(path, "utf8");
	assert.match(edited, /quiet: false # Keep this comment when setting/);
	assert.match(edited, /checkUpdate: false # Keep this sibling comment/);
	assert.deepEqual(parseYaml(edited), { ...parseYaml(seeded), startup: { ...parseYaml(seeded).startup, quiet: false } });
	assert.throws(() => updateNativeSetting(store, body), status(409));
	assert.equal(updateNativeSetting(store, { ...body, revision: changed.revision }).revision, changed.revision);
	assert.equal(store.backups().backups.length, 1);
	const reset = updateNativeSetting(store, { revision: changed.revision, key: body.key, action: "reset" });
	assert.equal(entry(reset, body.key).configured, false);
	assert.equal(Object.hasOwn(entry(reset, body.key), "value"), false);
	const expected = parseYaml(seeded);
	delete expected.startup.quiet;
	assert.deepEqual(parseYaml(readFileSync(path, "utf8")), expected);
	assert.equal(readFileSync(project, "utf8"), "startup: { quiet: true }\n");
	const backups = store.backups().backups;
	assert.deepEqual(backups.map(row => [row.scope, row.kind]), [["global", "settings"], ["global", "settings"]]);
	assert.deepEqual(new Set(backups.map(({ id }) => JSON.parse(readFileSync(join(agent, ".pi-webui-backups", `${id}.json`), "utf8")).raw)), new Set([seeded, edited]));
	assert.equal(updateNativeSetting(store, { revision: reset.revision, key: body.key, action: "reset" }).revision, reset.revision);
	assert.equal(store.backups().backups.length, 2);
});

test("native write rules reject unknown paths, commands, secret fields, raw objects and out-of-range values", t => {
	const { store, path } = fixture(t, seeded);
	const { revision } = getNativeSettings(store);
	for (const [key, value] of [
		["__proto__.quiet", true], ["constructor.prototype", true], ["startup", { quiet: true }],
		["startup.quiet", "false"], ["startup.quiet", []], ["startup.quiet", null], ["startup.checkUpdate", true],
		["tui.motion", "!fixture-never-run"], ["tui.motion", "unknown"], ["theme.dark", "!fixture-never-run"],
		["auth.broker.token", "fixture-new-secret"], ["auth.broker.url", "https://fixture.invalid/new"],
		["mcp.enabled", true], ["modelRoles.default", "fixture/model"], ["temperature", -0.5], ["temperature", 2],
		["temperature", NaN], ["topK", 1.5], ["tui.maxFps", 121],
	]) assert.throws(() => updateNativeSetting(store, { revision, key, action: "set", value }), status(400));
	assert.throws(() => updateNativeSetting(store, { revision, key: "auth.broker.token", action: "reset" }), status(400));
	assert.throws(() => updateNativeSetting(store, { revision, key: "startup.quiet", action: "reset", value: false }), status(400));
	assert.throws(() => updateNativeSetting(store, { revision, key: "startup.quiet", action: "set", value: false, scope: "project" }), status(400));
	assert.equal(getNativeSettings(store).revision, revision);
	assert.equal(readFileSync(path, "utf8"), seeded);
	assert.equal(store.backups().backups.length, 0);
	const motion = updateNativeSetting(store, { revision, key: "tui.motion", action: "set", value: "reduced" });
	const fps = updateNativeSetting(store, { revision: motion.revision, key: "tui.maxFps", action: "set", value: 120 });
	const temperature = updateNativeSetting(store, { revision: fps.revision, key: "temperature", action: "set", value: -1 });
	assert.deepEqual(parseYaml(readFileSync(path, "utf8")).tui, { motion: "reduced", maxFps: 120 });
	assert.equal(entry(temperature, "temperature").value, -1);
});

test("native edits reject YAML aliases, anchored settings, and nonmapping ancestors; plain Pi is unsupported", t => {
	for (const initial of [
		"startup: &config { quiet: true }\nother: *config\n",
		"startup: { quiet: &setting true }\nother: *setting\n",
		"other: &config { quiet: true }\nstartup: *config\n",
		"startup: null\n",
		"startup: { quiet: [true, false] }\n",
	]) {
		const { store, path } = fixture(t, initial);
		const { revision } = getNativeSettings(store);
		assert.throws(() => updateNativeSetting(store, { revision, key: "startup.quiet", action: "set", value: false }), status(409));
		assert.equal(readFileSync(path, "utf8"), initial);
		assert.equal(store.backups().backups.length, 0);
	}
	const { store } = fixture(t, undefined, false);
	assert.throws(() => getNativeSettings(store), status(501));
});

test("native reset on a missing file is a no-op; external edits invalidate a revision", t => {
	const { store, path } = fixture(t);
	const { revision } = getNativeSettings(store);
	assert.equal(updateNativeSetting(store, { revision, key: "startup.quiet", action: "reset" }).revision, revision);
	assert.equal(existsSync(path), false);
	writeFileSync(path, "startup: { quiet: false }\n");
	assert.throws(() => updateNativeSetting(store, { revision, key: "startup.quiet", action: "set", value: true }), status(409));
	assert.equal(readFileSync(path, "utf8"), "startup: { quiet: false }\n");
	assert.equal(store.backups().backups.length, 0);
});

test("the loopback WebUI serves and authorizes native catalog reads, writes, and resets", async t => {
	const { agent, cwd, path } = fixture(t, seeded);
	const service = await startWebUI({ agentDir: agent, cwd, isOmp: true }, 36000 + Math.floor(Math.random() * 23000));
	t.after(service.close);
	const { origin, hash } = new URL(service.url);
	const authorization = `Bearer ${new URLSearchParams(hash.slice(1)).get("key")}`;
	const route = `${origin}/api/native-settings`;
	const post = (body: unknown, requestOrigin?: string) => fetch(route, {
		method: "POST", headers: { authorization, "Content-Type": "application/json", ...(requestOrigin && { origin: requestOrigin }) },
		body: JSON.stringify(body),
	});
	assert.equal((await fetch(`${origin}/native-settings.js`)).status, 200);
	assert.equal((await fetch(route)).status, 401);
	assert.equal((await fetch(`${route}?scope=project`, { headers: { authorization } })).status, 400);
	const response = await fetch(route, { headers: { authorization } });
	assert.equal(response.status, 200);
	const catalog: ReturnType<typeof getNativeSettings> = await response.json();
	assert.equal(entry(catalog, "startup.quiet").value, true);
	assert.doesNotMatch(JSON.stringify(catalog), /fixture-secret-never-return|!fixture-never-run/);
	const change = { revision: catalog.revision, key: "startup.quiet", action: "set", value: false };
	assert.equal((await post(change)).status, 403);
	assert.equal(readFileSync(path, "utf8"), seeded);
	const saved = await post(change, origin);
	assert.equal(saved.status, 200);
	const savedCatalog = await saved.json();
	assert.equal(entry(savedCatalog, "startup.quiet").value, false);
	assert.equal((await post(change, origin)).status, 409);
	const reset = await post({ revision: savedCatalog.revision, key: "startup.quiet", action: "reset" }, origin);
	assert.equal(reset.status, 200);
	assert.equal(entry(await reset.json(), "startup.quiet").configured, false);
});
