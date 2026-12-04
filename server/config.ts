import { createHmac, randomBytes } from "node:crypto";
import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
	readdirSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

type Fields = Record<string, unknown>;
type Scope = "global" | "project";
type Kind = "models" | "settings";
type ProviderView = { id: string; hasKey?: boolean; data: Fields; models: Array<{ id: string; data: Fields }> };
type Snapshot = { path: string; target: string; raw: string | null; revision: string };
type Backup = { id: string; scope: Scope; kind: Kind; createdAt: string; path: string; raw: string };
type Validator = (value: unknown) => boolean;

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_BACKUP_BYTES = MAX_CONFIG_BYTES * 6 + 8192;
const BACKUP_ID = /^[0-9a-f]{32}$/;
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PI_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "openai-codex-responses",
	"azure-openai-responses", "bedrock-converse-stream", "google-generative-ai", "google-vertex", "google-gemini-cli",
	"mistral-conversations"];
const OMP_APIS = [...PI_APIS.filter(api => api !== "google-gemini-cli" && api !== "mistral-conversations"),
	"openrouter-decisions", "openai-decisions", "google-decisions", "workers-ai-systemone", "liquid-systemone", "nace-systemone", "typesafe"];
const OMP_MODEL_APIS = [...OMP_APIS, "openai-images", "openrouter-images", "xai-tts", "openai-speech", "openai-embeddings",
	"openrouter-rerank", "openrouter-video", "openai-transcriptions", "xai-stt"];
const BUILTIN_PROVIDERS = new Set(["anthropic", "openai", "openai-codex", "azure-openai", "google", "google-vertex", "vertex",
	"amazon-bedrock", "bedrock", "mistral", "groq", "cerebras", "xai", "openrouter", "vercel-ai-gateway", "zai", "huggingface",
	"kimi-for-coding", "minimax", "ollama"]);
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

class ConfigError extends Error {
	readonly statusCode: number;
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "ConfigError";
		this.status = this.statusCode = status;
	}
}

function errno(error: unknown) { return (error as NodeJS.ErrnoException | undefined)?.code; }
function fields(value: unknown): Fields | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return;
	const prototype = Object.getPrototypeOf(value);
	if (prototype === Object.prototype || prototype === null) return value as Fields;
}
function requireFields(value: unknown, label: string) {
	const result = fields(value);
	if (!result) throw new ConfigError(`${label} must be an object.`);
	return result;
}
function valueAt(value: Fields, key: string) { return Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown, max = 2048): value is string {
	return typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= max
		&& !/[\x00-\x1f\x7f-\x9f]/.test(value);
}
function isCommand(value: unknown) { return typeof value === "string" && value.trimStart().startsWith("!"); }
function plain(value: unknown, max = 2048): value is string { return text(value, max) && !isCommand(value); }
function id(value: unknown, label: string) {
	if (!plain(value, label === "Provider ID" ? 128 : 2048) || BLOCKED_KEYS.has(value)) throw new ConfigError(`Invalid ${label.toLowerCase()}.`);
	return value;
}
function requireChoice(value: unknown, choices: readonly string[], label: string) {
	if (typeof value !== "string" || !choices.includes(value)) throw new ConfigError(`Invalid ${label}.`);
	return value;
}
function endpoint(value: unknown) {
	if (!plain(value) || !/^https?:\/\//i.test(value) || /[?#\\]/.test(value)) return false;
	try { const url = new URL(value); return !!url.hostname && !url.username && !url.password; }
	catch { return false; }
}
function roleName(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value)
		&& !BLOCKED_KEYS.has(value) && !/(?:password|secret|token|api[-_]?keys?|headers|authorization|credentials)/i.test(value);
}
function bool(value: unknown) { return typeof value === "boolean"; }
function count(value: unknown) { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function cost(value: unknown) { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function oneOf(...options: string[]): Validator { return value => typeof value === "string" && options.includes(value); }
function list(validator: Validator): Validator { return value => Array.isArray(value) && value.length <= 256 && value.every(entry => validator(entry)); }
const COST = { input: cost, output: cost, cacheRead: cost, cacheWrite: cost };
const THINKING = {
	mode: oneOf("effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"),
	efforts: list(oneOf(...EFFORTS)), defaultLevel: oneOf(...EFFORTS), minLevel: oneOf(...EFFORTS),
	maxLevel: oneOf(...EFFORTS), levels: list(oneOf(...EFFORTS)), supportsDisplay: bool, requiresEffort: bool,
};
const COMMON_SETTINGS = { hideThinkingBlock: bool, enabledModels: list(plain) };
const PI_SETTINGS = {
	...COMMON_SETTINGS, defaultThinkingLevel: oneOf("off", ...EFFORTS.slice(0, -1)),
	defaultProvider: plain, defaultModel: plain, theme: plain, themeLight: plain, themeDark: plain, quietStartup: bool,
};
const OMP_SETTINGS = {
	...COMMON_SETTINGS, defaultThinkingLevel: oneOf("auto", ...EFFORTS),
	disabledProviders: list(plain), modelRoleStorage: oneOf("global", "project"),
	cycleOrder: value => Array.isArray(value) && value.length <= 256 && value.every(roleName) && new Set(value).size === value.length,
};

function publicFields(value: Fields, validators: Record<string, Validator>): Fields {
	return Object.fromEntries(Object.entries(validators).flatMap(([key, check]) => {
		const entry = valueAt(value, key);
		return check(entry) ? [[key, entry]] : [];
	}));
}
function safeMap(value: unknown, check: Validator, keys?: readonly string[]): Fields | undefined {
	const source = fields(value);
	if (!source) return;
	return Object.fromEntries(Object.entries(source).filter(([key, entry]) => !BLOCKED_KEYS.has(key)
		&& !/(?:password|secret|token|api[-_]?keys?|headers|authorization|credentials)/i.test(key)
		&& (keys ? keys.includes(key) : plain(key, 128)) && check(entry)));
}
function patchMap(target: unknown, patch: unknown, label: string, check: Validator, keys?: readonly string[], keepNull = false) {
	const result = { ...fields(target) };
	for (const [key, value] of Object.entries(requireFields(patch, label))) {
		if (!plain(key, 128) || BLOCKED_KEYS.has(key) || (keys && !keys.includes(key)) || (value !== null && !check(value))) {
			throw new ConfigError(`Invalid ${label}.`);
		}
		if (value === null && !keepNull) delete result[key];
		else result[key] = value;
	}
	return result;
}
function patchScalars(target: Fields, data: Fields, validators: Record<string, Validator>) {
	for (const [key, value] of Object.entries(data)) {
		const validate = valueAt(validators, key) as Validator | undefined;
		if (!validate || (value !== null && !validate(value))) throw new ConfigError("Unsupported field or invalid value.");
		if (value === null) delete target[key];
		else target[key] = value;
	}
}
function patchHeaders(target: unknown, patch: unknown) {
	const result = { ...fields(target) };
	for (const [name, value] of Object.entries(requireFields(patch, "Headers"))) {
		if (BLOCKED_KEYS.has(name) || !/^[!#$%&'*+.^_`|~\w-]{1,128}$/.test(name) || (value !== null && !plain(value, 8192))) {
			throw new ConfigError("Invalid header name or value; command references are not allowed.");
		}
		for (const key of Object.keys(result)) if (key.toLowerCase() === name.toLowerCase()) delete result[key];
		if (value !== null) result[name] = value;
	}
	return result;
}
function modelObject(value: unknown): Fields | undefined { return typeof value === "string" ? { id: value } : fields(value); }

// These files may contain credentials. Only open regular files at the fixed paths; never follow a leaf symlink.
function fixedDirectory(path: string, create = false, privateMode = false): boolean {
	try {
		const stat = lstatSync(path);
		if (!stat.isDirectory() || realpathSync(path) !== path
			|| (privateMode && ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())))) {
			throw new ConfigError("The configuration directory is not a safe local directory.", 409);
		}
		return true;
	} catch (error) {
		if (errno(error) !== "ENOENT") throw error;
		if (!create) return false;
		const parent = dirname(path);
		if (parent === path) throw error;
		fixedDirectory(parent, true);
		try { mkdirSync(path, { mode: 0o700 }); }
		catch (error) { if (errno(error) !== "EEXIST") throw error; }
		return fixedDirectory(path, false, privateMode);
	}
}
function present(path: string) {
	if (!fixedDirectory(dirname(path))) return false;
	try { lstatSync(path); return true; }
	catch (error) { if (errno(error) === "ENOENT") return false; throw error; }
}
function readFile(path: string, limit = MAX_CONFIG_BYTES, privateMode = false) {
	if (!fixedDirectory(dirname(path), false, privateMode)) return null;
	let fd: number;
	try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
	catch (error) {
		if (errno(error) === "ENOENT") return null;
		if (errno(error) === "ELOOP") throw new ConfigError("Symbolic links are not editable by the Web UI.", 409);
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1
			|| (privateMode && ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())))) {
			throw new ConfigError("The configuration path is not a safe regular file.", 409);
		}
		if (stat.size > limit) throw new ConfigError("The configuration file is too large.", 413);
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(Math.min(65536, limit + 1));
		while (true) {
			const length = readSync(fd, buffer, 0, Math.min(buffer.length, limit + 1 - total), null);
			if (length === 0) break;
			total += length;
			if (total > limit) throw new ConfigError("The configuration file is too large.", 413);
			chunks.push(Buffer.from(buffer.subarray(0, length)));
		}
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
	} finally { closeSync(fd); }
}
function removeIfPresent(path: string) { try { unlinkSync(path); } catch (error) { if (errno(error) !== "ENOENT") throw error; } }
function stage(path: string, raw: string, limit = MAX_CONFIG_BYTES) {
	if (Buffer.byteLength(raw) > limit) throw new ConfigError("The configuration file is too large.", 413);
	const temp = join(dirname(path), `.pi-webui-${randomBytes(16).toString("hex")}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	try { writeFileSync(fd, raw, "utf8"); fsyncSync(fd); }
	catch (error) { removeIfPresent(temp); throw error; }
	finally { closeSync(fd); }
	return temp;
}
function parse(snapshot: Snapshot) {
	const raw = snapshot.raw?.trim();
	if (!raw) return {};
	try {
		const root = snapshot.path.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw, { maxAliasCount: 32, logLevel: "error" });
		const parsed = requireFields(root, "Configuration");
		// Reject cyclic aliases and bound depth/size before any recursive processing.
		assertTree(parsed);
		return parsed;
	} catch { throw new ConfigError("The configuration file is not a supported YAML or JSON object.", 422); }
}
function assertTree(root: unknown) {
	let visits = 0;
	function visit(value: unknown, depth: number) {
		if (++visits > 100_000 || depth > 64) throw new ConfigError("The configuration is too deeply nested or too large.");
		if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
		else if (fields(value)) {
			for (const [key, item] of Object.entries(value as Fields)) {
				if (BLOCKED_KEYS.has(key)) throw new ConfigError("Unsupported configuration key.");
				visit(item, depth + 1);
			}
		}
		else if (value !== null && typeof value !== "string" && typeof value !== "boolean"
			&& !(typeof value === "number" && Number.isFinite(value))) throw new ConfigError("Unsupported configuration value.");
	}
	visit(root, 0);
}
function serialize(path: string, value: Fields) {
	return path.endsWith(".json") ? `${JSON.stringify(value, null, 2)}\n` : stringifyYaml(value, { lineWidth: 0 });
}
function providerMap(config: Fields) {
	if (!Object.hasOwn(config, "providers")) return {};
	return requireFields(config.providers, "Providers");
}
function modelArray(provider: Fields): unknown[] {
	if (!Object.hasOwn(provider, "models")) return [];
	if (!Array.isArray(provider.models)) throw new ConfigError("Models must be an array.", 422);
	return provider.models;
}
function ensureRevision(snapshot: Snapshot, revision: unknown) {
	if (typeof revision !== "string" || revision !== snapshot.revision) {
		throw new ConfigError("The configuration changed. Reload it before saving.", 409);
	}
}
function noNewCommands(previous: unknown, next: unknown) {
	if (isCommand(next) && previous !== next) throw new ConfigError("The backup would add a command reference. Restore it outside the Web UI.", 409);
	if (Array.isArray(next)) next.forEach((item, index) => noNewCommands(Array.isArray(previous) ? previous[index] : undefined, item));
	else if (fields(next)) {
		const old = fields(previous) ?? {};
		for (const [key, value] of Object.entries(next as Fields)) noNewCommands(valueAt(old, key), value);
	}
}

export class ConfigStore {
	private readonly agentDir: string;
	private readonly cwd: string;
	private readonly isOmp: boolean;
	private readonly revisionKey = randomBytes(32);

	constructor(agentDir: string, cwd: string, isOmp = false) {
		const canonical = (path: string) => {
			try { return realpathSync(path); }
			catch (error) { if (errno(error) !== "ENOENT") throw error; return resolve(path); }
		};
		this.agentDir = canonical(agentDir);
		this.cwd = canonical(cwd);
		this.isOmp = isOmp;
	}

	private get protocols() { return this.isOmp ? OMP_APIS : PI_APIS; }
	private get backupDir() { return join(this.agentDir, ".pi-webui-backups"); }
	private scope(scope: unknown = "global"): Scope { return requireChoice(scope, ["global", "project"], "scope") as Scope; }
	private kind(kind: unknown = "models"): Kind { return requireChoice(kind, ["models", "settings"], "backup kind") as Kind; }
	private directory(scope: Scope) { return scope === "global" ? this.agentDir : join(this.cwd, this.isOmp ? ".omp" : ".pi"); }
	private names(scope: Scope, kind: Kind) {
		if (kind === "models") return scope === "project" ? [] : this.isOmp ? ["models.yml", "models.yaml", "models.json"] : ["models.json"];
		if (!this.isOmp) return ["settings.json"];
		return scope === "project" ? ["config.yml"] : ["config.yml", "config.yaml"];
	}
	private path(scope: Scope, kind: Kind) {
		const candidates = this.names(scope, kind).map(name => join(this.directory(scope), name));
		return candidates.find(present) ?? candidates[0] ?? null;
	}
	private fallbackPath(scope: Scope, kind: Kind) {
		const filename = this.names(scope, kind)[0];
		return filename ? join(this.directory(scope), filename) : null;
	}
	private target(scope: Scope, path: string) {
		if (!present(path)) return path;
		const link = lstatSync(path);
		if (!link.isSymbolicLink()) return path;
		// omp-ctl intentionally links native global files to its fixed per-user store.
		const uid = process.getuid?.();
		const store = join(realpathSync(homedir()), ".omp-ctl");
		const target = join(store, basename(path));
		if (!this.isOmp || scope !== "global" || uid === undefined || link.uid !== uid
			|| resolve(dirname(path), readlinkSync(path)) !== target || !fixedDirectory(store)) {
			throw new ConfigError("This configuration symbolic link is not editable by the Web UI.", 409);
		}
		const directory = lstatSync(store);
		const file = lstatSync(target);
		if (directory.uid !== uid || (directory.mode & 0o022) || !file.isFile() || file.uid !== uid
			|| (file.mode & 0o022) || file.nlink !== 1) {
			throw new ConfigError("The managed configuration target is not a safe same-user file.", 409);
		}
		return target;
	}
	private snapshot(scope: Scope, kind: Kind): Snapshot {
		const path = this.path(scope, kind);
		if (path === null) throw new ConfigError("The host does not support project model configuration.", 400);
		const target = this.target(scope, path);
		const raw = readFile(target);
		const revision = createHmac("sha256", this.revisionKey).update(path).update("\0").update(target)
			.update(raw === null ? "\0missing" : `\0present\0${raw}`).digest("hex");
		return { path, target, raw, revision };
	}
	private locks<T>(scope: Scope, kinds: Kind[], operation: () => T): T {
		const dir = this.directory(scope);
		for (const kind of kinds) if (!this.names(scope, kind).length) throw new ConfigError("The host does not support project model configuration.");
		// Do not create a project config directory through a replaced working directory.
		if (scope === "project" && !fixedDirectory(this.cwd)) throw new ConfigError("The project directory is unavailable.", 409);
		fixedDirectory(dir, true);
		const paths = new Set<string>();
		for (const kind of kinds) {
			const path = this.path(scope, kind)!;
			const target = this.target(scope, path);
			paths.add(join(dir, `.pi-webui-${kind}.lock`));
			if (target !== path) paths.add(join(dirname(target), `.pi-webui-${kind}.lock`));
		}
		const acquired: Array<{ fd: number; path: string }> = [];
		try {
			for (const path of [...paths].sort()) {
				try { acquired.push({ fd: openSync(path, "wx", 0o600), path }); }
				catch (error) { if (errno(error) === "EEXIST") throw new ConfigError("The configuration is locked by another writer.", 409); throw error; }
			}
			return operation();
		} finally {
			for (const { fd, path } of acquired.reverse()) { closeSync(fd); removeIfPresent(path); }
		}
	}
	private commit(scope: Scope, changes: Array<{ kind: Kind; before: Snapshot; raw: string }>) {
		const staged: Array<{ kind: Kind; before: Snapshot; raw: string; path: string; rollback?: string }> = [];
		const written: typeof staged = [];
		try {
			for (const change of changes) {
				if (change.raw === change.before.raw) continue;
				const item: typeof staged[number] = { ...change, path: stage(change.before.target, change.raw) };
				staged.push(item);
				if (changes.length > 1 && change.before.raw !== null) item.rollback = stage(change.before.target, change.before.raw);
			}
			for (const item of staged) ensureRevision(this.snapshot(scope, item.kind), item.before.revision);
			for (const item of staged) if (item.before.raw !== null) this.createBackup(scope, item.kind, item.before);
			for (const item of staged) {
				ensureRevision(this.snapshot(scope, item.kind), item.before.revision);
				if (item.before.raw === null) {
					try { linkSync(item.path, item.before.target); }
					catch (error) { if (errno(error) === "EEXIST") throw new ConfigError("The configuration changed. Reload it before saving.", 409); throw error; }
				} else renameSync(item.path, item.before.target);
				written.push(item);
			}
		} catch (error) {
			for (const item of written.reverse()) {
				try {
					const current = this.snapshot(scope, item.kind);
					if (current.target !== item.before.target || current.raw !== item.raw) throw new Error();
					if (item.rollback) renameSync(item.rollback, item.before.target);
					else unlinkSync(item.before.target);
				} catch { throw new ConfigError("The import could not finish or roll back because a file changed. Inspect both configuration files.", 409); }
			}
			throw error;
		} finally {
			for (const item of staged) { removeIfPresent(item.path); if (item.rollback) removeIfPresent(item.rollback); }
		}
	}

	// In-process access only. The native settings adapter projects an allowlist for HTTP.
	readNativeSettings() {
		if (!this.isOmp) throw new ConfigError("This page requires Oh My Pi.", 501);
		const snapshot = this.snapshot("global", "settings");
		return { revision: snapshot.revision, config: parse(snapshot) };
	}
	writeNativeSetting(revision: unknown, edit: (raw: string | null) => string | null) {
		if (!this.isOmp) throw new ConfigError("This page requires Oh My Pi.", 501);
		this.locks("global", ["settings"], () => {
			const before = this.snapshot("global", "settings");
			ensureRevision(before, revision);
			parse(before);
			const raw = edit(before.raw);
			if (raw !== null && raw !== before.raw) {
				parse({ ...before, raw });
				this.commit("global", [{ kind: "settings", before, raw }]);
			}
		});
	}

	workerConfig() {
		const models = parse(this.snapshot("global", "models"));
		const global = parse(this.snapshot("global", "settings"));
		const project = parse(this.snapshot("project", "settings"));
		const defaults = [fields(project.modelRoles)?.default, fields(global.modelRoles)?.default];
		const restrictions = Object.hasOwn(project, "disabledProviders") ? project.disabledProviders : global.disabledProviders;
		const strings = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((item): item is string => plain(item));
		const disabled = Array.isArray(restrictions) ? restrictions.flatMap(value => {
			if (typeof value === "string") return strings(value);
			const rule = fields(value);
			if (!rule) return [];
			const prefixes = ["path", "paths", "pathPrefix", "pathPrefixes"].flatMap(key => strings(valueAt(rule, key)));
			if (!prefixes.some(prefix => {
				const expanded = prefix === "~" ? homedir() : prefix.startsWith("~/") ? join(homedir(), prefix.slice(2)) : prefix;
				const distance = relative(resolve(this.cwd, expanded), this.cwd);
				return distance !== ".." && !distance.startsWith(`..${sep}`) && !isAbsolute(distance);
			})) return [];
			return ["values", "items", "providers"].flatMap(key => strings(valueAt(rule, key)));
		}) : [];
		return { providers: providerMap(models), defaultModel: defaults.find(value => plain(value)),
			defaultThinkingLevel: [project.defaultThinkingLevel, global.defaultThinkingLevel].find(OMP_SETTINGS.defaultThinkingLevel),
			disabledProviders: [...new Set(disabled)],
		};
	}

	status() {
		return {
			mode: this.isOmp ? "omp" : "pi", isOmp: this.isOmp,
			scopes: (["global", "project"] as const).map(id => {
				const locate = (kind: Kind) => { try { return this.path(id, kind); } catch { return this.fallbackPath(id, kind); } };
				return { id, path: locate("models"), settingsPath: locate("settings") };
			}),
		};
	}
	private providerView(config: Fields): ProviderView[] {
		return Object.entries(providerMap(config)).map(([id, value]) => {
			const provider = requireFields(value, "Provider");
			const data = publicFields(provider, this.providerValidators());
			const models = modelArray(provider).map(value => {
				const model = modelObject(value);
				if (!model || !plain(model.id)) throw new ConfigError("A model entry has an invalid ID.", 422);
				const data = publicFields(model, this.modelValidators());
				const cost = safeMap(model.cost, amount => typeof amount === "number" && Number.isFinite(amount) && amount >= 0, Object.keys(COST));
				if (cost) data.cost = cost;
				if (this.isOmp) {
					const thinking = fields(model.thinking);
					if (thinking) {
						const safeThinking = publicFields(thinking, THINKING);
						const effortMap = safeMap(thinking.effortMap, value => value === null || plain(value, 200), EFFORTS);
						if (effortMap) safeThinking.effortMap = effortMap;
						data.thinking = safeThinking;
					}
				} else {
					const map = safeMap(model.thinkingLevelMap, value => value === null || plain(value, 200), EFFORTS.slice(0, -1));
					if (map) data.thinkingLevelMap = map;
				}
				return { id: model.id, data };
			});
			const hasKey = typeof provider.apiKey === "string" && !!provider.apiKey && !["dummy", "ollama"].includes(provider.apiKey);
			return { id, data, models, hasKey };
		});
	}
	private settingsView(config: Fields) {
		const settings = publicFields(config, this.isOmp ? OMP_SETTINGS : PI_SETTINGS);
		const roles = this.isOmp ? safeMap(config.modelRoles, plain) : undefined;
		if (roles) settings.modelRoles = roles;
		return settings;
	}
	read(scope?: string) {
		const selected = this.scope(scope);
		let path = this.fallbackPath(selected, "models");
		let settingsPath = this.fallbackPath(selected, "settings");
		let revision: string | null = null;
		let settingsRevision: string | null = null;
		let providers: ProviderView[] = [];
		let settings: Fields = {};
		let disabledProviderIds: string[] | undefined;
		let modelPresets: Array<{name: string; roleCount: number | null}> | undefined;
		let modelsError: string | undefined;
		let settingsError: string | undefined;
		if (path !== null) {
			try {
				path = this.path(selected, "models");
				const snapshot = this.snapshot(selected, "models");
				revision = snapshot.revision;
				providers = this.providerView(parse(snapshot));
			} catch (error) { modelsError = error instanceof ConfigError ? error.message : "Could not read the models configuration."; }
		}
		try {
			settingsPath = this.path(selected, "settings");
			const snapshot = this.snapshot(selected, "settings");
			settingsRevision = snapshot.revision;
			const parsed = parse(snapshot);
			settings = this.settingsView(parsed);
			if (this.isOmp && selected === "global") {
				modelPresets = Object.entries(fields(parsed.modelPresets) ?? {}).filter(([name]) => roleName(name)).map(([name, raw]) => {
					const roles = fields(fields(raw)?.modelRoles);
					return { name, roleCount: roles ? Object.keys(roles).length : null };
				});
			}
			if (this.isOmp && selected === "global" && (parsed.disabledProviders == null || Array.isArray(parsed.disabledProviders))) {
				disabledProviderIds = Array.isArray(parsed.disabledProviders) ? parsed.disabledProviders.filter((value): value is string => plain(value)) : [];
			}
		} catch (error) { settingsError = error instanceof ConfigError ? error.message : "Could not read the settings configuration."; }
		return { scope: selected, path, revision, providers, settings, settingsRevision, settingsPath, disabledProviderIds, modelPresets,
			protocols: [...this.protocols], ...(modelsError && { modelsError }), ...(settingsError && { settingsError }) };
	}
	private providerValidators(): Record<string, Validator> {
		return { api: value => plain(value, 128), baseUrl: endpoint, authHeader: bool, disableStrictTools: bool,
			...(this.isOmp && { auth: oneOf("apiKey", "none", "oauth") }) };
	}
	private modelValidators(): Record<string, Validator> {
		return { name: value => plain(value, 256), api: value => plain(value, 128), baseUrl: endpoint, reasoning: bool,
			input: list(oneOf("text", "image")),
			contextWindow: count, maxTokens: count };
	}
	private patchProvider(target: Fields, source: Fields) {
		const { apiKey, headers, ...data } = source;
		patchScalars(target, data, { ...this.providerValidators(), api: value => value === target.api || this.protocols.some(api => api === value) });
		if (Object.hasOwn(source, "apiKey")) {
			if (apiKey === null) delete target.apiKey;
			else if (!plain(apiKey, 8192)) throw new ConfigError("Invalid API key; command references are not allowed.");
			else target.apiKey = apiKey;
		}
		if (Object.hasOwn(source, "headers")) {
			if (headers === null) delete target.headers;
			else target.headers = patchHeaders(target.headers, headers);
		}
	}
	private patchModel(target: Fields, source: Fields) {
		const { headers, cost, thinking, thinkingLevelMap, ...data } = source;
		const protocols = this.isOmp ? OMP_MODEL_APIS : this.protocols;
		patchScalars(target, data, { ...this.modelValidators(), api: value => value === target.api || protocols.some(api => api === value) });
		if (Object.hasOwn(source, "headers")) {
			if (headers === null) delete target.headers;
			else target.headers = patchHeaders(target.headers, headers);
		}
		if (Object.hasOwn(source, "cost")) {
			if (cost === null) delete target.cost;
			else {
				const next = { ...fields(target.cost) };
				patchScalars(next, requireFields(cost, "Cost"), COST);
				if (Object.keys(COST).some(key => !COST.input(next[key]))) throw new ConfigError("Set all four model cost values.");
				target.cost = next;
			}
		}
		if (Object.hasOwn(source, "thinking")) {
			if (!this.isOmp) throw new ConfigError("This host does not support the thinking object.");
			if (thinking === null) delete target.thinking;
			else {
				const patch = requireFields(thinking, "Thinking");
				const { effortMap, ...data } = patch;
				const next = { ...fields(target.thinking) };
				patchScalars(next, data, THINKING);
				if (Object.hasOwn(patch, "effortMap")) {
					if (effortMap === null) delete next.effortMap;
					else next.effortMap = patchMap(next.effortMap, effortMap, "effort map", value => plain(value, 200), EFFORTS, true);
				}
				const levels = next.efforts ?? next.levels;
				if (!THINKING.mode(next.mode) || (Array.isArray(levels) ? !levels.length || new Set(levels).size !== levels.length
					|| (next.defaultLevel !== undefined && !levels.includes(next.defaultLevel))
					: !THINKING.minLevel(next.minLevel) || !THINKING.maxLevel(next.maxLevel))) {
					throw new ConfigError("Set a valid thinking mode and supported thinking levels.");
				}
				target.thinking = next;
			}
		}
		if (Object.hasOwn(source, "thinkingLevelMap")) {
			if (this.isOmp) throw new ConfigError("Use the OMP thinking object instead of thinkingLevelMap.");
			if (thinkingLevelMap === null) delete target.thinkingLevelMap;
			else target.thinkingLevelMap = patchMap(target.thinkingLevelMap, thinkingLevelMap, "thinking level map", value => plain(value, 200), EFFORTS.slice(0, -1), true);
		}
	}
	private applySettings(target: Fields, source: Fields) {
		const { modelRoles, ...data } = source;
		patchScalars(target, data, this.isOmp ? OMP_SETTINGS : PI_SETTINGS);
		if (Object.hasOwn(source, "modelRoles")) {
			if (!this.isOmp) throw new ConfigError("This host does not support model roles.");
			if (modelRoles === null) delete target.modelRoles;
			else {
				const patch = requireFields(modelRoles, "Model roles");
				const current = fields(target.modelRoles);
				if (Object.keys(patch).some(key => !roleName(key) && (!current || !Object.hasOwn(current, key)))) {
					throw new ConfigError("Use a letter followed by letters, digits, hyphens, or underscores for a new role name.");
				}
				target.modelRoles = patchMap(target.modelRoles, patch, "model roles", plain);
			}
		}
	}
	private checkEndpoint(before: Fields, after: Fields, confirmed: unknown) {
		if (confirmed !== true && ["baseUrl", "api", "auth", "authHeader"].some(key => before[key] !== after[key])) {
			throw new ConfigError("Confirm the endpoint or authentication change before saving. It can change where saved credentials are sent.", 409);
		}
	}
	private providerSave(providers: Fields, nextId: string, previous: unknown, data: Fields, confirm: unknown, initialModel?: unknown) {
		const oldId = previous === undefined ? nextId : id(previous, "Provider ID");
		const original = valueAt(providers, oldId);
		if (previous !== undefined && original === undefined) throw new ConfigError("The provider no longer exists.", 409);
		if (oldId !== nextId && Object.hasOwn(providers, nextId)) throw new ConfigError("That provider ID is already in use.", 409);
		const current = original === undefined ? {} : requireFields(original, "Provider");
		const next = { ...current };
		this.patchProvider(next, data);
		if (original !== undefined || BUILTIN_PROVIDERS.has(nextId)) this.checkEndpoint(current, next, confirm);
		if (oldId !== nextId && BUILTIN_PROVIDERS.has(nextId)) this.checkEndpoint({}, next, confirm);
		if (initialModel !== undefined) {
			if (original !== undefined) throw new ConfigError("An initial model can only be set when creating a provider.");
			this.modelSave(next, id(initialModel, "Model ID"), undefined, { input: ["text", "image"] }, confirm, false);
		}
		if (oldId !== nextId) delete providers[oldId];
		providers[nextId] = next;
		return next;
	}
	private modelSave(provider: Fields, nextId: string, previous: unknown, data: Fields, confirm: unknown, existingProvider = true) {
		const oldId = previous === undefined ? nextId : id(previous, "Model ID");
		const models = [...modelArray(provider)];
		const index = models.findIndex(model => modelObject(model)?.id === oldId);
		if (previous !== undefined && index < 0) throw new ConfigError("The model no longer exists.", 409);
		if (nextId !== oldId && models.some(model => modelObject(model)?.id === nextId)) throw new ConfigError("That model ID is already in use.", 409);
		const current = index < 0 ? {} : modelObject(models[index])!;
		const next = { ...current, id: nextId };
		this.patchModel(next, data);
		if (existingProvider || index >= 0) this.checkEndpoint(current, next, confirm);
		if (index < 0) models.push(next);
		else models[index] = next;
		provider.models = models;
	}
	private validateProvider(provider: Fields) {
		const models = modelArray(provider);
		if (!models.length) {
			if (!(provider.baseUrl || provider.headers || provider.apiKey || provider.compat || provider.disableStrictTools || provider.modelOverrides ||
				(this.isOmp && (provider.auth === "none" || provider.discovery || provider.guardrailIdentifier || provider.requestMetadata || provider.remoteCompaction)))) {
				throw new ConfigError("Set a base URL or another provider override.");
			}
			return;
		}
		if (!text(provider.baseUrl)) throw new ConfigError("Custom models require a provider base URL.");
		if (!provider.apiKey && (!this.isOmp || (provider.auth !== "none" && provider.auth !== "oauth"))) {
			throw new ConfigError("Custom models require an API key or an explicit no-auth setting.");
		}
		for (const value of models) {
			const model = modelObject(value);
			if (!model || !plain(model.id)) throw new ConfigError("A model entry has an invalid ID.");
			if (!model.api && !provider.api) throw new ConfigError("Custom models require a provider or model API protocol.");
		}
	}

	export() {
		const scopes: Partial<Record<Scope, { providers?: ProviderView[]; settings?: Fields }>> = {};
		for (const scope of ["global", "project"] as const) {
			const config = this.read(scope);
			scopes[scope] = { ...(config.path && !config.modelsError && { providers: config.providers.map(({ id, data, models }) => ({ id, data, models })) }),
				...(!config.settingsError && { settings: config.settings }) };
		}
		return { version: 1, scopes };
	}
	private import(scope: Scope, body: Fields) {
		const input = requireFields(body.data, "Import data");
		if (input.version !== 1) throw new ConfigError("Unsupported export format.");
		const source = requireFields(valueAt(requireFields(input.scopes, "Import scopes"), scope), "Selected scope");
		assertTree(source);
		const kinds: Kind[] = [];
		if (Object.hasOwn(source, "providers")) {
			if (!Array.isArray(source.providers)) throw new ConfigError("Imported providers must be an array.");
			if (source.providers.length) kinds.push("models");
		}
		if (Object.hasOwn(source, "settings") && Object.keys(requireFields(source.settings, "Imported settings")).length) kinds.push("settings");
		if (!kinds.length) return this.read(scope);
		this.locks(scope, kinds, () => {
			const changes: Array<{ kind: Kind; before: Snapshot; raw: string }> = [];
			if (kinds.includes("models")) {
				const before = this.snapshot(scope, "models");
				ensureRevision(before, body.revision);
				const config = parse(before);
				const providers = { ...providerMap(config) };
				const seen = new Set<string>();
				for (const item of source.providers as unknown[]) {
					const entry = requireFields(item, "Provider");
					const providerId = id(entry.id, "Provider ID");
					if (seen.has(providerId)) throw new ConfigError("Duplicate imported provider ID.");
					seen.add(providerId);
					const data = requireFields(entry.data, "Provider data");
					const existing = Object.hasOwn(providers, providerId);
					if (Object.hasOwn(data, "apiKey") || Object.hasOwn(data, "headers")) throw new ConfigError("Import files cannot contain credentials or headers.");
					const provider = this.providerSave(providers, providerId, undefined, data, body.confirmEndpointChange);
					if (!Array.isArray(entry.models)) throw new ConfigError("Imported models must be an array.");
					const models = new Set<string>();
					for (const row of entry.models) {
						const model = requireFields(row, "Model");
						const modelId = id(model.id, "Model ID");
						if (models.has(modelId)) throw new ConfigError("Duplicate imported model ID.");
						models.add(modelId);
						const data = requireFields(model.data, "Model data");
						if (Object.hasOwn(data, "headers")) throw new ConfigError("Import files cannot contain credentials or headers.");
						this.modelSave(provider, modelId, undefined, data, body.confirmEndpointChange, existing || BUILTIN_PROVIDERS.has(providerId));
					}
					if (!existing && entry.models.length && !provider.apiKey) {
						// Portable files contain no keys. Never infer OAuth or change an existing credential.
						if (this.isOmp) provider.auth = "none";
						else provider.apiKey = "dummy";
					}
					this.validateProvider(provider);
				}
				config.providers = providers;
				changes.push({ kind: "models", before, raw: serialize(before.path, config) });
			}
			if (kinds.includes("settings")) {
				const before = this.snapshot(scope, "settings");
				ensureRevision(before, body.settingsRevision ?? (kinds.length === 1 ? body.revision : undefined));
				const config = parse(before);
				this.applySettings(config, requireFields(source.settings, "Imported settings"));
				changes.push({ kind: "settings", before, raw: serialize(before.path, config) });
			}
			this.commit(scope, changes);
		});
		return this.read(scope);
	}

	private backupPath(value: unknown) {
		if (typeof value !== "string" || !BACKUP_ID.test(value)) throw new ConfigError("Invalid backup ID.");
		return join(this.backupDir, `${value}.json`);
	}
	private loadBackup(value: unknown): Backup {
		const raw = readFile(this.backupPath(value), MAX_BACKUP_BYTES, true);
		if (raw === null) throw new ConfigError("Backup not found.", 404);
		try {
			const row = requireFields(JSON.parse(raw), "Backup");
			const scope = this.scope(row.scope);
			const kind = this.kind(row.kind);
			if (row.id !== value || !this.names(scope, kind).some(name => row.path === join(this.directory(scope), name))
				|| typeof row.raw !== "string" || Buffer.byteLength(row.raw) > MAX_CONFIG_BYTES
				|| typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt))) throw new Error();
			return { id: row.id as string, scope, kind, createdAt: row.createdAt, path: row.path as string, raw: row.raw };
		} catch { throw new ConfigError("Backup is invalid or belongs to another configuration scope.", 404); }
	}
	backups() {
		const backups: Array<Omit<Backup, "raw" | "path">> = [];
		if (fixedDirectory(this.backupDir, false, true)) {
			for (const entry of readdirSync(this.backupDir, { withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				try {
					const { id, scope, kind, createdAt } = this.loadBackup(entry.name.slice(0, -5));
					backups.push({ id, scope, kind, createdAt });
				} catch { /* Ignore unrelated, unreadable, or invalid backup entries. */ }
			}
		}
		return { backups: backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)) };
	}
	private createBackup(scope: Scope, kind: Kind, snapshot: Snapshot) {
		if (snapshot.raw === null) throw new ConfigError("There is no configuration file to back up.", 404);
		fixedDirectory(this.agentDir, true);
		fixedDirectory(this.backupDir, true, true);
		const id = randomBytes(16).toString("hex");
		const entry: Backup = { id, scope, kind, createdAt: new Date().toISOString(), path: snapshot.path, raw: snapshot.raw };
		const path = this.backupPath(id);
		const temp = stage(path, JSON.stringify(entry), MAX_BACKUP_BYTES);
		try { linkSync(temp, path); }
		finally { removeIfPresent(temp); }
	}

	execute(body: Record<string, any>) {
		const scope = this.scope(body.scope);
		const action = body.action;
		if (action === "import") return this.import(scope, body);
		if (action === "provider-toggle") {
			if (!this.isOmp || scope !== "global" || typeof body.enabled !== "boolean") {
				throw new ConfigError("Only global OMP provider switches are supported.");
			}
			const providerId = id(body.id, "Provider ID");
			this.locks(scope, ["models", "settings"], () => {
				const models = this.snapshot(scope, "models");
				const before = this.snapshot(scope, "settings");
				ensureRevision(models, body.revision);
				ensureRevision(before, body.settingsRevision);
				if (!Object.hasOwn(providerMap(parse(models)), providerId)) throw new ConfigError("The provider no longer exists.", 409);
				const settings = parse(before);
				const current = settings.disabledProviders;
				if (current != null && !Array.isArray(current)) throw new ConfigError("The disabled providers setting is not a list.", 422);
				const rules = Array.isArray(current) ? current : [];
				if (rules.includes(providerId) === !body.enabled) return;
				settings.disabledProviders = body.enabled ? rules.filter(value => value !== providerId) : [...rules, providerId];
				this.commit(scope, [{ kind: "settings", before, raw: serialize(before.path, settings) }]);
			});
			return this.read(scope);
		}
		if (action === "backup-delete") {
			const backup = this.loadBackup(body.backup);
			this.locks(backup.scope, [backup.kind], () => {
				this.loadBackup(backup.id);
				unlinkSync(this.backupPath(backup.id));
			});
			return this.backups();
		}
		if (action === "backup-restore") {
			const backup = this.loadBackup(body.backup);
			if (backup.scope !== scope) throw new ConfigError("The backup belongs to another scope.", 409);
			this.locks(scope, [backup.kind], () => {
				const currentBackup = this.loadBackup(backup.id);
				if (currentBackup.kind !== backup.kind || currentBackup.path !== backup.path || currentBackup.raw !== backup.raw) {
					throw new ConfigError("The backup changed. Reload the backup list.", 409);
				}
				const before = this.snapshot(scope, backup.kind);
				ensureRevision(before, body.revision);
				if (before.path !== backup.path) throw new ConfigError("The backup belongs to a different configuration file.", 409);
				let previous: Fields | undefined;
				try { previous = parse(before); } catch { /* Allow restoring over malformed content. */ }
				noNewCommands(previous, parse({ ...before, raw: backup.raw }));
				this.commit(scope, [{ kind: backup.kind, before, raw: backup.raw }]);
			});
			return this.read(scope);
		}
		if (action === "backup-create") {
			const kind = this.kind(body.kind);
			this.locks(scope, [kind], () => {
				const before = this.snapshot(scope, kind);
				ensureRevision(before, body.revision);
				this.createBackup(scope, kind, before);
			});
			return this.backups();
		}
		if (action === "preset-create" || action === "preset-delete") {
			if (!this.isOmp || scope !== "global") throw new ConfigError("Native model presets require the global OMP file.");
			const name = body.name;
			if (!roleName(name)) throw new ConfigError("Use a letter followed by letters, digits, hyphens, or underscores for the preset name.");
			this.locks(scope, ["settings"], () => {
				const before = this.snapshot(scope, "settings");
				ensureRevision(before, body.revision);
				const config = parse(before);
				const presets = config.modelPresets === undefined ? {} : { ...requireFields(config.modelPresets, "Model presets") };
				const exists = Object.hasOwn(presets, name);
				if (action === "preset-create") {
					if (exists) throw new ConfigError("This model preset already exists.", 409);
					const modelRoles = safeMap(config.modelRoles, plain) ?? {};
					if (!Object.keys(modelRoles).length) throw new ConfigError("Add an assignment to the global role file first.");
					const defaultThinkingLevel = config.defaultThinkingLevel;
					presets[name] = { modelRoles, ...(OMP_SETTINGS.defaultThinkingLevel(defaultThinkingLevel) && { defaultThinkingLevel }) };
				} else {
					if (!exists) throw new ConfigError("This model preset no longer exists.", 409);
					delete presets[name];
				}
				config.modelPresets = presets;
				this.commit(scope, [{ kind: "settings", before, raw: serialize(before.path, config) }]);
			});
			return this.read(scope);
		}
		if (!["settings-save", "provider-save", "provider-delete", "model-save", "model-delete"].includes(action)) {
			throw new ConfigError("Unknown configuration action.");
		}
		const kind = action === "settings-save" ? "settings" : "models";
		this.locks(scope, [kind], () => {
			const before = this.snapshot(scope, kind);
			ensureRevision(before, body.revision);
			const config = parse(before);
			if (kind === "settings") this.applySettings(config, requireFields(body.data, "Settings data"));
			else {
				const providers = { ...providerMap(config) };
				const rowId = id(body.id, action.startsWith("provider-") ? "Provider ID" : "Model ID");
				if (action === "provider-save") this.validateProvider(this.providerSave(providers, rowId, body.previous,
					requireFields(body.data, "Provider data"), body.confirmEndpointChange, body.model));
				else if (action === "provider-delete") {
					if (!Object.hasOwn(providers, rowId)) throw new ConfigError("The provider no longer exists.", 409);
					delete providers[rowId];
				} else {
					const providerId = id(body.provider, "Provider ID");
					const current = fields(valueAt(providers, providerId));
					if (!current) throw new ConfigError("The provider no longer exists.", 409);
					const provider = { ...current };
					if (action === "model-save") {
						this.modelSave(provider, rowId, body.previous, requireFields(body.data, "Model data"), body.confirmEndpointChange);
						this.validateProvider(provider);
					} else {
						const models = modelArray(provider);
						const index = models.findIndex(model => modelObject(model)?.id === rowId);
						if (index < 0) throw new ConfigError("The model no longer exists.", 409);
						provider.models = models.filter((_, i) => i !== index);
					}
					providers[providerId] = provider;
				}
				config.providers = providers;
			}
			this.commit(scope, [{ kind, before, raw: serialize(before.path, config) }]);
		});
		return this.read(scope);
	}
}
