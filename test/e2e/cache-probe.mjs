#!/usr/bin/env node
/**
 * Prompt-cache prefix check over one pi run (CACHE-REVIEW-2026-09-04 L3).
 *
 * Reads the requests `dump-requests.ts` wrote (one JSON payload per line) and
 * the `--mode json` event stream of the same run, and asserts what a healthy
 * prefix looks like. Three request shapes: Anthropic Messages (`system`,
 * `messages`), OpenAI Responses (`instructions`, `input`) and Chat
 * Completions (`messages` opening with a system message). Only the session's
 * own requests count: the model of the first request with tools; side
 * calls (the auto-mode classifier, a reader model) are dumped too and skipped.
 *
 *   1. `system`/`instructions` is byte-identical across every request.
 *   2. The head of the conversation, every item up to and including the first
 *      user message (its reminder stack), is byte-identical across every
 *      request — the H2 regression rewrote it. A request whose response
 *      errored (stopReason "error", e.g. "servers overloaded") cached nothing,
 *      so the head compares from the first request that did not error: a
 *      one-shot that arrived meanwhile legitimately rides message 1.
 *      pi's `cache_control` markers are stripped first: the breakpoint sits on
 *      the last user block in request 1 and moves to the tool result after,
 *      which is placement, not content.
 *   3. The eager tools (every entry without `defer_loading: true`) are identical
 *      in order and schema — `--eager-load-ok` downgrades this to a warning for
 *      models without tool references, where a tool_search load legitimately
 *      grows the array (findings §7).
 *   4. Request N+1 reads at least what request N had cached:
 *      cacheRead[N+1] >= cacheRead[N] + cacheWrite[N] - slack (default 0; the
 *      probe numbers in the review were exact). A provider that caches
 *      implicitly reports no writes (DeepSeek through OpenRouter); when no
 *      request of the run reports one, the floor is everything request N sent,
 *      input + cacheRead, less one cache block (cache-hosts.mjs DEFAULT_BLOCK, 256) for the
 *      provider's rounding. On OpenRouter the serving host of each reply is
 *      looked up from its generation id (cache-hosts.mjs) and printed beside
 *      each line; a host measured to read in larger blocks may fall one of its
 *      blocks short when the read is a whole number of them.
 *
 *   5. Tool declarations, wherever the request keeps them: top-level `tools`,
 *      Responses `additional_tools` items (pi 1.4.0 puts the starting tools in
 *      one at `input[0]` for models flagged for mid-conversation system
 *      messages and additional tools) and `tool_search_output` items. The set
 *      of declared names never shrinks from one request to the next, no name
 *      is declared twice with the same bytes in one request (a later
 *      declaration may change a schema), and a tool `tool_search` loaded is
 *      declared in every request from the one carrying that load's result.
 *   6. The system prompt is sent once per request: request 1's prompt
 *      (`system`, `instructions`, or the list's first system or developer
 *      message) appears once, never again further down the list.
 *   7. With `--late-tool NAME` (cache-probe-late-tool.sh): NAME is absent from
 *      request 1, rides every later request's `tools` as `defer_loading: true`
 *      once it appears, and is announced either by a reference-form
 *      `tool_addition` in a system message or by the deferred-tool addendum.
 *      `--late-tool-form tool_addition|addendum` also requires that form.
 *      `--late-tool-hint TEXT` makes an addendum announcement's line for NAME
 *      exactly `NAME: TEXT` (the tool_addition form has no listing line).
 *
 * Usage: node test/e2e/cache-probe.mjs <wire.jsonl> <events.jsonl> [--slack N] [--eager-load-ok]
 *          [--expect-load NAME] [--late-tool NAME [--late-tool-form tool_addition|addendum] [--late-tool-hint TEXT]]
 * Exit 1 on any failed check. `cache-probe.sh` produces both inputs.
 */
import { readFileSync } from "node:fs";
import { selectedNames } from "../../extensions/lib/request/deferred.ts";
import { addendumLines, addendumToolName, textOf } from "./deferred-addendum.mjs";
import { allowance, hostNote, hostsNote, lookupHosts, parseSlack } from "./cache-hosts.mjs";

const USAGE =
	"usage: cache-probe.mjs <wire.jsonl> <events.jsonl> [--slack N] [--eager-load-ok] [--expect-load NAME] [--late-tool NAME [--late-tool-form tool_addition|addendum] [--late-tool-hint TEXT]]";
const VALUE_FLAGS = new Set(["--slack", "--expect-load", "--late-tool", "--late-tool-form", "--late-tool-hint"]);
const args = process.argv.slice(2);
const positional = [];
const flags = new Map();
for (let i = 0; i < args.length; i++) {
	if (VALUE_FLAGS.has(args[i])) flags.set(args[i], args[++i]);
	else if (args[i].startsWith("--")) flags.set(args[i], true);
	else positional.push(args[i]);
}
const lateToolForm = flags.get("--late-tool-form");
if (positional.length !== 2 || [...flags.values()].includes(undefined) || (lateToolForm !== undefined && !["tool_addition", "addendum"].includes(lateToolForm))) {
	console.error(USAGE);
	process.exit(2);
}
const slack = parseSlack(flags.get("--slack") ?? "0");
const eagerLoadOk = flags.has("--eager-load-ok");
const expectedLoad = flags.get("--expect-load");
const lateTool = flags.get("--late-tool");
const lateToolHint = flags.get("--late-tool-hint");

const lines = (path) =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim().length > 0)
		.map((l) => JSON.parse(l));

const dumped = lines(positional[0]);

/** A request's conversation list in any of the three shapes. */
const listOf = (p) => (Array.isArray(p?.input) ? p.input : Array.isArray(p?.messages) ? p.messages : []);
/** A tool entry's name in the Anthropic/Responses (`name`) or Chat Completions (`function.name`) shape. */
const toolNameOf = (t) => (typeof t?.name === "string" ? t.name : typeof t?.function?.name === "string" ? t.function.name : undefined);
/**
 * Every tool name a request declares, once per declaration, wherever it sits:
 * top-level `tools` (deferred entries included), and the Responses
 * `additional_tools` and `tool_search_output` items in the list.
 */
const declaredNames = (p) => {
	const names = (Array.isArray(p?.tools) ? p.tools : []).map(toolNameOf);
	for (const item of listOf(p)) {
		if ((item?.type === "additional_tools" || item?.type === "tool_search_output") && Array.isArray(item.tools)) names.push(...item.tools.map(toolNameOf));
	}
	return names.filter((name) => name !== undefined);
};
const hasTools = (p) => declaredNames(p).length > 0;
const sessionModel = dumped.find(hasTools)?.model;
const isSession = (p) => hasTools(p) && p.model === sessionModel;
const requests = dumped.filter(isSession);
const skipped = dumped.length - requests.length;
const events = lines(positional[1]);
const responses = events
	.filter((e) => e.type === "message_end" && e.message?.role === "assistant")
	.map((e) => e.message);
const usages = responses.map((m) => m.usage ?? {});
const unanswered = (message) => message.stopReason === "error" || message.stopReason === "aborted";
/** Whether request i's response errored; only knowable when every request has a response. */
const isErrored = (i) => responses.length === requests.length && unanswered(responses[i]);

/**
 * A provider caches implicitly when no request of the run reports a write.
 * Decided for the whole run: one explicit-cache request that happens to write
 * nothing must not switch to the implicit floor.
 */
const implicitCache = usages.every((u) => (u.cacheWrite ?? 0) === 0);
/** The serving host of each reply on OpenRouter (cache-hosts.mjs); undefined elsewhere. */
const hosts = await lookupHosts(responses.map((m) => m.responseId));
const hostOf = (i) => hosts.get(responses[i]?.responseId);
/** The cached tokens request `i` must read, from what the last answered request before it sent, allowing the block of the host that served request `i`. */
const readFloor = (i, prev) => {
	const block = allowance(hostOf(i), usages[i].cacheRead ?? 0);
	return implicitCache ? (prev.input ?? 0) + (prev.cacheRead ?? 0) - block - slack : (prev.cacheRead ?? 0) + (prev.cacheWrite ?? 0) - slack;
};

const failures = [];
const warnings = [];

if (requests.length < 2) failures.push(`only ${requests.length} request(s) dumped; a prefix check needs at least two`);
const lastReply = responses.at(-1);
if (lastReply && unanswered(lastReply)) failures.push(`last assistant reply ended with ${lastReply.stopReason}`);

/** The value with every `cache_control` marker removed — breakpoints move, bytes must not. */
const withoutCacheControl = (value) => {
	if (Array.isArray(value)) return value.map(withoutCacheControl);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([k]) => k !== "cache_control")
				.map(([k, v]) => [k, withoutCacheControl(v)]),
		);
	}
	return value;
};
const systemText = (p) => JSON.stringify(withoutCacheControl(p.system ?? p.instructions ?? null));
/** Every item up to and including the first user message: the cached head of the conversation. */
const conversationHead = (p) => {
	const items = p.messages ?? p.input ?? [];
	const firstUser = items.findIndex((item) => item?.role === "user");
	return JSON.stringify(withoutCacheControl(firstUser === -1 ? null : items.slice(0, firstUser + 1)));
};
/** The eager tools the head declares: top-level entries without `defer_loading`, plus a leading `additional_tools` item's. */
const eagerTools = (p) => {
	const head = listOf(p)[0];
	const leading = head?.type === "additional_tools" && Array.isArray(head.tools) ? head.tools : [];
	return JSON.stringify(withoutCacheControl([...(p.tools ?? []), ...leading].filter((t) => t?.defer_loading !== true)));
};

/** Index of the first differing char, for a readable pointer into a long string. */
const firstDiff = (a, b) => {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return i;
};

const checkStable = (label, pick, { downgrade = false, skipErrored = false } = {}) => {
	const indices = requests.map((_, i) => i).filter((i) => !(skipErrored && isErrored(i)));
	// Every request erroring leaves nothing to compare, which must not read as stable.
	if (indices.length < 2 && requests.length >= 2 && skipErrored) {
		failures.push(`${label}: only ${indices.length} of ${requests.length} requests finished without an error, too few to compare`);
		return;
	}
	if (indices.length === 0) return;
	const first = indices[0];
	const base = pick(requests[first]);
	for (const i of indices.slice(1)) {
		const cur = pick(requests[i]);
		if (cur === base) continue;
		const at = firstDiff(base, cur);
		const msg =
			`${label} changed between request ${first + 1} and request ${i + 1} ` +
			`(${base.length} → ${cur.length} chars; first difference at char ${at}: ` +
			`…${JSON.stringify(base.slice(at, at + 60))} vs …${JSON.stringify(cur.slice(at, at + 60))})`;
		(downgrade ? warnings : failures).push(msg);
		break;
	}
};

checkStable("system", systemText);
checkStable("conversation head (to the first user message)", conversationHead, { skipErrored: true });
checkStable("eager tools", eagerTools, { downgrade: eagerLoadOk });

// 5. Declarations: never shrink, never doubled, a loaded tool stays declared.
const declaredSets = requests.map((p) => new Set(declaredNames(p)));
/** Names declared more than once with the same bytes: a later declaration that changes a schema replaces the earlier one, an identical one is a duplicate. */
const duplicated = (p) => {
	const seen = new Map();
	const out = new Set();
	for (const tool of [...(Array.isArray(p?.tools) ? p.tools : []), ...listOf(p).flatMap((item) => ((item?.type === "additional_tools" || item?.type === "tool_search_output") && Array.isArray(item.tools) ? item.tools : []))]) {
		const name = toolNameOf(tool);
		if (name === undefined) continue;
		const bytes = JSON.stringify(withoutCacheControl({ ...tool, defer_loading: undefined }));
		if (seen.get(name) === bytes) out.add(name);
		seen.set(name, bytes);
	}
	return [...out];
};
requests.forEach((p, i) => {
	const doubled = duplicated(p);
	if (doubled.length > 0) failures.push(`request ${i + 1} declares ${doubled.join(", ")} more than once with the same bytes`);
	if (i > 0) {
		const lost = [...declaredSets[i - 1]].filter((name) => !declaredSets[i].has(name));
		if (lost.length > 0) failures.push(`request ${i + 1} no longer declares ${lost.join(", ")}, which request ${i} declared`);
	}
});
/** A wire call id: pi sends Responses ids as `<call_id>|<item_id>`. */
const wireCallId = (id) => String(id).split("|")[0];
/** The provider's result for this call, which can sit inside an Anthropic user message. */
function wireResult(p, callId) {
	for (const item of listOf(p)) {
		if ((item?.type === "function_call_output" || item?.type === "tool_search_output") && item.call_id === callId) return item;
		if (item?.role === "tool" && item.tool_call_id === callId) return item;
		const block = Array.isArray(item?.content) && item.content.find((b) => b?.type === "tool_result" && b.tool_use_id === callId);
		if (block) return block;
	}
}

/** Anthropic predeclares deferred names. Only the reference in this result exposes the requested tool. */
function showsExpectedLoad(p, result, name) {
	if (result.is_error || (result.status !== undefined && result.status !== "completed")) return false;
	if (result.type === "tool_search_output") return Array.isArray(result.tools) && result.tools.some((tool) => toolNameOf(tool) === name);
	if (result.type === "tool_result" && p.tools?.some((tool) => toolNameOf(tool) === name && tool.defer_loading === true)) {
		return Array.isArray(result.content) && result.content.some((block) => block?.type === "tool_reference" && block.tool_name === name);
	}
	return true; // Eager and additional_tools declarations are checked below.
}
let sawExpectedLoad = false;
const searches = new Map();
for (const event of events) {
	if (event.toolName !== "tool_search" || typeof event.toolCallId !== "string" || !event.toolCallId) continue;
	if (event.type === "tool_execution_start") searches.set(event.toolCallId, event.args?.query);
	if (event.type !== "tool_execution_end") continue;
	const query = searches.get(event.toolCallId);
	searches.delete(event.toolCallId);
	const added = event.result?.details?.added;
	if (!Array.isArray(added) || event.isError || event.result?.isError) continue;
	const results = requests.map((p) => wireResult(p, wireCallId(event.toolCallId)));
	const from = results.findIndex(Boolean);
	if (from === -1) continue;
	const selected = new Set(typeof query === "string" ? selectedNames(query) : undefined);
	const expected = expectedLoad !== undefined && selected.size === 1 && selected.has(expectedLoad.toLowerCase()) && added.includes(expectedLoad);
	if (expected) sawExpectedLoad = true;
	for (let i = from; i < requests.length; i++) {
		if (expected && results[i] && !showsExpectedLoad(requests[i], results[i], expectedLoad)) {
			failures.push(`request ${i + 1}'s tool_search result does not expose ${expectedLoad}`);
		}
		const missing = added.filter((name) => !declaredSets[i].has(name));
		if (missing.length > 0) failures.push(`request ${i + 1} carries the tool_search load of ${missing.join(", ")} but does not declare it`);
	}
}
if (expectedLoad !== undefined && !sawExpectedLoad) {
	failures.push(`no successful tool_search for select:${expectedLoad} added the tool and sent its matching result in a session request`);
}

// 6. The system prompt once per request.
const asJson = (value) => JSON.stringify(withoutCacheControl(value));
const isInstruction = (item) => (item?.role === "system" || item?.role === "developer") && (item.type === undefined || item.type === "message");
const promptOf = (p) => {
	if (p.system !== undefined) return { field: "system", text: asJson(p.system) };
	if (p.instructions !== undefined) return { field: "instructions", text: asJson(p.instructions) };
	const first = listOf(p).find(isInstruction);
	return first ? { field: undefined, text: asJson(first.content) } : undefined;
};
const prompt = requests[0] ? promptOf(requests[0]) : undefined;
if (prompt) {
	requests.forEach((p, i) => {
		const inField = prompt.field !== undefined && asJson(p[prompt.field]) === prompt.text ? 1 : 0;
		const inList = listOf(p).filter((item) => isInstruction(item) && asJson(item.content) === prompt.text).length;
		if (inField + inList > 1) failures.push(`request ${i + 1} sends the system prompt ${inField + inList} times`);
	});
}

if (skipped > 0) console.log(`(${skipped} side-call request${skipped === 1 ? "" : "s"} skipped)`);
const erroredCount = requests.filter((_, i) => isErrored(i)).length;
if (erroredCount > 0) console.log(`(${erroredCount} errored request${erroredCount === 1 ? "" : "s"} left out of the head and read checks)`);
if (responses.length !== requests.length) {
	warnings.push(`${requests.length} requests dumped but ${responses.length} assistant replies seen (retry or a request that did not complete?)`);
}

console.log("request  input  cacheRead  cacheWrite  expected>=");
let lastAnswered;
let answeredCount = 0;
for (let i = 0; i < usages.length; i++) {
	const u = usages[i];
	const unfinished = unanswered(responses[i]);
	const need = !unfinished && lastAnswered !== undefined ? readFloor(i, usages[lastAnswered]) : undefined;
	const expected = need !== undefined ? String(need) : unfinished ? "errored" : "-";
	console.log(
		`${String(i + 1).padStart(7)}  ${String(u.input ?? "-").padStart(5)}  ${String(u.cacheRead ?? "-").padStart(9)}  ${String(u.cacheWrite ?? "-").padStart(10)}  ${expected.padStart(10)}${hostNote(hostOf(i))}`,
	);
	if (unfinished) continue;
	const counts = [u.input, u.cacheRead, u.cacheWrite];
	if (!counts.every((n) => Number.isFinite(n) && n >= 0) || counts.every((n) => n === 0)) {
		failures.push(`assistant reply ${i + 1} has no usable prompt token counts`);
		continue;
	}
	if (need !== undefined && (u.cacheRead ?? 0) < need) {
		failures.push(`request ${i + 1} read ${u.cacheRead ?? 0} cached tokens; it should have read at least ${need} of what request ${lastAnswered + 1} sent (miss of ${need - (u.cacheRead ?? 0)} tokens)${hostNote(hostOf(i))}`);
	}
	lastAnswered = i;
	answeredCount++;
}
if (answeredCount < 2) failures.push(`only ${answeredCount} answered assistant usage row(s); a cache-read comparison needs at least two`);

if (lateTool !== undefined) {
	const entryIn = (p) => (p.tools ?? []).find((t) => t?.name === lateTool);
	const firstWith = requests.findIndex((p) => entryIn(p) !== undefined);
	const additionIn = (p) =>
		(p.messages ?? []).some(
			(m) => m?.role === "system" && Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_addition" && b.tool?.name === lateTool),
		);
	/** The addendum's line for the tool in request `p` (deferred-addendum.mjs), in a user message or a tool result. */
	const addendumLine = (p) => {
		for (const m of p.messages ?? []) {
			const line = addendumLines(textOf(m?.content)).find((l) => addendumToolName(l) === lateTool);
			if (line !== undefined) return line;
		}
		return undefined;
	};
	const addendumIn = (p) => addendumLine(p) !== undefined;
	const form = requests.some(additionIn) ? "tool_addition" : requests.some(addendumIn) ? "addendum" : undefined;
	const called = responses.some((m) => (m.content ?? []).some((c) => c?.type === "toolCall" && c.name === lateTool));
	console.log(`late tool ${lateTool}: first in request ${firstWith === -1 ? "none" : firstWith + 1}, announced by ${form ?? "nothing"}, ${called ? "called" : "not called"}`);
	if (firstWith === 0) failures.push(`${lateTool} was already in request 1; the fixture registered it too early to test a late arrival`);
	else if (firstWith === -1) failures.push(`${lateTool} never reached a request's tools`);
	else {
		const eager = requests.slice(firstWith).findIndex((p) => entryIn(p)?.defer_loading !== true);
		if (eager !== -1) failures.push(`${lateTool} went out without defer_loading in request ${firstWith + eager + 1}; an eager late tool re-caches the conversation`);
	}
	if (form === undefined) failures.push(`${lateTool} was never announced, by tool_addition or by the addendum`);
	else if (lateToolForm !== undefined && form !== lateToolForm) failures.push(`${lateTool} was announced by ${form}, expected ${lateToolForm}`);
	if (form === "addendum" && lateToolHint !== undefined) {
		const found = requests.map(addendumLine).find((l) => l !== undefined);
		const expected = `${lateTool}: ${lateToolHint}`;
		if (found !== expected) failures.push(`the addendum's line for ${lateTool} is ${found === undefined ? "missing" : JSON.stringify(found)}, expected ${JSON.stringify(expected)}`);
	}
	if (!called) warnings.push(`the model never called ${lateTool}`);
}

const phaseHosts = hostsNote(responses.map((_, i) => hostOf(i)));
for (const w of warnings) console.log(`WARN  ${w}${phaseHosts}`);
for (const f of failures) console.log(`FAIL  ${f}${f.includes(" [host ") ? "" : phaseHosts}`);
console.log(failures.length === 0 ? `PASS  prefix stable across ${requests.length} requests${phaseHosts}` : `FAILED  ${failures.length} check(s)${phaseHosts}`);
process.exit(failures.length === 0 ? 0 : 1);
