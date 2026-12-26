/**
 * Language server routing, refreshes before diagnostics, and recovery from
 * server crashes and file errors in tools/lsp/index.ts.
 *
 * The real `LspClient` spawns a real language-server child process, so it is
 * replaced here with a controllable fake at the `./client.ts` module
 * boundary; `pathToUri` and the rest of that module's pure exports are kept
 * real via `importOriginal`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LspDiagnostic } from "../../extensions/tools/lsp/format.ts";
import { pathToUri } from "../../extensions/tools/lsp/client.ts";
import { LspFailureError } from "../../extensions/tools/lsp/failure.ts";
import lspExtension from "../../extensions/tools/lsp/index.ts";
import { TYPESCRIPT_PROJECT_INSTALL } from "../../extensions/tools/lsp/servers.ts";
import { REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { createFakeCtx, createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { diag, installTypeScript } from "./helpers/lsp-diagnostics.ts";
import { lspResultText } from "../../extensions/tools/lsp/text.ts";

const state = vi.hoisted(() => ({
	instances: [] as FakeLspClientInstance[],
	// A path that does not exist: `discoverPlugins`'s reads are all
	// try/catch-guarded against a missing directory, so nothing needs to be
	// created on disk — this just has to be *some* string, not the real home.
	fakeHome: `/nonexistent/one-code-test-lsp-wiring-fake-home-${Math.random().toString(36).slice(2)}`,
}));

// Plugin LSP routing (`pluginRouting`) discovers plugins under the real
// homedir by default (`defaultDiscoverRoots`'s `home` param is not threaded
// through from index.ts); redirect it to a nonexistent dir so this test's
// behavior does not depend on whatever plugins happen to be installed on the
// machine running it.
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const actualDefault = (actual as unknown as { default?: Record<string, unknown> }).default;
	return { ...actual, homedir: () => state.fakeHome, default: { ...actualDefault, homedir: () => state.fakeHome } };
});

interface FakeLspClientInstance {
	config: unknown;
	root: string;
	getDiagnostics: (path: string, languageId: string) => Promise<LspDiagnostic[]>;
	refreshOpenFiles: (skip?: string) => string[];
	isRunningValue: boolean;
	publishCountValue: number;
	diagnosticsMap: Map<string, LspDiagnostic[]>;
	stopped: boolean;
	error: string | undefined;
}

vi.mock("../../extensions/tools/lsp/client.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../extensions/tools/lsp/client.ts")>();
	class FakeLspClient implements FakeLspClientInstance {
		isRunningValue = true;
		publishCountValue = 0;
		diagnosticsMap = new Map<string, LspDiagnostic[]>();
		stopped = false;
		error: string | undefined;
		constructor(
			public config: unknown,
			public root: string,
		) {
			state.instances.push(this);
		}
		get isRunning() {
			return this.isRunningValue;
		}
		async start() {
			// no-op: "started" successfully unless the test crashes it after the fact
		}
		getDiagnostics = vi.fn(async (_path: string, _languageId: string) => []);
		allDiagnostics() {
			return this.diagnosticsMap;
		}
		refreshOpenFiles = vi.fn((_skip?: string): string[] => []);
		get publishCount() {
			return this.publishCountValue;
		}
		async stop() {
			this.stopped = true;
		}
	}
	return { ...actual, LspClient: FakeLspClient };
});

describe("lsp wiring", () => {
	let dir: string;
	let fake: FakePi;
	/** `<new-diagnostics>` blocks queued on the reminder channel, in order. */
	const delivered: Array<{ text?: string; placement?: string; raw?: boolean }> = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "lsp-wiring-"));
		state.instances.length = 0;
		delivered.length = 0;
		fake = createFakePi();
		fake.events.on(REMINDER_CHANNEL, (data) => delivered.push(data as never));
		lspExtension(fake.pi as never);
	});
	afterEach(() => {
		vi.useRealTimers();
		rmSync(dir, { recursive: true, force: true });
	});

	const editEvent = (path: string, toolName: "edit" | "write" = "edit") => ({ toolName, input: { path }, isError: false, content: [], toolCallId: "c" });

	it("shares the TypeScript server across document languages within each project root", async () => {
		const ctx = createFakeCtx({ cwd: dir });
		installTypeScript(dir);
		const nested = join(dir, "nested");
		mkdirSync(nested);
		for (const root of [dir, nested]) writeFileSync(join(root, "tsconfig.json"), "{}");

		const documents = [
			["model.ts", "typescript"],
			["view.tsx", "typescriptreact"],
			["helper.js", "javascript"],
			["card.jsx", "javascriptreact"],
		];
		await Promise.all(documents.map(([name]) => fake.fireOne("tool_result", editEvent(join(dir, name)), ctx)));
		await fake.fireOne("tool_result", editEvent(join(nested, "other.tsx")), ctx);

		expect(state.instances.map((client) => client.root)).toEqual([dir, nested]);
		for (const [name, languageId] of documents) {
			expect(state.instances[0].getDiagnostics).toHaveBeenCalledWith(join(dir, name), languageId);
		}
		expect(state.instances[1].getDiagnostics).toHaveBeenCalledWith(join(nested, "other.tsx"), "typescriptreact");
	});

	it("asks about the file the edit opened, whatever spelling the model used", async () => {
		installTypeScript(dir);
		writeFileSync(join(dir, "it\u2019s.ts"), "");
		await fake.fireOne("tool_result", editEvent("it's.ts"), createFakeCtx({ cwd: dir }));
		expect(state.instances[0].getDiagnostics).toHaveBeenCalledWith(join(dir, "it\u2019s.ts"), "typescript");
	});

	it.each(["edit", "write"] as const)("refreshes other open TypeScript documents before %s diagnostics", async (toolName) => {
		installTypeScript(dir);
		const ctx = createFakeCtx({ cwd: dir });
		const dependency = join(dir, "model.ts");
		const importer = join(dir, "view.tsx");
		await fake.fireOne("tool_result", editEvent(dependency), ctx);
		const client = state.instances[0];
		const uri = pathToUri(dependency);
		const publish = async (items: LspDiagnostic[]) => {
			client.diagnosticsMap.set(uri, items);
			client.publishCountValue++;
			await fake.fireOne("agent_start", {}, ctx);
		};
		const errors = [diag("unknown type", 1)];
		await publish(errors);
		expect(delivered).toHaveLength(1);

		const refresh = vi.mocked(client.refreshOpenFiles).mockClear().mockImplementationOnce(() => {
			client.diagnosticsMap.delete(uri); // The client hides the previous publication from the watcher.
			return [uri];
		});
		const diagnostics = vi.mocked(client.getDiagnostics).mockClear();
		await fake.fireOne("tool_result", editEvent(importer, toolName), ctx);
		expect(refresh.mock.calls).toEqual([[importer]]);
		expect(diagnostics.mock.calls).toEqual([[importer, "typescriptreact"]]);
		expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(diagnostics.mock.invocationCallOrder[0]);
		expect(delivered).toHaveLength(1);
		await publish([]);
		expect(delivered).toHaveLength(1);
		await publish(errors);
		await publish(errors);
		expect(delivered).toHaveLength(2);
		expect(delivered[1].text).toBe(delivered[0].text);
	});

	it.each([
		["ENOENT", "Check that the file exists and retry with its current path."],
		["EACCES", "Check that you can read the file and access its parent directories, then retry."],
	])("keeps the %s file error and adds a recovery hint to the diagnostics tool", async (code, hint) => {
		const message = `${code}: open 'example.py'`;
		const tool = fake.tools.get("lsp_diagnostics")!;
		const ctx = createFakeCtx({ cwd: dir });
		await tool.execute("open", { path: "example.py" }, undefined, undefined, ctx);
		vi.mocked(state.instances[0].getDiagnostics).mockRejectedValueOnce(Object.assign(new Error(message), { code }));
		await expect(tool.execute("check", { path: "example.py" }, undefined, undefined, ctx))
			.rejects.toMatchObject({ code, message: `${message}\n${hint}` });
	});

	it.each(["noTypescript", "noTsserver"] as const)("recovers from %s on explicit diagnostics after installing TypeScript", async (kind) => {
		if (kind === "noTsserver") mkdirSync(join(dir, "node_modules", "typescript"), { recursive: true });
		const ctx = createFakeCtx({ cwd: dir });
		const tool = fake.tools.get("lsp_diagnostics")!;
		const check = (path: string) => tool.execute("check", { path }, undefined, undefined, ctx);

		expect(await check("view.tsx")).toMatchObject({
			isError: true,
			content: [{ text: lspResultText.failure({ kind, install: TYPESCRIPT_PROJECT_INSTALL }) }],
		});
		installTypeScript(dir);
		await fake.fireOne("tool_result", editEvent("model.ts"), ctx);
		expect(state.instances).toHaveLength(0);

		const results = await Promise.all([check("model.ts"), check("view.tsx")]);
		expect(results).toMatchObject([
			{ details: { count: 0, languageId: "typescript" } },
			{ details: { count: 0, languageId: "typescriptreact" } },
		]);
		expect(state.instances).toHaveLength(1);
	});

	it("fails lsp_diagnostics with the server's failure when it exits during the read", async () => {
		const file = join(dir, "a.py");
		writeFileSync(file, "x = 1\n");
		const ctx = createFakeCtx({ cwd: dir });
		await fake.fireOne("tool_result", editEvent(file), ctx);
		const failure = { kind: "exited" as const, command: "pyright-langserver", code: 3 };
		vi.mocked(state.instances[0].getDiagnostics).mockRejectedValueOnce(new LspFailureError(failure));
		await expect(fake.tools.get("lsp_diagnostics")!.execute("c", { path: file }, undefined, undefined, ctx)).rejects.toThrow(lspResultText.failure(failure));
	});

	it("respawns a crashed server up to MAX_RESPAWNS, then gives up and reports once", async () => {
		vi.useFakeTimers();
		const notify = vi.fn();
		const ctx = createFakeCtx({ cwd: dir, hasUI: true, ui: { notify } });
		const file = join(dir, "a.py");
		writeFileSync(file, "x = 1\n");

		// First edit: spawns and runs fine.
		await fake.fireOne("tool_result", editEvent(file), ctx);
		expect(state.instances).toHaveLength(1);
		expect(state.instances[0].isRunningValue).toBe(true);

		// Crash #1 -> respawn (500ms backoff).
		state.instances[0].isRunningValue = false;
		let pending = fake.fireOne("tool_result", editEvent(file), ctx);
		await vi.advanceTimersByTimeAsync(600);
		await pending;
		expect(state.instances).toHaveLength(2);

		// Crash #2 -> respawn (1000ms backoff).
		state.instances[1].isRunningValue = false;
		pending = fake.fireOne("tool_result", editEvent(file), ctx);
		await vi.advanceTimersByTimeAsync(1100);
		await pending;
		expect(state.instances).toHaveLength(3);

		// Crash #3 -> exceeds MAX_RESPAWNS (2): gives up immediately, no new client.
		state.instances[2].isRunningValue = false;
		await fake.fireOne("tool_result", editEvent(file), ctx);
		expect(state.instances).toHaveLength(3);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toContain(lspResultText.failure({ kind: "gaveUp", restarts: 2 }));

		// A further edit must not spam the warning a second time (warned-once).
		await fake.fireOne("tool_result", editEvent(file), ctx);
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("resurfaces an edited file's diagnostics even when the publish tally is unchanged", async () => {
		const ctx = createFakeCtx({ cwd: dir, hasUI: true });
		const file = join(dir, "b.py");
		writeFileSync(file, "x = 1\n");

		await fake.fireOne("tool_result", editEvent(file), ctx);
		expect(state.instances).toHaveLength(1);
		const client = state.instances[0];
		expect(client.refreshOpenFiles).not.toHaveBeenCalled();
		const uri = pathToUri(file);
		client.publishCountValue = 1;
		client.diagnosticsMap.set(uri, [diag("unresolved name x", 1)]);

		// Every tool_result re-checks the delta; nothing changed since the last
		// check (still count 0 -> going to 1 for the FIRST time here), so this
		// is the initial publish reaching the model.
		await fake.fireOne("tool_result", { toolName: "read" as const, input: {}, isError: false, content: [], toolCallId: "c2" }, ctx);
		expect(delivered).toHaveLength(1);
		// Claude Code's shape: the bare new-diagnostics block inside the tool
		// result, no <system-reminder> frame, never a message of its own.
		const words = lspResultText.newDiagnostics;
		const block = words.block(words.section({ path: "b.py", entries: [words.entry({ line: 1, column: 1, severity: "error", message: "unresolved name x" })] }));
		expect(delivered[0].text).toBe(block);
		expect(delivered[0]).toMatchObject({ placement: "last-append", raw: true });
		expect(fake.sentMessages).toHaveLength(0);

		// Same publish tally (1), unrelated tool call: no re-fingerprinting, no
		// duplicate delivery (the tool_result waste-avoidance short-circuit).
		delivered.length = 0;
		await fake.fireOne("tool_result", { toolName: "read" as const, input: {}, isError: false, content: [], toolCallId: "c3" }, ctx);
		expect(delivered).toHaveLength(0);

		// Re-editing the SAME file clears its delivered-set and forces a delta
		// scan, so the still-unfixed diagnostic resurfaces even though the
		// server's publish tally never moved from 1.
		await fake.fireOne("tool_result", editEvent(file), ctx);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].text).toBe(block);
	});

	it("delivers diagnostics that arrived while idle on the next run's start, whoever opened it", async () => {
		const ctx = createFakeCtx({ cwd: dir, hasUI: true });
		const file = join(dir, "c.py");
		writeFileSync(file, "y = 2\n");
		await fake.fireOne("tool_result", editEvent(file), ctx);
		const client = state.instances[0];

		// The server publishes after the turn settled: nothing is sent now…
		client.publishCountValue = 1;
		client.diagnosticsMap.set(pathToUri(file), [diag("unresolved name y", 1)]);
		expect(delivered).toHaveLength(0);

		// …and the next run — a harness notification's as much as a prompt's,
		// since agent_start fires for both — carries it as a one-shot.
		await fake.fireOne("agent_start", {}, ctx);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].text).toContain("unresolved name y");
		expect(fake.sentMessages).toHaveLength(0);

		// Delivered once: the following run has nothing new.
		delivered.length = 0;
		await fake.fireOne("agent_start", {}, ctx);
		expect(delivered).toHaveLength(0);
	});
});
