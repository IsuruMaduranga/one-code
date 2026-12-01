/**
 * The cache probe's read checks on synthetic runs: an errored request (the
 * provider's overload event, retried by pi-ai) is not a miss and its retry is
 * held to the last answered request, and the fork phase also checks the
 * parent's own next request after the fork.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	const run = (events: object[], wireResult = result) => {
		const head = { model: "probe", instructions: "system", tools: [{ name: "tool_search" }], input: [{ role: "user", content: "start" }] };
		const wire = join(dir, "wire.jsonl");
		const log = join(dir, "events.jsonl");
		const answered = (cacheRead: number) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 6000 - cacheRead, cacheWrite: 0, cacheRead } } });
		writeFileSync(wire, asJsonl([head, { ...head, input: [...head.input, wireResult] }]));
		writeFileSync(log, asJsonl([answered(0), ...events, answered(6000)]));
		return node("test/e2e/cache-probe.mjs", [wire, log, "--expect-load", "cron_list"]);
	};

	it("accepts the requested search, its result and its subsequent Responses declaration", () => {
		expect(run([start, end]).status).toBe(0);
	});

	it.each([
		{ reason: "no search", events: [] },
		{ reason: "an unrelated query", events: [{ ...start, args: { query: "select:read" } }, end] },
		{ reason: "another call's result", events: [start, { ...end, toolCallId: "other" }] },
		{ reason: "a failed result", events: [start, { ...end, isError: true }] },
		{ reason: "a result that added nothing", events: [start, { ...end, result: { details: { added: [] } } }] },
		{ reason: "a call on the wire without its output", events: [start, end], wireResult: { ...result, type: "function_call" } },
	])("rejects $reason despite a full cache read", ({ events, wireResult }) => {
		const check = run(events, wireResult);
		expect(check.status).toBe(1);
		expect(check.out).toContain("no successful tool_search for select:cron_list");
	});
});

describe("cache-probe fork check", () => {
	const usage = (input: number, cacheRead: number) => ({ input, output: 5, cacheRead, cacheWrite: 0 });
	const entry = (at: number, message: object) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", ...message } });
	const spawn = entry(1000, { stopReason: "toolUse", usage: usage(18700, 0), content: [{ type: "toolCall", name: "Agent" }] });
	const probe = (parentAfter: object[], forkRead = 18688, forkBefore: object[] = []) => {
		const sessions = join(dir, "sessions");
		const task = join(sessions, "session-1", "subagents", "task-1");
		mkdirSync(task, { recursive: true });
		writeFileSync(join(sessions, "main.jsonl"), asJsonl([spawn, ...parentAfter]));
		writeFileSync(join(task, "fork.jsonl"), asJsonl([spawn, ...forkBefore, entry(2000, { stopReason: "stop", usage: usage(300, forkRead), content: [] })]));
		return node("test/e2e/cache-probe-fork.mjs", [sessions, "--model", "openai-codex/probe-model"]);
	};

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
});
