import type { completeSimple as CompleteSimple } from "@earendil-works/pi-ai/compat";
import { registryStream } from "./helpers/side-call-registry.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../extensions/context/compaction/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envName } from "../../extensions/lib/profile/brand.mjs";

/** Stands in for the provider behind the model registry's stream (helpers/side-call-registry.ts). */
const completeSimple = vi.fn<typeof CompleteSimple>();

const complete = vi.mocked(completeSimple);
const model = { api: "openai-completions", provider: "openrouter", id: "test-model", contextWindow: 200_000, maxTokens: 16_384 };
const user = (text: string, timestamp = 1) => ({ role: "user", content: text, timestamp });
const reply = (text: string) => ({
	role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2,
	api: model.api, provider: model.provider, model: model.id,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const response = (stopReason = "stop", text = "<summary>Preserved context.</summary>") => ({ ...reply(text), stopReason });

function setup() {
	const fake = createFakePi();
	compactionExtension(fake.pi as never);
	const ctx = createFakeCtx({
		model,
		thinkingLevel: "off",
		getSystemPrompt: () => "Session system prompt",
		modelRegistry: { streamSimple: registryStream(completeSimple), getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }) },
	});
	const messages = [user("Current session task"), reply("Current session reply")];
	const branchEntries = messages.map((message, index) => ({ type: "message", id: `entry-${index}`, message }));
	const event = {
		reason: "manual", signal: new AbortController().signal, branchEntries,
		preparation: { messagesToSummarize: [messages[0]], turnPrefixMessages: [], isSplitTurn: false, firstKeptEntryId: "entry-1", tokensBefore: 100 },
	};
	return { fake, ctx, event, messages };
}

beforeEach(() => {
	complete.mockReset();
	complete.mockResolvedValue(response() as never);
});
afterEach(() => vi.unstubAllEnvs());

describe("compaction summarizer failures", () => {
	it.each(["error", "aborted", "length"])("does not commit a partial summary after a %s stop", async (stopReason) => {
		const { fake, ctx, event } = setup();
		complete.mockResolvedValue(response(stopReason, "<summary>Only the first task survived") as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
	});

	it("falls back when the summarizer throws or returns an empty summary", async () => {
		const { fake, ctx, event } = setup();
		complete.mockRejectedValueOnce(new Error("Connection closed"));
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		const empty = response("stop", "<analysis>Thinking</analysis><summary> </summary>");
		complete.mockResolvedValueOnce(empty as never).mockResolvedValueOnce(empty as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
	});

	it("asks once more when the reply has no summary block, and stores the second reply's summary", async () => {
		const { fake, ctx, event } = setup();
		complete.mockResolvedValueOnce(response("stop", "The answer to your question is 42.") as never);
		const result = await fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", event, ctx);
		expect(complete).toHaveBeenCalledTimes(2);
		expect(result?.compaction.summary).toContain("Preserved context.");
		expect(result?.compaction.summary).not.toContain("42");
		const [first, retry] = complete.mock.calls.map((call) => JSON.stringify(call[1]));
		const retried = (body: string) => body.includes('\\"retry\\":true') || body.includes("For this reply only");
		expect(retried(first)).toBe(false);
		expect(retried(retry)).toBe(true);
	});

	it("sends the retry as the first request with only its last message changed, and reports both calls' usage", async () => {
		const { fake, ctx, event } = setup();
		const billed = (input: number) => ({ ...reply("The answer is 42."), usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input / 1000 } } });
		complete.mockResolvedValueOnce(billed(100) as never).mockResolvedValueOnce({ ...billed(30), content: [{ type: "text", text: "<summary>Kept.</summary>" }] } as never);
		const result = await fake.fireOne<{ compaction: { usage: { input: number; cost: { total: number } } } }>("session_before_compact", event, ctx);
		const [first, retry] = complete.mock.calls.map((call) => call[1] as unknown as { systemPrompt: string; messages: { content: unknown }[]; tools?: unknown });
		expect(retry.systemPrompt).toBe(first.systemPrompt);
		expect(retry.tools).toEqual(first.tools);
		expect(retry.messages.slice(0, -1)).toEqual(first.messages.slice(0, -1));
		expect(retry.messages.at(-1)?.content).not.toEqual(first.messages.at(-1)?.content);
		expect(result?.compaction.usage.input).toBe(130);
		expect(result?.compaction.usage.cost.total).toBeCloseTo(0.13);
	});

	it("puts the standalone request's cache marker on the conversation, not on the instruction", async () => {
		const { fake, ctx, event } = setup();
		await fake.fireOne("session_before_compact", event, ctx);
		const options = complete.mock.calls[0][2] as unknown as { onPayload: (payload: unknown) => unknown };
		const payload = {
			messages: [
				{ role: "user", content: [{ type: "text", text: "Current session task" }] },
				{ role: "user", content: [{ type: "text", text: "instruction", cache_control: { type: "ephemeral" } }] },
			],
		};
		const sent = options.onPayload(payload) as typeof payload;
		expect(sent.messages[0].content[0]).toHaveProperty("cache_control");
		expect(sent.messages[1].content[0]).not.toHaveProperty("cache_control");
	});

	it("leaves the compaction to pi when the retry has no summary block either", async () => {
		const { fake, ctx, event } = setup();
		const answer = response("stop", "The answer to your question is 42.");
		complete.mockResolvedValueOnce(answer as never).mockResolvedValueOnce(answer as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		expect(complete).toHaveBeenCalledTimes(2);
	});

	it.each(["toolUse", "stop"])("retries a tagged summary accompanied by a tool call with stop reason %s", async (stopReason) => {
		const { fake, ctx, event } = setup();
		const partial = response(stopReason, "<summary>Only the first task survived.</summary>");
		const unfinished = { ...partial, content: [...partial.content, { type: "toolCall", id: "pending", name: "read", arguments: { path: "notes" } }] };
		complete.mockResolvedValueOnce(unfinished as never);
		const result = await fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", event, ctx);
		expect(complete).toHaveBeenCalledTimes(2);
		expect(result?.compaction.summary).toContain("Preserved context.");
		expect(result?.compaction.summary).not.toContain("Only the first task");
	});

	it("leaves compaction to pi when the retry also requests a tool", async () => {
		const { fake, ctx, event } = setup();
		complete.mockResolvedValue(response("toolUse", "<summary>Still gathering information.</summary>") as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		expect(complete).toHaveBeenCalledTimes(2);
	});

	it("keeps a successful summary and manual instructions", async () => {
		const { fake, ctx, event } = setup();
		const result = await fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", { ...event, customInstructions: "Keep the test failures" }, ctx);
		expect(result?.compaction.summary).toContain("Preserved context.");
		expect(JSON.stringify(complete.mock.calls[0][1])).toContain("Keep the test failures");
	});
});

describe("compaction capture lifecycle", () => {
	it("does not summarize the previous session after switching sessions without a turn", async () => {
		const { fake, ctx, event } = setup();
		await fake.fire("context", { messages: [user("PRIVATE previous session task"), reply("PRIVATE previous session answer")] }, ctx);
		await fake.fire("session_start", { reason: "switch" }, ctx);
		await fake.fireOne("session_before_compact", event, ctx);
		const request = JSON.stringify(complete.mock.calls[0][1]);
		expect(request).toContain("Current session task");
		expect(request).not.toContain("PRIVATE previous session");
	});

	it.each(["session_compact", "session_tree"])("invalidates the old request after %s", async (eventName) => {
		const { fake, ctx, event } = setup();
		await fake.fire("context", { messages: [user("Abandoned request")] }, ctx);
		await fake.fire(eventName, {}, ctx);
		await fake.fireOne("session_before_compact", event, ctx);
		expect(JSON.stringify(complete.mock.calls[0][1])).toContain("Current session task");
		expect(JSON.stringify(complete.mock.calls[0][1])).not.toContain("Abandoned request");
	});
});

describe("compaction fallback reporting", () => {
	function logged(path: string): Record<string, unknown>[] {
		return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("tells the user once per session why the cache-reading compaction gave way, and logs every fallback", async () => {
		const log = join(mkdtempSync(join(tmpdir(), "compaction-fallback-")), "side-calls.jsonl");
		vi.stubEnv(envName("SIDE_CALL_LOG"), log);
		const { fake, ctx, event } = setup();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		const registry = ctx.modelRegistry as { getApiKeyAndHeaders: unknown };
		// pi's runtime refuses the call generically; the registry names the cause.
		registry.getApiKeyAndHeaders = async () => ({ ok: false, error: "OAuth refresh failed for openrouter" });
		complete.mockResolvedValue({ ...response("error"), errorMessage: "Provider is not configured: openrouter" } as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toContain("OAuth refresh failed for openrouter");
		expect(notify.mock.calls[0][0]).toContain("/login");
		expect(notify.mock.calls[0][1]).toBe("warning");

		// A second failure in the same session is logged, not shown again.
		complete.mockResolvedValue({ ...response("error"), errorMessage: "529 Overloaded" } as never);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(logged(log)).toEqual([
			{ kind: "compaction", model: "openrouter/test-model", api: "openai-completions", sessionId: expect.any(String), failed: "credentials: OAuth refresh failed for openrouter" },
			{ kind: "compaction", model: "openrouter/test-model", api: "openai-completions", sessionId: expect.any(String), failed: "provider error: 529 Overloaded" },
		]);

		// A new session may be told again.
		await fake.fire("session_start", { reason: "new" }, ctx);
		expect(await fake.fireOne("session_before_compact", event, ctx)).toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(2);
		expect(notify.mock.calls[1][0]).toContain("529 Overloaded");
	});

	it("names a thrown error, and stays quiet about a capped or blockless summary and a cancelled compaction", async () => {
		const { fake, ctx, event } = setup();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		complete.mockResolvedValueOnce(response("length") as never);
		await fake.fireOne("session_before_compact", event, ctx);
		complete.mockResolvedValueOnce(response("stop", "no block here") as never);
		await fake.fireOne("session_before_compact", event, ctx);
		const cancelled = new AbortController();
		cancelled.abort();
		complete.mockResolvedValueOnce(response("aborted") as never);
		await fake.fireOne("session_before_compact", { ...event, signal: cancelled.signal }, ctx);
		expect(notify).not.toHaveBeenCalled();

		complete.mockRejectedValueOnce(new Error("Connection closed"));
		await fake.fireOne("session_before_compact", event, ctx);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toContain("Connection closed");
	});
});

/** What the hook told the profile about the kept tail, read from either profile's rendering of the summary. */
function recentKeptOf(summary: string | undefined): string | undefined {
	if (!summary) return undefined;
	if (summary.includes('"recentKept":"unseen"') || summary.includes("written without seeing them")) return "unseen";
	if (summary.includes('"recentKept":"seen"') || summary.includes("kept verbatim.")) return "seen";
	return undefined;
}

describe("compaction kept-tail note", () => {
	it("says the summarizer did not see the kept reply when the request was built without it", async () => {
		const { fake, ctx, event } = setup();
		const result = await fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", event, ctx);
		expect(recentKeptOf(result?.compaction.summary)).toBe("unseen");
	});

	it("says the summarizer saw the kept reply only when the replay sent it", async () => {
		const sent = setup();
		await sent.fake.fire("context", { messages: sent.messages }, sent.ctx);
		const seen = await sent.fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", sent.event, sent.ctx);
		expect(JSON.stringify(complete.mock.calls.at(-1)?.[1])).toContain("Current session reply");
		expect(recentKeptOf(seen?.compaction.summary)).toBe("seen");

		const missing = setup();
		await missing.fake.fire("context", { messages: [missing.messages[0]] }, missing.ctx);
		const unseen = await missing.fake.fireOne<{ compaction: { summary: string } }>("session_before_compact", missing.event, missing.ctx);
		expect(JSON.stringify(complete.mock.calls.at(-1)?.[1])).not.toContain("Current session reply");
		expect(recentKeptOf(unseen?.compaction.summary)).toBe("unseen");
	});
});
