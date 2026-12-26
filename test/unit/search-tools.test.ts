import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKTREE_CHANNEL } from "../../extensions/lib/agents/worktree-channel.ts";
import { productSettingsPath } from "../../extensions/lib/profile/product-settings.ts";
import { isRepoFile, settingsSources } from "../../extensions/lib/profile/settings-files.ts";
import searchTools from "../../extensions/tools/search-tools/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { writeUnder } from "./helpers/memory-entries.ts";
import { tempHome } from "./helpers/temp-home.ts";
import { SEARCH_TOOLS, searchToolsEnabled } from "../../extensions/lib/models/model-tier.ts";
import { tierLabel } from "../../extensions/commands/doctor/models.ts";
import { withSearchTools } from "../../extensions/tools/search-tools/tools.ts";

const BASE = ["read", "bash", "edit", "write"];

describe("searchToolsEnabled", () => {
	it("is true on the tiny tier with all three tools live, and on no other tier", () => {
		expect(searchToolsEnabled("tiny", () => true)).toBe(true);
		for (const tier of ["cheap", "workhorse", "frontier"] as const) expect(searchToolsEnabled(tier, () => true)).toBe(false);
	});

	it("treats the three as one unit: any of them off leaves search to the shell", () => {
		for (const off of SEARCH_TOOLS) expect(searchToolsEnabled("tiny", (tool) => tool !== off), off).toBe(false);
	});
});

describe("/doctor's tier label", () => {
	it("names the search tools only for a tiny session that has them", () => {
		expect(tierLabel("tiny", () => true)).toMatch(/and grep\/find\/ls$/);
		expect(tierLabel("tiny", (tool) => tool !== "ls")).not.toContain("grep/find/ls");
		expect(tierLabel("cheap", () => true)).not.toContain("grep/find/ls");
	});
});

describe("withSearchTools", () => {
	it("adds grep/find/ls when the session has the search tools", () => {
		expect(withSearchTools(BASE, true)).toEqual([...BASE, "grep", "find", "ls"]);
	});

	it("keeps the surface lean otherwise", () => {
		expect(withSearchTools(BASE, false)).toEqual(BASE);
	});

	it("does not duplicate already-active search tools", () => {
		expect(withSearchTools([...BASE, "grep"], true)).toEqual([...BASE, "grep", "find", "ls"]);
	});

	it("removes all three when the session stops having them, a partly active set included", () => {
		expect(withSearchTools([...BASE, ...SEARCH_TOOLS, "subagent"], false)).toEqual([...BASE, "subagent"]);
		expect(withSearchTools([...BASE, "grep", "find"], false)).toEqual(BASE);
	});

	it("preserves the order of unrelated names (prompt byte-stability)", () => {
		expect(withSearchTools(["subagent", ...BASE], true).slice(0, 5)).toEqual(["subagent", ...BASE]);
	});
});

describe("the rows of a denied file, in a worktree", () => {
	const rows = (sessionCwd: string, entered?: string) => {
		const fake = createFakePi();
		searchTools(fake.pi as never);
		if (entered) fake.events.emit(WORKTREE_CHANNEL, { path: entered });
		const [onResult] = fake.handlers.get("tool_result") ?? [];
		const result = onResult({ toolName: "find", input: { pattern: "*" }, content: [{ type: "text", text: "a.ts\nsecrets/key.txt" }] }, createFakeCtx({ cwd: sessionCwd })) as { content: { text: string }[] } | undefined;
		return result?.content[0].text;
	};

	it("are left out where the session entered it, and in a child session's own", () => {
		const { cwd, home } = tempHome("search-tools-");
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
		git("init", "-q");
		git("commit", "-q", "--allow-empty", "-m", "x");
		const worktree = join(cwd, "wt");
		git("worktree", "add", "-q", worktree);
		for (const root of [cwd, worktree]) writeUnder(root, "secrets/key.txt");
		// The checkout's own file, which the worktree has no copy of, for a profile that reads one.
		const settings = settingsSources(cwd, home).findLast(isRepoFile)?.path ?? productSettingsPath(home);
		writeUnder(dirname(settings), basename(settings), JSON.stringify({ permissions: { deny: ["Read(secrets/**)"] } }));
		for (const shown of [rows(cwd), rows(cwd, worktree), rows(worktree)]) expect(shown).toMatch(/^a\.ts\n\n\[1 line left out/);
	});
});
