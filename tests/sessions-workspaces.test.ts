import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Sessions } from "../server/sessions.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-webui-workspaces-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent");
	const cwd = join(root, "current");
	mkdirSync(agent);
	mkdirSync(cwd);
	return { root, agent, cwd, sessions: new Sessions(agent, cwd) };
}

function journal(dir: string, id: string, cwd: string, title: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.jsonl`), [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd, title }),
		JSON.stringify({ type: "message", id: `${id}-m`, parentId: null, timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: `${title} message` }], timestamp: 1 } }),
		"",
	].join("\n"));
}

test("all-session listing covers other workspaces and reports them read-only", async t => {
	const { root, agent, cwd, sessions } = fixture(t);
	const other = join(root, "other");
	const sibling = join(agent, "pi-webui", "workspace-other", "work");
	journal(join(agent, "sessions", "current"), "current-1", cwd, "Current");
	journal(join(agent, "sessions", "other"), "other-1", other, "Other");
	journal(join(agent, "pi-webui", "workspace-other", "sessions"), "foreign-1", sibling, "Foreign");
	t.after(() => sessions.close());

	const scoped = await sessions.list();
	assert.equal(scoped.sessions.length, 1);
	assert.equal(scoped.sessions[0].cwd, cwd);

	const all = await sessions.list(false, true);
	assert.equal(all.sessions.length, 3);
	assert.deepEqual(new Set(all.sessions.map(session => session.cwd)), new Set([cwd, other, sibling]));
	assert.equal(all.sessions.find(session => session.cwd === other)?.readOnly, true);
	assert.equal(all.sessions.find(session => session.cwd === sibling)?.readOnly, true);

	const foreign = all.sessions.find(session => session.cwd === sibling)!;
	const detail = await sessions.detail(foreign.id);
	assert.equal(detail.session.title, "Foreign");
	assert.equal(detail.session.readOnly, true);
	await assert.rejects(() => sessions.action({type: "hide", id: foreign.id}), /read-only/);
	await assert.rejects(() => sessions.stream({id: foreign.id, text: "hello"}, () => {}), /read-only/);

	const { workspaces } = await sessions.workspaces();
	assert.equal(workspaces.find(workspace => workspace.cwd === cwd)?.current, true);
	assert.equal(workspaces.find(workspace => workspace.cwd === other)?.count, 1);
});
