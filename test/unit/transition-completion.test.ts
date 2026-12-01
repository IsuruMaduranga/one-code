import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

type End = { stopReason: string; hasAnswer?: boolean; errorMessage?: string; retried?: boolean; compacted?: boolean; usage?: { cacheRead: number; cacheWrite: number } };
type Step = { requests: number; ends?: End[]; base?: string; systems?: string[] };
const stop: End = { stopReason: "stop", hasAnswer: true };
const error: End = { stopReason: "error", errorMessage: "failure before another reply" };

function check(steps: Step[]) {
	const dir = mkdtempSync(join(tmpdir(), "transition-completion-"));
	try {
		const wire: string[] = [];
		const records = steps.map(({ requests, ends, base, systems }, index) => {
			const wireStart = wire.length;
			for (let i = 0; i < requests; i++) {
				wire.push(JSON.stringify({ model: "fixture", system: systems?.[i], messages: [{ role: "user", content: "answer" }] }));
			}
			return { label: `step-${index}`, epoch: base === undefined, base, wireStart, wireEnd: wire.length, ends };
		});
		writeFileSync(join(dir, "steps.json"), JSON.stringify({ steps: records }));
		writeFileSync(join(dir, "wire.jsonl"), wire.join("\n"));
		writeFileSync(join(dir, "wire.meta.jsonl"), wire.map(() => '{"session":true}').join("\n"));
		const result = spawnSync(process.execPath, [resolve("test/e2e/transition-check.mjs"), dir], { encoding: "utf8" });
		expect(result.error).toBeUndefined();
		return { status: result.status, output: result.stdout + result.stderr };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

it.each([
	["no assistant events", []],
	["missing completion data", undefined],
	["only a tool call", [{ stopReason: "toolUse" }]],
	["an abort after an earlier stop", [stop, { stopReason: "aborted" }]],
	["a truncated reply", [{ stopReason: "length" }]],
	["a stop with no answer text", [{ stopReason: "stop", hasAnswer: false }]],
	["a stop without text evidence", [{ stopReason: "stop" }]],
	["an unsuccessful retry", [{ ...error, retried: true }, error]],
] as const)("rejects a step with %s even when another step completed", (_scenario, ends) => {
	const result = check([{ requests: 1, ends: [stop] }, { requests: 2, ends: ends && [...ends] }]);
	expect(result.status, result.output).toBe(1);
	expect(result.output).toMatch(/FAIL step-1\s+ok\s+the prompt did not reach a completed assistant answer/);
});

it("accepts a tool round, a transport retry and a pi retry that finished", () => {
	const result = check([
		{ requests: 2, ends: [{ stopReason: "toolUse" }, stop] },
		{ requests: 2, ends: [stop] },
		{ requests: 2, ends: [{ ...error, retried: true }, stop] },
	]);
	expect(result.status, result.output).toBe(0);
});

it("still rejects an error for which pi did not report a retry", () => {
	const result = check([{ requests: 2, ends: [error, stop] }]);
	expect(result.status).toBe(1);
	expect(result.output).toContain(error.errorMessage);
});

it("starts a new cache epoch after a recorded overflow compaction and completed retry", () => {
	const result = check([
		{ requests: 1, ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 4000 } }], systems: ["before"] },
		{ requests: 2, base: "step-0", ends: [{ ...error, retried: true, compacted: true }, { ...stop, usage: { cacheRead: 0, cacheWrite: 30 } }], systems: ["before", "after"] },
	]);
	expect(result.status, result.output).toBe(0);
});

it.each([[0, 1], [4000, 0]])("checks a cache read of %i after a transport retry", (cacheRead, status) => {
	const result = check([
		{ requests: 2, ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 4000 } }] },
		{ requests: 2, base: "step-0", ends: [
			{ ...error, retried: true, usage: { cacheRead: 0, cacheWrite: 0 } },
			{ ...stop, usage: { cacheRead, cacheWrite: 0 } },
		] },
	]);
	expect(result.status, result.output).toBe(status);
	if (status === 1) expect(result.output).toContain("read 0, expected at least 3968");
});

it.each([
	{ usage: { cacheRead: 4000, cacheWrite: 0 }, status: 0, diagnostic: "PASS" },
	{ usage: { cacheRead: 0, cacheWrite: 5000 }, status: 1, diagnostic: "read 0, expected at least 3968" },
	{ usage: undefined, status: 1, diagnostic: "lacks valid cache read and write counts" },
])("checks the fork's next answer against its zero-write parent when it has usage $usage", ({ usage, status, diagnostic }) => {
	const result = check([
		{ requests: 1, ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 4000 } }] },
		{ requests: 1, base: "step-0", ends: [{ ...stop, usage: { cacheRead: 4000, cacheWrite: 0 } }] },
		{ requests: 1, ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 100 } }] },
		{ requests: 1, base: "step-1", ends: [{ ...stop, usage }] },
	]);
	expect(result.status, result.output).toBe(status);
	expect(result.output).toContain(diagnostic);
});

it("allows an implicit cache to read zero in a new epoch with no measured write", () => {
	const result = check([
		{ requests: 1, ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 4000 } }] },
		{ requests: 1, ends: [{ ...stop, usage: { cacheRead: 4000, cacheWrite: 0 } }] },
		{ requests: 1, base: "step-1", ends: [{ ...stop, usage: { cacheRead: 0, cacheWrite: 0 } }] },
	]);
	expect(result.status, result.output).toBe(0);
});

it("rejects a run with no recorded steps", () => {
	const result = check([]);
	expect(result.status).toBe(1);
	expect(result.output).toContain("no prompted steps were recorded");
});
