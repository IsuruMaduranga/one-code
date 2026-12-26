/**
 * An HTTP MCP server that forgets the session (a restart, an idle expiry)
 * answers 404 to every later request that names it. The extension opens a new
 * session and sends the request again (tools/mcp/index.ts `onSession`). The
 * real client talks to a server on localhost.
 */
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import mcpExtension from "../../extensions/tools/mcp/index.ts";
import { MCP_STATUS_CHANNEL, MCP_STATUS_REQUEST_CHANNEL, type McpStatusEvent } from "../../extensions/lib/plugins/mcp-status.ts";
import { createFakeCtx, createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { borrowedMcpPaths, useBorrowedLadder } from "./helpers/settings-files.ts";
import { tempHome } from "./helpers/temp-home.ts";

const state = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: () => state.home, default: { ...(actual as unknown as { default: object }).default, homedir: () => state.home } };
});

useBorrowedLadder();

let http: Server;
let fake: FakePi;
let ctx: ReturnType<typeof createFakeCtx>;
/** The session the server knows, how many it opened, the calls it ran, and whether it refuses new ones. */
let session: string | undefined;
let opened: number;
let ran: string[];
let refusing: boolean;
/** The type the tool's argument has, as the server lists it. */
let wordType: string;
/** Resolves to let the call for "slow" answer. */
let slow: Promise<void>;

beforeEach(async () => {
	session = undefined;
	opened = 0;
	ran = [];
	refusing = false;
	wordType = "string";
	slow = Promise.resolve();
	http = createServer(async (request, response) => {
		if (request.method !== "POST") return void response.writeHead(405).end();
		let body = "";
		for await (const chunk of request) body += chunk;
		const { id, method, params } = JSON.parse(body);
		if (method === "initialize") {
			if (refusing) return void response.writeHead(503).end("starting");
			session = `session-${++opened}`;
		} else if (request.headers["mcp-session-id"] !== session) return void response.writeHead(404).end("Session not found");
		if (id === undefined) return void response.writeHead(202).end();
		if (method === "tools/call") {
			ran.push(params.arguments.word);
			if (params.arguments.word === "slow") await slow;
		}
		const results: Record<string, unknown> = {
			initialize: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
			"tools/list": { tools: [{ name: "echo", inputSchema: { type: "object", properties: { word: { type: wordType } } } }] },
			"tools/call": { content: [{ type: "text", text: params?.arguments?.word }] },
			"resources/list": { resources: [] },
			"resources/templates/list": { resourceTemplates: [] },
		};
		response.writeHead(200, { "content-type": "application/json", "mcp-session-id": session! }).end(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const { home, cwd } = tempHome("mcp-expiry-");
	state.home = home;
	writeFileSync(borrowedMcpPaths(cwd, home).user, JSON.stringify({ mcpServers: { srv: { type: "http", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` } } }));
	fake = createFakePi();
	mcpExtension(fake.pi as never);
	ctx = createFakeCtx({ cwd, hasUI: false });
	await fake.fireOne("session_start", {}, ctx);
});

afterEach(async () => {
	await fake.fireOne("session_shutdown", {}, ctx);
	http.closeAllConnections();
	await new Promise((resolve) => http.close(resolve));
});

const echo = (word: string) => fake.tools.get("mcp__srv__echo")!.execute(word, { word }, undefined, undefined, ctx) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
const status = () => {
	let event: McpStatusEvent | undefined;
	fake.events.on(MCP_STATUS_CHANNEL, (data) => (event = data as McpStatusEvent));
	fake.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
	return event?.servers[0].status;
};

it("opens one new session for the calls an expired one refused, and runs each call once", async () => {
	expect((await echo("before")).content[0].text).toBe("before");
	session = "forgotten";
	const results = await Promise.all([echo("a"), echo("b")]);
	expect(results.map((result) => [result.isError, result.content[0].text])).toEqual([[false, "a"], [false, "b"]]);
	expect(opened).toBe(2);
	expect(ran.sort()).toEqual(["a", "b", "before"]);
	expect(status()).toBe("connected");
});

it("reports the server as failed when a new session cannot be opened", async () => {
	session = "forgotten";
	refusing = true;
	const result = await echo("a");
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toContain("Session not found");
	expect(status()).toBe("failed");
	expect(ran).toEqual([]);
});

it("does not send a call to a new session whose server changed the tool", async () => {
	session = "forgotten";
	wordType = "number";
	const result = await echo("a");
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toContain("schema");
	expect(ran).toEqual([]);
	expect(status()).toBe("connected");
});

it("lets a call the old session is still answering finish", async () => {
	let answer!: () => void;
	slow = new Promise((resolve) => (answer = resolve));
	const running = echo("slow");
	await vi.waitFor(() => expect(ran).toEqual(["slow"]));
	session = "forgotten";
	expect((await echo("a")).content[0].text).toBe("a");
	answer();
	expect((await running).content[0].text).toBe("slow");
	expect(ran).toEqual(["slow", "a"]);
});
