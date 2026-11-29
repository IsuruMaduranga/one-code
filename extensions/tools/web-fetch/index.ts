/**
 * web-fetch extension — Claude Code's WebFetch.
 *
 * Fetches a URL, extracts the readable content, and returns markdown. Deferred
 * behind `tool_search`. With a `prompt`, a small same-containment reader model
 * (chosen in summarize.ts, same one-shot `completeSimple` shape as the
 * auto-mode classifier) answers it against the *full* page, keeping long pages
 * out of the main conversation. A reader failure falls back to the raw
 * windowed markdown with a note saying so — the original reason this feature
 * was deferred was that a summariser failing *silently* degrades quality
 * invisibly, so the fallback is loud, never silent.
 *
 * On a first-party Anthropic API-key session, `prompt` goes to Anthropic's
 * server-side web fetch first (lib/request/anthropic-server-tools.ts); it falls back
 * to the local fetch and reader above, with a note, whenever it does not
 * answer from a successful fetch.
 *
 * Inside the `web-fetch` agent's own session the tool is loaded up front and
 * returns the page itself instead, framed the way Claude Code frames it
 * (frame.ts): no reader model, no server-side fetch, a long page's rest
 * summarized by a side call. Fetching, extraction and the cache are the same
 * in both modes.
 */

import { sessionView } from "../../lib/agents/child-extensions.ts";
import { brand } from "../../lib/profile/brand.mjs";
import { feature } from "../../lib/profile/feature.ts";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordUsage } from "../../lib/notify/usage-bus.ts";
import { runSideCall } from "../../lib/side-calls/side-call-run.ts";
import { answerText } from "../../lib/side-calls/side-call.ts";
import { Type } from "typebox";
import { deferBaseTool, WITHHOLD_CHANNEL, type WithholdRequest } from "../../lib/request/deferred.ts";
import { CrossHostRedirect, htmlToMarkdown, isSameHost, normalizeUrl, paginate } from "./extract.ts";
import { pickReaderModel, READER_MAX_CHARS, READER_MAX_TOKENS, readerMessages } from "./summarize.ts";
import { tryNativeWeb } from "../../lib/request/anthropic-server-call.ts";
import { fetchOutcome, isPrivateOrLocalUrl, nativeFetchBody, type ThinkingFields } from "../../lib/request/anthropic-server-tools.ts";
import { persistIfLarge, sessionResultsDir, toolResultsDir } from "../../lib/request/persisted-output.ts";
import { shownLine, toolRenderers, withResultDisplay } from "../../lib/ui/tui-render.ts";
import { type Received, receivedLine } from "./received.ts";
import { type DescriptionForm, registerFormTool } from "../../lib/profile/tool-variants.ts";
import { isBinaryMediaType, mediaType, readResponseBody, shownMediaType, WebFetchFailure } from "./response.ts";
import { pageContent } from "./page-content.ts";
import type { FetchAnswer, ReaderFailure, WebFetchText } from "./text.ts";
import { webFetchResultText } from "./text.ts";
import { nativeWebResultText } from "../../lib/request/native-web-text.ts";
import { WEB_FETCH_AGENT, webFetchAgentInForce } from "../../lib/agents/web-fetch-agent.ts";
import { agentStopResult, pageFrame } from "./frame.ts";
import { isPreapprovedUrl } from "../../lib/rules/preapproved-hosts.ts";
import { saveBinary } from "./saved-binary.ts";
import { formatSize } from "../../lib/ui/text-width.ts";

const DEFAULT_MAX_CHARS = 30_000;
const CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
/** Same-host redirect hops followed before giving up (a redirect loop is otherwise unbounded recursion). */
const MAX_REDIRECTS = 5;
/** Cache entries kept; the oldest is evicted past this (the TTL alone never evicted). */
const MAX_CACHE_ENTRIES = 50;
/** Longer than the classifier's cap: the reader ingests whole pages. */
const READER_TIMEOUT_MS = 60_000;
const USER_AGENT = `${brand.idPrefix}/0.1 (+${brand.homepage})`;

/**
 * Declared up front because pi infers a tool's `details` generic from the first
 * `return` it sees; an early `details: {}` would narrow every field to undefined.
 */
interface FetchDetails extends Received {
	url?: string;
	totalChars?: number;
	truncated?: boolean;
	nextOffset?: number;
	/** `provider/id` of the model that answered `prompt`, when one did. */
	reader?: string;
	/** Which fetch answered: Anthropic's server-side tool or the local client. */
	path?: "native" | "local";
	/** Where a binary body (a PDF) was saved; the web-fetch agent's hand-back lists it (agents/subagents/session-turns.ts). */
	savedFile?: string;
}

interface CacheEntry {
	markdown: string;
	title?: string;
	fetchedAt: number;
	/** The page had no article structure, so the whole page was converted. */
	noArticle?: boolean;
	/** The response body's size and status, for the transcript row. */
	received: Required<Received>;
	/** The response's media type (response.ts mediaType), which the web-fetch agent's frame names. */
	mime: string;
	/** Where a binary body's bytes (response.ts isBinaryMediaType; `markdown` is them decoded as UTF-8) were saved. */
	savedPath?: string;
	/** Why they could not be saved; such an entry is not cached, so the next call tries again. */
	saveError?: string;
}

/** A reader call's reply: its text, or why it stopped without one. */
type ReaderReply = { text: string; cutOff: boolean } | { stopReason: string; errorMessage?: string };

/**
 * One-shot reader call, the same shape as the auto-mode classifier: no tools,
 * no agent session or history — the page and the question in, an answer out.
 * A per-session reader key keeps implicit caches on the same host. Anthropic
 * already marks the system and user blocks; only the short system repeats
 * across different pages, below its cache minimum. Never pad it for caching.
 * `reasoning` and `temperature` are deliberately not sent; both fail *closed*
 * on providers that reject them (see the classifier notes), and a reader that
 * errors turns into the raw-content fallback, wasting the fetch.
 */
async function readerCall(
	ctx: ExtensionContext,
	model: Model<Api>,
	messages: { system: string; user: string },
	signal: AbortSignal | undefined,
	/** Per-session memo of a reader model's required thinking level, so a reader that
	 * cannot disable thinking pays the mandatory-thinking 400 once, not per fetch. */
	learnedReasoning: Map<string, ThinkingLevel>,
	/** Report the reader call's usage for the all-in footer cost. */
	recordCall: (usage: unknown) => void,
): Promise<ReaderReply> {
	// pi resolves the reader's credential inside the call, raced against the
	// attempt's timeout, and reports one it cannot resolve, with its cause, as an error.
	// Thinking off unless the model cannot disable it; withReasoningFallback sends
	// a level up front for catalog-marked models and retries on the 400 for the
	// rest, memoizing the result so repeated fetches don't re-pay the failure.
	const result = await runSideCall({
		kind: "reader",
		model,
		registry: ctx.modelRegistry,
		sessionId: ctx.sessionManager.getSessionId(),
		context: {
			systemPrompt: messages.system,
			messages: [{ role: "user" as const, content: messages.user, timestamp: Date.now() }],
		},
		signal,
		timeoutMs: READER_TIMEOUT_MS,
		maxTokens: READER_MAX_TOKENS,
		learnedReasoning,
		onUsage: recordCall,
	});
	if (result.stopReason !== "stop" && result.stopReason !== "length") return { stopReason: String(result.stopReason), errorMessage: result.errorMessage };
	return { text: answerText(result.content), cutOff: result.stopReason === "length" };
}

/** The reader's answer to `prompt` against the whole page, or why it gave none. */
async function answerFromPage(
	words: WebFetchText,
	ctx: ExtensionContext,
	prompt: string,
	entry: { markdown: string; title?: string },
	url: string,
	signal: AbortSignal | undefined,
	learnedReasoning: Map<string, ThinkingLevel>,
	recordCall: (usage: unknown) => void,
): Promise<{ answer: string; reader: string; truncated: boolean; cutOff: boolean } | { failure: ReaderFailure }> {
	const choice = pickReaderModel(ctx.modelRegistry.getAvailable(), ctx.model);
	if (!choice) return { failure: { kind: "noModel" } };
	const reader = `${choice.model.provider}/${choice.model.id}`;

	try {
		const messages = readerMessages(words, { prompt, markdown: entry.markdown, url, title: entry.title });
		const reply = await readerCall(ctx, choice.model, messages, signal, learnedReasoning, recordCall);
		if (!("text" in reply)) {
			return {
				failure: reply.errorMessage
					? { kind: "error", reader, osMessage: reply.errorMessage }
					: { kind: "stoppedEarly", reader, stopReason: reply.stopReason },
			};
		}
		if (!reply.text) return { failure: { kind: "noText", reader } };
		return { answer: reply.text, reader, truncated: messages.truncated, cutOff: reply.cutOff };
	} catch (error) {
		return { failure: { kind: "error", reader, osMessage: (error as Error).message } };
	}
}

/**
 * Inside the web-fetch agent, the side call that summarizes the rest of a
 * long page for the call's `prompt` (frame.ts): the reader's model, cache key
 * and shape, with the profile's summary prompt. Rejects when no summary comes
 * back, so the frame says the rest was not read.
 */
async function summarizeRest(
	words: WebFetchText,
	ctx: ExtensionContext,
	input: { page: string; truncated: boolean; prompt?: string; preapproved: boolean },
	signal: AbortSignal | undefined,
	learnedReasoning: Map<string, ThinkingLevel>,
	recordCall: (usage: unknown) => void,
): Promise<string> {
	const choice = pickReaderModel(ctx.modelRegistry.getAvailable(), ctx.model);
	if (!choice) throw new Error("no model available to summarize the page");
	const user = words.overflow.user(input);
	const reply = await readerCall(ctx, choice.model, { system: words.overflow.system, user }, signal, learnedReasoning, recordCall);
	if (!("text" in reply)) throw new Error(reply.errorMessage ?? `the summary call stopped early (${reply.stopReason})`);
	if (!reply.text) throw new Error("the summary call returned no text");
	return reply.text;
}

function webFetchExtension(pi: ExtensionAPI) {
	const view = sessionView(pi);
	const text = view.text("webFetch");
	const nativeWords = view.text("nativeWeb");
	/** This session runs the web-fetch agent: the tool is up front and returns the page in its frame. */
	const agentFrame = view.agent === WEB_FETCH_AGENT;
	// Same 15-minute window Claude Code documents, so repeated reads of one page
	// during a task don't re-download it.
	const cache = new Map<string, CacheEntry>();
	// Per-session: a reader model's learned required thinking level (see answerFromPage).
	const learnedReasoning = new Map<string, ThinkingLevel>();
	// Per-session: the thinking-off fields a native-call model turned out to need.
	const learnedNativeThinking = new Map<string, ThinkingFields>();

	/** Fetch `url` (or take it from the cache); a binary body is saved in `savedDir` (`saveBinary`). */
	const load = async (url: string, signal: AbortSignal | undefined, savedDir: string, redirects = 0): Promise<CacheEntry> => {
		signal?.throwIfAborted();
		const cached = cache.get(url);
		if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
		const onAbort = () => controller.abort(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		let response: Response | undefined;

		try {
			response = await fetch(url, {
				redirect: "manual",
				signal: controller.signal,
				headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,*/*" },
			});

			// Cross-host redirects are reported rather than followed, matching Claude
			// Code, so a redirect can't quietly take the agent somewhere else.
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("location");
				if (location) {
					const target = new URL(location, url).toString();
					if (isSameHost(target, url)) {
						if (redirects >= MAX_REDIRECTS) throw new WebFetchFailure({ kind: "tooManyRedirects", max: MAX_REDIRECTS, lastTarget: target });
						void response.body?.cancel().catch(() => {});
						// Each hop inherits the first request's deadline as well as caller cancellation.
						return await load(target, controller.signal, savedDir, redirects + 1);
					}
					throw new CrossHostRedirect(target, response.status);
				}
			}

			if (!response.ok) {
				const retryAfter = response.headers.get("retry-after") ?? undefined;
				throw new WebFetchFailure({ kind: "httpStatus", status: response.status, statusText: response.statusText, ...(retryAfter ? { retryAfter } : {}) });
			}

			const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
			const { text: body, bytes } = await readResponseBody(response, controller.signal);
			const received = { bytes: bytes?.length ?? Buffer.byteLength(body), status: response.status, statusText: response.statusText };
			const mime = mediaType(contentType);

			let entry: CacheEntry;
			if (bytes) {
				// The page text is the bytes decoded as UTF-8, as Claude Code shows it; the file holds the bytes themselves.
				const saved = await saveBinary(bytes, mime, savedDir);
				entry = { markdown: body, fetchedAt: Date.now(), received, mime, ...("path" in saved ? { savedPath: saved.path } : { saveError: saved.error }) };
			} else if (contentType.includes("html")) {
				const extracted = await htmlToMarkdown(body, url);
				entry = {
					markdown: extracted.markdown,
					title: extracted.title,
					fetchedAt: Date.now(),
					noArticle: extracted.fallback,
					received,
					mime,
				};
			} else if (contentType.includes("json")) {
				entry = { markdown: `\`\`\`json\n${body.trim()}\n\`\`\``, fetchedAt: Date.now(), received, mime };
			} else {
				entry = { markdown: body.trim(), fetchedAt: Date.now(), received, mime };
			}

			if (entry.saveError === undefined) cache.set(url, entry);
			while (cache.size > MAX_CACHE_ENTRIES) {
				const oldest = cache.keys().next().value;
				if (oldest === undefined) break;
				cache.delete(oldest);
			}
			return entry;
		} finally {
			void response?.body?.cancel().catch(() => {});
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	};

	/** The tool's words inside the web-fetch agent, where the profile gives them. */
	const agentWords = agentFrame ? text.agent : undefined;
	// Short or long text by the model's tier (the profile's description, lib/profile/tool-variants.ts); one text inside the agent.
	const describe = (form: DescriptionForm) => agentWords?.description ?? text.description(form);
	const tool = defineTool({
		name: "web_fetch",
		label: "Web Fetch",
		// The model reads the page with its framing; the user sees Claude Code's "Received 2.4KB (200 OK)", the text on ctrl+o.
		...withResultDisplay(toolRenderers("Web Fetch"), (result, expanded) => (expanded ? undefined : receivedLine(result.details as FetchDetails | undefined))),
		description: describe("short"),
		parameters: agentWords
			? Type.Object(
					{
						url: Type.String({ format: "uri", description: agentWords.params.url }),
						prompt: Type.String({ description: agentWords.params.prompt }),
						offset: Type.Optional(Type.Integer({ minimum: 0, description: agentWords.params.offset })),
					},
					{ additionalProperties: false },
				)
			: Type.Object({
					url: Type.String({ description: text.params.url }),
					prompt: Type.Optional(Type.String({ description: text.params.prompt })),
					offset: Type.Optional(Type.Integer({ minimum: 0, description: text.params.offset })),
					max_chars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 100_000, description: text.params.max_chars(DEFAULT_MAX_CHARS) })),
				}),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const normalized = normalizeUrl(params.url);
			if ("problem" in normalized) {
				return {
					content: [{ type: "text", text: webFetchResultText(view.live).urlRejected(normalized.problem) }],
					details: {} as FetchDetails,
					isError: true,
				};
			}
			const target = normalized.url;
			const upgraded = normalized.upgraded === true;
			/** Why Anthropic's server-side fetch did not answer `prompt`, when it was asked and fell back. */
			let nativeFallback: string | undefined;
			/** A binary body this call saved: kept for a cancellation that comes after the save, so the hand-back still lists the file. */
			let savedPath: string | undefined;
			const cancelled = () => ({ content: [{ type: "text" as const, text: webFetchResultText(view.live).cancelled(target) }], details: { url: target, savedFile: savedPath }, isError: true });
			/** The header and the framed page, bounded for the model. */
			const resultText = (answer: FetchAnswer, page: { body: string; title?: string }, noArticle = false) =>
				persistIfLarge(`${webFetchResultText(view.live).header({ url: target, upgraded, nativeFallback, noArticle, answer })}\n\n${pageContent(webFetchResultText(view.live).page, page.body, page.title)}`, {
					dir: sessionResultsDir(ctx),
					id: toolCallId,
				});

			if (signal?.aborted) return cancelled();

			// With `prompt` on a first-party Anthropic API-key session, Anthropic's
			// server-side fetch answers it with dynamic filtering. Anything short of
			// an answer from a successful fetch falls through to the local path,
			// with a note saying why (lib/request/anthropic-server-tools.ts fetchOutcome).
			// Without `prompt` the local path always answers: it pages with
			// `offset`, which the server tool cannot. The web-fetch agent reads
			// the page itself, so it never asks.
			if (params.prompt && !agentFrame && !isPrivateOrLocalUrl(target)) {
				const prompt = params.prompt;
				const native = await tryNativeWeb(ctx, {
					body: (model) => nativeFetchBody(nativeWords.fetch, { model, url: target, prompt }),
					outcome: fetchOutcome,
					onUsage: (usage) => recordUsage(pi, "web-fetch", usage),
					learned: learnedNativeThinking,
					signal,
				});
				if (native.kind === "cancelled") return cancelled();
				if (native.kind === "answered") {
					const answer: FetchAnswer = { kind: "native", reader: native.spec, cutOff: native.cutOff };
					return { content: [{ type: "text", text: resultText(answer, { body: native.text }) }], details: { url: target, reader: native.spec, path: "native", ...shownLine("Answered by the provider's web fetch") } };
				}
				if (native.kind === "fell-back") nativeFallback = nativeWebResultText.fallback(native.fallback);
			}

			try {
				const entry = await load(target, signal, toolResultsDir(ctx));
				savedPath = entry.savedPath;
				/** A result's text, ending with the line for a saved binary body; inside the agent that line does not name the file. */
				const withSaved = (text: string) => {
					if (savedPath === undefined && entry.saveError === undefined) return text;
					const facts = { mime: shownMediaType(entry.mime), size: formatSize(entry.received.bytes) };
					const where = entry.saveError !== undefined ? { error: entry.saveError } : agentFrame ? {} : { path: savedPath };
					return `${text}\n\n${webFetchResultText(view.live).binarySaved({ ...facts, ...where })}`;
				};

				// The web-fetch agent gets the page itself in its frame, which keeps its own clip.
				if (agentFrame) {
					const preapproved = isPreapprovedUrl(target);
					const facts = await pageFrame({
						url: target,
						status: entry.received.status,
						mime: entry.mime,
						content: [entry.title, entry.markdown].filter(Boolean).join("\n\n"),
						offset: params.offset ?? 0,
						preapproved,
						binary: isBinaryMediaType(entry.mime),
						signal,
						summarize: (cut) =>
							summarizeRest(text, ctx, { ...cut, prompt: params.prompt, preapproved }, signal, learnedReasoning, (usage) => recordUsage(pi, "reader", usage)),
					});
					return {
						content: [{ type: "text", text: withSaved(webFetchResultText(view.live).frame(facts)) }],
						details: { url: target, totalChars: facts.total, truncated: facts.cut !== undefined, path: "local", savedFile: savedPath, ...entry.received },
					};
				}

				// Reader failures degrade to the raw page below — loudly, via
				// readerFailure, never silently.
				let readerFailure: ReaderFailure | undefined;
				if (params.prompt) {
					const answered = await answerFromPage(text, ctx, params.prompt, entry, target, signal, learnedReasoning, (usage) =>
						recordUsage(pi, "reader", usage),
					);
					signal?.throwIfAborted();
					if ("answer" in answered) {
						const answer: FetchAnswer = {
							kind: "reader",
							reader: answered.reader,
							pageChars: entry.markdown.length,
							readChars: answered.truncated ? READER_MAX_CHARS : undefined,
							cutOff: answered.cutOff,
						};
						return {
							content: [{ type: "text", text: withSaved(resultText(answer, { body: answered.answer, title: entry.title }, entry.noArticle)) }],
							details: { url: target, totalChars: entry.markdown.length, reader: answered.reader, path: "local", savedFile: savedPath, ...entry.received },
						};
					}
					readerFailure = answered.failure;
				}

				const offset = params.offset ?? 0;
				const page = paginate(entry.markdown, offset, (params as { max_chars?: number }).max_chars ?? DEFAULT_MAX_CHARS);
				// A binary body is not paged through, as its frame offers no offset either: the saved file is the way to read it.
				const nextOffset = isBinaryMediaType(entry.mime) ? undefined : page.nextOffset;
				const window = page.truncated ? { from: offset, to: offset + page.text.length, total: page.totalChars, next: nextOffset } : undefined;
				const answer: FetchAnswer = { kind: "raw", window, readerFailure };

				return {
					content: [{ type: "text", text: withSaved(resultText(answer, { body: page.text, title: entry.title }, entry.noArticle)) }],
					details: {
						savedFile: savedPath,
						url: target,
						totalChars: page.totalChars,
						truncated: page.truncated,
						nextOffset,
						path: "local",
						...entry.received,
					},
				};
			} catch (error) {
				// Node's fetch() reports "fetch failed" / "This operation was aborted"
				// for DNS, connection, and timeout errors alike — the real cause hides
				// in error.cause, and a timeout is indistinguishable from a cancel by
				// name alone. Unpack all three so the model sees what actually failed
				// and what to try next.
				if (error instanceof CrossHostRedirect) {
					const redirect = agentFrame
						? agentStopResult(webFetchResultText(view.live), { kind: "redirect", originalUrl: target, redirectUrl: error.redirectUrl, status: error.status }).text
						: webFetchResultText(view.live).redirect({ originalUrl: target, redirectUrl: error.redirectUrl, status: error.status, prompt: params.prompt });
					return { content: [{ type: "text", text: redirect }], details: { url: target, status: error.status, ...shownLine(`Redirected to ${error.redirectUrl} (${error.status})`) } };
				}
				const err = error as Error & { cause?: unknown };
				const aborted = err.name === "AbortError" || err.name === "TimeoutError";
				if (signal?.aborted) return cancelled();
				// Inside the web-fetch agent an HTTP error status is an answer about the page, not a failed call.
				if (agentFrame && error instanceof WebFetchFailure && error.failure.kind === "httpStatus") {
					const { status, retryAfter } = error.failure;
					const stop = agentStopResult(webFetchResultText(view.live), { kind: "httpStatus", status, retryAfter });
					return {
						content: [{ type: "text", text: stop.text }],
						details: { url: target, status, statusText: stop.reason, ...shownLine(`HTTP ${status} ${stop.reason}`) },
					};
				}
				const failure =
					error instanceof WebFetchFailure
						? error.failure
						: aborted
							? ({ kind: "timedOut", seconds: FETCH_TIMEOUT_MS / 1000 } as const)
							: ({ kind: "network", osMessage: err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message } as const);
				return { content: [{ type: "text", text: webFetchResultText(view.live).failed({ url: target, failure }) }], details: { url: target }, isError: true };
			}
		},
	});
	registerFormTool(pi, tool, describe);

	// The web-fetch agent's one tool is up front, as Claude Code declares it there.
	if (!agentFrame) deferBaseTool(pi.events, "web_fetch", text.searchKeywords);

	// Where the web-fetch agent stands in for this tool (lib/agents/web-fetch-agent.ts:
	// the main session on a frontier or workhorse model), the tool is withdrawn, so
	// no request declares or lists it, and comes back when a model switch ends
	// that. The subagents extension, which lists the agent, answers the question;
	// a child keeps its tool. A model switch opens a new epoch, which renders
	// the tools and the deferred listing again.
	if (!view.child) {
		let withdrawn = false;
		const follow = () => {
			const offered = webFetchAgentInForce(pi.events);
			if (offered === withdrawn) return;
			withdrawn = offered;
			if (offered) pi.events.emit(WITHHOLD_CHANNEL, { name: "web_fetch", missText: webFetchResultText(view.live).withdrawn } satisfies WithholdRequest);
			else deferBaseTool(pi.events, "web_fetch", text.searchKeywords);
		};
		pi.on("session_start", follow);
		pi.on("model_select", follow);
	}
}

export default feature("web-fetch", webFetchExtension);
