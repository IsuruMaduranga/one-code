import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Use the probe's own local model twice, then replay the tool and assistant
// events that pi sends to the probe. No provider settings are needed.
const fakePi = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
const { providers } = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"));
const send = async (role, content) => {
  const response = await fetch(providers.mock.baseUrl + "/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [{ role, content }], tools: [{ function: { name: "bash" } }] }),
  });
  await response.text();
};
const emit = (event) => console.log(JSON.stringify(event));
await send("user", "run the marker command");
const isError = scenario === "tool error";
const text = isError ? "could not execute: echo PI_FLOOR_TOOL_RAN" : "PI_FLOOR_TOOL_RAN";
emit({ type: "tool_execution_end", toolName: "bash", isError, result: { content: [{ type: "text", text }] } });
await send("tool", text);
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_FLOOR_DONE" } });
emit({ type: "message_end", message: { role: "assistant", stopReason: scenario === "incomplete answer" ? "error" : "stop",
  content: [{ type: "text", text: scenario === "partial marker only" ? "other answer" : "PI_FLOOR_DONE" }] } });
`;

it.each([
	["success", 0],
	["tool error", 1],
	["incomplete answer", 1],
	["partial marker only", 1],
])("reports the pi compatibility smoke result for %s", (scenario, status) => {
	const root = mkdtempSync(join(tmpdir(), "pi-floor-test-"));
	try {
		const cli = join(root, "dist", "pi.mjs");
		mkdirSync(join(root, "dist"));
		writeFileSync(join(root, "package.json"), JSON.stringify({ version: "fixture" }));
		writeFileSync(cli, `const scenario = ${JSON.stringify(scenario)};\n${fakePi}`);
		const run = spawnSync(process.execPath, [resolve("test/e2e/pi-floor-smoke.mjs"), cli], {
			encoding: "utf8", timeout: 15_000, env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
		});
		expect(run.error).toBeUndefined();
		expect(run.status, run.stderr + run.stdout).toBe(status);
		expect(run.stderr + run.stdout).toContain(status === 0 ? "ran a bash tool turn" : "FAIL");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
