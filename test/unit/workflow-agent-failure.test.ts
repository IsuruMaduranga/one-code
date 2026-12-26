/**
 * A workflow agent() whose last request fails, on a real pi session with a
 * scripted model. pi ends such a turn without throwing, so the call must fail
 * by itself: what the agent said on the way is not its answer, and the run's
 * journal would replay it as one.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type FauxResponseStep, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRunner } from "../../extensions/agents/workflow/agent-session.ts";
import { workflowResultText } from "../../extensions/agents/workflow/text.ts";
import { subagentResultText } from "../../extensions/lib/agents/subagent-text.ts";
import { scriptModel } from "./helpers/scripted-model.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wf-agent-failure-"));
	writeFileSync(join(dir, "a.txt"), "hello");
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/** What agent() says before its first tool call: narration, never its answer. */
const readFirst = () => fauxAssistantMessage([fauxText("Let me read the file first."), fauxToolCall("read", { path: join(dir, "a.txt") })], { stopReason: "toolUse" });
const refused = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid x-api-key" });
const providerError = () => subagentResultText().failure({ kind: "providerError", error: "invalid x-api-key", output: "" });

async function call(responses: FauxResponseStep[], schema?: Record<string, unknown>) {
	const faux = scriptModel(responses);
	const runner = await AgentRunner.create({ cwd: dir, defaultModel: faux.getModel() });
	return runner.run("report the file", schema ? { schema } : {}, new AbortController().signal);
}

it("fails when the provider refuses the request after a tool call", async () => {
	await expect(call([readFirst(), refused()])).rejects.toThrow(providerError());
});

it("fails when a guard stops the turn", async () => {
	await expect(call([readFirst(), fauxAssistantMessage("The file says", { stopReason: "aborted" })])).rejects.toThrow(
		subagentResultText().failure({ kind: "aborted", why: "stopped", output: "" }),
	);
});

it("names the provider error when no structured output came", async () => {
	const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
	await expect(call([readFirst(), refused(), refused(), refused()], schema)).rejects.toThrow(providerError());
});

it("returns the answer of a turn that finished", async () => {
	await expect(call([readFirst(), fauxAssistantMessage("The file says hello.")])).resolves.toMatchObject({ value: "The file says hello." });
});

it("sends no request when the run stops while pi prepares the prompt", async () => {
	const faux = scriptModel([fauxAssistantMessage("Done.")]);
	const controller = new AbortController();
	const prompt = AgentSession.prototype.prompt;
	vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession, ...args) {
		const run = prompt.apply(this, args);
		controller.abort();
		return run;
	});
	const runner = await AgentRunner.create({ cwd: dir, defaultModel: faux.getModel() });
	await expect(runner.run("report the file", {}, controller.signal)).rejects.toThrow(workflowResultText.runStop({ kind: "agentAborted" }));
	expect(faux.state.callCount).toBe(0);
});
