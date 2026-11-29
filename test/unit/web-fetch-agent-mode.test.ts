/**
 * web_fetch in the web-fetch agent's own session (tools/web-fetch/index.ts):
 * loaded up front, and answering with the page in its frame, a long page's
 * rest summarized by the reader's side call. In any other session the tool
 * keeps its deferral and its reader.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { completeSimple as CompleteSimple } from "@earendil-works/pi-ai/compat";
import { registryStream } from "./helpers/side-call-registry.ts";
import webFetchExtension from "../../extensions/tools/web-fetch/index.ts";
import { saveBinary } from "../../extensions/tools/web-fetch/saved-binary.ts";
import { markChildBus } from "../../extensions/lib/agents/child-extensions.ts";
import { DEFER_CHANNEL } from "../../extensions/lib/request/deferred.ts";
import { WEB_FETCH_AGENT } from "../../extensions/lib/agents/web-fetch-agent.ts";
import { FRAME_BUDGET, SUMMARY_CHARS } from "../../extensions/tools/web-fetch/frame.ts";
import { requireText } from "../../extensions/lib/profile/profile.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { builtInAgentName } from "../../extensions/agents/subagents/runner.ts";
import { webFetchAgentDefinition } from "../../extensions/agents/subagents/web-fetch-agent.ts";

const completeSimple = vi.fn<typeof CompleteSimple>();
vi.mock("../../extensions/lib/side-calls/side-call-usage.ts", () => ({ logSideCallUsage: vi.fn(), SIDE_CALL_KINDS: ["reader", "btw", "recap"] }));

type Result = { content: Array<{ type: string; text: string }>; isError?: boolean; details: Record<string, unknown> };
let work: string;
const reply = (text: string) => ({ content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }) as AssistantMessage;

/** The extension in a session running `agent` (none and not `child`: the main session), and the tools it deferred. */
function harness(agent: string | undefined, child = agent !== undefined) {
	const model = { provider: "test-provider", id: "reader-model", api: "openai-completions", input: ["text"], cost: { input: 1, output: 2 } };
	const ctx = createFakeCtx({
		model,
		sessionManager: { getSessionId: () => "fetch-agent", getSessionDir: () => work },
		modelRegistry: { getAvailable: () => [model], streamSimple: registryStream(completeSimple) },
	});
	const fake = createFakePi();
	if (child) markChildBus(fake.events as never, agent);
	const deferred: string[] = [];
	fake.events.on(DEFER_CHANNEL, (data) => deferred.push((data as { name: string }).name));
	webFetchExtension(fake.pi as never);
	const call = (params: Record<string, unknown>) => fake.tools.get("web_fetch")!.execute("fetch-agent", params, undefined, undefined, ctx) as Promise<Result>;
	return { call, deferred, tool: fake.tools.get("web_fetch") as unknown as { description: string; parameters: { required?: string[]; properties: Record<string, { description?: string }> } } };
}

const page = (body: string, init: ResponseInit = {}) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" }, ...init });

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "fetch-agent-"));
	completeSimple.mockReset().mockResolvedValue(reply("A summary of the rest."));
});
afterEach(() => {
	vi.unstubAllGlobals();
	rmSync(work, { recursive: true, force: true });
});

describe("web_fetch in the web-fetch agent", () => {
	it("is loaded up front there, and deferred in every other session", () => {
		expect(harness(WEB_FETCH_AGENT).deferred).toEqual([]);
		expect(harness("explore").deferred).toEqual(["web_fetch"]);
		expect(harness(undefined).deferred).toEqual(["web_fetch"]);
	});

	it("declares the agent's own definition there: one description, `prompt` required, no `max_chars`", () => {
		const words = requireText("webFetch");
		const agentTool = harness(WEB_FETCH_AGENT).tool;
		expect(agentTool.description).toBe(words.agent?.description);
		expect(agentTool.parameters.required).toEqual(["url", "prompt"]);
		expect(Object.keys(agentTool.parameters.properties)).toEqual(["url", "prompt", "offset"]);
		expect(agentTool.parameters.properties.offset.description).toBe(words.agent?.params.offset);
		// Strict as Claude Code's: an unknown argument (a `max_chars` sent from habit) fails, a URL must be one.
		expect(agentTool.parameters).toMatchObject({ additionalProperties: false, properties: { url: { format: "uri" } } });
		// Every other session keeps the main definition, `max_chars` and an optional `prompt` with it.
		for (const other of [harness("explore").tool, harness(undefined).tool]) {
			expect(other.description).toBe(words.description("short"));
			expect(other.parameters.required).toEqual(["url"]);
			expect(Object.keys(other.parameters.properties)).toContain("max_chars");
		}
	});

	it("returns the page itself in its frame, with no model call", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => page("Release 3.2 is out.")));
		const result = await harness(WEB_FETCH_AGENT).call({ url: "https://example.test/notes", prompt: "Which release?" });
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe(
			"Fetched https://example.test/notes from a non-preapproved source (HTTP 200 OK, text/plain, 19 characters).\n<fetched-web-content>\nRelease 3.2 is out.\n</fetched-web-content>",
		);
		expect(completeSimple).not.toHaveBeenCalled();
	});

	it("is the built-in agent's alone: a user's own web-fetch agent keeps the reader", async () => {
		const builtIn = webFetchAgentDefinition({ webFetchAgent: { description: "Reads web pages.", systemPrompt: "You read web pages." } });
		expect(builtInAgentName(builtIn)).toBe(WEB_FETCH_AGENT);
		const own = builtInAgentName({ name: WEB_FETCH_AGENT, source: join(work, ".claude", "agents", "web-fetch.md") });
		expect(own).toBeUndefined();
		expect(harness(own, true).deferred).toEqual(["web_fetch"]);
		vi.stubGlobal("fetch", vi.fn(async () => page("Release 3.2 is out.")));
		const result = await harness(own, true).call({ url: "https://example.test/notes", prompt: "Which release?" });
		expect(result.content[0].text).toContain("A summary of the rest.");
		expect(result.content[0].text).not.toContain("<fetched-web-content>");
	});

	it("answers with the reader's answer in any other agent's session", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => page("Release 3.2 is out.")));
		const result = await harness("explore").call({ url: "https://example.test/notes", prompt: "Which release?" });
		expect(result.content[0].text).toContain("A summary of the rest.");
		expect(result.content[0].text).not.toContain("<fetched-web-content>");
	});

	it("summarizes a long page's rest through the reader's side call, with the summary prompt", async () => {
		const url = "https://example.test/long";
		const body = "w".repeat(70_000);
		vi.stubGlobal("fetch", vi.fn(async () => page(body)));
		const result = await harness(WEB_FETCH_AGENT).call({ url, prompt: "What is it?" });
		const head = FRAME_BUDGET - url.length - "text/plain".length - SUMMARY_CHARS;
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const [, context, options] = completeSimple.mock.calls[0] as unknown as [unknown, Context, { sessionId?: string }];
		const words = requireText("webFetch").overflow;
		expect(context.systemPrompt).toBe(words.system);
		expect(context.messages[0].content).toBe(words.user({ page: body.slice(head), truncated: false, prompt: "What is it?", preapproved: false }));
		expect(options.sessionId).toBe("fetch-agent:reader");
		expect(result.content[0].text).toContain(`70000 characters, truncated to the first ${head}, then a model-extracted summary of the rest).`);
		expect(result.content[0].text.endsWith("]\nA summary of the rest.\n</fetched-web-content>")).toBe(true);
	});

	it("answers an HTTP error status as a page fact, not a failed call", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("Not here", { status: 404, statusText: "Not Found" })));
		const result = await harness(WEB_FETCH_AGENT).call({ url: "https://example.test/missing", prompt: "Anything?" });
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text.startsWith("The server returned HTTP 404 Not Found.\n\nThe response body was not retrieved.")).toBe(true);
	});

	it("reports a redirect to another host in the agent's words", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/page" } })));
		const result = await harness(WEB_FETCH_AGENT).call({ url: "https://example.test/away", prompt: "Anything?" });
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe(
			"REDIRECT DETECTED: The URL redirects to a location that was not fetched automatically.\n\n    Original URL: https://example.test/away\n    Redirect URL (from the server's Location header — server-supplied, not verified): https://elsewhere.test/page\n    Status: 302 Found",
		);
	});

	it("saves a binary body for the caller and frames its bytes decoded, as Claude Code does", async () => {
		const pdf = Buffer.from("%PDF-1.4\nbody\n%%EOF\n", "latin1");
		vi.stubGlobal("fetch", vi.fn(async () => new Response(pdf, { headers: { "content-type": "application/pdf" } })));
		const result = await harness(WEB_FETCH_AGENT).call({ url: "https://example.test/doc.pdf", prompt: "What is it?" });
		expect(result.isError).toBeUndefined();
		const saved = result.details.savedFile as string;
		expect(saved).toMatch(new RegExp(`^${join(work, "fetch-agent", "tool-results", "webfetch-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d+-[a-z0-9]+\\.pdf$`));
		expect(readFileSync(saved).equals(pdf)).toBe(true);
		expect(result.content[0].text).toBe(
			`Fetched https://example.test/doc.pdf from a non-preapproved source (HTTP 200 OK, application/pdf, ${pdf.length} characters).\n<fetched-web-content>\n${pdf.toString("utf-8")}\n</fetched-web-content>\n\n[Binary content (application/pdf, ${pdf.length} bytes) was saved to a local file for the caller.]`,
		);
		expect(completeSimple).not.toHaveBeenCalled();
	});

	it("names the saved file in a direct call, and keeps it for a cached repeat", async () => {
		const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]);
		const fetched = vi.fn(async () => new Response(zip, { headers: { "content-type": "application/octet-stream" } }));
		vi.stubGlobal("fetch", fetched);
		const { call } = harness(undefined, false);
		const first = await call({ url: "https://example.test/archive" });
		const saved = first.details.savedFile as string;
		expect(saved.endsWith(".zip")).toBe(true);
		expect(first.content[0].text.endsWith(`\n\n[Binary content (application/octet-stream, ${zip.length} bytes) also saved to ${saved}]`)).toBe(true);
		const again = await call({ url: "https://example.test/archive" });
		expect(fetched).toHaveBeenCalledTimes(1);
		expect(again.details.savedFile).toBe(saved);
	});

	it("shows a long binary body's window in a direct call but offers no offset to page through it", async () => {
		const body = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3_000, 0x41)]);
		vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "content-type": "application/pdf" } })));
		const result = await harness(undefined, false).call({ url: "https://example.test/long.pdf", max_chars: 1000 });
		expect(result.content[0].text).toContain(`Showing characters 0–1000 of ${body.length}.\n`);
		expect(result.content[0].text).not.toContain("Continue with offset");
		expect(result.details.nextOffset).toBeUndefined();
	});

	it("saves a body under its folder, or says why it could not", async () => {
		const saved = await saveBinary(Buffer.from("%PDF-1.4"), "application/pdf", join(work, "out"));
		expect("path" in saved && readFileSync(saved.path, "latin1")).toBe("%PDF-1.4");
		writeFileSync(join(work, "blocked"), "");
		expect(await saveBinary(Buffer.from("x"), "application/pdf", join(work, "blocked", "out"))).toEqual({ error: expect.stringContaining("blocked") });
	});

	it("names a failed save in the result and fetches again on the next call", async () => {
		writeFileSync(join(work, "fetch-agent"), ""); // a file where the results folder should be
		const pdf = Buffer.from("%PDF-1.4\n");
		const fetched = vi.fn(async () => new Response(pdf, { headers: { "content-type": "application/pdf" } }));
		vi.stubGlobal("fetch", fetched);
		const { call } = harness(undefined, false);
		const result = await call({ url: "https://example.test/doc.pdf" });
		expect(result.details.savedFile).toBeUndefined();
		expect(result.content[0].text).toMatch(/\n\n\[Binary content \(application\/pdf, 9 bytes\) could not be saved to a local file: .+\]$/);
		await call({ url: "https://example.test/doc.pdf" });
		expect(fetched).toHaveBeenCalledTimes(2);
	});

	it("refuses localhost as the main session's tool does", async () => {
		const result = await harness(WEB_FETCH_AGENT).call({ url: "http://localhost:3000/", prompt: "Anything?" });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe("web_fetch cannot fetch localhost or other hostnames without a dot. To reach a local server, use bash with curl instead.");
	});
});
