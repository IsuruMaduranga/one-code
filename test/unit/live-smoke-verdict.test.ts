import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

// The child reports both real event shapes over stdout. Only the allowed
// command's result status and the child's exit status vary between runs.
const fakePi = `
const [allowed, blocked] = process.argv.at(-1).split("First: ").at(-1).split(" Second: ");
const emit = (event) => console.log(JSON.stringify(event));
for (const [i, command] of [allowed, blocked].entries()) {
  const toolCallId = String(i);
  emit({ type: "tool_execution_start", toolName: "bash", toolCallId, args: { command } });
  const text = i === 0 ? "smoke-42 from-fixture" : 'denied by permission rule "Bash(rm:*)"';
  emit({ type: "tool_execution_end", toolName: "bash", toolCallId, isError: i === 1 || process.env.SMOKE_CASE === "tool error",
    result: { content: [{ type: "text", text }] } });
}
process.exitCode = process.env.SMOKE_CASE === "pi error" ? 23 : 0;
`;

it.each([
	["success", 0],
	["pi error", 1],
	["tool error", 1],
])("reports the live smoke result for %s", (scenario, status) => {
	const root = mkdtempSync(join(tmpdir(), "live-smoke-test-"));
	try {
		const script = join(root, "test", "e2e", "live-smoke.mjs");
		const cli = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
		mkdirSync(dirname(script), { recursive: true });
		mkdirSync(dirname(cli), { recursive: true });
		copyFileSync(resolve("test/e2e/live-smoke.mjs"), script);
		symlinkSync(resolve("test/e2e/lib"), join(dirname(script), "lib"), "junction");
		writeFileSync(cli, fakePi);
		const run = spawnSync(process.execPath, [script, "--shell", "bash"], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, PI_CODING_AGENT_DIR: root, SMOKE_CASE: String(scenario) },
		});
		expect(run.error).toBeUndefined();
		expect(run.status, run.stderr + run.stdout).toBe(status);
		expect(run.stdout).toContain(status === 0 ? "smoke: PASS" : "smoke: FAIL");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
