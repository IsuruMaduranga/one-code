/**
 * The session a workflow `agent()` call opens (agents/workflow/agent-session.ts
 * AgentRunner.run) is the one a subagent gets
 * (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 H2, H3, M6): the agent file's
 * `tools` keeps `structured_output`, its `disallowedTools` removes tools, an
 * allowlist that matches nothing fails loud, and the curated child extensions
 * and the parent's MCP tools are there.
 *
 * Real pi SDK sessions on a temp agent dir with no model: `prompt` is spied, so
 * the tools each agent would have had on its first request are recorded and no
 * request is sent.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { AgentSession, ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRunner } from "../../extensions/agents/workflow/agent-session.ts";
import { persistedFileBlock, PREVIEW_BYTES } from "../../extensions/lib/request/persisted-output.ts";
import { parseFrontmatterLoosely } from "../../extensions/lib/core/frontmatter.ts";
import { projectConfigDirName } from "../../extensions/lib/profile/sources.ts";
import { BUNDLED_AGENTS_DIR, BUNDLED_WEB_FETCH_FILE } from "../../extensions/lib/agents/agent-catalog.ts";
import { WEB_FETCH_AGENT } from "../../extensions/lib/agents/web-fetch-agent.ts";
import { subagentResultText } from "../../extensions/lib/agents/subagent-text.ts";
import { workflowResultText } from "../../extensions/agents/workflow/text.ts";

let agentDir: string;
let cwd: string;

beforeAll(() => {
	agentDir = mkdtempSync(join(tmpdir(), "wf-agent-session-agent-"));
	cwd = mkdtempSync(join(tmpdir(), "wf-agent-session-cwd-"));
	const agents = join(cwd, projectConfigDirName(), "agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "b4-reader.md"), "---\nname: b4-reader\ntools: Read, Grep, Glob, Bash\n---\nYou read.");
	writeFileSync(join(agents, "b4-reviewer.md"), "---\nname: b4-reviewer\ndisallowedTools: Edit, Write\n---\nYou review.");
	writeFileSync(join(agents, "b4-broken.md"), "---\nname: b4-broken\ntools: Nonsense\n---\nYou are broken.");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});
beforeEach(() => {
	// A late catalog refresh must not recreate the fixture directory after teardown.
	const create = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation((options) =>
		create({ ...options, credentials: new InMemoryCredentialStore(), modelsPath: null }),
	);
});
afterEach(() => vi.restoreAllMocks());

const mcpTool = {
	name: "mcp__b4__ping",
	label: "ping",
	description: "ping",
	parameters: Type.Object({}),
	async execute() {
		return { content: [], details: {} };
	},
} as unknown as ToolDefinition;

/** Run one agent() call and return the tools its session had when it was first prompted. */
async function toolsOf(opts: { agentType?: string; schema?: Record<string, unknown> }) {
	const seen: { active: string[]; all: string[] }[] = [];
	vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function (this: AgentSession) {
		seen.push({ active: this.getActiveToolNames(), all: this.getAllTools().map((t) => t.name) });
	});
	const runner = await AgentRunner.create({ cwd, defaultModel: undefined, getMcpTools: () => [mcpTool] });
	// No model answers, so the call fails after the first prompt; only the toolset is under test.
	const error = await runner.run("do it", opts, new AbortController().signal).then(
		() => undefined,
		(e: Error) => e.message,
	);
	return { first: seen[0], error };
}

// SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M1 (A9-F1): the answer was cut at
// 50,000 characters with no marker.
describe("workflow agent() answers past the cap", () => {
	it("saves a long answer to the run directory and hands the script a pointer, never a cut", async () => {
		const answer = `${"row\n".repeat(17_500)}Verdict: the migration is safe.`;
		vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function (this: AgentSession) {
			this.messages.push({ role: "assistant", content: [{ type: "text", text: answer }] } as never);
		});
		const resultsDir = mkdtempSync(join(tmpdir(), "wf-agent-session-run-"));
		try {
			const runner = await AgentRunner.create({ cwd, defaultModel: undefined, resultsDir });
			const { value } = await runner.run("tabulate", {}, new AbortController().signal);
			const saved = readdirSync(join(resultsDir, "tool-results"));
			expect(saved).toHaveLength(1);
			const path = join(resultsDir, "tool-results", saved[0]);
			expect(readFileSync(path, "utf-8")).toBe(answer);
			expect(value).toBe(persistedFileBlock(path, Buffer.byteLength(answer), answer.slice(0, PREVIEW_BYTES)));
			expect(value).not.toContain("Verdict:");
		} finally {
			rmSync(resultsDir, { recursive: true, force: true });
		}
	});
});

describe("workflow agent() sessions", () => {
	it.each([
		{ reply: '{"count": 2}', expected: { count: 2 } },
		{ reply: '```json\n{"count": "2"}\n```', expected: { count: 2 } },
		{ reply: '{"other": true}', expected: undefined },
		{ reply: '{"count": "many"}', expected: undefined },
	])("validates a structured answer returned as text: $reply", async ({ reply, expected }) => {
		const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function (this: AgentSession) {
			this.messages.push({ role: "assistant", content: [{ type: "text", text: reply }] } as never);
		});
		const runner = await AgentRunner.create({ cwd, defaultModel: undefined });
		const schema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] };
		const run = runner.run("count the entries", { schema }, new AbortController().signal);
		if (expected) await expect(run).resolves.toMatchObject({ value: expected });
		else await expect(run).rejects.toThrow(workflowResultText.agentFailure({ kind: "noStructuredOutput" }));
		expect(prompt).toHaveBeenCalledTimes(3);
	});

	it("sends no request when the workflow stops while MCP tools are still connecting", async () => {
		const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async () => {});
		const controller = new AbortController();
		const runner = await AgentRunner.create({
			cwd,
			defaultModel: undefined,
			getMcpTools: async () => {
				controller.abort();
				return [mcpTool];
			},
		});
		await expect(runner.run("do it", {}, controller.signal)).rejects.toThrow(workflowResultText.runStop({ kind: "agentAborted" }));
		expect(prompt).not.toHaveBeenCalled();
	});

	// Battery round 7: the workflow reference says agent types resolve from the
	// Agent tool's registry, but only user and project agent files were loaded.
	const bundled = readdirSync(BUNDLED_AGENTS_DIR, { recursive: true, encoding: "utf8" }).flatMap((relative) => {
		if (!relative.endsWith(".md")) return [];
		const file = join(BUNDLED_AGENTS_DIR, relative);
		const { frontmatter } = parseFrontmatterLoosely(readFileSync(file, "utf8"));
		const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : basename(file, ".md");
		return file === BUNDLED_WEB_FETCH_FILE && name === WEB_FETCH_AGENT && frontmatter.builtin === WEB_FETCH_AGENT ? [] : [name];
	});
	it.each(bundled)("resolves the bundled %s agent as the Agent tool does", async (agentType) => {
		const { first, error } = await toolsOf({ agentType });
		expect(error ?? "").not.toContain("is not defined");
		expect(first).toBeDefined();
	});

	it.skipIf(bundled.includes(WEB_FETCH_AGENT))("keeps the built-in web-fetch reader out of workflow type lookup", async () => {
		const { first, error } = await toolsOf({ agentType: WEB_FETCH_AGENT });
		expect(first).toBeUndefined();
		expect(error).toContain('agentType "web-fetch" is not defined');
	});

	it("keeps structured_output for a schema'd agentType whose file has a tools list (H3)", async () => {
		const { first } = await toolsOf({ agentType: "b4-reader", schema: { type: "object", properties: { answer: { type: "string" } } } });
		expect(first.active).toContain("structured_output");
		expect(first.active).toEqual(expect.arrayContaining(["read", "bash"]));
		expect(first.active).not.toContain("edit");
	});

	it("applies the agent file's disallowedTools (H2)", async () => {
		const { first } = await toolsOf({ agentType: "b4-reviewer" });
		expect(first.all).not.toContain("edit");
		expect(first.all).not.toContain("write");
		expect(first.active).toContain("read");
	});

	it("fails loud when the agent file's allowlist matches no tool", async () => {
		const { first, error } = await toolsOf({ agentType: "b4-broken" });
		expect(first).toBeUndefined();
		expect(error).toBe(subagentResultText().unusableTools({ name: "b4-broken", tools: ["nonsense"] }));
	});

	it("loads the curated child extensions and the parent's MCP tools, as a subagent does (M6)", async () => {
		const { first } = await toolsOf({});
		expect(first.all).toEqual(expect.arrayContaining(["web_fetch", "web_search", "skill", "notebook_edit", "tool_search", "mcp__b4__ping"]));
	});
});
