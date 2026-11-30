/**
 * tools/mcp/index.ts wiring (M15): adoptConnection (tool registration, resource
 * tools, the onclose failure path), reconnect (through the real /mcp panel),
 * the instructions reminder add/remove, and the MCP_TOOLS_CHANNEL publish.
 *
 * The MCP SDK client is a real network/stdio protocol client, so `connect` /
 * `close` / `callTool` / `isUnauthorized` are replaced at the `./client.ts`
 * module boundary with controllable fakes; the rest of that module (schema
 * conversion, reminder formatting) is kept real via `importOriginal`.
 * `os.homedir()` and the product's state folder are redirected to a private
 * temp dir that holds this test's own MCP files and approvals, so results
 * don't depend on the real developer machine's MCP config or installed
 * plugins. The files are a test provider's (`useBorrowedLadder`): the base
 * reads another tool's MCP files only through a source provider.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionResultsDir } from "../../extensions/lib/request/persisted-output.ts";
import { type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import * as mcpClient from "../../extensions/tools/mcp/client.ts";
import * as oauthFlow from "../../extensions/tools/mcp/oauth/flow.ts";
import mcpExtension from "../../extensions/tools/mcp/index.ts";
import { noMcpServersMessage } from "../../extensions/tools/mcp/config.ts";
import { MCP_TOOLS_CHANNEL } from "../../extensions/lib/plugins/mcp-share.ts";
import { MCP_STATUS_CHANNEL, MCP_STATUS_REQUEST_CHANNEL, type McpStatusEvent } from "../../extensions/lib/plugins/mcp-status.ts";
import { CONTEXT_ORDER, REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { mcpFacts, type McpSnapshot } from "../../extensions/tools/mcp/announce.ts";
import { mcpResultText, type McpFailure } from "../../extensions/tools/mcp/text.ts";

/** Render one request inside an epoch whose message 1 described `told`; the blocks MCP adds to its tail. */
function renderInEpoch(events: { emit(channel: string, data: unknown): void }, told: McpSnapshot): string[] {
	return renderRequest(events, { facts: mcpFacts(told) }).map((block) => block.text);
}
import { createFakeCtx, createFakePi, type FakePi, renderRequest } from "./helpers/fake-pi.ts";
import { localCommandBlocks } from "../../extensions/lib/ui/local-command.ts";
import { activeProfile, setActiveProfileForTest } from "../../extensions/lib/profile/profile.ts";
import { BORROWED_MCP_WHERE, borrowedMcpPaths, useBorrowedLadder } from "./helpers/settings-files.ts";
import { tempHome } from "./helpers/temp-home.ts";

interface Fixture {
	tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
	resources?: Array<{ uri: string; name?: string; description?: string }>;
	instructions?: string;
	warnings?: McpFailure[];
	connectError?: Error;
	/** Delays this server's mocked connect so startup-settle behavior is observable. */
	connectGate?: Promise<void>;
}

const state = vi.hoisted(() => ({
	fakeHome: "",
	connectCalls: [] as string[],
	closeCalls: [] as string[],
	fixtures: new Map<string, Fixture>(),
	callToolResult: undefined as ((server: string, tool: string, params: unknown) => unknown) | undefined,
}));

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const actualDefault = (actual as unknown as { default?: Record<string, unknown> }).default;
	return { ...actual, homedir: () => state.fakeHome, default: { ...actualDefault, homedir: () => state.fakeHome } };
});

vi.mock("../../extensions/tools/mcp/client.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../extensions/tools/mcp/client.ts")>();
	return {
		...actual,
		connect: vi.fn(async (server: { name: string }) => {
			state.connectCalls.push(server.name);
			const fixture = state.fixtures.get(server.name);
			await fixture?.connectGate;
			if (fixture?.connectError) throw fixture.connectError;
			const client: { onclose?: () => void } = {};
			return {
				server,
				client,
				tools: fixture?.tools ?? [],
				resources: fixture?.resources ?? [],
				instructions: fixture?.instructions,
				warnings: fixture?.warnings ?? [],
				stderrTail: () => "some stderr output",
			};
		}),
		close: vi.fn(async (connection: { server: { name: string }; closing?: boolean }) => {
			state.closeCalls.push(connection.server.name);
			connection.closing = true;
		}),
		callTool: vi.fn(async (connection: { server: { name: string } }, toolName: string, params: unknown) => {
			return state.callToolResult?.(connection.server.name, toolName, params) ?? { content: [{ type: "text", text: "ok" }] };
		}),
		isUnauthorized: () => false,
	};
});

describe("mcp wiring", () => {
	let home: string;
	let cwd: string;
	let fake: FakePi;

	useBorrowedLadder();

	beforeEach(() => {
		({ home, cwd } = tempHome("mcp-wiring-"));
		state.fakeHome = home;
		state.connectCalls = [];
		state.closeCalls = [];
		state.fixtures = new Map();
		state.callToolResult = undefined;
		fake = createFakePi();
	});

	const writeUserServers = (servers: Record<string, unknown>) => {
		writeFileSync(borrowedMcpPaths(cwd, home).user, JSON.stringify({ mcpServers: servers }));
	};
	const writeProjectServers = (servers: Record<string, unknown>) => {
		writeFileSync(borrowedMcpPaths(cwd, home).project, JSON.stringify({ mcpServers: servers }));
	};

	// User-scope servers never need consent, so session_start
	// with hasUI:false both skips the trust dialog AND awaits the whole
	// connect (tools/mcp/index.ts's non-UI path) — deterministic, no polling needed.
	const boot = async () => {
		mcpExtension(fake.pi as never);
		await fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd, hasUI: false }));
	};

	it("draws an MCP call whose server has not connected as the connected tool's row", () => {
		mcpExtension(fake.pi as never);
		expect(fake.toolRendererResolvers).toHaveLength(1);
		const [resolve] = fake.toolRendererResolvers;
		const rows = resolve("mcp__golden__echo", () => undefined) as { renderShell?: string; renderCall?: unknown } | undefined;
		expect(rows?.renderShell).toBe("self");
		expect(typeof rows?.renderCall).toBe("function");
		// One set per name, so pi's components see stable renderers.
		expect(resolve("mcp__golden__echo", () => undefined)).toBe(rows);
		// A registered tool's own renderers win; other names are left to pi.
		const own = { renderShell: "self" };
		expect(resolve("mcp__golden__echo", () => own)).toBe(own);
		expect(resolve("bash", () => undefined)).toBeUndefined();
		expect(resolve("mcp__nounderscore", () => undefined)).toBeUndefined();
	});

	it("records MCP dialog dismissal after the panel closes", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		await boot();
		const blocks: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { placement?: string; text?: string };
			if (payload.placement === "user-prepend" && payload.text !== undefined) blocks.push(payload.text);
		});
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "tui" });
		let close!: () => void;
		(ctx.ui as { custom: ReturnType<typeof vi.fn> }).custom.mockImplementation(() => new Promise<void>((resolve) => { close = resolve; }));
		const pending = fake.commands.get("mcp")!.handler("", ctx);
		expect(blocks).toEqual([]);
		close();
		await pending;
		expect(blocks).toEqual(localCommandBlocks({ name: "mcp", stdout: "MCP dialog dismissed" }));
		await fake.fire("session_shutdown", {}, ctx);
	});

	it("records the empty-server guidance, naming the provider's files, as the local result", async () => {
		await boot();
		const blocks: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { placement?: string; text?: string };
			if (payload.placement === "user-prepend" && payload.text !== undefined) blocks.push(payload.text);
		});
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "tui" });
		const stdout = noMcpServersMessage(BORROWED_MCP_WHERE);
		expect(stdout).toContain("Run /doctor if this is unexpected");
		expect(stdout).toContain(BORROWED_MCP_WHERE);
		await fake.commands.get("mcp")!.handler("", ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "mcp", stdout }));
		expect(ctx._notified).toContainEqual({ message: stdout, type: "info" });
	});

	// A skipped entry's note is shown once at startup; /mcp keeps showing it,
	// in every form, so a later look still says why the server is missing.
	describe("keeps the config load's notes for /mcp", () => {
		const note = (path: string) => `MCP server "broken" in ${path} has neither a url nor a command, so it is ignored.`;

		it("in the no-servers message when no server loads", async () => {
			writeUserServers({ broken: { args: ["x"] } });
			await boot();
			const ctx = createFakeCtx({ cwd, hasUI: true, mode: "tui" });
			await fake.commands.get("mcp")!.handler("", ctx);
			expect(ctx._notified).toContainEqual({ message: `${noMcpServersMessage(BORROWED_MCP_WHERE)}\n${note(borrowedMcpPaths(cwd, home).user)}`, type: "info" });
		});

		it("in the text listing", async () => {
			writeUserServers({ broken: { args: ["x"] }, demo: { command: "demo-server" } });
			await boot();
			const ctx = createFakeCtx({ cwd, hasUI: true, mode: "rpc" });
			await fake.commands.get("mcp")!.handler("", ctx);
			const listing = (ctx._notified as Array<{ message: string }>).at(-1)!.message;
			expect(listing.split("\n").at(-1)).toBe(note(borrowedMcpPaths(cwd, home).user));
		});

		it("in the panel", async () => {
			writeUserServers({ broken: { args: ["x"] }, demo: { command: "demo-server" } });
			await boot();
			let component: { handleInput: (data: string) => void; render: (w: number) => string[] } | undefined;
			const ctx = createFakeCtx({
				cwd,
				hasUI: true,
				ui: {
					custom: vi.fn(
						(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) =>
							new Promise((resolve) => {
								const tui = { requestRender: () => {}, terminal: { rows: 40 } };
								Promise.resolve(factory(tui, {}, {}, (result: unknown) => resolve(result))).then((built) => {
									component = built as typeof component;
								});
							}),
					),
				},
			});
			const panelDone = fake.commands.get("mcp")!.handler("", ctx);
			await vi.waitFor(() => expect(component).toBeDefined());
			const shown = component!.render(400).join(" ").replace(/\s+/g, " ");
			expect(shown).toContain(note(borrowedMcpPaths(cwd, home).user));
			component!.handleInput("\x03");
			await panelDone;
		});
	});

	it("records the RPC read-only notice with the text-mode status listing", async () => {
		writeUserServers({ demo: { command: "demo-server", args: [] } });
		await boot();
		const blocks: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { placement?: string; text?: string };
			if (payload.placement === "user-prepend" && payload.text !== undefined) blocks.push(payload.text);
		});
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "rpc" });
		await fake.commands.get("mcp")!.handler("", ctx);
		const shown = (ctx._notified as Array<{ message: string }>).map((n) => n.message);
		expect(shown[0]).toContain("read-only");
		expect(blocks).toEqual(localCommandBlocks({ name: "mcp", stdout: shown.join("\n") }));
	});

	it("records the empty-server notice of a profile without a provider as the local result too", async () => {
		setActiveProfileForTest({ ...activeProfile(), sourcesModule: undefined });
		await boot();
		const blocks: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { placement?: string; text?: string };
			if (payload.placement === "user-prepend" && payload.text !== undefined) blocks.push(payload.text);
		});
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "tui" });
		await fake.commands.get("mcp")!.handler("", ctx);
		const stdout = noMcpServersMessage(undefined);
		expect(stdout).toContain("add servers to .pi/mcp.json or the agent dir's mcp.json");
		expect(stdout).not.toContain("borrowed");
		expect(blocks).toEqual(localCommandBlocks({ name: "mcp", stdout }));
	});

	it("adoptConnection registers namespaced tools, publishes them, and files the instructions reminder", async () => {
		writeUserServers({ demo: { command: "demo-server", args: [] } });
		state.fixtures.set("demo", {
			tools: [
				{ name: "foo", description: "Does foo" },
				{ name: "bar" },
			],
			instructions: "Use foo wisely.",
		});

		const published: Array<{ tools: unknown[]; settled?: boolean }> = [];
		fake.events.on(MCP_TOOLS_CHANNEL, (data) => published.push(data as { tools: unknown[]; settled?: boolean }));
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push(data));

		await boot();

		expect(fake.tools.has("mcp__demo__foo")).toBe(true);
		expect(fake.tools.has("mcp__demo__bar")).toBe(true);
		expect(fake.tools.get("mcp__demo__foo")?.description).toBe("Does foo");

		// Published at least once with the tools, and a final settled publish.
		expect(published.some((p) => p.tools.length === 2)).toBe(true);
		expect(published.at(-1)?.settled).toBe(true);

		const instructions = reminders.find(
			(r) => (r as { key?: string }).key === "mcp-instructions" && !(r as { remove?: boolean }).remove,
		) as { text: string; placement: string; order: number } | undefined;
		expect(instructions).toBeDefined();
		expect(instructions!.text).toContain("Use foo wisely.");
		expect(instructions!.placement).toBe("first-prepend");
		expect(instructions!.order).toBe(CONTEXT_ORDER.mcp);
	});

	it("connects each server once when one session starts twice, and closes it at shutdown", async () => {
		// RPC's new_session emits session_start twice on the same instance
		// (lib/notify/session-lifecycle.ts). A second connect replaced the first
		// connection in the live map, and the first was never closed: its server
		// ran until the process exited (the exit probe's resume run).
		writeUserServers({ demo: { command: "demo-server", args: [] } });
		await boot();
		await fake.fireOne("session_start", { reason: "new" }, createFakeCtx({ cwd, hasUI: false }));
		expect(state.connectCalls).toEqual(["demo"]);

		await fake.fire("session_shutdown", {}, createFakeCtx({ cwd, hasUI: false }));
		expect(state.closeCalls).toEqual(["demo"]);
	});

	it("closes the connection a second connect replaces, so its server does not outlive the session", async () => {
		// A Reconnect while the startup connect is still answering: both connects
		// finish, and the later one replaces the earlier in the live map.
		writeUserServers({ demo: { command: "demo-server" } });
		let release!: () => void;
		state.fixtures.set("demo", { tools: [{ name: "foo" }], connectGate: new Promise<void>((resolve) => { release = resolve; }) });
		let component: { handleInput: (data: string) => void } | undefined;
		const ctx = createFakeCtx({
			cwd,
			hasUI: true,
			ui: {
				custom: vi.fn(
					(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) =>
						new Promise((resolve) => {
							const tui = { requestRender: () => {}, terminal: { rows: 40 } };
							Promise.resolve(factory(tui, {}, {}, (result: unknown) => resolve(result))).then((built) => {
								component = built as typeof component;
							});
						}),
				),
			},
		});
		mcpExtension(fake.pi as never);
		const starting = fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd, hasUI: false }));
		await vi.waitFor(() => expect(state.connectCalls).toEqual(["demo"]));

		const panelDone = fake.commands.get("mcp")!.handler("", ctx);
		await vi.waitFor(() => expect(component).toBeDefined());
		component!.handleInput("\r"); // the (only) entry's detail view
		component!.handleInput("\r"); // action 0 = Reconnect
		await vi.waitFor(() => expect(state.connectCalls).toEqual(["demo", "demo"]));
		expect(state.closeCalls).toEqual([]); // nothing was live yet

		release();
		await starting;
		await vi.waitFor(() => expect(state.closeCalls).toEqual(["demo"]));
		component!.handleInput("\x03");
		await panelDone;

		// Shutdown closes the one live connection: two connects, two closes.
		await fake.fire("session_shutdown", {}, createFakeCtx({ cwd, hasUI: false }));
		expect(state.closeCalls).toEqual(["demo", "demo"]);
	});

	it("a resumed epoch that told a server whose configuration was removed hears it dropped at the tail", async () => {
		await boot(); // no config is deliberately written
		const notices = renderInEpoch(fake.events, { connected: [{ name: "gone", instructions: "Use the old server." }], failed: [] });
		expect(notices.join("\n")).toContain("gone disconnected");
	});

	it("does not announce a told server as disconnected while startup connections are still settling", async () => {
		writeUserServers({ fast: { command: "fast-server" }, slow: { command: "slow-server" } });
		let releaseSlow!: () => void;
		state.fixtures.set("fast", { instructions: "Use fast." });
		state.fixtures.set("slow", {
			instructions: "Use slow.",
			connectGate: new Promise<void>((resolve) => { releaseSlow = resolve; }),
		});
		mcpExtension(fake.pi as never);
		const starting = fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd, hasUI: false }));
		await vi.waitFor(() => expect(state.connectCalls).toEqual(expect.arrayContaining(["fast", "slow"])));

		// `fast` has connected but `slow` has not: a request now must not report
		// the told slow server as disconnected.
		const told = { connected: [{ name: "slow", instructions: "Use slow." }], failed: [] };
		const early = renderInEpoch(fake.events, told).join("\n");
		expect(early).not.toContain("slow disconnected");
		expect(early).toContain("fast connected after this conversation started");
		releaseSlow();
		await starting;
		expect(renderInEpoch(fake.events, told).join("\n")).not.toContain("slow");
	});

	it("registers a 65 to 128 character tool name on any model, and names it in /mcp while the model's provider refuses it", async () => {
		const long = "list_pull_request_review_comments_for_repository_and_branch"; // with "mcp__demo__", 70 characters
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }, { name: long }] });
		mcpExtension(fake.pi as never);
		await fake.fireOne("session_start", { reason: "startup" }, { ...createFakeCtx({ cwd, hasUI: false }), model: { api: "openai-completions" } });
		// Registered all the same: tool-search keeps it out of this model's requests (tool-search-name-limit.test.ts).
		expect(fake.tools.has("mcp__demo__foo")).toBe(true);
		expect(fake.tools.has(`mcp__demo__${long}`)).toBe(true);
		let snapshot: McpStatusEvent | undefined;
		fake.events.on(MCP_STATUS_CHANNEL, (data) => (snapshot = data as McpStatusEvent));
		const detail = () => {
			fake.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
			return snapshot?.servers.find((s) => s.name === "demo")?.detail;
		};
		expect(detail()).toBe(mcpResultText.failure({ kind: "nameOverModelLimit", tool: long, length: 70, max: 64 }));
		await fake.fire("model_select", { model: { api: "anthropic-messages" } });
		expect(detail()).toBeUndefined();
	});

	it("leaves out a tool whose name is over the widest provider limit, and says so", async () => {
		const long = "x".repeat(120); // with "mcp__demo__", 131 characters
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }, { name: long }] });
		mcpExtension(fake.pi as never);
		await fake.fireOne("session_start", { reason: "startup" }, { ...createFakeCtx({ cwd, hasUI: false }), model: { api: "anthropic-messages" } });
		expect(fake.tools.has("mcp__demo__foo")).toBe(true);
		expect(fake.tools.has(`mcp__demo__${long}`)).toBe(false);
		let snapshot: McpStatusEvent | undefined;
		fake.events.on(MCP_STATUS_CHANNEL, (data) => (snapshot = data as McpStatusEvent));
		fake.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
		expect(snapshot?.servers.find((s) => s.name === "demo")?.detail).toBe(mcpResultText.failure({ kind: "nameTooLong", tool: long, length: 131, max: 128 }));
	});

	it("execute() on a registered MCP tool calls through the live connection", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		state.callToolResult = (server, tool, params) => ({
			content: [{ type: "text", text: `${server}/${tool} called with ${JSON.stringify(params)}` }],
		});
		await boot();

		const tool = fake.tools.get("mcp__demo__foo")!;
		const result = (await tool.execute("call-1", { x: 1 }, undefined, undefined, createFakeCtx({ cwd }))) as {
			content: Array<{ text: string }>;
			isError: boolean;
		};
		expect(result.isError).toBe(false);
		expect(result.content[0].text).toBe('demo/foo called with {"x":1}');
	});

	it("registers changed tool lists without rewriting existing definitions or message one", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		const reminders: Array<{ key?: string; text?: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push(data as typeof reminders[number]));
		await boot();
		reminders.length = 0;
		const original = fake.tools.get("mcp__demo__foo");
		const live = await vi.mocked(mcpClient.connect).mock.results.at(-1)!.value;
		live.tools = [{ name: "foo" }, { name: "late" }];
		live.onToolsChanged?.();
		expect(fake.tools.has("mcp__demo__late")).toBe(true);
		expect(fake.tools.get("mcp__demo__foo")).toBe(original);
		expect(reminders.some((notice) => notice.key)).toBe(false);
		live.tools = [{ name: "late" }];
		live.onToolsChanged?.();
		const callsBefore = vi.mocked(mcpClient.callTool).mock.calls.length;
		const result = await original!.execute("removed", {}, undefined, undefined, createFakeCtx({ cwd })) as { isError: boolean; content: Array<{ text: string }> };
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("no longer exposes");
		expect(vi.mocked(mcpClient.callTool).mock.calls).toHaveLength(callsBefore);
		expect(reminders.map((notice) => notice.text).join("\n")).toContain("foo");
	});

	it("refuses a changed input schema rather than executing a stale definition after reconnect", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo", inputSchema: { type: "object", properties: { old: { type: "string" } } } }] });
		await boot();
		const live = await vi.mocked(mcpClient.connect).mock.results.at(-1)!.value;
		live.tools = [{ name: "foo", inputSchema: { type: "object", properties: { new: { type: "number" } } } }];
		live.onToolsChanged?.();
		const callsBefore = vi.mocked(mcpClient.callTool).mock.calls.length;
		const result = await fake.tools.get("mcp__demo__foo")!.execute("changed", {}, undefined, undefined, createFakeCtx({ cwd })) as { isError: boolean; content: Array<{ text: string }> };
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("/reload");
		expect(vi.mocked(mcpClient.callTool).mock.calls).toHaveLength(callsBefore);
	});

	it("forwards tool cancellation to the MCP client", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }], resources: [{ uri: "demo://readme" }] });
		await boot();
		const signal = new AbortController().signal;
		await fake.tools.get("mcp__demo__foo")!.execute("abort-tool", {}, signal, undefined, createFakeCtx({ cwd }));
		expect(vi.mocked(mcpClient.callTool).mock.calls.at(-1)?.[3]).toBe(signal);
		const read = vi.spyOn(mcpClient, "readResource").mockResolvedValue({ contents: [] });
		const directory = vi.spyOn(mcpClient, "readResourceDir").mockResolvedValue({ entries: [] });
		try {
			await fake.tools.get("read_mcp_resource")!.execute("abort-read", { server: "demo", uri: "demo://readme" }, signal, undefined, createFakeCtx({ cwd }));
			await fake.tools.get("read_mcp_resource_dir")!.execute("abort-dir", { server: "demo", uri: "demo://" }, signal, undefined, createFakeCtx({ cwd }));
			expect(read.mock.calls[0]?.[2]).toBe(signal);
			expect(directory.mock.calls[0]?.[2]).toBe(signal);
		} finally {
			read.mockRestore();
			directory.mockRestore();
		}
	});

	it.each([[], [{ type: "text", text: " \n" }]].map((content) => ({ content })))("marks empty MCP content $content with Claude Code's tool name", async ({ content }) => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		state.callToolResult = () => ({ content, isError: true });
		await boot();
		const result = await fake.tools.get("mcp__demo__foo")!.execute("empty", {}, undefined, undefined, createFakeCtx({ cwd })) as { content: unknown[]; isError: boolean };
		expect(result.content).toEqual([{ type: "text", text: "(mcp__demo__foo completed with no output)" }]);
		expect(result.isError).toBe(true);
	});

	it("does not add a no-output marker to an image-only MCP result", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		const data = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
		state.callToolResult = () => ({ content: [{ type: "image", data, mimeType: "image/gif" }] });
		await boot();
		const result = await fake.tools.get("mcp__demo__foo")!.execute("image", {}, undefined, undefined, createFakeCtx({ cwd })) as { content: unknown[] };
		expect(result.content).toEqual([{ type: "image", data, mimeType: "image/gif" }]);
	});

	it("uses Claude Code's no-resources message when a connected server lists no resources", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { resources: [{ uri: "demo://removed" }] });
		await boot();
		const live = await vi.mocked(mcpClient.connect).mock.results.at(-1)!.value;
		live.resources = [];
		const result = await fake.tools.get("list_mcp_resources")!.execute("empty-list", {}, undefined, undefined, createFakeCtx({ cwd })) as { content: unknown[] };
		expect(result.content).toEqual([{ type: "text", text: "No resources found. MCP servers may still provide tools even if they have no resources." }]);
	});

	it("uses Claude Code's JSON result for an empty resource read", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { resources: [{ uri: "demo://empty" }] });
		await boot();
		const read = vi.spyOn(mcpClient, "readResource").mockResolvedValue({ contents: [] });
		try {
			const result = await fake.tools.get("read_mcp_resource")!.execute("empty-resource", { server: "demo", uri: "demo://empty" }, undefined, undefined, createFakeCtx({ cwd })) as { content: unknown[] };
			expect(result.content).toEqual([{ type: "text", text: '{"contents":[]}' }]);
		} finally {
			read.mockRestore();
		}
	});

	it("uses Claude Code's directory message and JSON for an empty resource directory", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { resources: [{ uri: "demo://empty" }] });
		await boot();
		const read = vi.spyOn(mcpClient, "readResourceDir").mockResolvedValue({ entries: [] });
		try {
			const result = await fake.tools.get("read_mcp_resource_dir")!.execute("empty-directory", { server: "demo", uri: "demo://empty" }, undefined, undefined, createFakeCtx({ cwd })) as { content: unknown[] };
			expect(result.content).toEqual([{ type: "text", text: 'Directory is empty.\n{"resources":[]}' }]);
		} finally {
			read.mockRestore();
		}
	});

	it("preserves structured-only MCP results instead of reporting no output", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		state.callToolResult = () => ({ content: [], structuredContent: { answer: 42, records: ["important"] }, isError: true });
		await boot();
		const result = await fake.tools.get("mcp__demo__foo")!.execute("structured", {}, undefined, undefined, createFakeCtx({ cwd })) as { content: Array<{ text: string }>; isError: boolean };
		expect(JSON.parse(result.content[0].text)).toEqual({ answer: 42, records: ["important"] });
		expect(result.isError).toBe(true);
	});

	it("preserves structured data alongside text and persists the entire large result", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		const data = { records: "record\n".repeat(12000), final: "STRUCTURED-END" };
		state.callToolResult = () => ({ content: [{ type: "text", text: "Summary only." }], structuredContent: data });
		await boot();
		const ctx = createFakeCtx({ cwd, sessionManager: { getSessionDir: () => cwd } });
		const result = await fake.tools.get("mcp__demo__foo")!.execute("large-structured", {}, undefined, undefined, ctx) as { content: Array<{ text: string }> };
		expect(result.content[0].text).toContain("<persisted-output>");
		const saved = readFileSync(join(sessionResultsDir(ctx), "tool-results", "large-structured.txt"), "utf8");
		expect(saved).toContain("Summary only.");
		expect(saved).toContain(JSON.stringify(data, null, 2));
	});

	it("shares resource helpers with child sessions, including servers with no tools", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { resources: [{ uri: "demo://readme" }] });
		const published: Array<{ tools: Array<{ name: string }>; settled?: boolean }> = [];
		fake.events.on(MCP_TOOLS_CHANNEL, (data) => published.push(data as typeof published[number]));
		await boot();
		expect(published.at(-1)?.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
			"list_mcp_resources", "read_mcp_resource", "read_mcp_resource_dir",
		]));
	});

	it("does not defer or share an MCP definition shadowed by another extension", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		const original = { name: "mcp__demo__foo", execute: vi.fn(async () => ({ content: [] })) };
		fake.tools.set(original.name, original);
		fake.pi.getAllTools = () => [original];
		const deferred: unknown[] = [];
		const published: Array<{ tools: Array<{ name: string }> }> = [];
		fake.events.on("one-code:defer-tool", (data) => deferred.push(data));
		fake.events.on(MCP_TOOLS_CHANNEL, (data) => published.push(data as typeof published[number]));
		await boot();
		expect(deferred).toEqual([]);
		expect(published.at(-1)?.tools).toEqual([]);
	});

	it("registers nullable arguments and passes explicit nulls through runtime validation to the server", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", {
			tools: [{
				name: "clear",
				inputSchema: {
					type: "object",
					properties: {
						cursor: { type: ["string", "null"] },
						options: { type: ["object", "null"], properties: { enabled: { type: "boolean" } } },
						tags: { type: ["array", "null"], items: { type: "string" } },
						note: { type: ["string", "null"] },
					},
					required: ["cursor", "options", "tags"],
				},
			}],
		});
		const received: unknown[] = [];
		state.callToolResult = (_server, _tool, params) => {
			received.push(params);
			return { content: [{ type: "text", text: "cleared" }] };
		};
		await boot();

		const tool = fake.tools.get("mcp__demo__clear")!;
		const args = { cursor: null, options: null, tags: null, note: null };
		const validated = validateToolArguments(tool as Tool, { type: "toolCall", id: "clear-1", name: tool.name, arguments: args });
		expect(validated).toEqual(args);
		await tool.execute("clear-1", validated, undefined, undefined, createFakeCtx({ cwd }));
		expect(received).toEqual([args]);
		expect(() => validateToolArguments(tool as Tool, { type: "toolCall", id: "clear-2", name: tool.name, arguments: {} })).toThrow(/Validation failed/);
	});

	it("a dropped connection (server closes mid-session) fails the server and drops its instructions reminder", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }], instructions: "Use foo wisely." });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push(data));
		await boot();

		let snapshot: McpStatusEvent | undefined;
		fake.events.on(MCP_STATUS_CHANNEL, (data) => (snapshot = data as McpStatusEvent));
		fake.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
		expect(snapshot?.servers.find((s) => s.name === "demo")?.status).toBe("connected");

		// Simulate the server dying: the transport's onclose fires.
		reminders.length = 0;
		const connectMock = mcpClient.connect as unknown as ReturnType<typeof vi.fn>;
		const liveConnection = await connectMock.mock.results.at(-1)!.value;
		liveConnection.client.onclose();

		fake.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
		expect(snapshot?.servers.find((s) => s.name === "demo")?.status).toBe("failed");
		expect(snapshot?.servers.find((s) => s.name === "demo")?.detail).toContain("connection closed by the server");

		// No connection left with instructions -> the every-turn reminder is removed.
		const removed = reminders.find((r) => (r as { key?: string }).key === "mcp-instructions" && (r as { remove?: boolean }).remove);
		expect(removed).toBeDefined();
	});

	it("inside an epoch, a dropped connection is announced on the next request's tail", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }], instructions: "Use foo wisely." });
		await boot();
		const connectMock = mcpClient.connect as unknown as ReturnType<typeof vi.fn>;
		const liveConnection = await connectMock.mock.results.at(-1)!.value;
		liveConnection.client.onclose();
		const notices = renderInEpoch(fake.events, { connected: [{ name: "demo", instructions: "Use foo wisely." }], failed: [] }).join("\n");
		expect(notices).toContain("demo");
		expect(notices).toContain("connection closed by the server");
	});

	it("registers resource tools once a connected server exposes resources, and they read through the connection", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", {
			tools: [{ name: "foo" }],
			resources: [{ uri: "demo://readme", name: "Readme" }],
		});
		await boot();

		expect(fake.tools.has("list_mcp_resources")).toBe(true);
		expect(fake.tools.has("read_mcp_resource")).toBe(true);

		const list = (await fake.tools
			.get("list_mcp_resources")!
			.execute("c1", {}, undefined, undefined, createFakeCtx({ cwd }))) as { content: Array<{ text: string }> };
		expect(list.content[0].text).toContain("demo://readme");

		const unknown = (await fake.tools
			.get("read_mcp_resource")!
			.execute("c2", { server: "not-connected", uri: "x" }, undefined, undefined, createFakeCtx({ cwd }))) as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(unknown.isError).toBe(true);
		expect(unknown.content[0].text).toContain('No connected MCP server named "not-connected"');
	});

	it("RPC lists server status and names the TUI-only management limitation", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });
		await boot();
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "rpc" });
		await fake.commands.get("mcp")!.handler("", ctx);
		expect((ctx.ui as { custom: unknown }).custom).not.toHaveBeenCalled();
		const notices = (ctx._notified as Array<{ message: string }>).map((n) => n.message).join("\n");
		expect(notices).toMatch(/RPC.*TUI/);
		expect(notices).toContain("connected");
		expect(notices).toContain("demo — 1 tools, 0 resources");
	});

	it("reconnecting through the /mcp panel closes the stale connection and connects a fresh one", async () => {
		writeUserServers({ demo: { command: "demo-server" } });
		state.fixtures.set("demo", { tools: [{ name: "foo" }] });

		let component:
			| { handleInput: (data: string) => void; render: (w: number) => string[]; dispose?: () => void }
			| undefined;
		const ctx = createFakeCtx({
			cwd,
			hasUI: true,
			ui: {
				custom: vi.fn(
					(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) =>
						new Promise((resolve) => {
							const tui = { requestRender: () => {}, terminal: { rows: 40 } };
							const built = factory(tui, {}, {}, (result: unknown) => resolve(result));
							Promise.resolve(built).then((built2) => {
								component = built2 as typeof component;
							});
						}),
				),
			},
		});
		mcpExtension(fake.pi as never);
		await fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd, hasUI: false }));
		expect(state.connectCalls).toEqual(["demo"]);

		const mcpCommand = fake.commands.get("mcp")!;
		const panelDone = mcpCommand.handler("", ctx);
		await vi.waitFor(() => expect(component).toBeDefined());

		component!.handleInput("\r"); // open the (only) entry's detail view
		component!.handleInput("\r"); // action 0 = Reconnect
		await vi.waitFor(() => expect(state.connectCalls).toEqual(["demo", "demo"]));
		expect(state.closeCalls).toEqual(["demo"]);

		component!.handleInput("\x03"); // ctrl+c: close the panel
		await panelDone;
	});

	/** Open the first server's detail view, then select its primary action or a numbered action. */
	const runPanelAction = async (answer?: string, key = "\r") => {
		let component: { handleInput: (data: string) => void; render: (w: number) => string[] } | undefined;
		const selects: string[] = [];
		const ctx = createFakeCtx({
			cwd,
			hasUI: true,
			ui: {
				select: vi.fn(async (title: string) => {
					selects.push(title);
					return answer;
				}),
				custom: vi.fn(
					(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) =>
						new Promise((resolve) => {
							const tui = { requestRender: () => {}, terminal: { rows: 40 } };
							Promise.resolve(factory(tui, {}, {}, (result: unknown) => resolve(result))).then((built) => {
								component = built as typeof component;
							});
						}),
				),
			},
		});
		const panelDone = fake.commands.get("mcp")!.handler("", ctx);
		await vi.waitFor(() => expect(component).toBeDefined());
		component!.handleInput("\r"); // detail view of the only entry
		component!.handleInput(key);
		return { component: component!, selects, close: async () => { component!.handleInput("\x03"); await panelDone; } };
	};

	it("cancels an earlier panel's sign-in on Disable and discards a late connection", async () => {
		let finish!: () => void;
		const held = new Promise<void>((resolve) => { finish = resolve; });
		const unauthorized = vi.spyOn(mcpClient, "isUnauthorized").mockReturnValue(true);
		const login = vi.spyOn(oauthFlow, "authenticate").mockImplementation(async ({ server }) => {
			await held;
			return mcpClient.connect(server);
		});
		try {
			writeUserServers({ demo: { type: "http", url: "https://fixture.example.test/mcp" } });
			state.fixtures.set("demo", { connectError: new Error("sign-in required") });
			await boot();
			const first = await runPanelAction();
			await first.close();
			expect(login).toHaveBeenCalledOnce();
			const signal = login.mock.calls[0][0].signal;
			expect(signal?.aborted).toBe(false);

			state.fixtures.set("demo", { tools: [{ name: "late" }] });
			const second = await runPanelAction(undefined, "2"); // Disable
			await second.close();
			const cancelled = signal?.aborted;
			finish();
			expect(cancelled).toBe(true);
			await vi.waitFor(() => expect(state.closeCalls).toEqual(["demo"]));
			expect(fake.tools.has("mcp__demo__late")).toBe(false);
		} finally {
			finish();
			await fake.fire("session_shutdown", {}, createFakeCtx({ cwd, hasUI: false }));
			login.mockRestore();
			unauthorized.mockRestore();
		}
	});

	it("Reconnect never spawns a project server whose variable is unset, and names the variable", async () => {
		writeProjectServers({ s: { command: "run-it", env: { TOKEN: "$B1_UNSET_TOKEN_VAR" } } });
		delete process.env.B1_UNSET_TOKEN_VAR;
		await boot();
		expect(state.connectCalls).toEqual([]);
		const panel = await runPanelAction("Use this MCP server");
		await vi.waitFor(() => expect(panel.component.render(120).join("\n")).toContain("B1_UNSET_TOKEN_VAR set in the environment"));
		expect(state.connectCalls).toEqual([]);
		expect(panel.selects).toEqual([]);
		await panel.close();
	});

	it("Reconnect asks for consent before respawning a project server, and a No keeps it off", async () => {
		writeProjectServers({ p: { command: "run-it" } });
		mcpExtension(fake.pi as never);
		await fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd, hasUI: true, ui: { select: vi.fn(async () => "Use this MCP server") } }));
		await vi.waitFor(() => expect(state.connectCalls).toEqual(["p"]));
		// The approval is gone (the store deleted, a new process): Reconnect must ask again.
		const { approvalStorePath, resetMcpTrustSessionState } = await import("../../extensions/tools/mcp/trust.ts");
		expect(approvalStorePath().startsWith(home)).toBe(true); // never the real store
		rmSync(approvalStorePath(), { force: true });
		resetMcpTrustSessionState();
		const panel = await runPanelAction("No");
		await vi.waitFor(() => expect(panel.selects).toHaveLength(1));
		expect(panel.selects[0]).toContain("New MCP server found in .borrowed-mcp.json: p");
		await vi.waitFor(() => expect(panel.component.render(120).join("\n")).toContain("was not approved"));
		expect(state.connectCalls).toEqual(["p"]);
		await panel.close();
	});
});
