import { createHash, randomBytes } from "node:crypto";
import {
	closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
	renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";

type PromptSpec = {
	key: string;
	name: string;
	label: string;
	description: string;
	risk: "low" | "medium" | "high";
	defaultContent: string;
};

type ResourceSpec = {
	dir: string;
	layout: "dir" | "file";
	entry?: string;
	extensions?: readonly string[];
};

type ResourceKind = "skills" | "agents" | "hooks-pre" | "hooks-post" | "extensions" | "tools";

const MAX_FILE = 512 * 1024;
const MAX_RESOURCES = 500;
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const PROMPTS: readonly PromptSpec[] = [
	{
		key: "append_system", name: "APPEND_SYSTEM.md", label: "Append system prompt",
		description: "Appended after the default system prompt; built-in tool and workflow guidance stays intact.",
		risk: "low", defaultContent: "# User instructions\n\n",
	},
	{
		key: "rules", name: "RULES.md", label: "Always-apply rules",
		description: "Sticky rules included with every request.",
		risk: "medium", defaultContent: "# Rules\n\n",
	},
	{
		key: "agents", name: "AGENTS.md", label: "User-wide context",
		description: "Global AGENTS.md applied to every workspace.",
		risk: "medium", defaultContent: "# User-wide instructions\n\n",
	},
	{
		key: "system", name: "SYSTEM.md", label: "Replace system prompt",
		description: "Replaces the default system prompt; built-in tool and workflow guidance is lost.",
		risk: "high", defaultContent: "# Custom system prompt\n\n",
	},
];

const RESOURCES: Record<ResourceKind, ResourceSpec> = {
	skills: { dir: "skills", layout: "dir", entry: "SKILL.md" },
	agents: { dir: "agents", layout: "file", extensions: ["md"] },
	"hooks-pre": { dir: "hooks/pre", layout: "file", extensions: ["ts", "js", "mjs", "cjs"] },
	"hooks-post": { dir: "hooks/post", layout: "file", extensions: ["ts", "js", "mjs", "cjs"] },
	extensions: { dir: "extensions", layout: "file", extensions: ["ts", "js", "mjs", "cjs"] },
	tools: { dir: "tools", layout: "file", extensions: ["ts", "js", "mjs", "cjs", "md", "json", "sh", "bash", "py"] },
};

const KEYBINDING_FILES = ["keybindings.yml", "keybindings.yaml", "keybindings.json"];

class LibraryError extends Error {
	readonly statusCode: number;
	constructor(message: string, statusCode = 400) {
		super(message);
		this.name = "LibraryError";
		this.statusCode = statusCode;
	}
}

function errno(error: unknown) { return (error as NodeJS.ErrnoException | undefined)?.code; }
function revision(raw: string | null) {
	return raw === null ? null : createHash("sha256").update("pi-webui-library\0").update(`\0${raw}`).digest("hex");
}
function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		&& (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function cleanName(value: unknown, label = "Name") {
	if (typeof value !== "string" || value !== value.trim() || !value || value.length > 80
		|| !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || BLOCKED_KEYS.has(value) || value.includes("..")) {
		throw new LibraryError(`Invalid ${label.toLowerCase()}.`);
	}
	return value;
}
function text(value: unknown, label: string) {
	if (typeof value !== "string") throw new LibraryError(`Invalid ${label}.`);
	if (Buffer.byteLength(value) > MAX_FILE) throw new LibraryError("This file is too large for the WebUI.", 413);
	return value;
}

function frontmatterDescription(raw: string): string | undefined {
	const lines = raw.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line === "---") return;
		if (line.startsWith("description:")) {
			const value = line.slice("description:".length).trim().replace(/^["']|["']$/g, "");
			if (value) return value;
		}
	}
}

function summaryOf(raw: string): string | undefined {
	const description = frontmatterDescription(raw);
	if (description) return description;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed === "---") continue;
		return trimmed.replace(/^#+\s*/, "").slice(0, 120);
	}
}

export class Library {
	private readonly agentDir: string;

	constructor(agentDir: string) {
		this.agentDir = resolve(agentDir);
	}

	private path(...parts: string[]) {
		const path = resolve(this.agentDir, ...parts);
		if (path !== this.agentDir && !path.startsWith(`${this.agentDir}${sep}`)) {
			throw new LibraryError("The requested path is outside the agent directory.", 400);
		}
		return path;
	}

	private directory(relative: string, create = false) {
		const path = this.path(relative);
		try {
			const stat = lstatSync(path);
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw new LibraryError("This path is not a safe directory.", 409);
		} catch (error) {
			if (errno(error) !== "ENOENT") throw error;
			if (!create) return null;
			mkdirSync(path, { recursive: true, mode: 0o700 });
		}
		return path;
	}

	private read(path: string): string | null {
		let fd: number;
		try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
		catch (error) {
			if (errno(error) === "ENOENT") return null;
			if (errno(error) === "ELOOP") throw new LibraryError("Symbolic links are not editable by the WebUI.", 409);
			throw error;
		}
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1) throw new LibraryError("This path is not a safe regular file.", 409);
			if (stat.size > MAX_FILE) throw new LibraryError("This file is too large for the WebUI.", 413);
			const chunks: Buffer[] = [];
			let total = 0;
			const buffer = Buffer.allocUnsafe(64 * 1024);
			while (true) {
				const length = readSync(fd, buffer, 0, buffer.length, null);
				if (length === 0) break;
				total += length;
				if (total > MAX_FILE) throw new LibraryError("This file is too large for the WebUI.", 413);
				chunks.push(Buffer.from(buffer.subarray(0, length)));
			}
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
		} finally { closeSync(fd); }
	}

	private write(path: string, raw: string) {
		if (Buffer.byteLength(raw) > MAX_FILE) throw new LibraryError("This file is too large for the WebUI.", 413);
		mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
		const temp = `${path}.${randomBytes(10).toString("hex")}.tmp`;
		const fd = openSync(temp, "wx", 0o600);
		try { writeFileSync(fd, raw, "utf8"); }
		catch (error) { unlinkSync(temp); throw error; }
		finally { closeSync(fd); }
		renameSync(temp, path);
	}

	private promptSpec(key: unknown) {
		const spec = PROMPTS.find(item => item.key === key);
		if (!spec) throw new LibraryError("Unknown system prompt.");
		return spec;
	}

	listPrompts() {
		return PROMPTS.map(spec => {
			const path = this.path(spec.name);
			let raw: string | null = null;
			try { raw = this.read(path); } catch { /* Unreadable files stay listed without content. */ }
			const stat = raw === null ? null : (() => { try { return lstatSync(path); } catch { return null; } })();
			return {
				key: spec.key, name: spec.name, label: spec.label, description: spec.description, risk: spec.risk,
				path, exists: raw !== null, size: stat?.size ?? null, modified: stat?.mtimeMs ?? null,
				revision: revision(raw), ...(raw !== null && { content: raw }),
			};
		});
	}

	savePrompt(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid prompt update.");
		const spec = this.promptSpec(body.key);
		const content = text(body.content, "prompt content");
		const path = this.path(spec.name);
		const current = this.read(path);
		if (body.revision !== revision(current)) throw new LibraryError("The prompt changed. Reload it before saving.", 409);
		this.write(path, content);
		return this.listPrompts().find(item => item.key === spec.key);
	}

	private resourceSpec(kind: unknown): [ResourceKind, ResourceSpec] {
		if (typeof kind !== "string" || !Object.hasOwn(RESOURCES, kind)) throw new LibraryError("Unknown resource kind.");
		return [kind as ResourceKind, RESOURCES[kind as ResourceKind]];
	}

	private resourceFile(kind: ResourceKind, spec: ResourceSpec, name: string) {
		const dir = this.directory(spec.dir);
		if (!dir) throw new LibraryError("This resource directory does not exist.", 404);
		const path = this.path(spec.dir, name);
		if (spec.layout === "dir") {
			let stat;
			try { stat = lstatSync(path); }
			catch (error) { if (errno(error) === "ENOENT") throw new LibraryError("This resource does not exist.", 404); throw error; }
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw new LibraryError("This resource is not a safe directory.", 409);
			return join(path, spec.entry!);
		}
		return path;
	}

	private resourceName(kind: ResourceKind, spec: ResourceSpec, raw: string) {
		const name = cleanName(raw);
		if (kind === "skills" && name.includes(".")) throw new LibraryError("Skill names cannot contain dots.");
		if (spec.layout === "file") {
			const extension = extname(name).slice(1).toLowerCase();
			if (!spec.extensions?.includes(extension)) throw new LibraryError(`Expected one of: ${spec.extensions?.join(", ")}.`);
		}
		return name;
	}

	listResources(kind: unknown) {
		const [id, spec] = this.resourceSpec(kind);
		const dir = this.directory(spec.dir);
		if (!dir) return { kind: id, path: this.path(spec.dir), entries: [] };
		const entries = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".") || entries.length >= MAX_RESOURCES) continue;
			const path = join(dir, entry.name);
			if (spec.layout === "dir") {
				if (!entry.isDirectory()) continue;
				const target = join(path, spec.entry!);
				const raw = this.read(target);
				if (raw === null) continue;
				const stat = lstatSync(target);
				entries.push({ name: entry.name, path: target, size: stat.size, modified: stat.mtimeMs,
					summary: summaryOf(raw), revision: revision(raw) });
			} else {
				if (!entry.isFile()) continue;
				const extension = extname(entry.name).slice(1).toLowerCase();
				if (!spec.extensions?.includes(extension)) continue;
				const raw = this.read(path);
				if (raw === null) continue;
				const stat = lstatSync(path);
				entries.push({ name: entry.name, path, size: stat.size, modified: stat.mtimeMs,
					summary: summaryOf(raw), revision: revision(raw) });
			}
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		return { kind: id, path: this.path(spec.dir), entries };
	}

	readResource(kind: unknown, name: unknown) {
		const [id, spec] = this.resourceSpec(kind);
		const key = this.resourceName(id, spec, typeof name === "string" ? name : "");
		const path = this.resourceFile(id, spec, key);
		const raw = this.read(path);
		if (raw === null) throw new LibraryError("This resource does not exist.", 404);
		const stat = lstatSync(path);
		return { kind: id, name: key, path, content: raw, revision: revision(raw), size: stat.size, modified: stat.mtimeMs };
	}

	createResource(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid resource.");
		const [id, spec] = this.resourceSpec(body.kind);
		const name = this.resourceName(id, spec, typeof body.name === "string" ? body.name : "");
		const dir = this.directory(spec.dir, true)!;
		const target = join(dir, name);
		try { lstatSync(target); throw new LibraryError("This resource already exists.", 409); }
		catch (error) { if (errno(error) !== "ENOENT") throw error; }
		const content = text(body.content ?? (spec.layout === "dir" ? "---\ndescription: \n---\n\n# " + name + "\n" : ""), "resource content");
		if (spec.layout === "dir") mkdirSync(target, { recursive: true, mode: 0o700 });
		this.write(spec.layout === "dir" ? join(target, spec.entry!) : target, content);
		return this.readResource(id, name);
	}

	saveResource(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid resource.");
		const [id, spec] = this.resourceSpec(body.kind);
		const name = this.resourceName(id, spec, typeof body.name === "string" ? body.name : "");
		const path = this.resourceFile(id, spec, name);
		const current = this.read(path);
		if (current === null) throw new LibraryError("This resource no longer exists.", 404);
		if (body.revision !== revision(current)) throw new LibraryError("The resource changed. Reload it before saving.", 409);
		this.write(path, text(body.content, "resource content"));
		return this.readResource(id, name);
	}

	deleteResource(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid resource.");
		const [id, spec] = this.resourceSpec(body.kind);
		const name = this.resourceName(id, spec, typeof body.name === "string" ? body.name : "");
		const path = this.resourceFile(id, spec, name);
		const current = this.read(path);
		if (current === null) throw new LibraryError("This resource no longer exists.", 404);
		if (body.revision !== revision(current)) throw new LibraryError("The resource changed. Reload it before deleting.", 409);
		rmSync(spec.layout === "dir" ? this.path(spec.dir, name) : path, { recursive: spec.layout === "dir", force: true });
		return { kind: id, name };
	}

	private keybindingPath() {
		for (const name of KEYBINDING_FILES) {
			const path = this.path(name);
			try { if (lstatSync(path).isFile()) return path; }
			catch (error) { if (errno(error) !== "ENOENT") throw error; }
		}
		return this.path(KEYBINDING_FILES[0]);
	}

	private parseKeybindings(raw: string) {
		if (!raw.trim()) return {};
		let value: unknown;
		try { value = parseYaml(raw, { maxAliasCount: 20, logLevel: "error" }); }
		catch { throw new LibraryError("keybindings.yml is not valid YAML.", 422); }
		if (value === null || value === undefined) return {};
		if (!object(value)) throw new LibraryError("keybindings.yml must contain a mapping.", 422);
		const result: Record<string, string[]> = {};
		for (const [action, entry] of Object.entries(value)) {
			if (BLOCKED_KEYS.has(action)) throw new LibraryError("Invalid keybinding action.", 422);
			const chords = entry === null || entry === undefined ? [] : typeof entry === "string" ? [entry]
				: Array.isArray(entry) && entry.every(item => typeof item === "string") ? entry as string[] : null;
			if (!chords) throw new LibraryError("Keybinding values must be strings or string lists.", 422);
			result[action] = chords;
		}
		return result;
	}

	private keybindingValidation(action: unknown, chords: unknown) {
		if (typeof action !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,160}$/.test(action)) {
			throw new LibraryError("Invalid keybinding action.");
		}
		if (!Array.isArray(chords) || chords.length > 8) throw new LibraryError("Invalid keybinding chords.");
		const clean = chords.map(chord => {
			if (typeof chord !== "string" || !chord || chord.length > 80 || !/^[A-Za-z0-9+_.-]+$/.test(chord)) {
				throw new LibraryError("Invalid keybinding chord.");
			}
			return chord;
		});
		if (new Set(clean).size !== clean.length) throw new LibraryError("Duplicate keybinding chord.");
		return { action, chords: clean };
	}

	getKeybindings() {
		const path = this.keybindingPath();
		const raw = this.read(path) ?? "";
		const parsed = this.parseKeybindings(raw);
		return {
			path, revision: revision(this.read(path)), exists: this.read(path) !== null,
			bindings: Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b)).map(([action, chords]) => ({
				action, chords, disabled: chords.length === 0, overridden: true,
			})),
		};
	}

	saveKeybinding(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid keybinding update.");
		const { action, chords } = this.keybindingValidation(body.action, body.chords);
		const path = this.keybindingPath();
		const raw = this.read(path) ?? "";
		if (body.revision !== revision(this.read(path))) throw new LibraryError("Keybindings changed. Reload them before saving.", 409);
		let next: string;
		if (path.endsWith(".json")) {
			const parsed = this.parseKeybindings(raw);
			parsed[action] = chords;
			next = `${JSON.stringify(parsed, null, 2)}\n`;
		} else {
			next = this.editKeybindingYaml(raw, action, chords);
		}
		this.parseKeybindings(next);
		this.write(path, next);
		return this.getKeybindings();
	}

	removeKeybinding(body: unknown) {
		if (!object(body)) throw new LibraryError("Invalid keybinding update.");
		const action = typeof body.action === "string" ? body.action : "";
		if (!/^[A-Za-z][A-Za-z0-9_.-]{0,160}$/.test(action)) throw new LibraryError("Invalid keybinding action.");
		const path = this.keybindingPath();
		const raw = this.read(path) ?? "";
		if (body.revision !== revision(this.read(path))) throw new LibraryError("Keybindings changed. Reload them before saving.", 409);
		let next: string;
		if (path.endsWith(".json")) {
			const parsed = this.parseKeybindings(raw);
			delete parsed[action];
			next = `${JSON.stringify(parsed, null, 2)}\n`;
		} else {
			next = this.editKeybindingYaml(raw, action, null);
		}
		this.parseKeybindings(next);
		this.write(path, next);
		return this.getKeybindings();
	}

	private editKeybindingYaml(raw: string, action: string, chords: string[] | null) {
		const lines = raw ? raw.split(/\r?\n/) : [];
		const rendered = chords === null ? null
			: chords.length === 0 ? `${action}: []`
			: chords.length === 1 ? `${action}: ${chords[0]}`
			: `${action}: [${chords.join(", ")}]`;
		const start = lines.findIndex(line => new RegExp(`^${action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`).test(line));
		if (start >= 0) {
			let end = start + 1;
			while (end < lines.length && (lines[end].trim() === "" || /^\s/.test(lines[end]))) end++;
			if (rendered === null) lines.splice(start, end - start);
			else lines.splice(start, end - start, rendered);
		} else if (rendered !== null) {
			while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
			lines.push(rendered);
		}
		while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
		return `${lines.join("\n")}\n`;
	}
}

export { LibraryError };
