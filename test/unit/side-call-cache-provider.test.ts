import { describe, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { captureRequest, extendPayload } from "../../extensions/lib/side-calls/request-replay.ts";
import { cacheSideCallConversation } from "../../extensions/lib/side-calls/side-call-cache.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-sonnet-5", name: "Offline side call", api: "anthropic-messages", provider: "anthropic",
	baseUrl: "https://api.anthropic.com", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 4000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const opus: Model<"anthropic-messages"> = { ...model, id: "claude-opus-5-5", reasoning: true, compat: { supportsMidConvoEffort: true } };
type Block = { type: string; text?: string; tool_use_id?: string; cache_control?: { type: string; ttl?: string } };
type Payload = { messages: { role: string; content: string | Block[] }[] };

async function capture(messages: unknown[], requestModel = model, options: { effort?: "high" | "medium" | "low"; raw?: boolean } = {}): Promise<Payload> {
	let payload: Payload | undefined;
	const fetch = vi.fn(async () => { throw new Error("No network in this test"); });
	const result = await stream(requestModel, normalizeContext({ systemPrompt: "", messages: messages as never[] }), {
		apiKey: "offline-key", sessionId: "offline-session:btw", cacheRetention: "short", fetch, maxRetries: 0, effort: options.effort,
		onPayload: (value) => {
			if (!options.raw) cacheSideCallConversation(value);
			payload = value as Payload;
			throw new Error("Captured before dispatch");
		},
	}).result();
	expect(result.errorMessage).toContain("Captured before dispatch");
	expect(fetch).not.toHaveBeenCalled();
	return payload!;
}

const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
const assistant = (content: unknown[], timestamp: number, stopReason = "stop") => ({
	role: "assistant" as const, content, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-5", usage: {}, stopReason, timestamp,
});

describe("side-call replay through pi-ai's Responses renderer", () => {
	const responses: Model<"openai-responses"> = { ...model, api: "openai-responses", provider: "openai", id: "gpt-6.1-sol", baseUrl: "https://api.openai.com/v1", reasoning: true };
	const render = (messages: unknown[], effort: string) => {
		const { input } = prepareResponsesPrompt(responses, normalizeContext({ messages: messages as never[] }), new Set([responses.provider]), { configurationUpdateEffort: effort });
		return { input };
	};
	const question = user("Initial user", 1);
	const sideQuestion = user("Side question", 3);
	const reply = {
		...assistant([{ type: "text", text: "Earlier answer", textSignature: JSON.stringify({ v: 1, id: "msg_earlier" }) }], 2),
		api: responses.api, provider: responses.provider, model: responses.id,
	};

	it.each([["high", "high"], ["high", "medium"], ["medium", "low"]])(
		"keeps one %s-effort item before the reply and the side question's %s effort",
		(replyEffort, sideEffort) => {
			const tail = [{ ...reply, providerThinkingLevel: replyEffort }, sideQuestion];
			const captured = captureRequest(responses, render([question], "high"))!;
			const replay = extendPayload(captured, render(tail, sideEffort));
			expect(replay).toEqual(render([question, ...tail], sideEffort));
		},
	);

	it("keeps the capture's effort when a tail supplies no historical effort", () => {
		const captured = captureRequest(responses, render([question], "high"))!;
		for (const messages of [[reply, sideQuestion], [sideQuestion]]) {
			const tail = render(messages, "medium");
			expect(extendPayload(captured, tail).input).toEqual([...(captured.payload.input as unknown[]), ...tail.input]);
		}
	});
});

describe("side-call cache through pi-ai's Anthropic adapter (offline)", () => {
	it("converts the latest preceding string user turn and marks it instead of the question", async () => {
		const payload = await capture([
			user("Initial user", 1),
			assistant([{ type: "text", text: "Assistant answer" }], 2),
			user("Latest user bytes 😀", 3),
			user("Side question", 4),
		]);

		expect(payload.messages).toEqual([
			{ role: "user", content: "Initial user" },
			{ role: "assistant", content: [{ type: "text", text: "Assistant answer" }] },
			{ role: "user", content: [{ type: "text", text: "Latest user bytes 😀", cache_control: { type: "ephemeral" } }] },
			{ role: "user", content: [{ type: "text", text: "Side question" }] },
		]);
	});

	it("moves the marker to an assistant text block", async () => {
		const payload = await capture([
			user("Initial user", 1),
			assistant([{ type: "text", text: "Assistant answer" }], 2),
			user("Side question", 3),
		]);

		expect(payload.messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Assistant answer", cache_control: { type: "ephemeral" } }] });
		expect(payload.messages[2]).toEqual({ role: "user", content: [{ type: "text", text: "Side question" }] });
	});

	it("marks the same conversation before each summary instruction when pi appends an effort directive", async () => {
		const conversation = [user("Initial user", 1), { ...assistant([{ type: "text", text: "Earlier answer" }], 2), model: opus.id }];
		for (const instruction of ["Summarize this conversation", "Retry with a summary block"]) {
			const payload = await capture([...conversation, user(instruction, 3)], opus);
			expect(payload.messages.slice(1)).toEqual([
				{ role: "assistant", content: [{ type: "text", text: "Earlier answer", cache_control: { type: "ephemeral" } }] },
				{ role: "user", content: [{ type: "text", text: instruction }] },
				{ role: "system", content: [], output_config: { effort: "high" } },
			]);
		}
	});

	it.each([["high", "high"], ["high", "medium"], ["medium", "low"]] as const)(
		"replays a %s-effort reply before a %s-effort side call exactly as pi renders the full conversation",
		async (replyEffort, sideEffort) => {
			const original = { role: "user", content: [{ type: "text", text: "Initial user" }], timestamp: 1 };
			const reply = { ...assistant([{ type: "text", text: "Earlier answer" }], 2), model: opus.id, providerThinkingLevel: replyEffort };
			const tail = [reply, user("Side question", 3)];
			const recorded = captureRequest(opus, await capture([original], opus, { effort: "high", raw: true }))!;
			const replay = extendPayload(recorded, await capture(tail, opus, { effort: sideEffort, raw: true }));
			const full = await capture([original, ...tail], opus, { effort: sideEffort });
			expect(JSON.stringify(replay.messages)).toBe(JSON.stringify(full.messages));
		},
	);

	it("moves the marker to a tool-result block", async () => {
		const payload = await capture([
			user("Initial user", 1),
			assistant([{ type: "toolCall", id: "tool-1", name: "Read", arguments: {} }], 2, "toolUse"),
			{ role: "toolResult", toolCallId: "tool-1", toolName: "Read", content: [{ type: "text", text: "File bytes" }], isError: false, timestamp: 3 },
			user("Side question", 4),
		]);

		expect(payload.messages[2]).toEqual({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "tool-1", content: "File bytes", is_error: false, cache_control: { type: "ephemeral" } }],
		});
		expect(payload.messages[3]).toEqual({ role: "user", content: [{ type: "text", text: "Side question" }] });
	});
});
