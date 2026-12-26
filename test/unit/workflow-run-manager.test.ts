import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRunner } from "../../extensions/agents/workflow/agent-session.ts";
import { WorkflowRunManager } from "../../extensions/agents/workflow/run-manager.ts";
import { WorkflowScriptError } from "../../extensions/agents/workflow/types.ts";
import { MAX_STATUS_ROWS } from "../../extensions/agents/workflow/viewer.ts";

vi.mock("../../extensions/agents/workflow/agent-session.ts", () => ({ AgentRunner: { create: vi.fn() } }));

const META = "export const meta = {name: 'test', description: 'test'}\n";

describe("workflow worker lifecycle", () => {
	let sessionDir: string;
	let manager: WorkflowRunManager;
	const dispose = vi.fn();
	beforeEach(() => {
		sessionDir = mkdtempSync(join(tmpdir(), "workflow-lifecycle-"));
		manager = new WorkflowRunManager();
		dispose.mockClear();
		vi.mocked(AgentRunner.create).mockResolvedValue({ dispose } as never);
	});
	afterEach(() => {
		manager.abortAll("test cleanup");
		rmSync(sessionDir, { recursive: true, force: true });
	});

	const start = (body: string, resumeFromRunId?: string) => manager.start({
		script: META + body, args: undefined, tokenBudget: null, resumeFromRunId,
		cwd: sessionDir, sessionDir, defaultModel: undefined,
	});

	it("shows a resumed run first even when its original run fell outside the status strip", async () => {
		const original = await start("return 'done'").finished;
		for (let i = 0; i < MAX_STATUS_ROWS; i++) await start("return 'done'").finished;
		const resumed = start("return 'resumed'", original.runId);
		const firstRow = manager.snapshots(MAX_STATUS_ROWS)[0];
		await resumed.finished;
		expect(firstRow).toMatchObject({ runId: original.runId, status: "running" });
		expect(manager.list()).toHaveLength(MAX_STATUS_ROWS + 1);
	});

	it("runs a script resumed by its run id alone with the args it started with", async () => {
		const run = (args: unknown, resumeFromRunId?: string) =>
			manager.start({ script: `${META}return args.files.join(' ')`, args, tokenBudget: null, resumeFromRunId, cwd: sessionDir, sessionDir, defaultModel: undefined });
		const first = await run({ files: ["a.ts", "b.ts"] }).finished;
		const resumed = await run(undefined, first.runId).finished;
		expect(resumed).toMatchObject({ status: "completed", result: "a.ts b.ts" });
		// Args passed with the resume replace them.
		await expect(run({ files: ["c.ts"] }, first.runId).finished).resolves.toMatchObject({ result: "c.ts" });
	});

	it("closes the child row when an invalid call fails the script", async () => {
		vi.mocked(AgentRunner.create).mockResolvedValue({
			dispose,
			run: async () => { throw new WorkflowScriptError("Unknown agent type"); },
		} as never);
		const handle = start("return await agent('read the file', {agentType: 'typo'})");
		await handle.finished;
		expect(handle.status).toBe("failed");
		expect(handle.errorMessage).toContain("Unknown agent type");
		expect(handle.agents.list()).toMatchObject([{ status: "failed", error: expect.stringContaining("Unknown agent type") }]);
	});

	it.each([false, true])("stops an awaiting script and its nested worker (nested=%s)", async (nested) => {
		let body = "log('ready'); await new Promise(() => {})";
		if (nested) {
			const path = join(sessionDir, "child.js");
			writeFileSync(path, META + body);
			body = `return await workflow({scriptPath: ${JSON.stringify(path)}})`;
		}
		const handle = start(body);
		await new Promise<void>((resolve) => handle.on("progress", (event) => {
			if (event.type === "log" && event.text === "ready") resolve();
		}));
		expect(manager.abort(handle.runId, "user stopped")).toBe(true);
		await handle.finished;
		expect(handle.status).toBe("aborted");
		expect(handle.errorMessage).toBe("user stopped");
		expect(manager.hasActiveRuns()).toBe(false);
		expect(dispose).toHaveBeenCalledOnce();
	});

	it.each([false, true])("cleans up host agent work when the script stops (returns early=%s)", async (returnsEarly) => {
		let reportStarted!: () => void;
		const started = new Promise<void>((resolve) => { reportStarted = resolve; });
		let agentAborted = false;
		vi.mocked(AgentRunner.create).mockResolvedValue({
			dispose,
			run: (_prompt: string, _opts: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => { agentAborted = true; reject(new Error("aborted")); }, { once: true });
				reportStarted();
			}),
		} as never);
		const handle = start(returnsEarly ? "agent('wait'); return 'done'" : "await agent('wait')");
		await started;
		if (!returnsEarly) manager.abortAll("session shutdown");
		await handle.finished;
		expect(handle.status).toBe(returnsEarly ? "completed" : "aborted");
		expect(agentAborted).toBe(true);
		expect(dispose).toHaveBeenCalledOnce();
	});
});
