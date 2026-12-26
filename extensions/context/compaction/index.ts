/**
 * compaction extension — replaces pi's summarizer with Claude Code's.
 *
 * Hooks `session_before_compact` (manual /compact, threshold, and overflow
 * alike), moves pi's cut point to the last assistant reply (`cut.ts`), and
 * sends Claude Code's compaction instruction; only the <summary> block of the
 * reply survives as context, followed by that reply.
 *
 * The call is built to hit the provider prompt cache, which is why Claude
 * Code compacts on the *session model* rather than something cheaper: it
 * keeps the session's system prompt, tools, and message prefix intact and
 * merely appends the instruction, so the summarization call is mostly cache
 * reads. Same here — session model, session system prompt, the active tool
 * definitions, and, crucially, the session's *last actual request messages*
 * (captured from the `context` event, see below), with the instruction riding
 * as a final user message of <system-reminder> blocks.
 *
 * A cache hit needs the whole request to match the session's, so the call also
 * replays two request options the naive shape got wrong:
 *   - `reasoning`: mirrors the session's thinking level. On the Responses API the
 *     reasoning config is part of the prompt-cache identity — a byte-identical
 *     prefix still misses without it (measured). Safe where the classifier's
 *     cross-model reasoning trade is not: it is the session's own model, already
 *     proven to accept the level, and pi clamps an unsupported level down.
 *   - On Anthropic, the context-management beta + `clear_thinking` body edit that
 *     the session's requests carry (added by the context-management extension via
 *     hooks a side call bypasses). Without them the session caches its message
 *     prefix thinking-cleared while this call sends full thinking blocks, and the
 *     mismatch invalidates the message-block cache (system+tools still read).
 *
 * Not every compaction can replay — `fit.ts` explains when and why the
 * standalone shape (the doomed span alone, trimmed to the window) is used.
 *
 * Any failure returns nothing, so pi's own compaction serves — a different
 * summary style, never a broken compaction. Each fallback is written to the
 * side-call log, and a credential, provider or code failure is shown to the
 * user once per session (fallback.ts). Turning the `compaction` feature off opts out.
 */

import { sessionView } from "../../lib/agents/child-extensions.ts";
import { knobValue } from "../../lib/profile/knobs.ts";
import { feature } from "../../lib/profile/feature.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Context, Message, Model, Tool, Usage } from "@earendil-works/pi-ai";
import { completeThreadless } from "../../lib/request/anthropic-stream.ts";
import {
	convertToLlm,
	type ExtensionAPI,
	type SessionBeforeCompactEvent,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import {
	type AnthropicModelCompat,
	clearThinkingApplies,
	clearThinkingEnabled,
	sessionRequestHeaders,
	withClearThinking,
} from "../../lib/request/context-management.ts";
import { PRECOMPACT_INSTRUCTIONS_CHANNEL, type PreCompactInstructions } from "../../lib/request/precompact-instructions.ts";
import { looksLikeAnthropicRequest } from "../../lib/request/anthropic-payload.ts";
import { forcedReasoningLevel } from "../../lib/models/model-policy.ts";
import { captureRequest, extendPayload, LAST_REQUEST_CHANNEL, LastExchange, lastCovered, type RequestCapture, replayOutputCap } from "../../lib/side-calls/request-replay.ts";
import { answerText, withoutSystemMessages } from "../../lib/side-calls/side-call.ts";
import { CONVERSATION_CACHE_PLACEMENT } from "../../lib/side-calls/side-call-cache.ts";
import { followCoveredMessages } from "./covered-messages.ts";
import { LEDGER_SENT_CHANNEL, type LedgerSent } from "../../lib/request/ledger/plan.ts";
import { claudeCodeCut, type CutEntry, doomedMessages, keepsMessages } from "./cut.ts";
import { fitToBudget, replayFits, withoutUsage } from "./fit.ts";
import { withoutThinking } from "../../lib/request/kept-thinking.ts";
import { combinedUsage, COMPACTION_MAX_TOKENS, extractSummary } from "./prompt.ts";
import type { CompactionText, KeptTail, KeptTailLandmark } from "./text.ts";
import { compactionResultText } from "./text.ts";
import { type CompactionFallback, fallbackNotice, fallbackReason, replyFallback, thrownFallback } from "./fallback.ts";
import { logSideCallFailure } from "../../lib/side-calls/side-call-usage.ts";
import { withoutModelSectionText } from "../../lib/ui/prompt-options.ts";

/** Compaction reads a whole context window; give it more room than the classifier's 30s. */
const COMPACTION_TIMEOUT_MS = 120_000;

type Preparation = Pick<SessionBeforeCompactEvent["preparation"], "messagesToSummarize" | "turnPrefixMessages" | "isSplitTurn" | "previousSummary">;

function compactionExtension(pi: ExtensionAPI) {
	const words = sessionView(pi).text("compaction");
	const hookInstructions = new WeakMap<AbortSignal, string>();
	pi.events.on(PRECOMPACT_INSTRUCTIONS_CHANNEL, (data) => {
		const { signal, instructions } = data as PreCompactInstructions;
		hookInstructions.set(signal, instructions);
	});
	/**
	 * The exact message array the session last handed the provider, captured
	 * from the `context` event AFTER every extension has mutated it — most
	 * importantly system-reminder, which injects <system-reminder> blocks at
	 * request time (memory index, the every-turn subagent-models reminder, …).
	 *
	 * Byte-matching the prefix is necessary for the cache but not sufficient (the
	 * `reasoning` and, on Anthropic, `clear_thinking` options below must match too).
	 * pi's agent loop builds a request by applying `transformContext` (this very
	 * event) and then `convertToLlm` (agent-loop.ts); we call the *same*
	 * `convertToLlm` on the captured array, so the message prefix we send is
	 * byte-identical to the turn's, and appending only the instruction keeps that
	 * whole prefix reusable. Reconstructing from session entries instead (the
	 * standalone path) diverges at message one, because those injected reminders
	 * never become entries — so it cannot reproduce the cached prefix at all.
	 *
	 * We hold the messages themselves, not copies: `emitContext` hands each
	 * handler a fresh structuredClone the session never mutates again, and
	 * compaction is the last extension with a `context` handler, so these are
	 * exactly the messages the turn sent. Returning nothing keeps the handler a
	 * pure observer.
	 *
	 * The system prompt is captured at the same moment. `ctx.getSystemPrompt()`
	 * reflects the prompt a run forced through `before_agent_start` only while
	 * that run lasts; pi drops the run's options when it settles, so read from an
	 * idle `/compact` it is pi's default prompt and the replay misses the cache
	 * (findings §27).
	 */
	let captured: { messages: AgentMessage[]; systemPrompt: string; model: string | undefined } | undefined;
	followCoveredMessages(pi, (messages, ctx) => {
		captured = { messages, systemPrompt: withoutModelSectionText(ctx.getSystemPrompt()), model: modelKey(ctx.model) };
	});

	/**
	 * The same request as it went on the wire, and the reply that answered it
	 * (lib/side-calls/request-replay.ts): the body the ledger's payload hook publishes once
	 * it has spliced and validated it, so it is final; it is published for the
	 * btw and recap side calls too.
	 */
	const exchange = new LastExchange<AgentMessage & { role: string }>();
	const publish = (capture: ReturnType<typeof captureRequest>) => {
		exchange.setCapture(capture);
		pi.events.emit(LAST_REQUEST_CHANNEL, capture);
	};
	pi.events.on(LEDGER_SENT_CHANNEL, (data) => {
		const sent = data as LedgerSent;
		// The context this body was built from ends where a fork's own messages start.
		const covers = captured ? lastCovered(captured.messages as { role: string; timestamp?: number }[]) : undefined;
		publish(captureRequest(sent.model, sent.payload, covers, sent.sessionId));
	});
	pi.on("message_end", (event) => {
		exchange.noteMessage(event.message as AgentMessage & { role: string });
	});
	/** Whether this session's user has been told a compaction fell back (once per session). */
	let fallbackNoticed = false;
	pi.on("session_start", () => {
		captured = undefined;
		publish(undefined);
		fallbackNoticed = false;
	});

	// After a compaction the capture describes the pre-compaction request. A
	// second /compact before any turn would otherwise re-summarize history the
	// first one already folded away (and mis-scope the kept tail); the standalone
	// reconstruction from entries serves until the next request recaptures.
	pi.on("session_compact", () => {
		captured = undefined;
		publish(undefined);
	});
	// A /tree branch switch stays in the same process and fires no `context`
	// event (navigateTree rebuilds the messages itself), so the capture would
	// still describe the abandoned branch — and a /compact before the next turn
	// summarized work the kept branch never did (review H1). Same remedy.
	pi.on("session_tree", () => {
		captured = undefined;
		publish(undefined);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const instructions = hookInstructions.get(event.signal);
		hookInstructions.delete(event.signal);
		if (instructions) event = { ...event, customInstructions: [event.customInstructions, instructions].filter(Boolean).join("\n\n") };

		const model = ctx.model;
		if (!model) return undefined;
		// Snapshot before the first await so the capture and pi's preparation
		// describe the same request even if a context event lands meanwhile.
		// A replay exists to read the session model's cache, and the prompt is built
		// per model, so a capture made under another model (a `/model` switch with
		// no turn since) is not replayed: the standalone shape serves.
		const capture =
			captured && captured.model === modelKey(model) ? { ...captured, messages: withoutSystemMessages(captured.messages) } : undefined;
		const wire = exchange.forModel(model);
		// Claude Code's cut: keep only the last assistant reply, and summarize
		// exactly what lies before it (cut.ts).
		const branch = event.branchEntries as (SessionEntry & CutEntry)[];
		const { preparation, firstKeptEntryId } = claudeCodeCut(branch, event.preparation, sessionEntryToContextMessages);

		/** pi's compaction serves instead: log why, and tell the user once per session when they can act on it. */
		const fallBack = (fallback: CompactionFallback): undefined => {
			logSideCallFailure({ kind: "compaction", model, sessionId: ctx.sessionManager.getSessionId() }, fallbackReason(fallback));
			const notice = fallbackNotice(fallback, `${model.provider}/${model.id}`);
			if (notice && !fallbackNoticed) {
				fallbackNoticed = true;
				ctx.ui.notify(notice, "warning");
			}
			return undefined;
		};

		try {
			const maxTokens = Math.min(COMPACTION_MAX_TOKENS, model.maxTokens || COMPACTION_MAX_TOKENS);

			// Prefer the captured request prefix — it is cache-aligned and already
			// carries the leading compactionSummary message on a re-compaction — as
			// long as pi's max_tokens clamp leaves it room for the reply (fit.ts).
			// Otherwise (no capture yet, an overflow, a nearly full window) the
			// standalone shape summarizes the doomed span pi isolated. An overflow
			// never replays, so its replay request is not even built.
			const replayed = capture && event.reason !== "overflow" ? replayRequest(pi, capture, event, preparation, wire?.reply, model.api, words) : undefined;
			const replay = replayed?.request;
			const replaying = replay !== undefined && replayFits(event.reason, model, replay, maxTokens);
			// The parameters of the instruction the request ends with; a retry rebuilds it with `retry` set.
			const instructionParams = { reason: event.reason, customInstructions: event.customInstructions, keptTail: replaying ? replayed?.keptTail : undefined };
			const request = replaying ? replay : standaloneRequest(model, preparation, words.instruction(instructionParams), maxTokens, words);
			// When context-management (clear_thinking) is active for this session,
			// the agent loop's cached message prefix has old thinking blocks cleared
			// and every request carries the context-management beta. A side call
			// bypasses our before_provider_headers/before_provider_request handlers,
			// so the compaction request would omit both — and on Anthropic that
			// mismatch invalidates the *message* cache (system+tools still read, but
			// the whole history re-caches; measured cacheRead ~13k of ~56k). Replay
			// the same beta header and clear_thinking body edit so the replayed
			// prefix matches the session's cache and the history stays a cache read.
			// No-op off Anthropic (clearThinkingEnabled is false there), where
			// automatic prefix caching needs neither.
			// model.compat is a provider union; the clear_thinking helpers only read
			// the Anthropic-shaped fields, and are gated to Anthropic anyway.
			const cmModel = model as { api?: string; provider?: string; baseUrl?: string; compat?: AnthropicModelCompat };
			const clearThinking = clearThinkingEnabled(knobValue("CLEAR_THINKING"), cmModel);
			const headers = sessionRequestHeaders(cmModel);

			// A replay goes out as the session's own last request body with the
			// reply and the instruction appended, so it reads the cache that request
			// wrote: rebuilt from `request`, the tools array (tool-search reshapes it
			// on the wire) never matched on first-party Claude (measured on Sonnet 5:
			// 0 read, 65k written). `request` still sizes the call (fit.ts), and
			// pi-ai converts only the tail. No capture for this model, or too little
			// room left under the captured cap: `request` as is.
			const firstPlan = replaying && wire ? wirePlan(wire, request, maxTokens) : undefined;

			/**
			 * One summarizer call, with its own timeout. A retry differs from the
			 * first call only in its last message, the instruction, and keeps the
			 * first call's plan and output cap, so it reads the same cache.
			 */
			const summarize = (call: Context) => {
				const instruction = call.messages[call.messages.length - 1];
				const plan = firstPlan && { ...firstPlan, tail: [...firstPlan.tail.slice(0, -1), instruction] };
				// A replay sends the captured body (which already carries the
				// clear_thinking edit) with the tail pi-ai just built appended.
				// Otherwise the cache marker moves off the instruction onto the
				// conversation before it, so a retry (a different instruction) reads
				// what the first call wrote; and the clear_thinking body edit,
				// matching the session's requests (see the header note above), only
				// on Anthropic requests that carry thinking, exactly as the
				// context-management extension gates it.
				const onPayload = plan
					? (payload: unknown) => extendPayload(plan.capture, payload as Record<string, unknown>, plan.maxTokens)
					: (payload: unknown) => {
							if (CONVERSATION_CACHE_PLACEMENT.apis.has(model.api)) CONVERSATION_CACHE_PLACEMENT.place(payload);
							return clearThinking &&
								looksLikeAnthropicRequest(payload) &&
								clearThinkingApplies(payload as Record<string, unknown>, cmModel.compat?.forceAdaptiveThinking === true)
								? withClearThinking(payload as Record<string, unknown>)
								: payload;
						};
				const callContext: Context = plan ? { systemPrompt: "", messages: plan.tail, tools: [] } : call;
				return completeThreadless(ctx.modelRegistry, model, callContext, {
					headers,
					signal: AbortSignal.any([event.signal, AbortSignal.timeout(COMPACTION_TIMEOUT_MS)]),
					maxTokens: plan?.maxTokens ?? maxTokens,
					// The session id is the prompt-cache key / routing affinity on the
					// providers that use one (openai-codex prompt_cache_key, session
					// headers). Without it the replayed prefix cannot hit the session's
					// cache no matter how well the bytes match.
					sessionId: ctx.sessionManager.getSessionId(),
					// Reasoning config is part of the cache identity on the Responses
					// API: with a byte-identical prefix, prompt_cache_key, tools, and
					// system prompt, omitting `reasoning` on a reasoning-configured
					// session still misses the cache entirely (measured: cacheRead 0).
					// Mirror the session's own thinking level so the request matches
					// the prefix the session cached. Unlike the auto-mode classifier —
					// which may run a *different*, unvalidated model where reasoning
					// fails closed — this is the session's own model, already proven to
					// accept this level, and streamSimple clamps an unsupported level
					// down rather than erroring, so mirroring never fails closed here.
					// "off" carries no reasoning (matching what such a session sends) —
					// unless the model cannot disable thinking, where an off-request
					// would 400 (forcedReasoningLevel sends its lowest level instead).
					reasoning: ctx.thinkingLevel === "off" ? forcedReasoningLevel(model) : ctx.thinkingLevel,
					onPayload,
				});
			};
			// No <summary> block: a small model can answer the newest message
			// instead of summarizing. Ask once more, with the instruction saying
			// that message is conversation to summarize; a second miss leaves the
			// compaction to pi.
			const retryText = words.instruction({ ...instructionParams, retry: true });
			// A profile whose words ignore `retry` would send the same request again: no retry then.
			const calls = [request, ...(retryText === words.instruction(instructionParams) ? [] : [{ ...request, messages: [...request.messages.slice(0, -1), instructionMessage(retryText)] }])];
			let summary: string | undefined;
			let usage: Usage | undefined;
			for (const call of calls) {
				const result = await summarize(call);
				// Both calls are billed: the compaction reports their sum.
				usage = usage ? combinedUsage(usage, result.usage) : result.usage;
				// A failed or capped stream can carry partial text. Never replace the
				// conversation with that incomplete checkpoint; let pi retry its summary.
				if (result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length") {
					if (event.signal.aborted) return undefined;
					// A credential refusal carries its cause (completeThreadless).
					return fallBack(result.credentialError ? { kind: "credentials", detail: result.credentialError } : replyFallback(result, COMPACTION_TIMEOUT_MS));
				}
				// A replay declares the session's tools. Text beside an unfinished call
				// cannot replace the conversation, even when it contains summary tags.
				if (result.stopReason === "toolUse" || result.content.some((block) => block.type === "toolCall")) {
					if (call === calls.at(-1)) return fallBack({ kind: "toolUse" });
					continue;
				}
				summary = extractSummary(answerText(result.content));
				if (summary) break;
			}
			if (!summary || !usage) return fallBack({ kind: "noSummary" });

			// The summarizer saw the kept tail only when the replay sent it; the standalone request never does.
			const sawKept = replaying && (replayed?.keptTail?.count ?? 0) > 0 ? "seen" : "unseen";
			return {
				compaction: {
					summary: words.continuation({
						summary,
						// Undefined in --no-session runs; the pointer line is dropped.
						transcriptPath: ctx.sessionManager.getSessionFile(),
						recentKept: keepsMessages(branch, firstKeptEntryId, sessionEntryToContextMessages) ? sawKept : undefined,
					}),
					firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					usage,
				},
			};
		} catch (error) {
			// pi's default compaction runs instead: degraded style, never broken.
			if (event.signal.aborted) return undefined;
			return fallBack(thrownFallback(error));
		}
	});
}

/** A model's identity for matching a capture to the current model. */
function modelKey(model: { provider?: string; id?: string } | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

/**
 * A replay's wire form: the tail pi-ai converts (the reply, if any, and the
 * instruction: the last messages of `request`) and the output cap left under
 * the captured request's own, or undefined when too little room is left.
 */
function wirePlan(
	wire: { capture: RequestCapture; reply: unknown },
	request: Context,
	maxTokens: number,
): { capture: RequestCapture; tail: Message[]; maxTokens: number } | undefined {
	const tail = request.messages.slice(-(wire.reply ? 2 : 1));
	const cap = replayOutputCap(wire.capture, tail, maxTokens);
	return cap === undefined ? undefined : { capture: wire.capture, tail, maxTokens: cap };
}

/**
 * The cache-aligned shape: the session's system prompt, the active tool
 * definitions in their active order — kept purely so the cached prefix (tools
 * come first) still matches; a mismatch costs cache hits, never correctness —
 * the captured request verbatim, and the instruction as one more user message.
 *
 * The kept tail (the last assistant reply and anything after it, `cut.ts`)
 * stays verbatim after the summary; the captured request still carries it, so
 * the instruction names it (`keptTailOf`). Cutting the tail off the request instead was
 * rejected: Anthropic checks cache hits only ~20 blocks back from the
 * breakpoint, so a request ending well before the last cached block misses
 * the cache the whole replay exists to hit.
 */
function replayRequest(
	pi: ExtensionAPI,
	captured: { messages: AgentMessage[]; systemPrompt: string },
	event: SessionBeforeCompactEvent,
	preparation: Preparation,
	reply: AgentMessage | undefined,
	api: string | undefined,
	words: CompactionText,
): { request: Context; keptTail: KeptTail | undefined } {
	// The reply that answered the captured request is part of the conversation
	// pi is compacting, and the last message the replayed body gains.
	const conversation = reply ? [...captured.messages, reply] : captured.messages;
	const byName = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
	const tools = pi
		.getActiveTools()
		.map((name) => byName.get(name))
		.filter((tool) => tool !== undefined)
		.map(({ name, description, parameters }) => ({ name, description, parameters }) as Tool);
	const keptTail = keptTailOf(conversation, preparation, api);
	const instruction = words.instruction({ reason: event.reason, customInstructions: event.customInstructions, keptTail });
	return {
		request: { systemPrompt: captured.systemPrompt, messages: [...convertToLlm(conversation), instructionMessage(instruction)], tools },
		keptTail,
	};
}

/**
 * The standalone shape: the doomed span reconstructed from session entries,
 * its assistant usage zeroed, its signed thinking removed (it would fail the
 * check under this system prompt; `kept-thinking.ts`), and its largest tool
 * results cleared until pi's clamp leaves room for the summary (`fit.ts`), no
 * tools, a one-line system prompt. Gets no kept-tail note: it holds only the doomed span. If it fails,
 * pi's own compaction serves. Exported for the unit test.
 */
export function standaloneRequest(model: Model<Api>, preparation: Preparation, instruction: string, maxTokens: number, words: CompactionText): Context {
	const span = withoutThinking(withoutUsage(convertToLlm(reconstructFromEntries(preparation))), model.api);
	const messages = [...span, instructionMessage(instruction)];
	return fitToBudget(model, { systemPrompt: words.standaloneSystemPrompt, messages }, maxTokens, compactionResultText.clearedResult).request;
}

const instructionMessage = (instruction: string): Message => ({ role: "user", content: instruction, timestamp: Date.now() });

/**
 * APIs whose request puts a run of consecutive tool results into ONE user
 * message (pi-ai's converters: Anthropic and Bedrock require it, Gemini merges
 * function responses into one turn). The model counts messages on the wire, so
 * the kept-tail note counts such a run once.
 */
const MERGES_TOOL_RESULTS = new Set(["anthropic-messages", "bedrock-converse-stream", "google-generative-ai", "google-vertex"]);
const GOOGLE_APIS = new Set(["google-generative-ai", "google-vertex"]);

type TailMessage = { role: string; content?: unknown; toolName?: unknown };

/**
 * The verbatim-kept tail of the captured request: everything after the doomed
 * span. pi builds the context as `[compactionSummary?] + one message per entry`
 * (`sessionEntryToContextMessages`) and `prepareCompaction` derives
 * `messagesToSummarize`/`turnPrefixMessages` with the same mapping, so the
 * doomed span is a prefix of the captured array. Alignment is checked role by
 * role; on any mismatch (an extension that inserted a message) no note is made
 * rather than a wrong one.
 *
 * `count` is in the provider's messages (`api`): a parallel batch's results
 * are one message on Anthropic. `landmark` names the first kept message so the
 * model need not count: how its text opens, else the tool it calls, else the
 * tool whose result it is. Exported for the unit test.
 */
export function keptTailOf(
	captured: readonly TailMessage[],
	preparation: Preparation,
	api?: string,
): KeptTail | undefined {
	const doomed: { role: string }[] = [...(preparation.previousSummary ? [{ role: "compactionSummary" }] : []), ...doomedMessages(preparation)];
	if (doomed.length === 0 || doomed.length > captured.length) return undefined;
	for (let i = 0; i < doomed.length; i++) {
		if (captured[i].role !== doomed[i].role) return undefined;
	}
	const tail = captured.slice(doomed.length);
	if (tail.length === 0) return { count: 0 };
	// On Google a tool result's image can become a user message of its own,
	// depending on the model: the count cannot be known, so no note.
	const imageResult = tail.some((m) => m.role === "toolResult" && Array.isArray(m.content) && (m.content as { type?: string }[]).some((b) => b?.type === "image"));
	if (imageResult && api !== undefined && GOOGLE_APIS.has(api)) return undefined;
	const merges = api !== undefined && MERGES_TOOL_RESULTS.has(api);
	const count = tail.filter((m, i) => !(merges && m.role === "toolResult" && tail[i - 1]?.role === "toolResult")).length;
	return { count, landmark: landmarkOf(tail[0]) };
}

/** How the note points at the first kept message, or undefined when nothing identifies it. */
function landmarkOf(message: TailMessage): KeptTailLandmark | undefined {
	if (message.role === "toolResult" && typeof message.toolName === "string") return { kind: "toolResult", tool: message.toolName };
	const content = Array.isArray(message.content) ? (message.content as { type?: string; text?: string; name?: unknown; arguments?: unknown }[]) : [];
	const text = typeof message.content === "string" ? message.content : content.find((b) => b?.type === "text" && b.text?.trim())?.text;
	const opening = oneLine(text);
	if (opening) return { kind: "opens", text: opening };
	const call = content.find((b) => b?.type === "toolCall" && typeof b.name === "string");
	if (message.role === "assistant" && call) {
		const hint = oneLine(callHint(call.arguments));
		return { kind: "calls", tool: call.name as string, ...(hint ? { hint } : {}) };
	}
	return undefined;
}

/** The argument that says what a call is about: its path, command or pattern, else its first string argument. */
function callHint(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	for (const key of ["path", "file_path", "command", "pattern", "url", "query"]) {
		if (typeof record[key] === "string") return record[key] as string;
	}
	return Object.values(record).find((value): value is string => typeof value === "string");
}

/** The first ~80 characters of a text, single-line, for a landmark. */
function oneLine(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const line = text.replace(/\s+/g, " ").trim();
	if (!line) return undefined;
	return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/**
 * The doomed span as messages, from session entries — the standalone path's
 * input.
 *
 * A previous compaction's summary is excluded from messagesToSummarize
 * (prepareCompaction starts after that entry), yet the live context carries it
 * as its leading compactionSummary message. Reattach it in exactly that shape so
 * convertToLlm renders the same bytes the session's context holds. A split
 * turn's discarded prefix has no separate summary on this path, so it is
 * summarized with the rest.
 */
function reconstructFromEntries(preparation: Preparation): AgentMessage[] {
	const doomed = doomedMessages(preparation);
	return preparation.previousSummary
		? [
				{
					role: "compactionSummary",
					summary: preparation.previousSummary,
					tokensBefore: 0,
					timestamp: Date.now(),
				} as AgentMessage,
				...doomed,
			]
		: doomed;
}

export default feature("compaction", compactionExtension);
