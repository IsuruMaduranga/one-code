#!/usr/bin/env node
/**
 * Fork cache check over one pi run (cache-probe.sh's fork phase): a fork's
 * first request extends its parent's last one, so it must read the parent's
 * cached prompt (decisions/caching.md, "How forks do it"). The things that
 * broke it before: a fork tool declared with a schema other than the
 * parent's (the ledger then declares the fork's in its place, mid-array), and
 * on Codex the fork's own session id, which pi-ai puts in the header and the
 * cache key (findings §75).
 *
 *   node test/e2e/cache-probe-fork.mjs <session-dir> --model <provider/model>
 *
 * Reads the run's session files: the main session (top level) and the fork's
 * (`<session id>/subagents/<task>/`). The parent's request is its reply that called
 * Agent; the fork's first reply is the first assistant entry in the fork's file
 * timestamped after that call (the fork's file opens with copies of the
 * parent's entries). The fork must read the parent's whole prompt, less one
 * implicit-cache block (`DEFAULT_BLOCK`, as the other probes allow), and so
 * must the parent's own next request after the fork. On OpenAI's models with
 * explicit breakpoints that holds only because the context message after the
 * first user message carries one (findings §95): without it the parent's
 * first request caches only up to the user message.
 * A miss is a FAIL, except on OpenRouter, which can route either request to
 * another upstream host than the parent's: a WARN there.
 *
 * With `--wire <dump>` (the phase's dump-requests file) the fork's first
 * request must also declare up front the parent's tools and no others, by
 * name and order (entries sent with `defer_loading` aside). A tool the fork adds goes after the parent's, ahead of the prompt on
 * a provider that renders tools first, and the cache misses from there: the
 * read check cannot tell that from a routing miss on OpenRouter, so this one
 * fails on every provider. A dump that does not hold both requests (Codex
 * over a WebSocket) is reported as SKIP, never as a pass.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BLOCK } from "./cache-hosts.mjs";

const args = process.argv.slice(2);
const dir = args[0];
const modelAt = args.indexOf("--model");
const model = modelAt >= 0 ? args[modelAt + 1] ?? "" : "";
const wireAt = args.indexOf("--wire");
const wire = wireAt >= 0 ? args[wireAt + 1] ?? "" : "";
if (!dir) {
	console.error("usage: cache-probe-fork.mjs <session-dir> --model <provider/model> [--wire <dump.jsonl>]");
	process.exit(2);
}

/** The .jsonl files directly in `folder`. */
function jsonlIn(folder) {
	try {
		return readdirSync(folder)
			.map((name) => join(folder, name))
			.filter((path) => path.endsWith(".jsonl") && statSync(path).isFile());
	} catch {
		return [];
	}
}

/**
 * Every answered assistant message of a session file, in order, with its entry
 * timestamp. An errored reply reports no usage and pi-ai retries it, so every
 * check reads the retry.
 */
function assistants(file) {
	const out = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry.message;
		if (message?.role !== "assistant" || !message.usage || message.stopReason === "error") continue;
		out.push({ at: Date.parse(entry.timestamp ?? "") || message.timestamp || 0, message });
	}
	return out;
}

const prompt = (usage) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
const fail = (text) => {
	console.log(`FAIL  fork: ${text}`);
	process.exit(1);
};

const mainFiles = jsonlIn(dir);
if (mainFiles.length === 0) fail(`no main session file in ${dir}`);
if (mainFiles.length > 1) fail(`${mainFiles.length} main session files in ${dir}: one run per session dir`);
const mainFile = mainFiles[0];
const spawn = assistants(mainFile).find(({ message }) => Array.isArray(message.content) && message.content.some((block) => block?.type === "toolCall" && block.name === "Agent"));
if (!spawn) fail("the parent never called Agent (the model did not fork)");

/** The names in `folder`, or none when it does not exist. */
function namesIn(folder) {
	try {
		return readdirSync(folder);
	} catch {
		return [];
	}
}
// A session's subagent runs are in its own folder, `<session id>/subagents/<task>/`.
const forkFiles = namesIn(dir).flatMap((session) => {
	const subagents = join(dir, session, "subagents");
	return namesIn(subagents).flatMap((task) => jsonlIn(join(subagents, task)));
});
const forkReplies = forkFiles.flatMap((file) => assistants(file)).filter(({ at }) => at > spawn.at).sort((a, b) => a.at - b.at);
if (forkReplies.length === 0) fail("no fork reply after the Agent call (the fork did not run)");

const parent = spawn.message.usage;
const parentPrompt = prompt(parent);
const floor = parentPrompt - DEFAULT_BLOCK;
const routed = model.startsWith("openrouter/");
let failed = false;
/** One read check against the parent's prompt: PASS, or a WARN on OpenRouter (it may route to another host), or a FAIL. */
function check(who, usage) {
	const read = usage.cacheRead ?? 0;
	const line = `${who} read ${read} of the parent's ${parentPrompt}-token prompt (parent wrote ${parent.cacheWrite ?? 0}; its own prompt ${prompt(usage)}, wrote ${usage.cacheWrite ?? 0})`;
	if (read >= floor) console.log(`PASS  fork: ${line}`);
	else if (routed) console.log(`WARN  fork: ${line}; OpenRouter may have routed it to another host`);
	else {
		console.log(`FAIL  fork: ${line}`);
		failed = true;
	}
}
/** A tool entry's name in the Anthropic/Responses (`name`) or Chat Completions (`function.name`) shape. */
const toolNameOf = (tool) => (typeof tool?.name === "string" ? tool.name : typeof tool?.function?.name === "string" ? tool.function.name : undefined);
/** A request's conversation list (`messages`, or the Responses `input`). */
const listOf = (body) => (Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : []);
/**
 * The tools a request declares up front, by name, as cache-probe.mjs reads
 * them: top-level `tools` and the Responses tool items in the list, less the
 * entries sent with `defer_loading`. A deferred entry is not part of the
 * cached prefix, and a fork adds one of its own (its hand-back tool).
 */
function declaredNames(body) {
	const tools = Array.isArray(body?.tools) ? [...body.tools] : [];
	for (const item of listOf(body)) {
		if ((item?.type === "additional_tools" || item?.type === "tool_search_output") && Array.isArray(item.tools)) tools.push(...item.tools);
	}
	return tools.filter((tool) => tool?.defer_loading !== true).map(toolNameOf).filter((name) => name !== undefined);
}

/**
 * The tools check. Side calls declare no tools, and the parent waits while its
 * fork runs, so among the dumped requests that declare tools the parent's
 * spawning one is its `spawnIndex`-th and the fork's first one comes next.
 */
function checkTools(spawnIndex) {
	let bodies = [];
	try {
		bodies = readFileSync(wire, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
	} catch {
		// No dump, or a line that is not JSON: reported below.
	}
	const withTools = bodies.filter((body) => declaredNames(body).length > 0);
	const parentBody = withTools[spawnIndex - 1];
	const forkBody = withTools[spawnIndex];
	if (!parentBody || !forkBody || listOf(forkBody).length <= listOf(parentBody).length) {
		console.log(`SKIP  fork tools: the dump does not hold the parent's request and the fork's first one (${withTools.length} request(s) with tools in ${wire}); a WebSocket transport is not dumped`);
		return;
	}
	const parentNames = declaredNames(parentBody);
	const forkNames = declaredNames(forkBody);
	if (parentNames.join("\n") === forkNames.join("\n")) {
		console.log(`PASS  fork tools: the fork's first request declares up front the parent's ${parentNames.length} tools and no others`);
		return;
	}
	const added = forkNames.filter((name) => !parentNames.includes(name));
	const missing = parentNames.filter((name) => !forkNames.includes(name));
	const what = [added.length > 0 ? `adds ${added.join(", ")}` : "", missing.length > 0 ? `lacks ${missing.join(", ")}` : "", added.length + missing.length === 0 ? "orders them differently" : ""].filter(Boolean).join("; ");
	console.log(`FAIL  fork tools: the fork's first request ${what} (parent ${parentNames.length} tools, fork ${forkNames.length}); a tool the parent keeps behind tool_search must stay deferred in the fork`);
	failed = true;
}

check("the fork's first request", forkReplies[0].message.usage);
if (wire) checkTools(assistants(mainFile).filter(({ at }) => at <= spawn.at).length);
// The parent's own next request extends the same prompt, so it reads it too.
const next = assistants(mainFile).find(({ at }) => at > spawn.at);
if (next) check("the parent's next request after the fork", next.message.usage);
else {
	console.log("FAIL  fork: the parent sent no answered request after the fork");
	failed = true;
}
process.exit(failed ? 1 : 0);
