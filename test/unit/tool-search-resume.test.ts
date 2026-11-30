import { SessionManager } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFER_CHANNEL } from "../../extensions/lib/request/deferred.ts";
import toolSearchExtension from "../../extensions/request/tool-search/index.ts";
import { createFakeCtx } from "./helpers/fake-pi.ts";
import { makeToolSearchFakePi } from "./helpers/tool-search-fake-pi.ts";

/**
 * A resumed session keeps the deferred tools its transcript already loaded.
 * pi 0.86 restores the transcript's active tools before session_start; the
 * transcript tells the model those tools are callable (and Claude Code keeps a
 * ToolSearch-loaded tool callable across a resume), so tool-search must not
 * defer them again — that sent the model into a "Tool <name> not found" round
 * trip on every resume. A fresh branch (startup, /clear) defers everything.
 */

const loadEntry = (toolCallId: string, added: string[]) => ({
	type: "message",
	message: { role: "toolResult", toolName: "tool_search", toolCallId, details: { added, matches: added, notFound: [] } },
});
const ctxWithBranch = (entries: unknown[]) => createFakeCtx({ sessionManager: { getBranch: () => entries } });

describe("tool-search on a resumed session", () => {
	let fake: ReturnType<typeof makeToolSearchFakePi>;

	beforeEach(() => {
		fake = makeToolSearchFakePi();
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		toolSearchExtension(fake.pi as any);
		fake.addDeferred("web_fetch");
		fake.addDeferred("notebook_edit");
		// pi restored every tool the transcript had active, loaded ones included.
		fake.setActive(["read", "web_fetch", "notebook_edit"]);
	});

	it("keeps a tool the transcript loaded active and defers the rest", () => {
		fake.pi.fire("session_start", { type: "session_start", reason: "resume" }, ctxWithBranch([loadEntry("toolu_1", ["web_fetch"])]));
		expect(fake.activeTools()).toEqual(["read", "web_fetch"]);
	});

	it.each(["aborted", "error"])("loads a tool when its only direct call ended with %s before dispatch", async (stopReason) => {
		const entries: unknown[] = [];
		const ctx = ctxWithBranch(entries);
		fake.pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		entries.push({
			type: "message", id: "a1",
			message: { role: "assistant", stopReason, content: [{ type: "toolCall", id: "c1", name: "notebook_edit", arguments: {} }] },
		});
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		const search = await fake.runTool("tool_search", { query: "select:notebook_edit" });
		expect(search.content[0].text).toMatch(/^Loaded notebook_edit\b/);
		expect(search.details).toMatchObject({ added: ["notebook_edit"] });
	});

	it.each(["omitted", "replaced", "retained"])("uses a length-stopped call only when it survives the projection (%s)", (edit) => {
		const session = SessionManager.inMemory();
		const first = session.appendMessage({ role: "user", content: "Update the notebook.", timestamp: 1 });
		const call = session.appendMessage({
			role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", timestamp: 2, stopReason: "length",
			content: [{ type: "toolCall", name: "notebook_edit", id: "partial", arguments: {} }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
		const result = session.appendMessage({ role: "toolResult", toolCallId: "partial", toolName: "notebook_edit", timestamp: 3, content: [{ type: "text", text: "Truncated call." }], isError: true });
		if (edit !== "retained") {
			session.appendContextEdit(call, edit === "omitted" ? null : { content: "Output was incomplete." });
			session.appendContextEdit(result, null);
		}
		session.appendCompaction("Earlier work.", first, 100);
		fake.pi.fire("session_start", { reason: "resume" }, { sessionManager: session });
		expect(fake.activeTools()).toEqual(edit === "retained" ? ["read", "notebook_edit"] : ["read"]);
	});

	it("forgets a fresh load that compaction omits and restores it on the branch that kept the result", async () => {
		const session = SessionManager.inMemory();
		const first = session.appendMessage({ role: "user", content: "Find a tool.", timestamp: 1 });
		const ctx = { sessionManager: session };
		fake.pi.fire("session_start", { reason: "startup" }, ctx);
		const loaded = await fake.runTool("tool_search", { query: "select:notebook_edit" });
		const result = session.appendMessage({
			role: "toolResult", toolName: "tool_search", toolCallId: "call-1", timestamp: 2, isError: false,
			content: [{ type: "text", text: loaded.content[0].text }], details: loaded.details as { added: string[] },
		});
		session.appendContextEdit(result, null);
		session.appendCompaction("Earlier work.", first, 100);
		fake.pi.fire("session_compact", {}, ctx);
		expect(fake.activeTools()).toEqual(["read"]);
		session.branch(result);
		fake.pi.fire("session_tree", {}, ctx);
		expect(fake.activeTools()).toEqual(["read", "notebook_edit"]);
	});

	it("defers everything on a fresh branch, and without a session manager", () => {
		fake.pi.fire("session_start", { type: "session_start", reason: "startup" }, ctxWithBranch([]));
		expect(fake.activeTools()).toEqual(["read"]);
		fake.setActive(["read", "web_fetch", "notebook_edit"]);
		fake.pi.fire("session_start", { type: "session_start", reason: "new" });
		expect(fake.activeTools()).toEqual(["read"]);
	});

	it("leaves a late-registering loaded tool (an MCP server's) active, and still defers an unloaded one", () => {
		fake.pi.fire("session_start", { type: "session_start", reason: "resume" }, ctxWithBranch([loadEntry("toolu_1", ["mcp__s__loaded"])]));
		// MCP tools register (active) after session_start and defer themselves then.
		fake.allTools.push({ name: "mcp__s__loaded", description: "loaded" }, { name: "mcp__s__other", description: "other" });
		fake.setActive([...fake.activeTools(), "mcp__s__loaded", "mcp__s__other"]);
		fake.pi.events.emit(DEFER_CHANNEL, { name: "mcp__s__loaded" });
		fake.pi.events.emit(DEFER_CHANNEL, { name: "mcp__s__other" });
		expect(fake.activeTools()).toEqual(["read", "mcp__s__loaded"]);
	});

	it("reads an unchanged branch once however often it reconciles (a turn, a defer burst), and again once it changes", () => {
		let reads = 0;
		const counted = (entry: { type: string; message: unknown }) => {
			const { message } = entry;
			return Object.defineProperty({ type: entry.type }, "message", { enumerable: true, get: () => (reads++, message) });
		};
		const entries = [counted(loadEntry("toolu_1", ["web_fetch"]))];
		const ctx = ctxWithBranch(entries);
		fake.pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
		expect(fake.activeTools()).toEqual(["read", "web_fetch"]);
		const once = reads;
		expect(once).toBeGreaterThan(0);
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		fake.allTools.push({ name: "mcp__s__a", description: "a" }, { name: "mcp__s__b", description: "b" });
		fake.pi.events.emit(DEFER_CHANNEL, { name: "mcp__s__a" });
		fake.pi.events.emit(DEFER_CHANNEL, { name: "mcp__s__b" });
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		expect(reads).toBe(once);
		expect(fake.activeTools()).toEqual(["read", "web_fetch"]);
		// A load lands on the branch: the next reconcile reads it.
		entries.push(counted(loadEntry("toolu_2", ["notebook_edit"])));
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		expect(reads).toBeGreaterThan(once);
		expect(fake.activeTools()).toEqual(["read", "web_fetch", "notebook_edit"]);
	});

	it("forgets the previous session's loads on /clear (the new branch is empty)", () => {
		fake.pi.fire("session_start", { type: "session_start", reason: "resume" }, ctxWithBranch([loadEntry("toolu_1", ["web_fetch"])]));
		expect(fake.activeTools()).toContain("web_fetch");
		fake.setActive(["read", "web_fetch", "notebook_edit"]);
		fake.pi.fire("session_start", { type: "session_start", reason: "new" }, ctxWithBranch([]));
		expect(fake.activeTools()).toEqual(["read"]);
	});

	it("leaves a deferred tool inactive after a direct call to it failed as not found, and activates one whose call ran", () => {
		const callEntry = (id: string, name: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] } });
		const resultEntry = (id: string, name: string, text: string, isError: boolean) => ({
			type: "message",
			message: { role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] },
		});
		const entries = [callEntry("c1", "web_fetch"), resultEntry("c1", "web_fetch", "Tool web_fetch not found", true)];
		const ctx = ctxWithBranch(entries);
		fake.pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		expect(fake.activeTools()).toEqual(["read"]);
		// A call that ran (its load summarized away) keeps its tool in use.
		entries.push(callEntry("c2", "notebook_edit"), resultEntry("c2", "notebook_edit", "Edited cell 1", false));
		fake.pi.fire("turn_start", { type: "turn_start" }, ctx);
		expect(fake.activeTools()).toEqual(["read", "notebook_edit"]);
	});
});
