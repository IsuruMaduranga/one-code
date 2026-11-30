import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it.each([
	["golden-requests.mjs", "anthropic-frontier", ["--dir", tmpdir()]],
	["exit-probe.mjs", "rpc-stdin", []],
] as const)("rejects an unknown name before %s starts any selected case", (file, valid, args) => {
	const result = spawnSync(process.execPath, [resolve("test/e2e", file), ...args, "--only", `${valid},missing-case`], { encoding: "utf8" });
	expect(result.status).toBe(2);
	expect(result.stderr).toContain('Unknown --only name "missing-case"');
	expect(result.stdout).toBe("");
});

it.each(["not-a-case", ""])("rejects the case filter %j combined with the golden sweep, which would ignore it", (only) => {
	const result = spawnSync(process.execPath, [resolve("test/e2e/golden-requests.mjs"), "--sweep", `--only=${only}`], { encoding: "utf8" });
	expect(result.status).toBe(2);
	expect(result.stderr).toContain("--only does not apply to --sweep");
	expect(result.stdout).toBe("");
});

it("fails an empty provider selection before the cache matrix reports success", () => {
	const result = spawnSync("bash", [resolve("test/e2e/cache-probe-matrix.sh")], {
		env: { ...process.env, CACHE_PROBE_ONLY: "unmatched-matrix-leg" },
		encoding: "utf8",
	});
	expect(result.status).toBe(2);
	expect(result.stderr).toContain("No cache probe matches");
});
