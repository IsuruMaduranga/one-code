/**
 * What a fork takes from the conversation that spawned it: the system prompt
 * its next request carries, the parent's last provider request (so the fork
 * reads the parent's prompt cache) and the parent's tools. Each is saved
 * beside the fork's session, so a SendMessage can resume the fork later.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { requestSystemPrompt, withoutModelSectionText } from "../../lib/ui/prompt-options.ts";
import { captureMatches, LAST_REQUEST_CHANNEL, type RequestCapture } from "../../lib/side-calls/request-replay.ts";
import type { AgentRunRecord } from "./runs.ts";
import { type ParentTool, withSavedParentTools } from "./fork-cache.ts";
import type { RunRequest } from "./run-shapes.ts";

export function createForkInputs(pi: ExtensionAPI) {
	/**
	 * The prompt a fork inherits: the one this session's next request carries.
	 * pi's `getSystemPrompt()` is its own stock prompt between turns, before the
	 * first prompt and in a turn opened from idle, so it is only the fallback
	 * for a prompt pi builds itself (a named agent's), less the `model` section
	 * that prompt's requests go out without.
	 */
	const forkSystemPrompt = (ctx: ExtensionContext): string => requestSystemPrompt(pi.events, ctx) ?? withoutModelSectionText(ctx.getSystemPrompt());

	/**
	 * The parent's last provider request (the compaction extension publishes
	 * each one). A fork's requests are built from it so the fork reads the
	 * parent's prompt cache (fork-cache.ts; decisions/caching.md). None before
	 * the first request, or for another model: that fork has no cache to read.
	 */
	let lastRequest: RequestCapture | undefined;
	pi.events.on(LAST_REQUEST_CHANNEL, (data) => {
		lastRequest = data as RequestCapture | undefined;
	});
	const forkRequest = (ctx: ExtensionContext): RequestCapture | undefined =>
		lastRequest?.covers && captureMatches(lastRequest, ctx.model as { api?: string; provider?: string; id?: string } | undefined) ? lastRequest : undefined;

	/**
	 * The capture is persisted too, so a resumed fork still reads the cache its
	 * earlier turns wrote, and so are the parent's tools it declares, so a resume
	 * after the parent's tool set changed still stubs a tool the capture
	 * declares (fork-cache.ts). One file per distinct content (a fan-out of forks
	 * shares one), named by its hash, beside the fork session directories; each
	 * fork names its file in a pointer file of its own.
	 */
	const FORK_REQUEST_FILE = "parent-request";
	const FORK_TOOLS_FILE = "parent-tools";
	const forkRequestsDir = (sessionSearchDir: string) => join(dirname(sessionSearchDir), "parent-requests");
	/** Each capture is serialized and hashed once, however many forks share it. */
	const persistedCaptures = new WeakMap<RequestCapture, string>();
	/** Save `body` under its hash (unless `known` names it already) and point the fork's `pointer` file at it; the shared file's name, or undefined when nothing was written. */
	const persistShared = (record: AgentRunRecord, pointer: string, body: () => string, known?: string): string | undefined => {
		if (!record.sessionSearchDir) return undefined;
		try {
			const dir = forkRequestsDir(record.sessionSearchDir);
			let name = known;
			if (!name || !existsSync(join(dir, name))) {
				const text = body();
				name = `${createHash("sha256").update(text).digest("hex").slice(0, 24)}.json`;
				mkdirSync(dir, { recursive: true });
				if (!existsSync(join(dir, name))) {
					// Atomic: a partial file would be skipped as present by every later fork.
					const temp = join(dir, `${name}.${process.pid}.tmp`);
					writeFileSync(temp, text);
					renameSync(temp, join(dir, name));
				}
			}
			writeFileSync(join(record.sessionSearchDir, pointer), name);
			return name;
		} catch {
			// The run still works from memory; only a later resume lacks this input.
			return undefined;
		}
	};
	const readShared = (record: AgentRunRecord, pointer: string): unknown => {
		if (!record.sessionSearchDir) return undefined;
		try {
			const name = readFileSync(join(record.sessionSearchDir, pointer), "utf-8").trim();
			return JSON.parse(readFileSync(join(forkRequestsDir(record.sessionSearchDir), name), "utf-8"));
		} catch {
			return undefined;
		}
	};
	const persistForkRequest = (record: AgentRunRecord, capture: RequestCapture) => {
		const name = persistShared(record, FORK_REQUEST_FILE, () => JSON.stringify(capture), persistedCaptures.get(capture));
		if (name) persistedCaptures.set(capture, name);
	};
	const readForkRequest = (record: AgentRunRecord): RequestCapture | undefined => readShared(record, FORK_REQUEST_FILE) as RequestCapture | undefined;

	/** A fork's system prompt is persisted beside its session so a later resume can restore it (review S6). */
	const FORK_PROMPT_FILE = "system-prompt.md";
	const persistForkPrompt = (record: AgentRunRecord, prompt: string) => {
		if (!record.sessionSearchDir) return;
		try {
			writeFileSync(join(record.sessionSearchDir, FORK_PROMPT_FILE), prompt);
		} catch {
			// The run still works; only a later resume loses the prompt (and says so).
		}
	};
	/** This session's registered tools, for a fork to stub the ones only the main conversation has (fork-cache.ts). */
	const parentTools = (): readonly ParentTool[] => pi.getAllTools().map((tool) => ({ name: tool.name, parameters: tool.parameters }));
	/**
	 * A resumed fork's parent tools: this session's, plus each one the fork was
	 * spawned with that this session no longer registers (another tool flag or
	 * profile since), so the stub for a tool its saved request declares survives.
	 */
	const forkResumeTools = (record: AgentRunRecord): readonly ParentTool[] => withSavedParentTools(parentTools(), readShared(record, FORK_TOOLS_FILE));
	/**
	 * A fork's inputs from this conversation (its system prompt, the parent's
	 * last request for the cache, and the parent's tools that go with it),
	 * saved beside its session so a SendMessage can resume it later. Undefined
	 * for a named agent.
	 */
	const forkInputs = (request: RunRequest, record: AgentRunRecord, ctx: ExtensionContext) => {
		if (!request.fork) return { parentSystemPrompt: undefined, parentRequest: undefined, parentTools: undefined };
		const parentSystemPrompt = forkSystemPrompt(ctx);
		persistForkPrompt(record, parentSystemPrompt);
		const parentRequest = forkRequest(ctx);
		if (!parentRequest) return { parentSystemPrompt, parentRequest, parentTools: undefined };
		persistForkRequest(record, parentRequest);
		const tools = parentTools();
		persistShared(record, FORK_TOOLS_FILE, () => JSON.stringify(tools));
		return { parentSystemPrompt, parentRequest, parentTools: tools };
	};
	const readForkPrompt = (record: AgentRunRecord): string | undefined => {
		if (!record.sessionSearchDir) return undefined;
		try {
			return readFileSync(join(record.sessionSearchDir, FORK_PROMPT_FILE), "utf-8");
		} catch {
			return undefined;
		}
	};

	return { forkInputs, readForkPrompt, readForkRequest, forkResumeTools };
}
