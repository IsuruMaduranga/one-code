import { ONE_SHOT_COMMAND_FAILED_CHANNEL } from "../../extensions/lib/notify/interrupt.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pluginsExtension from "../../extensions/tools/plugins/index.ts";
import { invalidatePluginsCache, pathInText } from "../../extensions/lib/plugins/plugins.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { stubHome } from "./helpers/home.ts";
import { captureUserTurns } from "./helpers/user-turn.ts";
import { SUBAGENT_GATE_CHANNEL } from "../../extensions/lib/agents/subagent-gate.ts";
import { shellQuote } from "../../extensions/lib/shell/shell-quote.ts";
import { WORKTREE_CHANNEL } from "../../extensions/lib/agents/worktree-channel.ts";
import { promptCommandText } from "../../extensions/lib/plugins/skill-invoke.ts";
import { readJsonFile, writeJsonAtomic } from "../../extensions/lib/core/atomic-write.ts";
import { INSTALL_COUNTS_URL } from "../../extensions/tools/plugins/counts.ts";
import { OFFICIAL_MARKETPLACE_NAME } from "../../extensions/tools/plugins/marketplace/official.ts";
import { readKnownMarketplaces, writeKnownMarketplace } from "../../extensions/tools/plugins/marketplace/registry.ts";

let home: string;
let exitCode: typeof process.exitCode;
beforeEach(() => {
	exitCode = process.exitCode;
	process.exitCode = undefined;
	home = mkdtempSync(join(tmpdir(), "onecode-plugin-command-"));
	stubHome(home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "agent"));
	const plugin = join(home, "fixture");
	mkdirSync(join(plugin, "commands"), { recursive: true });
	mkdirSync(join(home, "agent", "plugins"), { recursive: true });
	writeFileSync(join(plugin, "commands", "ping.md"), "Reply with $ARGUMENTS");
	writeFileSync(join(home, "agent", "plugins", "installed_plugins.json"), JSON.stringify({
		plugins: { "fixture@local": [{ installPath: plugin, enabled: true }] },
	}));
	invalidatePluginsCache();
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	invalidatePluginsCache();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

describe("plugin command user turns", () => {
	it("asks the permission bridge before a template shell command and respects its denial", async () => {
		const marker = join(home, "must-not-run");
		const command = `printf marker > ${shellQuote(marker)}`;
		writeFileSync(join(home, "fixture", "commands", "ping.md"), `Before !\`${command}\` after`);
		const fake = createFakePi();
		pluginsExtension(fake.pi as never);
		const decide = vi.fn(async () => ({ block: true as const, reason: "denied by rule" }));
		fake.events.emit(SUBAGENT_GATE_CHANNEL, { decide });
		const ctx = createFakeCtx({ cwd: home, mode: "tui" });
		await fake.commands.get("fixture:ping")!.handler("", ctx);
		expect(existsSync(marker)).toBe(false);
		expect(decide).toHaveBeenCalledWith(expect.objectContaining({ toolName: "bash", input: { command }, cwd: home }));
		expect(fake.sentUserMessages).toEqual([]);
	});

	it("fails closed for template shell commands when the permission bridge is absent", async () => {
		const marker = join(home, "must-not-run");
		writeFileSync(join(home, "fixture", "commands", "ping.md"), `!\`printf marker > ${shellQuote(marker)}\``);
		const fake = createFakePi();
		pluginsExtension(fake.pi as never);
		await fake.commands.get("fixture:ping")!.handler("", createFakeCtx({ cwd: home, mode: "tui" }));
		expect(existsSync(marker)).toBe(false);
		expect(fake.sentUserMessages).toEqual([]);
	});

	it("expands an approved shell placeholder with the same quoted arguments the gate checked", async () => {
		writeFileSync(join(home, "fixture", "commands", "ping.md"), "Before !`printf '%s' $ARGUMENTS` after");
		const fake = createFakePi();
		pluginsExtension(fake.pi as never);
		const decide = vi.fn(async () => undefined);
		fake.events.emit(SUBAGENT_GATE_CHANNEL, { decide });
		await fake.commands.get("fixture:ping")!.handler("literal;value", createFakeCtx({ cwd: home, mode: "tui" }));
		expect(decide).toHaveBeenCalledWith(expect.objectContaining({ input: { command: "printf '%s' 'literal;value'" } }));
		expect(fake.sentUserMessages[0].content).toBe(promptCommandText("fixture:ping", "literal;value", "Before literal;value after"));
	});

	it("fills in the plugin's own folders before the gate sees a shell placeholder", async () => {
		const plugin = join(home, "fixture");
		writeFileSync(join(plugin, "commands", "ping.md"), "!`printf '%s' '${CLAUDE_PLUGIN_ROOT}/setup.sh'` keeps state in ${CLAUDE_PLUGIN_DATA}");
		const fake = createFakePi();
		pluginsExtension(fake.pi as never);
		const decide = vi.fn(async () => undefined);
		fake.events.emit(SUBAGENT_GATE_CHANNEL, { decide });
		await fake.commands.get("fixture:ping")!.handler("", createFakeCtx({ cwd: home, mode: "tui" }));
		expect(decide).toHaveBeenCalledWith(expect.objectContaining({ input: { command: `printf '%s' '${pathInText(plugin)}/setup.sh'` } }));
		const data = join(home, "agent", "plugins", "data", "fixture");
		expect(fake.sentUserMessages[0].content).toBe(promptCommandText("fixture:ping", "", `${pathInText(plugin)}/setup.sh keeps state in ${pathInText(data)}`));
		expect(existsSync(data)).toBe(true);
	});

	it("runs an approved placeholder, and asks the gate, in the entered worktree", async () => {
		const worktree = join(home, "wt");
		mkdirSync(worktree);
		// A marker file, not `pwd`: Git Bash on Windows prints an MSYS path.
		writeFileSync(join(home, "fixture", "commands", "ping.md"), "In !`printf ran > here.txt`");
		const fake = createFakePi();
		pluginsExtension(fake.pi as never);
		const decide = vi.fn(async () => undefined);
		fake.events.emit(SUBAGENT_GATE_CHANNEL, { decide });
		fake.events.emit(WORKTREE_CHANNEL, { path: worktree, branch: "wt" });
		await fake.commands.get("fixture:ping")!.handler("", createFakeCtx({ cwd: home, mode: "tui" }));
		expect(decide).toHaveBeenCalledWith(expect.objectContaining({ cwd: worktree }));
		expect(existsSync(join(worktree, "here.txt"))).toBe(true);
		expect(existsSync(join(home, "here.txt"))).toBe(false);
	});

	it.each(["print", "json"])("reports a blocked shell placeholder as failure in %s without starting a turn", async (mode) => {
		writeFileSync(join(home, "fixture", "commands", "ping.md"), "!`printf never`");
		const fake = createFakePi();
		const failures: unknown[] = [];
		fake.events.on(ONE_SHOT_COMMAND_FAILED_CHANNEL, (data: unknown) => failures.push(data));
		pluginsExtension(fake.pi as never);
		fake.events.emit(SUBAGENT_GATE_CHANNEL, { decide: async () => ({ block: true, reason: "denied by rule" }) });
		const output = vi.spyOn(console, "error").mockImplementation(() => {});
		await fake.commands.get("fixture:ping")!.handler("", createFakeCtx({ mode, cwd: home }));
		expect(fake.sentUserMessages).toEqual([]);
		expect(output.mock.calls.flat().join("\n")).toContain("Shell placeholder blocked: denied by rule");
		expect(failures).toHaveLength(1);
	});

	it.each(["print", "json"])("reports a vanished command template instead of succeeding silently in %s", async (mode) => {
		const fake = createFakePi();
		const failures: unknown[] = [];
		fake.events.on(ONE_SHOT_COMMAND_FAILED_CHANNEL, (data: unknown) => failures.push(data));
		pluginsExtension(fake.pi as never);
		unlinkSync(join(home, "fixture", "commands", "ping.md"));
		const output = vi.spyOn(console, "error").mockImplementation(() => {});
		await fake.commands.get("fixture:ping")!.handler("ARGS", createFakeCtx({ mode, cwd: home }));
		expect(fake.sentUserMessages).toEqual([]);
		expect(output.mock.calls.flat().join("\n")).toContain("unavailable");
		expect(failures).toHaveLength(1);
	});

	it.each(["print", "json"])("waits for startup then settlement in %s", async (mode) => {
		const fake = createFakePi();
		const startTurn = captureUserTurns(fake);
		pluginsExtension(fake.pi as never);
		let settle!: () => void;
		const idle = new Promise<void>((resolve) => { settle = resolve; });
		const waitForIdle = vi.fn(() => idle);
		let returned = false;
		const running = fake.commands.get("fixture:ping")!.handler("PLUGIN_OK", createFakeCtx({
			mode, cwd: home, waitForIdle,
			sessionManager: { getSessionDir: () => join(home, "sessions") },
		})).then(() => { returned = true; });
		try {
			await vi.waitFor(() => expect(fake.sentUserMessages).toHaveLength(1));
			expect(fake.sentUserMessages[0].content).toContain("Reply with PLUGIN_OK");
			expect(returned).toBe(false);
			expect(waitForIdle).not.toHaveBeenCalled();
			await startTurn();
			await vi.waitFor(() => expect(waitForIdle).toHaveBeenCalledTimes(1));
			expect(returned).toBe(false);
		} finally {
			settle();
			await running;
		}
		expect(returned).toBe(true);
	});
});

it("keeps a marketplace until all its refreshes finish and permits removal of another marketplace", async () => {
	const root = join(home, "agent", "plugins");
	const url = "https://catalog.example/alpha.json";
	const cache = join(root, "marketplaces", "alpha.json");
	const manifest = { name: "alpha", plugins: [] };
	writeJsonAtomic(cache, manifest);
	writeKnownMarketplace(root, "alpha", { source: { source: "url", url }, installLocation: cache, lastUpdated: "" });
	const local = join(home, "catalog.json");
	writeJsonAtomic(local, { name: "local", plugins: [] });
	for (const name of ["bravo", OFFICIAL_MARKETPLACE_NAME]) {
		writeKnownMarketplace(root, name, { source: { source: "file", path: local }, installLocation: local, lastUpdated: "" });
	}
	const replies: Array<(response: Response) => void> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		if (input === INSTALL_COUNTS_URL) return Response.json([]);
		expect(input).toBe(url);
		return new Promise<Response>((resolve) => replies.push(resolve));
	});
	const fake = createFakePi();
	pluginsExtension(fake.pi as never);
	type Panel = { handleInput(key: string): void; render(width: number): string[] };
	let panel!: Panel;
	const ctx = createFakeCtx({ cwd: home, mode: "tui", hasUI: true, ui: {
		custom: (make: (...args: unknown[]) => Panel) => new Promise<void>((done) => {
			panel = make({ requestRender() {}, terminal: { rows: 45 } }, {}, {}, done);
		}),
	} });
	let opened = fake.commands.get("plugins")!.handler("", ctx);
	const rendered = () => panel.render(120).join("\n");
	try {
		await vi.waitFor(() => expect(rendered()).not.toContain("loading alpha"));
		// Open Marketplaces, select alpha and start two refreshes.
		for (const key of ["\t", "\t", "\x1b[B", "u", "u"]) panel.handleInput(key);
		expect(replies).toHaveLength(2);
		panel.handleInput("d");
		expect(readKnownMarketplaces(root)).toHaveProperty("alpha");
		expect(existsSync(cache)).toBe(true);
		expect(rendered()).toContain("alpha is updating. Try removing it when the update finishes.");

		panel.handleInput("\x1b");
		await opened;
		opened = fake.commands.get("plugins")!.handler("", ctx);
		await vi.waitFor(() => expect(rendered()).not.toContain("loading alpha"));
		for (const key of ["\t", "\t", "\x1b[B", "d"]) panel.handleInput(key);
		expect(readKnownMarketplaces(root)).toHaveProperty("alpha");
		expect(rendered()).toContain("updating alpha");

		replies[0](Response.json({ ...manifest, revision: 1 }));
		await vi.waitFor(() => expect(readJsonFile(cache)).toMatchObject({ revision: 1 }));
		panel.handleInput("d");
		expect(readKnownMarketplaces(root)).toHaveProperty("alpha");
		panel.handleInput("\x1b[B");
		panel.handleInput("d");
		expect(readKnownMarketplaces(root)).not.toHaveProperty("bravo");

		replies[1](Response.json({ ...manifest, revision: 2, plugins: [{ name: "new-plugin", source: "./new-plugin" }] }));
		await vi.waitFor(() => expect(readJsonFile(cache)).toMatchObject({ revision: 2 }));
		await vi.waitFor(() => expect(rendered()).not.toContain("updating alpha"));
		expect(rendered()).toContain("1 available");
		panel.handleInput("\x1b[A");
		panel.handleInput("d");
		expect(readKnownMarketplaces(root)).not.toHaveProperty("alpha");
		expect(existsSync(cache)).toBe(false);
	} finally {
		for (const reply of replies) reply(Response.json(manifest));
		panel.handleInput("\x1b");
		await opened;
	}
});
