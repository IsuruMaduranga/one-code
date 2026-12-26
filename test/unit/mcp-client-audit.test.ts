import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginInteractiveAuth, callTool, connect, finishInteractiveAuth, isUnauthorized, readResource, readResourceDir, type Connection } from "../../extensions/tools/mcp/client.ts";
import { failureOf } from "../../extensions/tools/mcp/failure.ts";
import { authenticate, silentProvider } from "../../extensions/tools/mcp/oauth/flow.ts";
import { openBrowser } from "../../extensions/tools/mcp/oauth/browser.ts";
import { McpOAuthProvider } from "../../extensions/tools/mcp/oauth/provider.ts";
import { mcpResultText } from "../../extensions/tools/mcp/text.ts";

let home: string;
vi.mock("../../extensions/tools/mcp/oauth/browser.ts", () => ({ openBrowser: vi.fn(async () => true) }));
const server = { name: "oauth-audit", kind: "http" as const, url: "https://mcp.example.test/mcp", source: "test" };

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "mcp-client-audit-"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	rmSync(home, { recursive: true, force: true });
});

function savedProvider() {
	const provider = new McpOAuthProvider({ server, home, env: {}, redirectUrl: "http://127.0.0.1:5000/callback" });
	provider.saveClientInformation({ client_id: "test-client" });
	provider.saveTokens({ access_token: "expired-access", refresh_token: "refresh-token", token_type: "bearer" });
	provider.saveDiscoveryState({
		authorizationServerUrl: "https://auth.example.test",
		resourceMetadata: { resource: server.url, authorization_servers: ["https://auth.example.test"] },
		authorizationServerMetadata: {
			issuer: "https://auth.example.test",
			authorization_endpoint: "https://auth.example.test/authorize",
			token_endpoint: "https://auth.example.test/token",
			response_types_supported: ["code"],
			code_challenge_methods_supported: ["S256"],
		},
	});
	return silentProvider(server, home, {});
}

async function hangingConnection(): Promise<{ connection: Connection; messages: JSONRPCMessage[] }> {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const messages: JSONRPCMessage[] = [];
	serverTransport.onmessage = (message) => {
		messages.push(message);
		if ("method" in message && message.method === "initialize" && "id" in message) {
			void serverTransport.send({
				jsonrpc: "2.0", id: message.id,
				result: { protocolVersion: "2024-11-05", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "hanging", version: "1" } },
			});
		}
	};
	const client = new Client({ name: "audit", version: "1" });
	await client.connect(clientTransport);
	return { connection: { server, client, tools: [], resources: [], warnings: [], stderrTail: () => "" }, messages };
}

function echoServerReply(init?: RequestInit): Response {
	if (init?.method !== "POST") return new Response(null, { status: 405 });
	const { id, method } = JSON.parse(String(init.body));
	if (id === undefined) return new Response(null, { status: 202 });
	const replies: Record<string, unknown> = {
		initialize: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
		"tools/list": { tools: [{ name: "echo", inputSchema: { type: "object" } }] },
		"tools/call": { content: [{ type: "text", text: "ok" }] },
		"resources/list": { resources: [] },
		"resources/templates/list": { resourceTemplates: [] },
	};
	return Response.json({ jsonrpc: "2.0", id, result: replies[method] });
}

const operations = [
	["tools/call", (connection: Connection, signal?: AbortSignal) => callTool(connection, "hang", {}, signal)],
	["resources/read", (connection: Connection, signal?: AbortSignal) => readResource(connection, "test://hang", signal)],
	["resources/directory/read", (connection: Connection, signal?: AbortSignal) => readResourceDir(connection, "test://hang", signal)],
] as const;

describe("MCP request lifecycle regressions", () => {
	it("does not report a stdio server as connected when it exits during discovery", async () => {
		const script = `
			const { createInterface } = require('node:readline');
			createInterface({ input: process.stdin }).on('line', line => {
				const request = JSON.parse(line);
				if (request.method === 'initialize') {
					process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
						protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {} },
						serverInfo: { name: 'early-exit', version: '1' }
					} }) + '\\n');
				} else if (request.method === 'tools/list') {
					process.stderr.write('exited during discovery\\n');
					process.exit(0);
				}
			});
		`;
		const result = await connect({ kind: "stdio", name: "early-exit", command: process.execPath, args: ["-e", script], source: "test" }).catch((error: unknown) => error);
		if (!(result instanceof Error)) await (result as Connection).client.close();
		expect(result).toBeInstanceOf(Error);
		expect(failureOf(result)).toEqual({ kind: "closedDuringDiscovery", server: "early-exit", stderr: { text: "exited during discovery", cut: false } });
	});

	it.each(operations)("cancels a hanging %s request when the caller aborts", async (method, invoke) => {
		const { connection, messages } = await hangingConnection();
		vi.useFakeTimers();
		const controller = new AbortController();
		let settled = false;
		const pending = invoke(connection, controller.signal).catch(() => { settled = true; });
		try {
			controller.abort(new Error("user stopped the tool"));
			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toBe(true);
			const request = messages.find((message) => "method" in message && message.method === method);
			expect(messages).toContainEqual(expect.objectContaining({ method: "notifications/cancelled", params: expect.objectContaining({ requestId: request && "id" in request ? request.id : undefined }) }));
		} finally {
			await connection.client.close();
			await pending;
		}
	});

	it.each(operations)("gives %s the configured 120-second timeout rather than the SDK's 60 seconds", async (_method, invoke) => {
		const { connection, messages } = await hangingConnection();
		vi.useFakeTimers();
		let settled = false;
		const pending = invoke(connection).catch(() => { settled = true; });
		try {
			await vi.advanceTimersByTimeAsync(60_001);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(settled).toBe(true);
			expect(messages).toContainEqual(expect.objectContaining({ method: "notifications/cancelled" }));
		} finally {
			await connection.client.close();
			await pending;
		}
	});
});

describe("MCP OAuth runtime regressions", () => {
	it("cancels sign-in while an SSE server is still announcing its endpoint", async () => {
		let streamOpened = false;
		const endpoint = createServer((_request, response) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write(": waiting\n\n");
			streamOpened = true;
		});
		await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
		const address = endpoint.address();
		if (!address || typeof address === "string") throw new Error("missing test endpoint");
		const owner = new AbortController();
		const pending = authenticate({
			server: { ...server, url: `http://127.0.0.1:${address.port}/events`, transport: "sse" },
			home, env: {}, signal: owner.signal,
		}).catch((error: unknown) => error);
		try {
			await Promise.race([
				vi.waitFor(() => expect(streamOpened).toBe(true)),
				pending.then((result) => { throw result; }),
			]);
			owner.abort();
			expect(await pending).toBeInstanceOf(Error);
		} finally {
			owner.abort();
			endpoint.closeAllConnections();
			await new Promise<void>((resolve) => endpoint.close(() => resolve()));
		}
	});

	it("closes a cancelled browser callback and accepts the next sign-in", async () => {
		savedProvider().invalidateCredentials("tokens");
		const browser = vi.mocked(openBrowser).mockClear();
		const loopbackFetch = globalThis.fetch;
		const exchange = vi.fn(() => Response.json({ access_token: "fresh-token", token_type: "bearer" }));
		vi.stubGlobal("fetch", async (input: URL | string | Request, init?: RequestInit) => {
			if (String(input) === "https://auth.example.test/token") return exchange();
			expect(String(input)).toBe(server.url);
			if (new Headers(init?.headers).get("authorization") !== "Bearer fresh-token") return new Response(null, { status: 401 });
			return echoServerReply(init);
		});

		const options = { server, home, env: {}, timeoutMs: 2_000 };
		const owner = new AbortController();
		const first = authenticate({ ...options, signal: owner.signal }).catch((error: unknown) => error);
		await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(1));
		const oldLogin = new URL(browser.mock.calls[0][0]);
		owner.abort();
		const oldListenerStillOpen = await loopbackFetch(oldLogin.searchParams.get("redirect_uri")!).then(() => true, () => false);
		expect(await first).toBeInstanceOf(Error);
		expect(oldListenerStillOpen).toBe(false);
		expect(exchange).not.toHaveBeenCalled();

		const replacement = authenticate(options);
		await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(2));
		const login = new URL(browser.mock.calls[1][0]);
		const callback = new URL(login.searchParams.get("redirect_uri")!);
		callback.searchParams.set("code", "fixture-code");
		callback.searchParams.set("state", login.searchParams.get("state")!);
		expect((await loopbackFetch(callback)).status).toBe(200);
		const connection = await replacement;
		try {
			expect(exchange).toHaveBeenCalledOnce();
			expect(connection.tools.map((tool) => tool.name)).toEqual(["echo"]);
		} finally {
			await connection.client.close();
		}
	});

	it("keeps an immediately authenticated connection silent when its grant later expires", async () => {
		savedProvider().saveTokens({ access_token: "already-valid", token_type: "bearer" });
		const browser = vi.mocked(openBrowser).mockClear();
		let granted = true;
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			expect(String(input)).toBe(server.url);
			return granted ? echoServerReply(init) : new Response(null, { status: 401 });
		});
		const connection = await authenticate({ server, home, env: {} });
		try {
			expect((await callTool(connection, "echo", {})).content).toEqual([{ type: "text", text: "ok" }]);
			granted = false;
			await expect(callTool(connection, "echo", {})).rejects.toThrow(mcpResultText.needsAuthentication({ server: server.name }));
			expect(browser).not.toHaveBeenCalled();
		} finally {
			await connection.client.close();
		}
	});

	it("does not wait for a browser redirect when the server rejects a freshly refreshed token", async () => {
		const provider = savedProvider();
		vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
			if (String(input) === server.url) return new Response("authentication required", { status: 401 });
			return Response.json({ access_token: "rejected-new-token", token_type: "bearer" });
		}));
		await expect(beginInteractiveAuth(server, provider)).rejects.toThrow("401");
	});

	it("can finish interactive authorization after the SDK closes the initial unauthorized connection", async () => {
		savedProvider();
		const openAuthorization = vi.fn();
		const provider = new McpOAuthProvider({ server, home, env: {}, redirectUrl: "http://127.0.0.1:5001/callback", openAuthorization });
		provider.invalidateCredentials("tokens");
		vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			init?.signal?.throwIfAborted();
			if (String(input) === server.url) return new Response("authentication required", { status: 401 });
			expect(String(input)).toBe("https://auth.example.test/token");
			expect(new URLSearchParams(String(init?.body)).get("grant_type")).toBe("authorization_code");
			return Response.json({ access_token: "interactive-token", token_type: "bearer" });
		}));
		const started = await beginInteractiveAuth(server, provider);
		if (!("transport" in started)) throw new Error("expected authorization redirect");
		try {
			expect(openAuthorization).toHaveBeenCalledOnce();
			await finishInteractiveAuth(started.transport, "authorization-code");
			expect(provider.tokens()?.access_token).toBe("interactive-token");
		} finally {
			await started.transport.close();
		}
	});

	it("aborts an in-flight OAuth token request when connecting times out", async () => {
		let tokenRequestStarted!: () => void;
		const tokenStarted = new Promise<void>((resolve) => { tokenRequestStarted = resolve; });
		let tokenRequestClosed = false;
		const endpoint = createServer((request, response) => {
			if (request.url === "/token") {
				response.once("close", () => { tokenRequestClosed = true; });
				tokenRequestStarted();
				return;
			}
			response.writeHead(401).end();
		});
		await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
		try {
			const address = endpoint.address();
			if (!address || typeof address === "string") throw new Error("missing test endpoint");
			const base = `http://127.0.0.1:${address.port}`;
			const localServer = { ...server, url: `${base}/mcp` };
			const provider = new McpOAuthProvider({ server: localServer, home, env: {}, redirectUrl: "http://127.0.0.1:5000/callback" });
			provider.saveClientInformation({ client_id: "test-client" });
			provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "bearer" });
			provider.saveDiscoveryState({
				authorizationServerUrl: base,
				resourceMetadata: { resource: localServer.url, authorization_servers: [base] },
				authorizationServerMetadata: { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] },
			});
			vi.useFakeTimers();
			const pending = connect(localServer, provider).catch((error: unknown) => error);
			await tokenStarted;
			await vi.advanceTimersByTimeAsync(20_001);
			expect(failureOf(await pending)).toMatchObject({ kind: "timedOut", step: "connect", ms: 20_000 });
			vi.useRealTimers();
			await vi.waitFor(() => expect(tokenRequestClosed).toBe(true), { timeout: 500 });
		} finally {
			vi.useRealTimers();
			endpoint.closeAllConnections();
			await new Promise<void>((resolve) => endpoint.close(() => resolve()));
		}
	});

	it("refreshes stored tokens on a silent reconnect through the real SDK", async () => {
		const provider = savedProvider();
		const fetchFn = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
			expect(String(_url)).toBe("https://auth.example.test/token");
			const body = new URLSearchParams(String(options?.body));
			expect(body.get("grant_type")).toBe("refresh_token");
			expect(body.get("refresh_token")).toBe("refresh-token");
			return Response.json({ access_token: "new-access", token_type: "bearer" });
		});
		await expect(auth(provider, { serverUrl: server.url, fetchFn })).resolves.toBe("AUTHORIZED");
		expect(fetchFn).toHaveBeenCalledOnce();
		expect(provider.tokens()).toMatchObject({ access_token: "new-access", refresh_token: "refresh-token" });
	});

	it("shares rotated refresh tokens between two running sessions", async () => {
		const first = savedProvider();
		const second = silentProvider(server, home, {});
		first.tokens();
		second.tokens();
		// Each refresh replaces the refresh token, and a replaced one is refused.
		let valid = "refresh-token";
		let issued = 0;
		let beforeAnswer = () => {};
		const fetchFn = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
			beforeAnswer();
			if (new URLSearchParams(String(options?.body)).get("refresh_token") !== valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
			valid = `refresh-${++issued}`;
			return Response.json({ access_token: `access-${issued}`, refresh_token: valid, token_type: "bearer" });
		});
		// As the transport calls it (client.ts `buildTransport`).
		const refresh = (provider: McpOAuthProvider) => auth(provider, { serverUrl: server.url, fetchFn: provider.watchRefreshes(fetchFn) });
		await expect(refresh(first)).resolves.toBe("AUTHORIZED");
		await expect(refresh(second)).resolves.toBe("AUTHORIZED");
		expect(first.tokens()).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2" });

		// The other session refreshes while this one's request is on the way.
		beforeAnswer = () => {
			beforeAnswer = () => {};
			valid = "refresh-raced";
			second.saveTokens({ access_token: "access-raced", refresh_token: valid, token_type: "bearer" });
		};
		await expect(refresh(first)).resolves.toBe("AUTHORIZED");
		expect(second.tokens()).toMatchObject({ access_token: "access-3", refresh_token: "refresh-3" });

		// Two calls of one session meet the expired token together, and the first one's
		// resend reads the store before the second one's refresh is refused.
		beforeAnswer = () => {
			beforeAnswer = () => {};
			valid = "refresh-parallel";
			first.saveTokens({ access_token: "access-parallel", refresh_token: valid, token_type: "bearer" });
			first.tokens();
		};
		await expect(refresh(first)).resolves.toBe("AUTHORIZED");
		expect(first.tokens()).toMatchObject({ access_token: "access-4", refresh_token: "refresh-4" });
	});

	it("reports a revoked refresh token as needing authentication without opening a browser", async () => {
		const provider = savedProvider();
		const fetchFn = vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
		const error = await auth(provider, { serverUrl: server.url, fetchFn }).catch((error: unknown) => error);
		expect(isUnauthorized(error)).toBe(true);
		expect((error as Error).message).toBe(mcpResultText.needsAuthentication({ server: server.name }));
		expect(provider.tokens()).toBeUndefined();
	});

	it("marks an HTTP 401 without stored credentials as needing authentication", async () => {
		const endpoint = createServer((_request, response) => {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: "authentication required" }));
		});
		await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
		try {
			const address = endpoint.address();
			if (!address || typeof address === "string") throw new Error("missing test endpoint");
			const error = await connect({ ...server, url: `http://127.0.0.1:${address.port}/mcp` }).catch((error: unknown) => error);
			expect(isUnauthorized(error)).toBe(true);
		} finally {
			endpoint.closeAllConnections();
			await new Promise<void>((resolve) => endpoint.close(() => resolve()));
		}
	});
});
