import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

// Exercise the real RPC parser and verdict over a pipe. Each prompt receives its
// expected completion. Only the process table and its availability change.
const fakePi = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const marker = JSON.parse(line).message.match(/(?:FG|FORK|WT|BG|MSG|STEER)-MARK-\\d+/)[0];
  console.log(JSON.stringify({ type: "agent_start" }));
  console.log(JSON.stringify({ type: "message_end", message: { role: "custom", customType: "subagent-result", content: "<result>" + marker + "</result>" } }));
  console.log(JSON.stringify({ type: "agent_settled" }));
});
`;
const preload = `
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawn, execFileSync } = cp;
let rootPid;
let unavailable = false;
let dispatched = false;
cp.spawn = (cmd, args, opts) => {
  if (cmd !== "pi") return spawn(cmd, args, opts);
  const child = spawn(process.execPath, [process.env.FIXTURE_PI], opts);
  rootPid = child.pid;
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (line, ...rest) => {
    dispatched = true;
    unavailable = process.env.SAMPLE_CASE === "after scenarios only" ||
      (process.env.SAMPLE_CASE === "one unobserved scenario" && line.includes("WT-MARK-3"));
    return write(line, ...rest);
  };
  return child;
};
cp.execFileSync = (cmd, args, opts) => {
  if (cmd !== "ps") return execFileSync(cmd, args, opts);
  if (process.env.SAMPLE_CASE === "unsupported") throw new Error("unexpected ps invocation");
  if (process.env.SAMPLE_CASE === "failed") throw new Error("ps failed");
  if (process.env.SAMPLE_CASE === "empty" || unavailable) return "";
  const parent = rootPid + " 1 node rpc-fixture\\n";
  if (process.env.SAMPLE_CASE === "healthy" || process.env.SAMPLE_CASE === "extra server") {
    const server = "999998 " + rootPid + " node node mcp-server.mjs\\n";
    return parent + server + (dispatched && process.env.SAMPLE_CASE === "extra server" ? server.replace("999998", "999997") : "");
  }
  if (process.env.SAMPLE_CASE === "ordinary project") return parent + "999999 " + rootPid + " node node /home/pi/projects/helper.mjs\\n";
  if (process.env.SAMPLE_CASE === "ordinary argument") return parent + "999999 " + rootPid + " node node helper.mjs /usr/local/bin/pi\\n";
  if (process.env.SAMPLE_CASE === "packaged CLI") return parent + "999999 " + rootPid + " node node /lib/pi-coding-agent/dist/bundle/cli.js\\n";
  if (process.env.SAMPLE_CASE === "RPC title") return parent + "999999 " + rootPid + " pi-rpc pi-rpc\\n";
  if (process.env.SAMPLE_CASE === "bundled RPC entry") return parent + "999999 " + rootPid + " node node /lib/pi-coding-agent/dist/bundle/rpc-entry.js\\n";
  if (process.env.SAMPLE_CASE === "RPC entry") return parent + "999999 " + rootPid + " node node /lib/pi-coding-agent/dist/rpc-entry.js\\n";
  return process.env.SAMPLE_CASE === "nested" ? parent + "999999 " + rootPid + " pi /bin/pi\\n" : parent;
};
syncBuiltinESMExports();
// The fixture has no servers to boot. Retain a sample on each side of the baseline.
const { setTimeout: timeout, setInterval: interval } = globalThis;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms === 1000) unavailable = false;
  return timeout(fn, ms === 8000 || ms === 1000 ? 100 : ms, ...args);
};
globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 500 ? 10 : ms, ...args);
if (process.env.SAMPLE_CASE === "unsupported") Object.defineProperty(process, "platform", { value: "aix" });
`;

function run(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), "rpc-sampling-test-"));
	try {
		const fixture = join(root, "pi.mjs");
		const load = join(root, "preload.mjs");
		writeFileSync(fixture, fakePi);
		writeFileSync(load, preload);
		const result = spawnSync(process.execPath, ["--import", pathToFileURL(load).href, resolve("test/e2e/rpc-subagent-test.mjs"), join(root, "scratch")], {
			encoding: "utf8", timeout: 15_000, env: { ...process.env, HOME: root, USERPROFILE: root, FIXTURE_PI: fixture, SAMPLE_CASE: scenario },
		});
		expect(result.error).toBeUndefined();
		return { status: result.status, output: result.stdout + result.stderr };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it.runIf(process.platform === "darwin" || process.platform === "linux").each([
	["failed", 2, "no valid process-table observations"],
	["empty", 2, "no valid process-table observations"],
	["after scenarios only", 2, "no valid process-table observations"],
	["one unobserved scenario", 2, "no valid process-table observations"],
	["nested", 2, "FAIL architecture: no nested pi"],
	["packaged CLI", 2, "FAIL architecture: no nested pi"],
	["RPC title", 2, "FAIL architecture: no nested pi"],
	["bundled RPC entry", 2, "FAIL architecture: no nested pi"],
	["RPC entry", 2, "FAIL architecture: no nested pi"],
	["ordinary project", 0, "PASS architecture: no nested pi"],
	["ordinary argument", 0, "PASS architecture: no nested pi"],
	["healthy", 0, "ALL PASS (8/8)"],
	["no server", 0, "PASS (7/7); 1 architecture check skipped"],
	["extra server", 2, "FAIL architecture: MCP"],
] as const)("reports %s process observations", (scenario, status, verdict) => {
	const result = run(scenario);
	expect(result.status, result.output).toBe(status);
	expect(result.output).toContain(verdict);
});

it("runs the functional checks and reports the two skipped checks on an unsupported platform", () => {
	const result = run("unsupported");
	expect(result.status, result.output).toBe(0);
	expect(result.output).toContain("process sampling is unsupported on aix");
	expect(result.output).toContain("PASS (6/6); 2 architecture checks skipped");
});
