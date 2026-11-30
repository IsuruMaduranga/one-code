import { Readable } from "node:stream";
import { BedrockRuntimeClient, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { foldBranch } from "../../extensions/lib/request/ledger/fold.ts";
import { makeRecord, RECORD } from "../../extensions/lib/request/ledger/records.ts";
import { encodeRequest, recordedBody, recordedRequest, spliceRequest, type WirePayload } from "../../extensions/lib/request/ledger/wire.ts";
import { captureRequest, extendPayload, replayTail } from "../../extensions/lib/side-calls/request-replay.ts";
import { tempHome } from "./helpers/temp-home.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-sonnet-5-v1:0", name: "Offline Bedrock", api: "bedrock-converse-stream", provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 4000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const identity = { api: model.api, provider: model.provider, model: model.id, auth: "key" };

/** Capture pi's command input before its client sends anything. */
async function render(messages: Message[], cacheRetention: "none" | "short" | "long" = "none"): Promise<WirePayload> {
	let body: WirePayload | undefined;
	const result = await stream(model, normalizeContext({ messages }), {
		apiKey: "offline", region: "us-east-1", cacheRetention,
		onPayload(value) {
			body = value as WirePayload;
			throw new Error("Captured before dispatch");
		},
	}).result();
	expect(result.errorMessage).toContain("Captured before dispatch");
	return body!;
}

/** Let the AWS client serialize the command, then read the body in an offline transport. */
async function serializeMessages(body: WirePayload): Promise<unknown[]> {
	let messages: unknown[] | undefined;
	const client = new BedrockRuntimeClient({
		region: "us-east-1", credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
		requestHandler: { async handle(request: { body: Uint8Array }) {
			messages = JSON.parse(new TextDecoder().decode(request.body)).messages;
			return { response: { statusCode: 200, headers: {}, body: Readable.from([]) } };
		} },
	});
	try {
		await client.send(new ConverseStreamCommand({ modelId: model.id, ...body }));
		return messages!;
	} finally {
		client.destroy();
	}
}

it("preserves redacted reasoning while removing the new Bedrock side question's cache point", async () => {
	const main = await render([{ role: "user", content: "Describe the image.", timestamp: 1 }], "short");
	const reply: AssistantMessage = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: 2,
		usage: { ...model.cost, totalTokens: 0, cost: { ...model.cost, total: 0 } },
		content: [{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "AP8HgA==" }, { type: "text", text: "One pixel." }],
	};
	const question = "What color?";
	const tail = await render(replayTail(reply, question, 3), "short");
	const original = await serializeMessages(tail);
	expect(original).toEqual([
		{ role: "assistant", content: [{ reasoningContent: { redactedContent: "AP8HgA==" } }, { text: "One pixel." }] },
		{ role: "user", content: [{ text: question }, { cachePoint: { type: "default" } }] },
	]);

	const replay = extendPayload(captureRequest(model, main)!, tail);
	const prefix = await serializeMessages(main);
	expect(await serializeMessages(replay)).toEqual([...prefix, original[0], { role: "user", content: [{ text: question }] }]);
});

it.each(["open session", "disk resume", "cache warm after reload"])("preserves Bedrock binary fields on the wire during %s", async (path) => {
	const { cwd } = tempHome("ledger-bedrock-");
	const session = SessionManager.create(cwd, cwd);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
	const image = { type: "image" as const, mimeType: "image/png", data: png };
	const reasoning = "AP8HgA==";
	const input = { image: { source: { bytes: { 0: 32 } } } };
	const reply: AssistantMessage = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 2,
		usage: { ...model.cost, totalTokens: 0, cost: { ...model.cost, total: 0 } },
		content: [{ type: "thinking", thinking: "", redacted: true, thinkingSignature: reasoning }, { type: "toolCall", id: "read1", name: "read", arguments: input }],
	};
	const history: Message[] = [
		{ role: "user", content: [image], timestamp: 1 }, reply,
		{ role: "toolResult", toolCallId: "read1", toolName: "read", content: [image], isError: false, timestamp: 3 },
	];
	const first = await render(history);
	const original = await serializeMessages(first);
	expect(original).toMatchObject([
		{ content: [{ image: { source: { bytes: png } } }] },
		{ content: [{ reasoningContent: { redactedContent: reasoning } }, { toolUse: { input } }] },
		{ content: [{ toolResult: { content: [{ image: { source: { bytes: png } } }] } }] },
	]);

	for (const message of history) session.appendMessage(message);
	const record = recordedRequest(first, identity);
	const delta = encodeRequest(undefined, record, new Set())!;
	session.appendCustomEntry(RECORD.request, makeRecord("request", "0.9.0", { ...delta, consumed: [] }));
	const answer: AssistantMessage = { ...reply, stopReason: "stop", content: [{ type: "text", text: "One pixel." }], timestamp: 4 };
	session.appendMessage(answer);
	const manager = path === "open session" ? session : SessionManager.open(session.getSessionFile()!, cwd);
	const base = foldBranch(manager.getBranch(), identity).lastRequest!;
	expect(base.list[0]).toEqual({ role: "user", content: [{ image: { format: "png", source: { bytes: { ...Buffer.from(png, "base64") } } } }] });
	const tail = await render([answer, { role: "user", content: "Look again.", timestamp: 5 }]);
	const warm = path === "cache warm after reload";
	const second = warm ? recordedBody(base, { ...tail, inferenceConfig: { maxTokens: 1 } }, model.api) : spliceRequest(base, tail, model.api);
	const replay = await serializeMessages(second);
	expect(replay.slice(0, original.length)).toEqual(original);
	expect(replay).toHaveLength(original.length + (warm ? 0 : 2));
});
