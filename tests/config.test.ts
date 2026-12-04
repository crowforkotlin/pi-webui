import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";
import { ConfigStore } from "../server/config.ts";

function fixture(t: TestContext, isOmp = true) {
	const root = mkdtempSync(join(tmpdir(), "pi-webui-config-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent"), cwd = join(root, "project");
	mkdirSync(agent);
	mkdirSync(cwd);
	return { root, agent, cwd, store: new ConfigStore(agent, cwd, isOmp) };
}
const errorStatus = (statusCode: number) => (error: unknown) => (error as { statusCode: number }).statusCode === statusCode;

const modelsFixture = {
	providers: {
		fixture: {
			baseUrl: "https://fixture.invalid/v1", api: "openai-completions", apiKey: "!existing command",
			headers: { Authorization: "fixture-private-header" },
			modelOverrides: { retained: { headers: { "X-Auth": "fixture-nested-header" } } },
			models: [{ id: "one", name: "One", headers: { "X-Key": "fixture-private-model-header" } }],
		},
	},
};

test("OMP picks the first existing model file; reads and export expose only approved fields", t => {
	const { agent, cwd, store } = fixture(t);
	const json = join(agent, "models.json"), yaml = join(agent, "models.yaml"), yml = join(agent, "models.yml");
	writeFileSync(json, "{}");
	assert.equal(store.read().path, json);
	writeFileSync(yaml, JSON.stringify(modelsFixture));
	assert.equal(store.read().path, yaml);
	writeFileSync(yml, JSON.stringify(modelsFixture));
	writeFileSync(join(agent, "config.yaml"), "modelRoles: {default: fixture/one}\nauth: {token: fixture-settings-token}\n");
	const conf = store.read();
	assert.equal(conf.path, yml);
	assert.equal(conf.settingsPath, join(agent, "config.yaml"));
	assert.deepEqual(conf.settings, { modelRoles: { default: "fixture/one" } });
	assert.deepEqual(conf.providers, [{ id: "fixture", hasKey: true, data: { baseUrl: "https://fixture.invalid/v1", api: "openai-completions" }, models: [{ id: "one", data: { name: "One" } }] }]);
	assert.doesNotMatch(JSON.stringify(store.export()), /fixture-private|fixture-nested|fixture-settings-token|existing command|hasKey/);
	assert.equal(store.read("project").path, null);
	assert.equal(store.read("project").settingsPath, join(cwd, ".omp", "config.yml"));
	assert.equal(lstatSync(yml).isFile(), true);
});

test("writes apply narrow patches, reject stale revisions and command references, and confirm endpoint changes", t => {
	const { agent, store } = fixture(t);
	const path = join(agent, "models.yml");
	writeFileSync(path, JSON.stringify(modelsFixture));
	const before = store.read();
	const action = { action: "model-save", provider: "fixture", id: "one", revision: before.revision };
	assert.throws(() => store.execute({ ...action, data: { baseUrl: "https://different.invalid" } }), errorStatus(409));
	assert.throws(() => store.execute({ ...action, data: { headers: { "X-Custom": "!new command" } } }), errorStatus(400));
	assert.throws(() => store.execute({ action: "provider-save", id: "fixture", revision: before.revision, data: { apiKey: "!new command" } }), errorStatus(400));
	store.execute({ ...action, confirmEndpointChange: true, data: { baseUrl: "https://different.invalid", maxTokens: 4096 } });
	assert.throws(() => store.execute({ ...action, data: { reasoning: false } }), errorStatus(409));
	let provider = parseYaml(readFileSync(path, "utf8")).providers.fixture;
	assert.deepEqual(provider, { ...modelsFixture.providers.fixture, models: [{ ...modelsFixture.providers.fixture.models[0], baseUrl: "https://different.invalid", maxTokens: 4096 }] });
	const revision = store.read().revision;
	store.execute({ action: "provider-save", id: "renamed", previous: "fixture", revision, data: {} });
	provider = parseYaml(readFileSync(path, "utf8")).providers.renamed;
	assert.equal(provider.apiKey, "!existing command");
	assert.equal(provider.models[0].maxTokens, 4096);
	const backups = store.backups().backups;
	assert.equal(backups.length, 2, "only successful writes snapshot existing files");
	const originals = backups.map(backup => JSON.parse(readFileSync(join(agent, ".pi-webui-backups", `${backup.id}.json`), "utf8")).raw);
	assert.ok(originals.includes(JSON.stringify(modelsFixture)));
	assert.ok(originals.some(raw => parseYaml(raw).providers.fixture.models[0].maxTokens === 4096));
});

test("malformed models do not hide good settings; local snapshots restore by revision without exposing payloads", t => {
	const { agent, store } = fixture(t);
	const models = join(agent, "models.yml");
	writeFileSync(models, "providers: {}\n");
	const initial = store.read();
	store.execute({ action: "backup-create", revision: initial.revision });
	const [backup] = store.backups().backups;
	assert.equal(backup.scope, "global");
	assert.equal(backup.kind, "models");
	assert.deepEqual(Object.keys(backup).sort(), ["createdAt", "id", "kind", "scope"]);
	const dir = join(agent, ".pi-webui-backups");
	assert.equal(lstatSync(dir).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(dir), [`${backup.id}.json`]);
	assert.equal(lstatSync(join(dir, `${backup.id}.json`)).mode & 0o777, 0o600);
	writeFileSync(models, "providers: [\n");
	writeFileSync(join(agent, "config.yml"), "defaultThinkingLevel: high\n");
	const broken = store.read();
	assert.match(broken.modelsError ?? "", /YAML or JSON object/);
	assert.equal(broken.settings.defaultThinkingLevel, "high");
	assert.throws(() => store.execute({ action: "backup-restore", backup: backup.id, revision: initial.revision }), errorStatus(409));
	store.execute({ action: "backup-restore", backup: backup.id, revision: broken.revision });
	assert.equal(readFileSync(models, "utf8"), "providers: {}\n");
	assert.equal(store.backups().backups.length, 2);
	assert.throws(() => store.execute({ action: "backup-delete", backup: "../../models.yml" }), errorStatus(400));
});

test("portable import checks both revisions and does not silently redirect retained credentials", t => {
	const { agent, store } = fixture(t);
	const path = join(agent, "models.yml");
	writeFileSync(path, JSON.stringify(modelsFixture));
	const initial = store.read();
	const data = { version: 1, scopes: { global: {
		providers: [{ id: "fixture", data: { baseUrl: "https://new.invalid" }, models: [] }],
		settings: { defaultThinkingLevel: "high" },
	} } };
	const action = { action: "import", revision: initial.revision, settingsRevision: initial.settingsRevision, data };
	assert.throws(() => store.execute(action), errorStatus(409));
	assert.throws(() => store.execute({ ...action, confirmEndpointChange: true, settingsRevision: "stale" }), errorStatus(409));
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), modelsFixture);
	store.execute({ ...action, confirmEndpointChange: true });
	const conf = store.read();
	assert.equal(conf.providers[0].data.baseUrl, "https://new.invalid");
	assert.equal(conf.providers[0].hasKey, true);
	assert.equal(conf.settings.defaultThinkingLevel, "high");
});

test("Pi targets native JSON settings and rejects unrelated symlinks and busy config locks", t => {
	const { root, agent, cwd, store } = fixture(t, false);
	const target = join(root, "external.json"), path = join(agent, "models.json");
	writeFileSync(target, "{}");
	symlinkSync(target, path);
	assert.match(store.read().modelsError ?? "", /symbolic link/);
	assert.throws(() => store.execute({ action: "provider-save", id: "fixture", data: {}, revision: null }), errorStatus(409));
	assert.equal(readlinkSync(path), target);
	assert.equal(readFileSync(target, "utf8"), "{}");
	const settings = store.read("project");
	store.execute({ action: "settings-save", scope: "project", revision: settings.settingsRevision, data: { defaultProvider: "fixture" } });
	assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".pi", "settings.json"), "utf8")), { defaultProvider: "fixture" });
	writeFileSync(join(cwd, ".pi", ".pi-webui-settings.lock"), "");
	assert.throws(() => store.execute({ action: "settings-save", scope: "project", revision: store.read("project").settingsRevision, data: {} }), errorStatus(409));
});

test("Chat projects the workspace default and resolves supported provider restrictions", t => {
	const { agent, cwd, store } = fixture(t);
	writeFileSync(join(agent, "config.yml"), "modelRoles: {default: fixture/one}\n");
	mkdirSync(join(cwd, ".omp"));
	writeFileSync(join(cwd, ".omp", "config.yml"), JSON.stringify({
		modelRoles: { default: "fixture/two" }, defaultThinkingLevel: "medium",
		disabledProviders: ["global-to-workspace", { path: cwd, providers: ["selected"] }, { path: `${cwd}-other`, providers: ["excluded"] }],
	}));
	const config = store.workerConfig();
	assert.equal(config.defaultModel, "fixture/two");
	assert.equal(config.defaultThinkingLevel, "medium");
	assert.deepEqual(config.disabledProviders, ["global-to-workspace", "selected"]);
});

test("global provider toggle preserves unrelated settings, credentials and path restrictions", t => {
	const { agent, cwd, store } = fixture(t);
	const models = join(agent, "models.yml"), settings = join(agent, "config.yml");
	const raw = JSON.stringify(modelsFixture);
	const rule = { path: cwd, providers: ["workspace-only"] };
	writeFileSync(models, raw);
	writeFileSync(settings, JSON.stringify({ disabledProviders: ["other", rule], startup: { checkUpdate: false } }));
	const toggle = (enabled: boolean) => {
		const { revision, settingsRevision } = store.read();
		return { action: "provider-toggle", id: "fixture", revision, settingsRevision, enabled };
	};
	const disable = toggle(false);
	assert.deepEqual(store.execute(disable).disabledProviderIds, ["other", "fixture"]);
	assert.deepEqual(store.workerConfig().disabledProviders, ["other", "workspace-only", "fixture"]);
	assert.throws(() => store.execute(disable), errorStatus(409));
	assert.throws(() => store.execute({ ...toggle(true), revision: "stale" }), errorStatus(409));
	assert.deepEqual(store.execute(toggle(true)).disabledProviderIds, ["other"]);
	assert.deepEqual(parseYaml(readFileSync(settings, "utf8")), { disabledProviders: ["other", rule], startup: { checkUpdate: false } });
	assert.equal(readFileSync(models, "utf8"), raw);
	assert.deepEqual(store.backups().backups.map(backup => backup.kind), ["settings", "settings"]);
	store.execute(toggle(true));
	assert.equal(store.backups().backups.length, 2, "an unchanged setting does not create another snapshot");
});

test("OMP edits a same-user omp-ctl target without replacing its symlink", { skip: !process.getuid }, t => {
	const { root, agent, store } = fixture(t);
	const previousHome = process.env.HOME;
	const home = join(root, "home");
	const managed = join(home, ".omp-ctl");
	mkdirSync(managed, { recursive: true, mode: 0o700 });
	process.env.HOME = home;
	t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
	const target = join(managed, "models.yml"), path = join(agent, "models.yml");
	writeFileSync(target, "providers: {}\n", { mode: 0o600 });
	symlinkSync(target, path);
	const conf = store.read();
	assert.equal(conf.modelsError, undefined);
	store.execute({ action: "provider-save", id: "fixture", model: "new/model", revision: conf.revision,
		data: { baseUrl: "https://fixture.invalid/v1", api: "openai-completions", auth: "none" } });
	assert.equal(readlinkSync(path), target);
	assert.equal(parseYaml(readFileSync(target, "utf8")).providers.fixture.models[0].id, "new/model");
});

test("OMP role rotation and presets use native fields and preserve unrelated data", t => {
	const { agent, cwd, store } = fixture(t);
	const path = join(agent, "config.yml");
	writeFileSync(path, "modelRoles: {default: fixture/one}\ndefaultThinkingLevel: high\nother: keep\n");
	const save = (data: object, scope = "global") => store.execute({ action: "settings-save", scope, revision: store.read(scope).settingsRevision, data });
	assert.throws(() => save({ modelRoles: { "bad.name": "fixture/one" } }), errorStatus(400));
	assert.throws(() => save({ cycleOrder: ["default", "default"] }), errorStatus(400));
	save({ modelRoles: { review: "fixture/two" }, cycleOrder: ["review", "default"] });
	save({ modelRoles: { review: "fixture/one" }, cycleOrder: [] }, "project");
	assert.deepEqual(parseYaml(readFileSync(join(cwd, ".omp", "config.yml"), "utf8")), {modelRoles: {review: "fixture/one"}, cycleOrder: []});
	const preset = { action: "preset-create", name: "dev", revision: store.read().settingsRevision };
	store.execute(preset);
	assert.throws(() => store.execute(preset), errorStatus(409));
	assert.throws(() => store.execute({...preset, revision: store.read().settingsRevision}), errorStatus(409));
	assert.deepEqual(parseYaml(readFileSync(path, "utf8")), {
		modelRoles: { default: "fixture/one", review: "fixture/two" }, defaultThinkingLevel: "high", other: "keep",
		cycleOrder: ["review", "default"], modelPresets: { dev: { modelRoles: { default: "fixture/one", review: "fixture/two" }, defaultThinkingLevel: "high" } },
	});
	assert.deepEqual(store.read().modelPresets, [{ name: "dev", roleCount: 2 }]);
	store.execute({ action: "preset-delete", name: "dev", revision: store.read().settingsRevision });
	save({ cycleOrder: null, modelRoles: {review: null} });
	assert.deepEqual(parseYaml(readFileSync(path, "utf8")), {
		modelRoles: {default: "fixture/one"}, defaultThinkingLevel: "high", other: "keep", modelPresets: {},
	});
});
