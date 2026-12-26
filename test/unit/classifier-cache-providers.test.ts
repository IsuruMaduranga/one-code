/**
 * The classifier's and the side calls' cache breakpoints on the payloads
 * pi-ai's own adapters build, offline (each hook throws before dispatch):
 * OpenRouter's Anthropic-format Chat Completions, Bedrock Converse on Claude,
 * OpenAI Responses on a model that takes explicit breakpoints, and plain Chat
 * Completions, which carries no marker and is left alone.
 */
import { describe, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { stream as bedrockStream } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { stream as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { cacheClassifierHistory, classifierCarriesBreakpoints, classifierDropsBreakpoints, dropClassifierBreakpoints } from "../../extensions/safety/permissions/auto-mode/cache.ts";
import { withOpenRouterCacheMarks } from "../../extensions/lib/request/openrouter-cache-marks.ts";
import { recordedRequest, spliceRequest } from "../../extensions/lib/request/ledger/wire.ts";
import { captureRequest, extendPayload } from "../../extensions/lib/side-calls/request-replay.ts";
import { cacheSideCallConversation } from "../../extensions/lib/side-calls/side-call-cache.ts";
import { TINY_PNG } from "./helpers/tiny-images.ts";

const base = { reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const openrouterClaude = { ...base, id: "anthropic/claude-sonnet-5", name: "Claude via OpenRouter", api: "openai-completions", provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" } as Model<"openai-completions">;
const openrouterOther = { ...openrouterClaude, id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek via OpenRouter" } as Model<"openai-completions">;
const bedrockClaude = { ...base, id: "us.anthropic.claude-sonnet-5-v1:0", name: "Claude on Bedrock", api: "bedrock-converse-stream", provider: "amazon-bedrock", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" } as Model<"bedrock-converse-stream">;
const openaiTerra = { ...base, reasoning: true, id: "gpt-6.1-terra", name: "GPT-6.1 Terra", api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1", compat: { supportsExplicitPromptCacheMode: true } } as Model<"openai-responses">;
const openaiOlder = { ...openaiTerra, id: "gpt-5.5", name: "GPT-5.5", compat: {} } as Model<"openai-responses">;

type Wire = Record<string, any>;

/** The payload pi-ai builds for `messages`, after `edit`, captured before any network. */
async function payloadOf(model: Model<any>, systemPrompt: string, messages: unknown[], edit: (payload: unknown) => void, apiKey = "offline-key"): Promise<Wire> {
	let payload: Wire | undefined;
	const fetch = vi.fn(async () => { throw new Error("No network in this test"); });
	const bedrock = model.api === "bedrock-converse-stream";
	const run = bedrock ? bedrockStream : model.api === "openai-responses" ? responsesStream : completionsStream;
	const result = await run(model as never, normalizeContext({ systemPrompt, messages: messages as never[] }), {
		// pi 1.9.0's Bedrock adapter refuses a custom fetch (the AWS SDK has no fetch hook); the capture below ends the call before any dispatch either way.
		apiKey, sessionId: "offline-session:auto-mode", cacheRetention: "long", ...(bedrock ? {} : { fetch }), maxRetries: 0,
		env: { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "offline", AWS_SECRET_ACCESS_KEY: "offline" },
		onPayload: (value: unknown) => {
			edit(value);
			payload = value as Wire;
			throw new Error("Captured before dispatch");
		},
	} as never).result();
	expect(result.errorMessage).toContain("Captured before dispatch");
	expect(fetch).not.toHaveBeenCalled();
	return payload!;
}

const parts = ["<transcript>", '\n{"user":"Check the public sites."}', '\n{"Bash":"curl -sI https://example.com"}', '\n{"Bash":"curl https://example.com"}\n</transcript>', "\n\nStage instruction."];
const historyEnd = 2;
const classifierCall = (model: Model<any>, previousEnd?: number, apiKey?: string) =>
	payloadOf(model, "Classifier ruleset", [{ role: "user", content: parts.join(""), timestamp: 1 }], (payload) => cacheClassifierHistory(payload, parts, historyEnd, previousEnd), apiKey);
const markers = (value: unknown): number =>
	Array.isArray(value) ? value.reduce((sum: number, entry) => sum + markers(entry), 0)
	: value && typeof value === "object" ? ("cache_control" in value || "cachePoint" in value ? 1 : 0) + Object.entries(value).reduce((sum, [key, entry]) => sum + (key === "cache_control" || key === "cachePoint" ? 0 : markers(entry)), 0)
	: 0;

describe("classifier on an OpenRouter model One Code marks", () => {
	const qwen = { ...openrouterClaude, id: "qwen/qwen3.7-flash", name: "Qwen via OpenRouter" } as Model<"openai-completions">;

	it("drops every breakpoint, leaving the payload pi-ai sends unmarked", async () => {
		expect(classifierDropsBreakpoints(qwen)).toBe(true);
		expect(classifierCarriesBreakpoints(qwen)).toBe(false);
		const call = [{ role: "user", content: parts.join(""), timestamp: 1 }];
		// The registration gives the model Anthropic's format, so pi-ai marks the system prompt and the user message.
		const marked = await payloadOf(withOpenRouterCacheMarks(qwen), "Classifier ruleset", call, () => {});
		expect(markers(marked)).toBe(2);
		const dropped = await payloadOf(withOpenRouterCacheMarks(qwen), "Classifier ruleset", call, (payload) => expect(dropClassifierBreakpoints(payload)).toBe(2));
		const plain = await payloadOf(qwen, "Classifier ruleset", call, () => {});
		expect(markers(dropped)).toBe(0);
		expect(dropped).toEqual(plain);
		expect(dropped.messages.map((m: Wire) => typeof m.content)).toEqual(["string", "string"]);
	});

	it("keeps the history breakpoints on Claude through OpenRouter and on unmarked vendors", () => {
		expect(classifierDropsBreakpoints(openrouterClaude)).toBe(false);
		expect(classifierCarriesBreakpoints(openrouterClaude)).toBe(true);
		const grok = { ...openrouterClaude, id: "x-ai/grok-5" } as Model<"openai-completions">;
		expect(classifierDropsBreakpoints(grok)).toBe(false);
		expect(classifierDropsBreakpoints({ ...qwen, compat: { cacheControlFormat: "anthropic" } } as Model<"openai-completions">)).toBe(false);
	});
});

describe("classifier history breakpoints", () => {
	it("marks the reusable history, not the action, on OpenRouter's Anthropic format", async () => {
		const payload = await classifierCall(openrouterClaude, 1);
		const user = payload.messages.find((message: Wire) => message.role === "user");
		expect(user.content.map((block: Wire) => block.text).join("")).toBe(parts.join(""));
		const marked = user.content.flatMap((block: Wire, i: number) => (block.cache_control ? [i] : []));
		expect(marked).toEqual([1, historyEnd]);
		expect(user.content[historyEnd].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(markers(payload)).toBeLessThanOrEqual(4);
	});

	it("puts cache points after the history on Bedrock Claude", async () => {
		const payload = await classifierCall(bedrockClaude, 1);
		const content = payload.messages[0].content as Wire[];
		expect(content.filter((block) => "text" in block).map((block) => block.text).join("")).toBe(parts.join(""));
		const points = content.flatMap((block, i) => ("cachePoint" in block ? [i] : []));
		// Each point follows the text block it closes: entries 1 and 2.
		expect(points.map((i) => content[i - 1].text)).toEqual([parts[1], parts[historyEnd]]);
		expect(content.at(-1)).toEqual({ text: parts.at(-1) });
		expect(markers(payload)).toBeLessThanOrEqual(4);
	});

	it("marks the history with explicit breakpoints on OpenAI Responses", async () => {
		const payload = await classifierCall(openaiTerra, 1, "sk-offline");
		expect(payload.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(payload.input[0]).toEqual({ role: "developer", content: "Classifier ruleset" });
		const content = payload.input.find((item: Wire) => item.role === "user").content as Wire[];
		expect(content.map((part) => part.text).join("")).toBe(parts.join(""));
		expect(content.every((part) => part.type === "input_text" && part.text !== "")).toBe(true);
		expect(content.flatMap((part, i) => (part.prompt_cache_breakpoint ? [i] : []))).toEqual([0, 1, historyEnd]);
		expect(content[historyEnd].prompt_cache_breakpoint).toEqual({ mode: "explicit" });
	});

	// An older model gets no prompt_cache_options, and a ChatGPT sign-in (a key
	// without the `sk-` prefix) has them left off because it rejects them.
	it.each([["a model without explicit breakpoints", openaiOlder, "sk-offline"], ["a ChatGPT sign-in", openaiTerra, "offline-token"]] as const)("leaves OpenAI Responses as pi-ai built it on %s", async (_label, model, apiKey) => {
		const payload = await classifierCall(model, 1, apiKey);
		expect(payload.prompt_cache_options).toBeUndefined();
		const user = payload.input.find((item: Wire) => item.role === "user");
		expect(user.content).toEqual([{ type: "input_text", text: parts.join("") }]);
	});

	it("leaves a Chat Completions payload without markers as pi-ai built it", async () => {
		const payload = await classifierCall(openrouterOther, 1);
		const user = payload.messages.find((message: Wire) => message.role === "user");
		expect(user.content).toBe(parts.join(""));
	});
});

const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
const assistant = (content: unknown[], timestamp: number, stopReason = "stop") => ({
	role: "assistant" as const, content, api: "openai-completions", provider: "openrouter", model: openrouterClaude.id, usage: {}, stopReason, timestamp,
});

describe("a side call replaying OpenRouter Chat Completions", () => {
	const original = user("Initial question", 1);
	const reply = assistant([{ type: "text", text: "Reusable reply" }], 2);
	const side = user("Side question", 3);
	const render = (model: Model<"openai-completions">, messages: unknown[]) => payloadOf(model, "", messages, () => {});

	it.each([openrouterClaude, withOpenRouterCacheMarks(openrouterOther)])("moves the captured marker onto the reply for $id", async (model) => {
		const initial = await render(model, [original]);
		const captured = captureRequest(model, initial)!;
		const tail = await render(model, [reply, side]);
		const replay = extendPayload(captured, tail).messages as Wire[];
		const main = spliceRequest(recordedRequest(initial, { api: model.api, provider: model.provider, model: model.id, auth: "key" }),
			await render(model, [reply, user("Next main question", 4)]), model.api).messages as Wire[];

		expect(replay.slice(0, 1)).toEqual(main.slice(0, 1));
		expect(replay[1]).toEqual({ ...main[1], content: [{ type: "text", text: main[1].content, cache_control: initial.messages[0].content[0].cache_control }] });
		expect(markers(replay[2])).toBe(0);
		expect(markers(initial)).toBe(1);
	});

	it("keeps a marked conversation without a reply and leaves an unmarked model's reply as a string", async () => {
		const initial = await render(openrouterClaude, [original]);
		const noReply = extendPayload(captureRequest(openrouterClaude, initial)!, await render(openrouterClaude, [side])).messages as Wire[];
		expect(noReply[0]).toEqual(initial.messages[0]);
		expect(markers(noReply[1])).toBe(0);
		const plain = await render(openrouterOther, [original]);
		const tail = await render(openrouterOther, [reply, side]);
		expect(extendPayload(captureRequest(openrouterOther, plain)!, tail).messages).toEqual([...plain.messages, ...tail.messages]);
	});

	it("moves the conversation marker past an image-only user message, leaving the system marker in place", async () => {
		const qwen = withOpenRouterCacheMarks(getBuiltinModel("openrouter", "qwen/qwen3-vl-8b-instruct")!);
		const image = { role: "user", content: [{ type: "image", mimeType: "image/png", data: TINY_PNG }], timestamp: 3 };
		const history = [original, assistant([{ type: "text", text: "Show me the image." }], 2), image];
		const initial = await payloadOf(qwen, "Instructions", history, () => {});
		const before = structuredClone(initial);
		const tail = await payloadOf(qwen, "", [reply, side], () => {});
		const replay = extendPayload(captureRequest(qwen, initial)!, tail).messages as Wire[];
		const [system, firstUser, previousReply, imageMessage] = before.messages;
		const { cache_control: marker, ...originalText } = previousReply.content[0];
		expect(marker).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(markers(system)).toBe(1);
		expect(replay.slice(0, 4)).toEqual([system, firstUser, { ...previousReply, content: [originalText] }, imageMessage]);
		expect(replay[4].content).toEqual([{ type: "text", text: "Reusable reply", cache_control: marker }]);
		expect(markers(replay[5])).toBe(0);
		expect(initial).toEqual(before);

		const firstImage = await payloadOf(qwen, "Instructions", [image], () => {});
		const onlySystemMark = extendPayload(captureRequest(qwen, firstImage)!, tail).messages as Wire[];
		expect(onlySystemMark.slice(0, 2)).toEqual(firstImage.messages);
		expect(markers(onlySystemMark.slice(2))).toBe(0);
	});
});

describe("standalone side-call breakpoints on OpenRouter's Anthropic format", () => {
	it("moves the question's marker onto the conversation before it", async () => {
		const payload = await payloadOf(openrouterClaude, "", [
			user("Initial user", 1),
			assistant([{ type: "text", text: "Assistant answer" }], 2),
			user("Side question", 3),
		], cacheSideCallConversation);
		const [first, reply, question] = payload.messages.filter((message: Wire) => message.role !== "system");
		expect(first.content).toBe("Initial user");
		expect(reply.content).toEqual([{ type: "text", text: "Assistant answer", cache_control: { type: "ephemeral", ttl: "1h" } }]);
		expect(question.content).toEqual([{ type: "text", text: "Side question" }]);
	});

	it("skips a tool-call-only reply for the tool result before the question", async () => {
		const payload = await payloadOf(openrouterClaude, "", [
			user("Initial user", 1),
			assistant([{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }], 2, "toolUse"),
			{ role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "File bytes" }], isError: false, timestamp: 3 },
			user("Side question", 4),
		], cacheSideCallConversation);
		const tool = payload.messages.find((message: Wire) => message.role === "tool");
		expect(tool.content).toEqual([{ type: "text", text: "File bytes", cache_control: { type: "ephemeral", ttl: "1h" } }]);
		expect(markers(payload.messages.at(-1))).toBe(0);
		expect(markers(payload)).toBeLessThanOrEqual(4);
	});
});

// Shape only: checked against pi-ai's own Bedrock adapter offline; not sent to Bedrock.
describe("standalone side-call breakpoints on Bedrock Claude", () => {
	const bedrockAssistant = (content: unknown[], timestamp: number, stopReason = "stop") => ({
		role: "assistant" as const, content, api: "bedrock-converse-stream", provider: "amazon-bedrock", model: bedrockClaude.id, usage: {}, stopReason, timestamp,
	});
	const point = { cachePoint: { type: "default", ttl: "1h" } };

	it("moves the question's cache point after the reply before it, keeping the system point", async () => {
		const payload = await payloadOf(bedrockClaude, "Side-call system", [
			user("Initial user", 1),
			bedrockAssistant([{ type: "text", text: "Assistant answer" }], 2),
			user("Side question", 3),
		], cacheSideCallConversation);
		expect(payload.system).toEqual([{ text: "Side-call system" }, point]);
		expect(payload.messages).toEqual([
			{ role: "user", content: [{ text: "Initial user" }] },
			{ role: "assistant", content: [{ text: "Assistant answer" }, point] },
			{ role: "user", content: [{ text: "Side question" }] },
		]);
	});

	it("puts the point after a tool result, not after a tool call", async () => {
		const payload = await payloadOf(bedrockClaude, "", [
			user("Initial user", 1),
			bedrockAssistant([{ type: "text", text: "Reading it." }, { type: "toolCall", id: "tool-1", name: "read", arguments: {} }], 2, "toolUse"),
			{ role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "File bytes" }], isError: false, timestamp: 3 },
			bedrockAssistant([{ type: "toolCall", id: "tool-2", name: "read", arguments: {} }], 4, "toolUse"),
			{ role: "toolResult", toolCallId: "tool-2", toolName: "read", content: [{ type: "text", text: "More bytes" }], isError: false, timestamp: 5 },
			user("Side question", 6),
		], cacheSideCallConversation);
		const messages = payload.messages as Wire[];
		const question = messages.at(-1)!;
		expect(question.content).toEqual([{ text: "Side question" }]);
		// The last tool result before the question closes the cached conversation.
		const results = messages.filter((message) => message.content.some((block: Wire) => "toolResult" in block));
		expect(results.at(-1)!.content.at(-1)).toEqual(point);
		expect(results.at(-1)!.content.at(-2).toolResult.toolUseId).toBe("tool-2");
		expect(markers(payload)).toBe(1);
	});

	it("leaves a payload with no cache point (a model Bedrock does not cache) as pi-ai built it", () => {
		const payload = { messages: [{ role: "assistant", content: [{ text: "Answer" }] }, { role: "user", content: [{ text: "Side question" }] }] };
		const before = structuredClone(payload);
		cacheSideCallConversation(payload);
		expect(payload).toEqual(before);
	});

	it("keeps at most four cache points, dropping the earliest", () => {
		const payload = {
			system: [{ text: "System" }, { cachePoint: { type: "default" } }],
			toolConfig: { tools: [{ toolSpec: { name: "a" } }, { cachePoint: { type: "default" } }] },
			messages: [
				{ role: "user", content: [{ text: "One" }, { cachePoint: { type: "default" } }] },
				{ role: "assistant", content: [{ text: "Two" }, { cachePoint: { type: "default" } }] },
				{ role: "user", content: [{ text: "Three" }] },
				{ role: "assistant", content: [{ text: "Four" }] },
				{ role: "user", content: [{ text: "Side question" }, { cachePoint: { type: "default" } }] },
			],
		};
		cacheSideCallConversation(payload);
		expect(markers(payload)).toBe(4);
		// The tool list's point, earliest in wire order, went; the question's moved onto "Four".
		expect(payload.toolConfig.tools).toEqual([{ toolSpec: { name: "a" } }]);
		expect(payload.system).toEqual([{ text: "System" }, { cachePoint: { type: "default" } }]);
		expect(payload.messages.at(-2)).toEqual({ role: "assistant", content: [{ text: "Four" }, { cachePoint: { type: "default" } }] });
		expect(payload.messages.at(-1)).toEqual({ role: "user", content: [{ text: "Side question" }] });
	});
});
