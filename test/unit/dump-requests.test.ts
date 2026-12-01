import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import dump from "../e2e/dump-requests.ts";

describe("dump-requests", () => {
	const originalFetch = globalThis.fetch;
	const originalWireDump = process.env.WIRE_DUMP;
	const originalMeta = process.env.WIRE_DUMP_META;
	const originalResponses = process.env.WIRE_RESPONSE_DUMP;
	const fakePi = () => {
		const hooks = new Map<string, (event: object) => void>();
		return { pi: { on: (name: string, hook: (event: object) => void) => hooks.set(name, hook) } as never,
			fire: (name = "before_provider_request", event: object = {}) => hooks.get(name)?.(event) };
	};
	let directory: string | undefined;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalWireDump === undefined) delete process.env.WIRE_DUMP;
		else process.env.WIRE_DUMP = originalWireDump;
		if (originalMeta === undefined) delete process.env.WIRE_DUMP_META;
		else process.env.WIRE_DUMP_META = originalMeta;
		if (originalResponses === undefined) delete process.env.WIRE_RESPONSE_DUMP;
		else process.env.WIRE_RESPONSE_DUMP = originalResponses;
		if (directory) rmSync(directory, { recursive: true, force: true });
		directory = undefined;
	});

	it("records a zstd Codex body whose Uint8Array came from the provider VM", async () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		const wire = join(directory, "wire.jsonl");
		process.env.WIRE_DUMP = wire;
		const request = JSON.stringify({ input: [{ role: "user", content: "final provider payload" }] });
		const foreignBytes = runInNewContext("new Uint8Array(compressed)", {
			compressed: zstdCompressSync(request),
		});
		expect(foreignBytes instanceof Uint8Array).toBe(false);
		expect(ArrayBuffer.isView(foreignBytes)).toBe(true);

		const sent = vi.fn(async () => new Response());
		globalThis.fetch = sent;
		dump(fakePi().pi);
		await globalThis.fetch("https://example.invalid/backend-api/codex/responses", {
			method: "POST",
			headers: { "content-encoding": "zstd" },
			body: foreignBytes,
		});

		expect(sent).toHaveBeenCalledOnce();
		expect(readFileSync(wire, "utf8")).toBe(`${request}\n`);
	});

	it("records a response's headers and completed usage while the provider reads the whole stream", async () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		const wire = join(directory, "wire.jsonl");
		const responses = join(directory, "responses.jsonl");
		process.env.WIRE_DUMP = wire;
		process.env.WIRE_RESPONSE_DUMP = responses;
		const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 64 }, attribution: { items: { msg_1: { cached_tokens: 64 } } } };
		const stream = `data: {"type":"response.created"}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-1", usage } })}\n\n`;
		const headers = { "x-oai-request-id": "req-1", "x-codex-turn-state": "t".repeat(200), "content-type": "text/event-stream" };
		globalThis.fetch = vi.fn(async () => new Response(stream, { status: 200, headers }));
		dump(fakePi().pi);

		const res = await globalThis.fetch("https://example.invalid/backend-api/codex/responses", { method: "POST", body: JSON.stringify({ input: [] }) });
		expect(await res.text()).toBe(stream);
		await vi.waitFor(() => expect(readFileSync(responses, "utf8")).not.toBe(""));
		expect(JSON.parse(readFileSync(responses, "utf8"))).toEqual({
			dump: wire,
			line: 1,
			bodySha256: createHash("sha256").update(JSON.stringify({ input: [] })).digest("hex"),
			responseId: "resp-1",
			pid: process.pid,
			status: 200,
			headers: { "x-oai-request-id": "req-1", "x-codex-turn-state": "<200 chars>" },
			type: "response.completed",
			usage,
		});
	});

	it.each([
		{ event: { type: "message_start", message: { id: "anthropic-id" } }, id: "anthropic-id" },
		{ event: { id: "generation-id", choices: [{ delta: {} }] }, id: "generation-id" },
	])("links a streaming reply to the original, unmodified request", async ({ event, id }) => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		process.env.WIRE_DUMP = join(directory, "wire.jsonl");
		const responses = join(directory, "responses.jsonl");
		process.env.WIRE_RESPONSE_DUMP = responses;
		const stream = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
		const original = vi.fn(async () => new Response(stream));
		globalThis.fetch = original;
		dump(fakePi().pi);
		const init = { method: "POST", body: '{ "messages": [] }' };
		const url = "https://example.invalid/messages";
		expect(await (await globalThis.fetch(url, init)).text()).toBe(stream);
		expect(original).toHaveBeenCalledWith(url, init);
		expect(JSON.parse(readFileSync(responses, "utf8"))).toMatchObject({
			responseId: id, bodySha256: createHash("sha256").update(init.body).digest("hex"),
		});
	});

	it("links a WebSocket response to its recorded continuation while sending the original frame", () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		process.env.WIRE_DUMP = join(directory, "wire.jsonl");
		const responses = join(directory, "responses.jsonl");
		process.env.WIRE_RESPONSE_DUMP = responses;
		const sent = vi.fn();
		class TestSocket extends EventTarget { send(data: string) { sent(data); } }
		vi.stubGlobal("WebSocket", TestSocket);
		try {
			globalThis.fetch = vi.fn();
			dump(fakePi().pi);
			const socket = new TestSocket();
			const body = { previous_response_id: "parent", input: [] };
			const frame = JSON.stringify({ type: "response.create", ...body });
			socket.send(frame);
			socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response: { id: "fork" } }) }));
			expect(sent).toHaveBeenCalledWith(frame);
			expect(JSON.parse(readFileSync(responses, "utf8"))).toMatchObject({
				responseId: "fork", line: 1, bodySha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("records the completed event when the provider cancels the stream right after it", async () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		const responses = join(directory, "responses.jsonl");
		process.env.WIRE_DUMP = join(directory, "wire.jsonl");
		process.env.WIRE_RESPONSE_DUMP = responses;
		const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 } };
		const completed = new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.completed", response: { usage } })}\n\n`);
		// A server stream that has sent the completed event but not yet ended.
		const body = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(completed) });
		globalThis.fetch = vi.fn(async () => new Response(body));
		dump(fakePi().pi);

		const res = await globalThis.fetch("https://example.invalid/backend-api/codex/responses", { method: "POST", body: JSON.stringify({ input: [] }) });
		const reader = res.body!.getReader();
		await reader.read();
		await reader.cancel();
		await vi.waitFor(() => expect(readFileSync(responses, "utf8")).not.toBe(""));
		expect(JSON.parse(readFileSync(responses, "utf8"))).toMatchObject({ line: 1, type: "response.completed", usage });
	});

	it("marks the first session send after successful overflow recovery without changing its body", async () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		const wire = join(directory, "wire.jsonl");
		const meta = join(directory, "wire.meta.jsonl");
		process.env.WIRE_DUMP = wire;
		process.env.WIRE_DUMP_META = meta;
		const original = vi.fn(async () => new Response("{}"));
		globalThis.fetch = original;
		const first = fakePi(), reloaded = fakePi();
		dump(first.pi);
		const url = "https://example.invalid/messages";
		const init = { method: "POST", body: '{ "messages": [] }' };
		const send = () => globalThis.fetch(url, init);
		first.fire("session_compact", { reason: "manual", willRetry: false });
		first.fire("session_compact_failed", { reason: "overflow", willRetry: true });
		first.fire("session_compact", { reason: "overflow", willRetry: false });
		first.fire();
		await send();
		first.fire("session_compact", { reason: "overflow", willRetry: true });
		await send(); // A side call cannot consume the marker.
		dump(reloaded.pi);
		reloaded.fire();
		await send();
		reloaded.fire();
		await send();
		const rows = readFileSync(meta, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
		expect(rows.map((row) => [row.session, row.afterOverflow])).toEqual([[true, undefined], [false, undefined], [true, true], [true, undefined]]);
		expect(original.mock.calls).toEqual(Array(4).fill([url, init]));
		expect(readFileSync(wire, "utf8")).toBe(`${init.body}\n`.repeat(4));
	});

	it("tags session requests in the meta file and wraps fetch once across a reload", async () => {
		directory = mkdtempSync(join(tmpdir(), "dump-requests-"));
		const wire = join(directory, "wire.jsonl");
		const meta = join(directory, "wire.meta.jsonl");
		process.env.WIRE_DUMP = wire;
		process.env.WIRE_DUMP_META = meta;
		globalThis.fetch = vi.fn(async () => new Response());
		const first = fakePi();
		dump(first.pi);
		// A /reload runs the factory again in the same process.
		const second = fakePi();
		dump(second.pi);
		const body = (text: string) => ({ method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: text }] }) });
		second.fire();
		await globalThis.fetch("https://example.invalid/v1/messages", body("session"));
		await globalThis.fetch("https://example.invalid/v1/messages", body("side call"));

		expect(readFileSync(wire, "utf8").trim().split("\n")).toHaveLength(2);
		const tags = readFileSync(meta, "utf8").trim().split("\n").map((line) => JSON.parse(line).session);
		expect(tags).toEqual([true, false]);
	});
});
