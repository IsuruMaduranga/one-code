import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireText } from "../../extensions/lib/profile/profile.ts";
import { projectConfigDir, userConfigDir } from "../../extensions/lib/profile/sources.ts";
import { agentDirs, agentSourcesStamp, agentToolOptions, ALLOWLIST_ESSENTIALS, childToolAllowlist, discoverAgents, parseAgentFile, parseToolList, unusableAllowlistError, usableAllowlistedTools } from "../../extensions/lib/agents/agent-catalog.ts";
import { subagentResultText } from "../../extensions/lib/agents/subagent-text.ts";


describe("parseAgentFile", () => {
	it("reads name, description, tools and model from frontmatter", () => {
		const agent = parseAgentFile(
			"/x/reviewer.md",
			`---
name: reviewer
description: Reviews code
tools: read, grep
model: anthropic/claude-sonnet-5
---
You review code.`,
		);
		expect(agent).toMatchObject({
			name: "reviewer",
			description: "Reviews code",
			tools: ["read", "grep"],
			model: "anthropic/claude-sonnet-5",
			systemPrompt: "You review code.",
		});
	});

	it("accepts a yaml list for tools", () => {
		expect(parseAgentFile("/x/a.md", "---\ntools:\n  - read\n  - ls\n---\nbody")?.tools).toEqual(["read", "ls"]);
	});

	it("reads Claude Code's disallowedTools denylist (the all-except grant shape), normalized to pi names", () => {
		const agent = parseAgentFile("/x/e.md", "---\ndisallowedTools: Edit, Write, NotebookEdit, Agent\n---\nbody");
		expect(agent?.excludeTools).toEqual(["edit", "write", "notebook_edit", "Agent"]);
		expect(agent?.tools).toBeUndefined();
		expect(parseAgentFile("/x/f.md", "---\ndisallowedTools:\n---\nbody")?.excludeTools).toBeUndefined();
	});

	it("accepts excludeTools as a synonym and merges both keys", () => {
		const agent = parseAgentFile("/x/e.md", "---\ndisallowedTools: Write\nexcludeTools: edit, Write\n---\nbody");
		expect(agent?.excludeTools).toEqual(["write", "edit"]);
	});

	it("maps Claude Code tool spellings in `tools` to pi names (a real CC agent file gets real tools)", () => {
		const agent = parseAgentFile(
			"/x/scout.md",
			"---\ntools: Read, Grep, Glob, Bash, WebFetch, WebSearch, NotebookEdit, Skill, Task, SendMessage, ToolSearch, mcp__github__get_issue\n---\nbody",
		);
		expect(agent?.tools).toEqual([
			"read",
			"grep",
			"find",
			"bash",
			"web_fetch",
			"web_search",
			"notebook_edit",
			"skill",
			"Agent",
			"SendMessage",
			"tool_search",
			"mcp__github__get_issue",
		]);
	});

	// SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M7: Claude Code's "*" and rule-shaped entries.
	it('reads tools: "*" as all tools, as Claude Code does, instead of an allowlist that matches nothing', () => {
		expect(parseAgentFile("/x/a.md", '---\ntools: "*"\n---\nbody')?.tools).toBeUndefined();
		expect(parseAgentFile("/x/b.md", "---\ntools:\n  - Read\n  - \"*\"\n---\nbody")?.tools).toBeUndefined();
	});

	it("grants no tool for a tools key left empty, and every tool only without the key", () => {
		for (const line of ["tools: []", "tools:", 'tools: ""']) {
			const agent = parseAgentFile("/x/thinker.md", `---\ndescription: d\n${line}\n---\nbody`);
			expect(agent?.tools, line).toEqual([]);
			expect(agentToolOptions(agent).tools, line).toEqual(ALLOWLIST_ESSENTIALS);
			expect(unusableAllowlistError(agent, ["read"]), line).toBeUndefined();
		}
		expect(parseAgentFile("/x/all.md", "---\ndescription: d\n---\nbody")?.tools).toBeUndefined();
	});

	it("removes the whole tool for a rule-shaped disallowedTools entry, as Claude Code does", () => {
		const agent = parseAgentFile("/x/deployer.md", '---\ntools: "*"\ndisallowedTools: Bash(git push:*), Write\n---\nbody');
		expect(agent?.tools).toBeUndefined();
		expect(agent?.excludeTools).toEqual(["bash", "write"]);
	});

	it("splits on commas and spaces outside a rule's parentheses, and grants the whole tool a rule names", () => {
		expect(parseToolList("Read Grep, Bash(npm run test:*), Agent(worker, researcher)")).toEqual(["read", "grep", "bash", "Agent"]);
		expect(parseToolList(["WebFetch(domain:example.com)", "Edit"])).toEqual(["web_fetch", "edit"]);
	});

	it("parseToolList collapses duplicates across spellings and trims yaml entries", () => {
		expect(parseToolList(["Read", " read ", "Glob", "find"])).toEqual(["read", "find"]);
		expect(parseToolList("")).toBeUndefined();
		expect(parseToolList(42)).toBeUndefined();
	});

	it("falls back to the filename when no name is given", () => {
		expect(parseAgentFile("/x/scout.md", "---\ndescription: d\n---\nbody")?.name).toBe("scout");
	});

	it("rejects a definition with no system prompt", () => {
		expect(parseAgentFile("/x/empty.md", "---\nname: empty\n---\n\n   ")).toBeUndefined();
	});
});

describe("agentDirs", () => {
	it("orders bundled, then user, then project", () => {
		// The user and project folders are the profile's config dirs (`.claude` with One Code's provider).
		expect(agentDirs("/proj", "/home/u", "/pkg/agents")).toEqual([
			"/pkg/agents",
			join(userConfigDir("/home/u"), "agents"),
			join(projectConfigDir("/proj"), "agents"),
		]);
	});

	it("omits the bundled directory when not supplied", () => {
		expect(agentDirs("/proj", "/home/u")).toEqual([join(userConfigDir("/home/u"), "agents"), join(projectConfigDir("/proj"), "agents")]);
	});
});

describe("discoverAgents", () => {
	let root: string;

	const writeAgent = (dir: string, name: string, body: string, description = "d") => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ${description}\n---\n${body}`);
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cc-agents-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("collects definitions from every directory, sorted by name", () => {
		writeAgent(join(root, "bundled"), "plan", "bundled plan");
		writeAgent(join(root, "user"), "custom", "user custom");
		const agents = discoverAgents([join(root, "bundled"), join(root, "user")]);
		expect(agents.map((a) => a.name)).toEqual(["custom", "plan"]);
	});

	it("lets a later directory override an earlier one by name", () => {
		writeAgent(join(root, "bundled"), "plan", "bundled version");
		writeAgent(join(root, "project"), "plan", "project version");
		const agents = discoverAgents([join(root, "bundled"), join(root, "project")]);
		expect(agents).toHaveLength(1);
		expect(agents[0].systemPrompt).toBe("project version");
	});

	it("searches subdirectories recursively", () => {
		writeAgent(join(root, "bundled", "nested", "deep"), "buried", "found me");
		expect(discoverAgents([join(root, "bundled")]).map((a) => a.name)).toEqual(["buried"]);
	});

	it("ignores non-markdown files, missing directories, and malformed definitions", () => {
		mkdirSync(join(root, "bundled"), { recursive: true });
		writeFileSync(join(root, "bundled", "notes.txt"), "not an agent");
		writeFileSync(join(root, "bundled", "empty.md"), "---\nname: empty\n---\n");
		expect(discoverAgents([join(root, "bundled"), join(root, "does-not-exist")])).toEqual([]);
	});

	it("stamps the sources so that adding, editing or removing an agent file changes the stamp", () => {
		const user = join(root, "user");
		const sources = [join(root, "bundled"), { dir: user, namespace: "p" }];
		writeAgent(join(user, "nested"), "plan", "first");
		const first = agentSourcesStamp(sources);
		expect(agentSourcesStamp(sources)).toBe(first);
		writeAgent(user, "review", "added");
		const added = agentSourcesStamp(sources);
		expect(added).not.toBe(first);
		// An edit in place leaves the directory's own mtime alone: the file's stats carry it.
		const file = join(user, "nested", "plan.md");
		writeFileSync(file, readFileSync(file, "utf8").replace("first", "edits"));
		utimesSync(file, new Date(), new Date(Date.now() + 5_000));
		const edited = agentSourcesStamp(sources);
		expect(edited).not.toBe(added);
		rmSync(join(user, "review.md"));
		expect(agentSourcesStamp(sources)).not.toBe(edited);
		expect(agentSourcesStamp([join(root, "bundled"), { dir: user }])).not.toBe(agentSourcesStamp(sources));
	});
});

describe("resilient frontmatter parsing", () => {
	it("still loads a definition whose YAML is invalid (real plugin agents do this)", () => {
		// An unquoted description containing ": " makes pi's YAML parser throw
		// "Nested mappings are not allowed in compact mappings".
		const agent = parseAgentFile(
			"/x/silent-failure-hunter.md",
			`---
name: silent-failure-hunter
description: Use this when reviewing code. Examples: <example>Context: a PR</example>
model: inherit
color: yellow
---
You audit error handling.`,
		);
		expect(agent).toBeDefined();
		expect(agent?.name).toBe("silent-failure-hunter");
		expect(agent?.description).toContain("Examples");
		expect(agent?.systemPrompt).toBe("You audit error handling.");
	});

	it("keeps model: inherit as the word, for the resolver to read as the session model", () => {
		expect(parseAgentFile("/x/a.md", "---\nname: a\nmodel: inherit\n---\nbody")?.model).toBe("inherit");
		expect(parseAgentFile("/x/b.md", "---\nname: b\nmodel: Inherit\n---\nbody")?.model).toBe("inherit");
		expect(parseAgentFile("/x/c.md", '---\nname: c\nmodel: "  INHERIT "\n---\nbody')?.model).toBe("inherit");
	});

	it("gives no model for an agent file without a model field", () => {
		expect(parseAgentFile("/x/a.md", "---\nname: a\n---\nbody")?.model).toBeUndefined();
	});

	it("keeps a real model id", () => {
		const agent = parseAgentFile("/x/a.md", "---\nname: a\nmodel: anthropic/claude-sonnet-5\n---\nbody");
		expect(agent?.model).toBe("anthropic/claude-sonnet-5");
	});
});

describe("namespaced discovery", () => {
	it("prefixes agents from a namespaced source", () => {
		const dir = mkdtempSync(join(tmpdir(), "cc-ns-"));
		mkdirSync(join(dir, "agents"), { recursive: true });
		writeFileSync(join(dir, "agents", "reviewer.md"), "---\nname: reviewer\n---\nreview things");
		const agents = discoverAgents([{ dir: join(dir, "agents"), namespace: "my-plugin" }]);
		expect(agents.map((a) => a.name)).toEqual(["my-plugin:reviewer"]);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("child tool allowlist (CC agent files)", () => {
	it("keeps the child's plumbing when an allowlist omits it", () => {
		expect(childToolAllowlist(["read", "grep"])).toEqual(["read", "grep", "SendMessage", "SubagentHandback", "tool_search", "structured_output"]);
		expect(childToolAllowlist(["read", "SendMessage"])).toEqual(["read", "SendMessage", "SubagentHandback", "tool_search", "structured_output"]);
		expect(childToolAllowlist(undefined)).toBeUndefined();
	});

	it("reports an allowlist as unusable only when none of the agent's own names was registered", () => {
		const registered = ["read", "bash", "SendMessage", "tool_search", "structured_output"];
		expect(usableAllowlistedTools(registered, ["foo", "bar"])).toEqual([]);
		expect(usableAllowlistedTools(registered, ["read", "foo"])).toEqual(["read"]);
		// A deliberately narrow agent that lists only the plumbing is narrow, not broken.
		expect(usableAllowlistedTools(registered, ["SendMessage"])).toEqual(["SendMessage"]);
	});
});

describe("forkTaskMessage", () => {
	// The framing's wording is One Code's, checked in profile/test/subagents.test.ts.
	it("hands the profile the task, with no isolation for a fork in the parent's checkout", async () => {
		const { forkTaskMessage } = await import("../../extensions/agents/subagents/outcome.ts");
		expect(forkTaskMessage("report exactly: DONE")).toBe(requireText("subagents").forkTask({ task: "report exactly: DONE", isolation: undefined }));
	});

	it("hands it the worktree and the parent's checkout for a worktree-isolated fork", async () => {
		const { forkTaskMessage } = await import("../../extensions/agents/subagents/outcome.ts");
		const isolation = { worktreePath: "/tmp/cc-wt-x/tree", parentCwd: "/Users/me/repo" };
		expect(forkTaskMessage("fix the bug", isolation)).toBe(requireText("subagents").forkTask({ task: "fix the bug", isolation }));
	});
});

describe("finishOutcome", () => {
	it("surfaces a provider error instead of 'produced no output'", async () => {
		const { finishOutcome } = await import("../../extensions/agents/subagents/session-turns.ts");
		const { emptyUsage } = await import("../../extensions/lib/agents/usage.ts");
		const outcome = finishOutcome("", "OpenAI API error (401): CreditsError", 0, emptyUsage(), []);
		expect(outcome.failed).toBe(true);
		expect(outcome.output).toBe(subagentResultText().failure({ kind: "providerError", error: "OpenAI API error (401): CreditsError", output: "" }));
	});

	it("appends the error when partial text exists, and stays clean without one", async () => {
		const { finishOutcome } = await import("../../extensions/agents/subagents/session-turns.ts");
		const { emptyUsage } = await import("../../extensions/lib/agents/usage.ts");
		const partial = finishOutcome("halfway report", "rate limited", 2, emptyUsage(), []);
		expect(partial.failed).toBe(true);
		expect(partial.output).toBe(subagentResultText().failure({ kind: "providerError", error: "rate limited", output: "halfway report" }));
		const ok = finishOutcome("all done", undefined, 2, emptyUsage(), []);
		expect(ok.failed).toBeUndefined();
		expect(ok.output).toBe("all done");
		const empty = finishOutcome("", undefined, 2, emptyUsage(), []);
		expect(empty.failed).toBeUndefined();
		expect(empty.output).toBe(subagentResultText().noOutput);
	});

	it("an abort reason wins over partial text and over a provider error (M3)", async () => {
		const { finishOutcome } = await import("../../extensions/agents/subagents/session-turns.ts");
		const { emptyUsage } = await import("../../extensions/lib/agents/usage.ts");
		const cut = finishOutcome("halfway", undefined, 1, emptyUsage(), [], "stopped");
		expect(cut).toMatchObject({ failed: true, output: subagentResultText().failure({ kind: "aborted", why: "stopped", output: "halfway" }) });
		const both = finishOutcome("", "rate limited", 0, emptyUsage(), [], "stopped");
		expect(both.output).toBe(subagentResultText().failure({ kind: "aborted", why: "stopped", output: "" }));
	});
});
