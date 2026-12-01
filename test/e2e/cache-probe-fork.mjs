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
 *   node test/e2e/cache-probe-fork.mjs <session-dir> --model <provider/model> --wire <dump> --responses <receipts>
 *
 * Reads the run's session files: the main session (top level) and the fork's
 * (`<session id>/subagents/<task>/`). The parent's request is its reply that called
 * Agent with subagent_type fork. That call's result identifies the child's
 * session file. Its first answered reply after the copied spawn belongs to the fork.
 * The fork must read the parent's whole prompt, less one
 * implicit-cache block (`DEFAULT_BLOCK`, as the other probes allow), and so
 * must the parent's own next request after the fork. On OpenAI's models with
 * explicit breakpoints that holds only because the context message after the
 * first user message carries one (findings §95): without it the parent's
 * first request caches only up to the user message.
 * A miss is a FAIL, except on OpenRouter, which can route either request to
 * another upstream host than the parent's: a WARN there.
 *
 * The fork's first request must also declare up front the parent's tools and no others, by
 * name and order (entries sent with `defer_loading` aside). A tool the fork adds goes after the parent's, ahead of the prompt on
 * a provider that renders tools first, and the cache misses from there: the
 * read check cannot tell that from a routing miss on OpenRouter, so this one
 * fails on every provider. The reply IDs in the two session files identify the
 * corresponding wire lines through their response receipts. A WebSocket delta
 * inherits the tools of the response it continues. Missing or ambiguous evidence
 * is inconclusive and exits nonzero.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { DEFAULT_BLOCK } from "./cache-hosts.mjs";

const args = process.argv.slice(2);
const dir = args[0];
const modelAt = args.indexOf("--model");
const model = modelAt >= 0 ? args[modelAt + 1] ?? "" : "";
const wireAt = args.indexOf("--wire");
const wire = wireAt >= 0 ? args[wireAt + 1] ?? "" : "";
const responseAt = args.indexOf("--responses");
const responses = responseAt >= 0 ? args[responseAt + 1] : undefined;
if (!dir) {
	console.error("usage: cache-probe-fork.mjs <session-dir> --model <provider/model> --wire <dump.jsonl> --responses <receipts.jsonl>");
	process.exit(2);
}

/** The .jsonl files directly in `folder`. */
function jsonlIn(folder) {
	try {
		return readdirSync(folder, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
			.map((entry) => join(folder, entry.name));
	} catch {
		return [];
	}
}

const prompt = (usage) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
const fail = (text) => {
	console.log(`FAIL  fork: ${text}`);
	process.exit(1);
};
const inconclusive = (text) => {
	console.log(`INCONCLUSIVE  fork: ${text}`);
	process.exit(1);
};
const fileName = (path) => typeof path === "string" ? basename(path.replaceAll("\\", "/")) : undefined;
const segment = (name) => typeof name === "string" && name && name !== "." && name !== ".." && fileName(name) === name;
const lines = (text) => text.split(/\r?\n/).filter((line) => line.trim());
function rows(path) {
	try { return lines(readFileSync(path, "utf8")).map((line) => JSON.parse(line)); }
	catch { inconclusive(`cannot read complete JSON records from ${path}`); }
}
const answered = ({ message }) => message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";

const mainFiles = jsonlIn(dir);
if (mainFiles.length === 0) fail(`no main session file in ${dir}`);
if (mainFiles.length > 1) fail(`${mainFiles.length} main session files in ${dir}: one run per session dir`);
const mainFile = mainFiles[0];
const main = rows(mainFile);
const spawns = main.filter(answered).flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : [])
	.filter((block) => block?.type === "toolCall" && block.name === "Agent" && typeof block.arguments?.subagent_type === "string" && block.arguments.subagent_type.toLowerCase() === "fork")
	.map((call) => ({ entry, call })));
if (!spawns.length) fail("the parent never requested a fork");
if (spawns.length !== 1) inconclusive(`the parent requested ${spawns.length} forks`);
const [{ entry: spawn, call }] = spawns;
const afterSpawn = main.slice(main.indexOf(spawn) + 1);
const result = afterSpawn.find(({ message }) => message?.role === "toolResult" && message.toolName === "Agent" && message.toolCallId === call.id);
const agentRuns = result?.message.details?.agentRuns;
const runs = Array.isArray(agentRuns) ? agentRuns.filter((run) => run?.agent === "fork") : [];
if (!call.id || !spawn.id || main[0].type !== "session" || !segment(main[0].id) || runs.length !== 1 || !segment(runs[0].taskId)) inconclusive("the Agent result does not identify one fork session");
const childFile = jsonlIn(join(dir, main[0].id, "subagents", runs[0].taskId)).find((file) => basename(file) === fileName(runs[0].sessionFile));
if (!childFile) inconclusive("the requested fork's session file is missing");
const child = rows(childFile);
const copiedSpawn = child.findIndex((entry) => entry.id === spawn.id && entry.message?.responseId === spawn.message.responseId);
if (child[0]?.type !== "session" || !child[0].id || child[0].id === main[0].id || fileName(child[0].parentSession) !== basename(mainFile) || copiedSpawn < 0) inconclusive("the child session does not identify its parent and copied fork call");
const first = child.slice(copiedSpawn + 1).find(answered);
if (!first) fail("no answered request in the requested fork session");
if (!first.message.responseId || main.some(({ message }) => message?.responseId === first.message.responseId)) inconclusive("the fork's first reply has no distinct response ID of its own");

const parent = spawn.message.usage;
if (!parent || !prompt(parent)) inconclusive("the spawning reply has no prompt usage");
const parentPrompt = prompt(parent);
const floor = parentPrompt - DEFAULT_BLOCK;
const routed = model.startsWith("openrouter/");
let failed = false;
/** One read check against the parent's prompt: PASS, or a WARN on OpenRouter (it may route to another host), or a FAIL. */
function check(who, usage) {
	if (!Number.isFinite(usage?.cacheRead)) inconclusive(`${who} has no cache-read usage`);
	const read = usage.cacheRead;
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

function checkTools() {
	if (!wire || !responses) inconclusive("the wire dump and response receipts are needed to identify the fork request");
	let captured;
	try { captured = readFileSync(wire); } catch { inconclusive(`cannot read the wire dump ${wire}`); }
	const bodies = lines(captured.toString("utf8"));
	const receipts = rows(responses);
	// A legacy generation ID identifies a line in the original dump. An archive
	// may move, but a different file can have the same basename and line count.
	let matchedOriginal;
	function matchesLegacyDump(original) {
		if (typeof original !== "string" || !isAbsolute(original)) return false;
		if (original === matchedOriginal) return true;
		const positions = receipts.filter((r) => r.dump === original).map((r) => r.line).sort((a, b) => a - b);
		if (positions.length !== bodies.length || !positions.every((line, i) => line === i + 1)) return false;
		try {
			const stat = statSync(original);
			if (!stat.isFile() || stat.size !== captured.length || !readFileSync(original).equals(captured)) return false;
		} catch { return false; }
		matchedOriginal = original;
		return true;
	}
	function frameFor(id, who, before = Infinity) {
		const found = receipts.filter((r) => id && (r.responseId ?? r.headers?.["x-generation-id"]) === id);
		if (found.length !== 1) inconclusive(`no unique response receipt identifies ${who}`);
		const [receipt] = found;
		if (!Number.isSafeInteger(receipt.line) || receipt.line < 1 || receipt.line >= before) inconclusive(`the response chain for ${who} has an invalid or out-of-order wire line`);
		const raw = bodies[receipt.line - 1];
		if (!raw || (receipt.bodySha256 ? createHash("sha256").update(raw).digest("hex") !== receipt.bodySha256 : !matchesLegacyDump(receipt.dump))) {
			inconclusive(`the captured wire line for ${who} is missing or does not match its receipt`);
		}
		let body;
		try { body = JSON.parse(raw); } catch { inconclusive(`the captured wire line for ${who} is incomplete`); }
		if (!Array.isArray(body?.messages) && !Array.isArray(body?.input)) inconclusive(`the captured wire line for ${who} has no request input`);
		return { body, line: receipt.line };
	}
	const parentFrame = frameFor(spawn.message.responseId, "the spawning parent request");
	const forkFrame = frameFor(first.message.responseId, "the fork's first request");
	if (forkFrame.line <= parentFrame.line) inconclusive("the fork's first request does not follow the spawning parent on the wire");
	const forkBody = forkFrame.body;
	let parentBody = parentFrame.body;
	if (parentBody.previous_response_id !== undefined) {
		const inputs = [];
		let frame = parentFrame;
		for (;;) {
			if (!Array.isArray(frame.body?.input)) inconclusive("the parent continuation chain lacks its Responses input");
			inputs.push(frame.body.input);
			if (frame.body.previous_response_id === undefined) break;
			frame = frameFor(frame.body.previous_response_id, "a parent continuation predecessor", frame.line);
		}
		parentBody = { ...parentBody, input: inputs.reverse().flat() };
	}
	const parentNames = declaredNames(parentBody);
	if (!parentNames.length) inconclusive("the parent capture contains no eager tool declarations");
	const partial = forkBody.previous_response_id !== undefined;
	if (partial && forkBody.previous_response_id !== spawn.message.responseId) inconclusive("the fork's partial frame does not continue the spawning parent's response");
	// pi-ai shortens only input on a WebSocket continuation. Top-level tools
	// still belong to the current frame; earlier additional_tools are inherited.
	if (partial && (!Array.isArray(parentBody.input) || !Array.isArray(forkBody.input))) inconclusive("the partial frame lacks its Responses input");
	const inherited = partial ? { ...forkBody, input: [...parentBody.input, ...forkBody.input] } : forkBody;
	const forkNames = declaredNames(inherited);
	if (parentNames.join("\n") === forkNames.join("\n")) {
		console.log(`PASS  fork tools: the fork's first request declares up front the parent's ${parentNames.length} tools and no others${partial ? " (identified continuation frame)" : ""}`);
		return;
	}
	const added = forkNames.filter((name) => !parentNames.includes(name));
	const missing = parentNames.filter((name) => !forkNames.includes(name));
	const what = [added.length > 0 ? `adds ${added.join(", ")}` : "", missing.length > 0 ? `lacks ${missing.join(", ")}` : "", added.length + missing.length === 0 ? "orders them differently" : ""].filter(Boolean).join("; ");
	console.log(`FAIL  fork tools: the fork's first request ${what} (parent ${parentNames.length} tools, fork ${forkNames.length}); a tool the parent keeps behind tool_search must stay deferred in the fork`);
	failed = true;
}

check("the fork's first request", first.message.usage);
// The parent's own next request extends the same prompt, so it reads it too.
const next = afterSpawn.slice(afterSpawn.indexOf(result) + 1).find(answered);
if (next) check("the parent's next request after the fork", next.message.usage);
else {
	console.log("FAIL  fork: the parent sent no answered request after the fork");
	failed = true;
}
checkTools();
process.exit(failed ? 1 : 0);
