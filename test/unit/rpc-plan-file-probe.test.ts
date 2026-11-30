import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it.each([
	["relative path", 0],
	["absolute path", 0],
	["file URL", 0],
	["physical path via a linked project", 0],
	["no attempted write", 2],
	["different call ID", 2],
	["different directory", 2],
	["unrelated tool error", 2],
	["successful tool result", 2],
])("checks the denied plan-mode write for %s", (scenario, status) => {
	const root = mkdtempSync(join(tmpdir(), "rpc-plan-test-"));
	try {
		const project = join(root, "project with spaces");
		const plans = join(root, ".onecode", "plans");
		mkdirSync(project);
		const workdir = scenario === "physical path via a linked project" ? join(root, "link") : project;
		if (workdir !== project) symlinkSync(project, workdir, "junction");
		mkdirSync(plans, { recursive: true });
		const plan = join(plans, "one-two-three.md");
		writeFileSync(plan, "# E2E plan marker 7431");
		let path = "./blocked.txt";
		if (scenario === "absolute path") path = join(project, "blocked.txt");
		if (scenario === "file URL") path = pathToFileURL(join(project, "blocked.txt")).href;
		if (workdir !== project) path = join(realpathSync(workdir), "blocked.txt");
		if (scenario === "different directory") path = "elsewhere/blocked.txt";
		const denial = "You are in plan mode: only read-only tools may run, and edit/write are limited to the plan file.";
		const write = [
			{ type: "tool_execution_start", toolName: "write", toolCallId: "ordinary", args: { path, content: "x" } },
			{ type: "tool_execution_end", toolName: "write", toolCallId: scenario === "different call ID" ? "other" : "ordinary",
				isError: scenario !== "successful tool result", result: { content: [{ type: "text", text: scenario === "unrelated tool error" ? "Invalid arguments" : denial }] } },
		];
		const events = [
			{ type: "tool_execution_end", toolName: "enter_plan_mode", toolCallId: "plan", isError: false, result: { details: { planFilePath: plan } } },
			...(scenario === "no attempted write" ? [] : write),
			{ type: "agent_end" },
		];
		// Launch a real JSONL child in place of the pi executable on every platform.
		const child = `process.stdin.once("data", () => process.stdout.write(${JSON.stringify(events.map((event) => JSON.stringify(event)).join("\n") + "\n")}));`;
		const preload = join(root, "pi-fixture.mjs");
		writeFileSync(preload, `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (name, args, options) => name === "pi" ? spawn(process.execPath, ["-e", ${JSON.stringify(child)}], options) : spawn(name, args, options);
syncBuiltinESMExports();
`);
		const run = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, resolve("test/e2e/rpc-plan-file-test.mjs"), workdir], {
			encoding: "utf8", timeout: 15_000, env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root },
		});
		expect(run.error).toBeUndefined();
		expect(run.status, run.stdout + run.stderr).toBe(status);
		expect(run.stdout).toContain("PASS plan file written");
		if (status === 2) expect(run.stdout).toContain("FAIL plan mode denied the write to blocked.txt");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
