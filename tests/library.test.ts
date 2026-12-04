import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Library, LibraryError } from "../server/library.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-webui-library-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent");
	mkdirSync(agent);
	return { root, agent, library: new Library(agent) };
}
const status = (code: number) => (error: unknown) => error instanceof LibraryError && error.statusCode === code;

test("prompt files list, save by revision and reject stale writes", t => {
	const { agent, library } = fixture(t);
	writeFileSync(join(agent, "RULES.md"), "# Rules\n\nBe careful.\n");
	const before = library.listPrompts();
	const rules = before.find(prompt => prompt.key === "rules");
	assert.ok(rules);
	assert.equal(rules.content, "# Rules\n\nBe careful.\n");
	assert.equal(before.find(prompt => prompt.key === "system")?.exists, false);
	assert.throws(() => library.savePrompt({ key: "rules", content: "changed", revision: "stale" }), status(409));
	library.savePrompt({ key: "rules", content: "# Rules\n\nRewritten.\n", revision: rules.revision });
	assert.equal(readFileSync(join(agent, "RULES.md"), "utf8"), "# Rules\n\nRewritten.\n");
	const created = library.savePrompt({ key: "system", content: "# Custom\n", revision: null });
	assert.equal(created.exists, true);
	assert.equal(readFileSync(join(agent, "SYSTEM.md"), "utf8"), "# Custom\n");
	assert.throws(() => library.savePrompt({ key: "unknown", content: "", revision: null }), status(400));
});

test("resources create, list, read, save and delete files and skill directories", t => {
	const { agent, library } = fixture(t);
	const hook = library.createResource({ kind: "hooks-pre", name: "guard.ts", content: "export default () => {};\n" });
	assert.equal(hook.name, "guard.ts");
	assert.equal(readFileSync(join(agent, "hooks/pre/guard.ts"), "utf8"), "export default () => {};\n");
	assert.deepEqual(library.listResources("hooks-pre").entries.map(entry => entry.name), ["guard.ts"]);
	assert.throws(() => library.createResource({ kind: "hooks-pre", name: "guard.ts", content: "" }), status(409));
	assert.throws(() => library.createResource({ kind: "hooks-pre", name: "../escape.ts", content: "" }), status(400));
	assert.throws(() => library.createResource({ kind: "hooks-pre", name: "bad.txt", content: "" }), status(400));

	const skill = library.createResource({ kind: "skills", name: "review-helper", content: "---\ndescription: Review code\n---\n\n# Review\n" });
	assert.equal(skill.path, join(agent, "skills/review-helper/SKILL.md"));
	assert.deepEqual(library.listResources("skills").entries.map(entry => [entry.name, entry.summary]), [["review-helper", "Review code"]]);
	const stale = skill.revision;
	library.saveResource({ kind: "skills", name: "review-helper", content: "# Changed\n", revision: stale });
	assert.equal(readFileSync(skill.path, "utf8"), "# Changed\n");
	assert.throws(() => library.saveResource({ kind: "skills", name: "review-helper", content: "x", revision: stale }), status(409));
	library.deleteResource({ kind: "skills", name: "review-helper", revision: library.readResource("skills", "review-helper").revision });
	assert.deepEqual(library.listResources("skills").entries, []);
});

test("resource reads reject symbolic links outside the agent directory", t => {
	const { root, agent, library } = fixture(t);
	const outside = join(root, "outside.ts");
	writeFileSync(outside, "secret\n");
	mkdirSync(join(agent, "extensions"), { recursive: true });
	symlinkSync(outside, join(agent, "extensions", "linked.ts"));
	assert.throws(() => library.readResource("extensions", "linked.ts"), status(409));
	assert.deepEqual(library.listResources("extensions").entries, []);
});

test("keybinding overrides preserve comments, support lists and reset by removal", t => {
	const { agent, library } = fixture(t);
	writeFileSync(join(agent, "keybindings.yml"), "# keep this comment\napp.plan.toggle: Shift+Tab\n\napp.unknown: [Alt+X, Alt+Y]\n");
	const before = library.getKeybindings();
	assert.equal(before.bindings.length, 2);
	library.saveKeybinding({ action: "app.thinking.cycle", chords: ["Tab", "Ctrl+T"], revision: before.revision });
	let raw = readFileSync(join(agent, "keybindings.yml"), "utf8");
	assert.match(raw, /# keep this comment/);
	assert.match(raw, /app\.thinking\.cycle: \[Tab, Ctrl\+T\]/);
	library.saveKeybinding({ action: "app.plan.toggle", chords: [], revision: library.getKeybindings().revision });
	raw = readFileSync(join(agent, "keybindings.yml"), "utf8");
	assert.match(raw, /app\.plan\.toggle: \[\]/);
	library.removeKeybinding({ action: "app.unknown", revision: library.getKeybindings().revision });
	raw = readFileSync(join(agent, "keybindings.yml"), "utf8");
	assert.doesNotMatch(raw, /app\.unknown/);
	assert.match(raw, /# keep this comment/);
	assert.throws(() => library.saveKeybinding({ action: "bad action", chords: ["Tab"], revision: library.getKeybindings().revision }), status(400));
});
