/**
 * The cache probe's read checks on synthetic runs: an errored request (the
 * provider's overload event, retried by pi-ai) is not a miss and its retry is
 * held to the last answered request, and the fork phase also checks the
 * parent's own next request after the fork.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const asJsonl = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const node = (script: string, args: string[]) => {
	const result = spawnSync(process.execPath, [resolve(script), ...args], { encoding: "utf8" });
	return { status: result.status, out: result.stdout };
};

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cache-probe-read-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("cache-probe session read check with errored requests", () => {
	const head = { model: "probe-model", system: "system", tools: [{ name: "bash" }] };
	const turn = (n: number) => [
		{ role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "bash", input: { command: `echo ${n}` } }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: String(n) }] },
	];
	const first = [{ role: "user", content: "start" }];
	const second = [...first, ...turn(1)];
	const third = [...second, ...turn(2)];
	// Requests 2 and 4 error and are sent again as 3 and 5 (implicit caching: no writes).
	const wire = [first, second, second, third, third].map((messages) => ({ ...head, messages }));
	const answered = (input: number, cacheRead: number) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input, output: 5, cacheRead, cacheWrite: 0 } } });
	const errored = { type: "message_end", message: { role: "assistant", stopReason: "error", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } };
	const probe = (events: unknown[], args: string[] = []) => {
		writeFileSync(join(dir, "wire.jsonl"), asJsonl(wire));
		writeFileSync(join(dir, "events.jsonl"), asJsonl(events));
		return node("test/e2e/cache-probe.mjs", [join(dir, "wire.jsonl"), join(dir, "events.jsonl"), ...args]);
	};

	it("passes when each retry reads what the last answered request sent", () => {
		const result = probe([answered(18753, 0), errored, answered(242, 18688), errored, answered(162, 18816)]);
		expect(result.out).toContain("2 errored requests left out of the head and read checks");
		expect(result.out).not.toContain("FAIL");
		expect(result.status).toBe(0);
	});

	it.each([
		{ events: [], count: 0 },
		{ events: [answered(18753, 0)], count: 1 },
		{ events: [errored, answered(18753, 0)], count: 1 },
	])("fails when the event stream has only $count answered usage rows", ({ events, count }) => {
		const result = probe(events);
		expect(result.status).toBe(1);
		expect(result.out).toContain(`only ${count} answered assistant usage row(s)`);
	});

	it("rejects unusable token counts even when both replies have usage objects", () => {
		const missingCounts = { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: {} } };
		const result = probe([missingCounts, answered(0, 0)]);
		expect(result.status).toBe(1);
		expect(result.out).toContain("assistant reply 1 has no usable prompt token counts");
		expect(result.out).toContain("assistant reply 2 has no usable prompt token counts");
	});

	it("requires usage for a completed reply between two measured replies", () => {
		const unmeasured = { type: "message_end", message: { role: "assistant", stopReason: "toolUse" } };
		const result = probe([answered(18753, 0), unmeasured, answered(162, 18816)]);
		expect(result.status).toBe(1);
		expect(result.out).toContain("assistant reply 2 has no usable prompt token counts");
		expect(result.out).not.toContain("miss of");
	});

	it("still measures two answered replies when an SDK retry adds a wire request", () => {
		const result = probe([answered(18753, 0), answered(242, 18688)]);
		expect(result.status).toBe(0);
		expect(result.out).toContain("5 requests dumped but 2 assistant replies seen");
	});

	it.each(["aborted", "error"])("fails when the last reply is %s after a measured cache hit", (stopReason) => {
		const usage = stopReason === "aborted" ? errored.message.usage : undefined;
		const terminal = { type: "message_end", message: { role: "assistant", stopReason, usage } };
		const result = probe([answered(18753, 0), answered(242, 18688), terminal]);
		expect(result.status).toBe(1);
		expect(result.out).toContain(`last assistant reply ended with ${stopReason}`);
	});

	it("fails a retry that misses, naming the answered request it should have read", () => {
		const result = probe([answered(18753, 0), errored, answered(18930, 0), errored, answered(162, 18816)]);
		expect(result.out).toContain("request 3 read 0 cached tokens");
		expect(result.out).toContain("of what request 1 sent");
		expect(result.status).toBe(1);
	});

	it.each(["typo", "-1", "Infinity", "", "0.5"])("rejects an invalid cache tolerance %j", (slack) => {
		expect(probe([answered(18753, 0), answered(18930, 0)], ["--slack", slack]).status).toBe(2);
	});
});

describe("cache-probe expected tool load", () => {
	const start = { type: "tool_execution_start", toolName: "tool_search", toolCallId: "call|item", args: { query: "select:cron_list" } };
	const end = { type: "tool_execution_end", toolName: "tool_search", toolCallId: start.toolCallId, result: { details: { added: ["cron_list"] } } };
	const result = { type: "tool_search_output", call_id: "call", tools: [{ name: "cron_list" }] };
	const responsesRequests = (wireResult = result) => {
		const head = { model: "probe", instructions: "system", tools: [{ name: "tool_search" }], input: [{ role: "user", content: "start" }] };
		return [head, { ...head, input: [...head.input, wireResult] }];
	};
	const run = (events: object[], requests: object[] = responsesRequests()) => {
		const wire = join(dir, "wire.jsonl");
		const log = join(dir, "events.jsonl");
		const answered = (cacheRead: number) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 6000 - cacheRead, cacheWrite: 0, cacheRead } } });
		writeFileSync(wire, asJsonl(requests));
		writeFileSync(log, asJsonl([answered(0), ...events, answered(6000)]));
		return node("test/e2e/cache-probe.mjs", [wire, log, "--expect-load", "cron_list"]);
	};

	it("accepts the requested search, its result and its subsequent Responses declaration", () => {
		expect(run([start, end]).status).toBe(0);
	});

	it.each(["select: cron_list", " SELECT:CronList "])("accepts %j when it selects the requested tool", (query) => {
		expect(run([{ ...start, args: { query } }, end]).status).toBe(0);
	});

	it("requires the Anthropic tool reference in each copy of the matched result", () => {
		const head = { model: "probe", tools: [{ name: "tool_search" }, { name: "cron_list", defer_loading: true }], messages: [{ role: "user", content: "start" }] };
		const reference = { type: "tool_reference", tool_name: "cron_list" };
		const output = { type: "tool_result", tool_use_id: "call", content: [reference] };
		const frame = (block: object) => ({ ...head, messages: [...head.messages, { role: "user", content: [block] }] });
		const good = frame(output);
		expect(run([start, end], [head, good]).status).toBe(0);
		for (const bad of [
			frame({ ...output, content: [{ type: "text", text: "Loaded" }] }),
			frame({ ...output, content: [{ ...reference, tool_name: "read" }] }),
			frame({ ...output, is_error: true }),
		]) {
			expect(run([start, end], [head, bad, good]).out).toContain("FAIL  request 2's tool_search result does not expose cron_list");
			expect(run([start, end], [head, good, bad]).status).toBe(1);
		}
	});

	it("requires a matched Responses search output to carry the requested tool", () => {
		const frames = responsesRequests({ ...result, tools: [{ name: "read" }] }).map((body) => ({ ...body, tools: [...body.tools, { name: "cron_list" }] }));
		expect(run([start, end], frames).status).toBe(1);
	});

	it.each([
		{ reason: "no search", events: [] },
		{ reason: "an unrelated query", events: [{ ...start, args: { query: "select:read" } }, end] },
		{ reason: "a search for extra tools", events: [{ ...start, args: { query: "select:cron_list,read" } }, end] },
		{ reason: "another call's result", events: [start, { ...end, toolCallId: "other" }] },
		{ reason: "a failed result", events: [start, { ...end, isError: true }] },
		{ reason: "a result that added nothing", events: [start, { ...end, result: { details: { added: [] } } }] },
		{ reason: "a call on the wire without its output", events: [start, end], wireResult: { ...result, type: "function_call" } },
	])("rejects $reason despite a full cache read", ({ events, wireResult }) => {
		const check = run(events, responsesRequests(wireResult));
		expect(check.status).toBe(1);
		expect(check.out).toContain("no successful tool_search for select:cron_list");
	});
});

describe("cache-probe fork check", () => {
	const usage = (input: number, cacheRead: number) => ({ input, output: 5, cacheRead, cacheWrite: 0 });
	const entry = (at: number, message: object) => ({ type: "message", id: `e-${at}`, timestamp: new Date(at).toISOString(), message: { role: "assistant", responseId: `r-${at}`, ...message } });
	const parentBody = { input: [{ type: "additional_tools", tools: [{ name: "bash" }] }, { role: "user", content: "start" }] };
	const next = entry(3000, { stopReason: "stop", usage: usage(400, 18688), content: [] });
	const fixture = ({ parentAfter = [next], forkRead = 18688, forkBefore = [], parentWire = parentBody, childBody = parentBody, agent = "fork", earlierFrames = [] }: {
		parentAfter?: object[]; forkRead?: number; forkBefore?: object[]; parentWire?: object; childBody?: object; agent?: string;
		earlierFrames?: Array<{ responseId: string; body: object }>;
	} = {}) => {
		const sessions = join(dir, "sessions");
		const task = join(sessions, "session-1", "subagents", "task-1");
		const main = join(sessions, "main.jsonl"), child = join(task, "fork.jsonl");
		mkdirSync(task, { recursive: true });
		const spawn = entry(1000, { stopReason: "toolUse", usage: usage(18700, 0), content: [{ type: "toolCall", name: "Agent", id: "call", arguments: { subagent_type: agent } }] });
		const result = entry(2500, { role: "toolResult", toolCallId: "call", toolName: "Agent", details: { agentRuns: [{ agent, taskId: "task-1", sessionFile: child }] } });
		writeFileSync(main, asJsonl([{ type: "session", id: "session-1" }, spawn, result, ...parentAfter]));
		writeFileSync(child, asJsonl([{ type: "session", id: "fork-1", parentSession: main }, spawn, ...forkBefore, entry(2000, { stopReason: "stop", usage: usage(300, forkRead), content: [] })]));
		const wire = join(dir, "fork-wire.jsonl"), responses = join(dir, "responses.jsonl");
		const frames = [...earlierFrames, { responseId: "r-1000", body: parentWire }, { responseId: "r-2000", body: childBody },
			{ responseId: "r-3000", body: { ...parentBody, input: [...parentBody.input, { role: "tool", content: "fork result" }] } }];
		writeFileSync(wire, asJsonl(frames.map((frame) => frame.body)));
		writeFileSync(responses, asJsonl(frames.map(({ body, responseId }, i) => ({
			dump: wire, line: i + 1, responseId, bodySha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
		}))));
		return { main, child, wire, responses, run: (model = "openai-codex/probe-model", inputWire = wire) => node("test/e2e/cache-probe-fork.mjs", [sessions, "--model", model, "--wire", inputWire, "--responses", responses]) };
	};
	const probe = (parentAfter: object[], forkRead?: number, forkBefore?: object[]) => fixture({ parentAfter, forkRead, forkBefore }).run();

	it("passes when the fork and the parent's next request both read the parent's prompt", () => {
		const result = probe([entry(3000, { stopReason: "stop", usage: usage(400, 18688), content: [] })]);
		expect(result.out).toContain("PASS  fork: the fork's first request read 18688");
		expect(result.out).toContain("PASS  fork: the parent's next request after the fork read 18688");
		expect(result.status).toBe(0);
	});

	it("fails when the parent's next request misses although the fork read", () => {
		const result = probe([entry(3000, { stopReason: "stop", usage: usage(13300, 5760), content: [] })]);
		expect(result.out).toContain("PASS  fork: the fork's first request");
		expect(result.out).toContain("FAIL  fork: the parent's next request after the fork read 5760");
		expect(result.status).toBe(1);
	});

	it("skips an errored parent reply and checks its retry", () => {
		const result = probe([
			entry(3000, { stopReason: "error", usage: usage(0, 0), content: [] }),
			entry(3500, { stopReason: "stop", usage: usage(400, 18688), content: [] }),
		]);
		expect(result.out).toContain("PASS  fork: the parent's next request after the fork read 18688");
		expect(result.status).toBe(0);
	});

	it("skips an errored first reply of the fork and checks its retry", () => {
		const result = probe([entry(3000, { stopReason: "stop", usage: usage(400, 18688), content: [] })], 18688, [entry(1500, { stopReason: "error", usage: usage(0, 0), content: [] })]);
		expect(result.out).toContain("PASS  fork: the fork's first request read 18688");
		expect(result.status).toBe(0);
	});

	it("fails when the parent sends nothing after the fork", () => {
		const result = probe([]);
		expect(result.out).toContain("FAIL  fork: the parent sent no answered request after the fork");
		expect(result.status).toBe(1);
	});

	it("rejects an ordinary child even when it reads the parent's cache", () => {
		const check = fixture({ agent: "general-purpose" }).run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("never requested a fork");
	});

	it("checks a tool-less fork even when the parent's continuation has all its tools", () => {
		const check = fixture({ childBody: { input: [{ role: "user", content: "fork" }] } }).run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("first request lacks bash");
	});

	it("uses the requested fork's usage when an ordinary sibling answered earlier", () => {
		const capture = fixture({ forkRead: 0 });
		const sibling = join(dir, "sessions", "session-1", "subagents", "earlier");
		mkdirSync(sibling);
		writeFileSync(join(sibling, "other.jsonl"), asJsonl([
			{ type: "session", id: "ordinary" }, entry(1500, { usage: usage(400, 18688), content: [] }),
		]));
		const check = capture.run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("the fork's first request read 0");
	});

	it("checks a continuation against the spawning response and preserves OpenRouter's routing warning", () => {
		const check = fixture({ forkRead: 0, childBody: { previous_response_id: "r-1000", input: [{ type: "function_call_output", call_id: "call" }] } }).run("openrouter/probe");
		expect(check.status).toBe(0);
		expect(check.out).toContain("WARN  fork:");
		expect(check.out).toContain("identified continuation frame");
	});

	it("checks new eager tools in an identified WebSocket continuation", () => {
		const check = fixture({ childBody: { previous_response_id: "r-1000", input: [{ type: "additional_tools", tools: [{ name: "extra" }] }] } }).run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("adds extra");
	});

	it.each([
		{ predecessor: "initial", status: 0 },
		{ predecessor: "missing", status: 1 },
		{ predecessor: "middle", status: 1 },
		{ predecessor: "r-3000", status: 1 },
	])("follows the spawning parent's continuation chain through $predecessor", ({ predecessor, status }) => {
		const check = fixture({
			earlierFrames: [
				{ responseId: "initial", body: { ...parentBody, tools: [{ name: "old-top-level" }] } },
				{ responseId: "middle", body: { previous_response_id: predecessor, input: [{ type: "additional_tools", tools: [{ name: "read" }] }] } },
			],
			parentWire: { previous_response_id: "middle", input: [] },
			childBody: { previous_response_id: "r-1000", input: [] },
		}).run();
		expect(check.status).toBe(status);
		expect(check.out).toContain(status === 0 ? "parent's 2 tools and no others (identified continuation frame)" : "INCONCLUSIVE");
	});

	it("does not inherit a missing top-level tools field from the parent frame", () => {
		const check = fixture({ parentWire: { tools: [{ name: "bash" }], input: [] }, childBody: { previous_response_id: "r-1000", input: [] } }).run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("first request lacks bash");
	});

	it("reports a partial frame for another response as inconclusive", () => {
		const check = fixture({ childBody: { previous_response_id: "unrelated", input: [] } }).run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("INCONCLUSIVE");
	});

	it.each(["identical copy", "different file", "original missing"])("binds a legacy generation receipt to its original dump for %s", (variant) => {
		const capture = fixture();
		const oldReceipts = readFileSync(capture.responses, "utf8").trim().split("\n").map((line) => {
			const { dump, responseId, line: position } = JSON.parse(line);
			return { dump, line: position, headers: { "x-generation-id": responseId } };
		});
		writeFileSync(capture.responses, asJsonl(oldReceipts));
		const destination = join(dir, "relocated");
		mkdirSync(destination);
		const copy = join(destination, "fork-wire.jsonl");
		const original = readFileSync(capture.wire, "utf8");
		writeFileSync(copy, variant === "different file" ? original.replaceAll('"bash"', '"read"') : original);
		if (variant === "original missing") rmSync(capture.wire);
		const check = capture.run("openrouter/probe", copy);
		expect(check.status).toBe(variant === "identical copy" ? 0 : 1);
		expect(check.out).toContain(variant === "identical copy" ? "PASS  fork tools:" : "INCONCLUSIVE");
	});

	it.each(["missing wire line", "unrelated receipt", "ambiguous receipt", "missing session", "different parent", "parent reply ID"])("reports %s as inconclusive", (problem) => {
		const capture = fixture();
		const receipts = readFileSync(capture.responses, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		if (problem === "missing wire line") {
			const wire = readFileSync(capture.wire, "utf8").trim().split("\n");
			writeFileSync(capture.wire, [wire[0], wire[2]].join("\n"));
		} else if (problem === "unrelated receipt") {
			writeFileSync(capture.responses, asJsonl([receipts[0], receipts[2]]));
		} else if (problem === "ambiguous receipt") {
			writeFileSync(capture.responses, asJsonl([...receipts, receipts[1]]));
		} else if (problem === "missing session") {
			rmSync(capture.child);
		} else {
			const child = readFileSync(capture.child, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			if (problem === "different parent") child[0].parentSession = "ordinary.jsonl";
			else child.at(-1).message.responseId = "r-3000";
			writeFileSync(capture.child, asJsonl(child));
		}
		const check = capture.run();
		expect(check.status).toBe(1);
		expect(check.out).toContain("INCONCLUSIVE");
	});
});
