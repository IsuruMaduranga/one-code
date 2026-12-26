/**
 * Run lifecycle: registry of live/finished runs, background execution,
 * abort layering, journaling glue, and resume seeding.
 *
 * Each run persists under `<sessionDir>/workflows/<runId>/` — `script.js`
 * (the exact source executed), `args.json` (its args, when it has any) and
 * `journal.jsonl` (completed agent calls).
 * The directory is keyed by cwd via pi's session dir, so `resumeFromRunId`
 * works across sessions and restarts. Background runs do NOT survive the
 * process: session_shutdown aborts them (index.ts wires that); the journal
 * makes an aborted run cheap to resume.
 */

import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionBridge } from "../../lib/agents/subagent-gate.ts";
import type { HookBridge } from "../../lib/agents/hook-bridge.ts";
import type { SubagentDefault } from "../../lib/models/subagent-default.ts";
import { AgentRunner } from "./agent-session.ts";
import { createRunAdmission, createScriptGlobals, MAX_CONCURRENCY, type ScriptRunState } from "./globals.ts";
import { appendJournal, readJournal, ReplayCursor } from "./journal.ts";
import { AgentRecordStore, valueText } from "./records.ts";
import { findSavedWorkflow } from "./saved-workflows.ts";
import { parseWorkflowScript } from "./script-source.ts";
import { runWorkflowScript } from "./vm-runtime.ts";
import type { RunProgressEvent, RunStatus, WorkflowMeta } from "./types.ts";
import { WorkflowScriptError } from "./types.ts";
import type { ViewerRunSnapshot } from "./viewer.ts";
import type { DeferRequest } from "../../lib/request/deferred.ts";
import { persistIfLargeOutcome } from "../../lib/request/persisted-output.ts";
import { workflowResultText } from "./text.ts";

const WALL_CLOCK_CAP_MS = 30 * 60 * 1000;
const RECENT_EVENTS_CAP = 200;

export interface StartRunOptions {
	script: string;
	args: unknown;
	tokenBudget: number | null;
	resumeFromRunId?: string;
	cwd: string;
	sessionDir: string;
	defaultModel: unknown;
	configuredDefault?: SubagentDefault;
	defaultEffort?: string;
	/** Parent permission bridge, threaded into every agent's gate (see AgentRunnerOptions). */
	getPermissionBridge?: () => PermissionBridge | undefined;
	/** The parent hooks extension's bridge (lib/agents/hook-bridge.ts), threaded into every workflow agent. */
	getHookBridge?: () => HookBridge | undefined;
	/** Each finished agent's dollar cost, for the footer's all-in total (review S13). */
	onUsage?: (cost: number) => void;
	/** Models this account cannot run, learned this session (lib/models/model-unusable.ts); the runner resolves around them. */
	unusableModels?: () => ReadonlySet<string>;
	/** An agent's provider refused its model: published so every picker skips it (lib/models/model-unusable.ts). */
	onModelUnusable?: (model: string, reason: string) => void;
	/** An agent's edit or write changed a file (lib/agents/child-writes.ts). */
	onChildWrite?: (path: string, agent: string | undefined) => void;
	/** The parent's live MCP tools, shared into every workflow agent (see AgentRunnerOptions). */
	getMcpTools?: () => ToolDefinition[] | Promise<ToolDefinition[]>;
	/** The tools the parent defers: each agent defers them too. */
	getParentDeferred?: () => DeferRequest[];
}

export class RunHandle extends EventEmitter {
	status: RunStatus = "running";
	result?: unknown;
	errorMessage?: string;
	readonly startedAt = Date.now();
	finishedAt?: number;
	readonly recentEvents: string[] = [];
	/** Per-agent records folded from the event stream (the viewer's data). */
	readonly agents = new AgentRecordStore();
	state?: ScriptRunState;
	/** Settles when the run reaches a terminal status (never rejects). */
	finished!: Promise<RunHandle>;
	private controller = new AbortController();
	private resolveFinished!: (handle: RunHandle) => void;
	/** The script's value as the report carries it, built on first use (see `reportedResult`). */
	private resultBlock?: string;

	readonly runId: string;
	readonly meta: WorkflowMeta;
	readonly runDir: string;
	readonly scriptPath: string;
	readonly resumed: boolean;

	constructor(runId: string, meta: WorkflowMeta, runDir: string, scriptPath: string, resumed: boolean) {
		super();
		this.runId = runId;
		this.meta = meta;
		this.runDir = runDir;
		this.scriptPath = scriptPath;
		this.resumed = resumed;
		this.finished = new Promise((resolve) => {
			this.resolveFinished = resolve;
		});
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	/** The one place the run's signal is fired: every agent, child worker and script hangs off it. */
	private stopWork(): void {
		this.controller.abort();
	}

	record(event: RunProgressEvent): void {
		this.agents.apply(event);
		const line = formatEvent(event);
		if (line) {
			this.recentEvents.push(line);
			if (this.recentEvents.length > RECENT_EVENTS_CAP) this.recentEvents.shift();
		}
		this.emit("progress", event);
	}

	abort(reason: string): void {
		if (this.status !== "running") return;
		// First reason wins — a user stop shouldn't be masked by the script's
		// consequent "aborted" error.
		this.errorMessage ??= reason;
		this.stopWork();
	}

	/**
	 * The completed run's value as its report carries it, or undefined when
	 * there is none. Built once: a value too large to send whole is saved in the
	 * run's directory on the first call, and the notification and the tool
	 * result then carry the same block without writing the file again. A failed
	 * write is not kept: the next report tries it again rather than point the
	 * model at a file that was never written.
	 */
	reportedResult(): string | undefined {
		if (this.status !== "completed" || this.result === undefined) return undefined;
		if (this.resultBlock !== undefined) return this.resultBlock;
		const { text, saved } = persistIfLargeOutcome(valueText(this.result), { dir: this.runDir, id: "result" });
		if (saved) this.resultBlock = text;
		return text;
	}

	finish(status: RunStatus, result?: unknown, errorMessage?: string): void {
		if (this.status !== "running") return;
		this.status = status;
		this.result = result;
		this.errorMessage ??= errorMessage;
		this.finishedAt = Date.now();
		// A script can return without awaiting every agent()/workflow() promise.
		// Terminal runs must not leave those agents or child workers running.
		this.stopWork();
		this.emit("done", this);
		this.resolveFinished(this);
	}
}

function formatEvent(event: RunProgressEvent): string | undefined {
	switch (event.type) {
		case "log":
			return `• ${event.text}`;
		case "phase":
			return `— ${event.phase} —`;
		case "agentStart":
			return `⏳ ${event.label}${event.phase ? ` [${event.phase}]` : ""}`;
		case "agentEnd": {
			const words = workflowResultText.progress;
			const kept = event.worktree ? ` · ${words.worktreeKept({ path: event.worktree.path })}` : "";
			if (event.text) return `✗ ${event.label}: ${event.text}${kept}`;
			return `✓ ${event.label}${event.replayed ? ` ${words.replayed}` : ""}${event.tokens ? ` · ${words.outputTokens({ tokens: event.tokens.output })}` : ""}${kept}`;
		}
		default:
			return undefined;
	}
}

/** Immutable view of a run for the pure renderers (viewer + status strip). */
function snapshotRun(handle: RunHandle): ViewerRunSnapshot {
	return {
		runId: handle.runId,
		name: handle.meta.name,
		description: handle.meta.description,
		status: handle.status,
		startedAt: handle.startedAt,
		finishedAt: handle.finishedAt,
		errorMessage: handle.errorMessage,
		agents: handle.agents.list(),
		declaredPhases: handle.meta.phases?.map((phase) => phase.title),
	};
}

export class WorkflowRunManager {
	private runs = new Map<string, RunHandle>();

	list(): RunHandle[] {
		return [...this.runs.values()];
	}

	/**
	 * Runs as viewer snapshots, newest first (the display order). `limit`
	 * keeps per-tick consumers (the status strip) from copying every run and
	 * agent record of the session for a handful of display rows.
	 */
	snapshots(limit?: number): ViewerRunSnapshot[] {
		const handles = limit !== undefined ? this.list().slice(-limit) : this.list();
		return handles.map(snapshotRun).reverse();
	}

	get(runId: string): RunHandle | undefined {
		return this.runs.get(runId);
	}

	abort(runId: string, reason: string): boolean {
		const handle = this.runs.get(runId);
		if (!handle || handle.status !== "running") return false;
		handle.abort(reason);
		return true;
	}

	abortAll(reason: string): void {
		for (const handle of this.runs.values()) handle.abort(reason);
	}

	hasActiveRuns(): boolean {
		return this.list().some((h) => h.status === "running");
	}

	/** Parse, persist, and launch a run. Throws synchronously on a bad script/resume id. */
	start(options: StartRunOptions): RunHandle {
		const { meta, body } = parseWorkflowScript(options.script);

		const resumed = Boolean(options.resumeFromRunId);
		const runId = options.resumeFromRunId ?? `wf_${randomBytes(5).toString("hex")}`;
		if (!/^wf_[a-z0-9-]{6,}$/.test(runId)) {
			throw new WorkflowScriptError(workflowResultText.refused({ kind: "invalidRunId", runId }));
		}
		const runDir = join(options.sessionDir, "workflows", runId);
		const journalPath = join(runDir, "journal.jsonl");

		let replay: ReplayCursor | undefined;
		if (resumed) {
			if (this.runs.get(runId)?.status === "running") {
				throw new WorkflowScriptError(workflowResultText.refused({ kind: "stillRunning", runId }));
			}
			if (!existsSync(runDir)) {
				throw new WorkflowScriptError(workflowResultText.refused({ kind: "runNotFound", runId, dir: join(options.sessionDir, "workflows") }));
			}
			replay = new ReplayCursor(readJournal(journalPath));
		}
		mkdirSync(runDir, { recursive: true });
		const scriptPath = join(runDir, "script.js");
		writeFileSync(scriptPath, options.script, "utf8");
		// The report says to resume with the run id alone: the script then needs the args it started with.
		const argsPath = join(runDir, "args.json");
		if (options.args !== undefined) writeFileSync(argsPath, JSON.stringify(options.args), "utf8");
		else if (resumed && existsSync(argsPath)) options = { ...options, args: JSON.parse(readFileSync(argsPath, "utf8")) };

		const handle = new RunHandle(runId, meta, runDir, scriptPath, resumed);
		// A resumed run is newest again in the viewer and the status strip.
		this.runs.delete(runId);
		this.runs.set(runId, handle);
		void this.execute(handle, body, options, journalPath, replay);
		return handle;
	}

	private async execute(
		handle: RunHandle,
		body: string,
		options: StartRunOptions,
		journalPath: string,
		replay: ReplayCursor | undefined,
	): Promise<void> {
		const wallClock = setTimeout(
			() => handle.abort(workflowResultText.runStop({ kind: "wallClock", minutes: WALL_CLOCK_CAP_MS / 60000 })),
			WALL_CLOCK_CAP_MS,
		);
		wallClock.unref?.();

		let runner: AgentRunner | undefined;
		try {
			runner = await AgentRunner.create({
				cwd: options.cwd,
				defaultModel: options.defaultModel,
				configuredDefault: options.configuredDefault,
				defaultEffort: options.defaultEffort as never,
				onNotice: (message) => handle.record({ type: "log", text: `⚠ ${message}` }),
				getPermissionBridge: options.getPermissionBridge,
				getHookBridge: options.getHookBridge,
				onUsage: options.onUsage,
				unusableModels: options.unusableModels,
				onModelUnusable: options.onModelUnusable,
				onChildWrite: options.onChildWrite,
				getMcpTools: options.getMcpTools,
				getParentDeferred: options.getParentDeferred,
				resultsDir: handle.runDir,
			});

			const { globals, state } = createScriptGlobals({
				agentCall: (prompt, opts, onUpdate) => runner!.run(prompt, opts, handle.signal, onUpdate),
				args: options.args,
				admission: createRunAdmission({ budgetTotal: options.tokenBudget, concurrency: defaultConcurrency() }),
				signal: handle.signal,
				onEvent: (event) => handle.record(event),
				onJournal: (entry) => appendJournal(journalPath, entry),
				replay,
				runWorkflow: (nameOrRef, childArgs) => this.runChild(handle, runner!, options, nameOrRef, childArgs, () => state),
			});
			handle.state = state;

			const result = await runWorkflowScript(body, globals, `${handle.meta.name}.js`, { signal: handle.signal });
			handle.finish(handle.signal.aborted ? "aborted" : "completed", result);
		} catch (error) {
			const aborted = handle.signal.aborted;
			// Stop in-flight sibling agents instead of letting a doomed batch run on.
			handle.abort((error as Error).message);
			handle.finish(aborted ? "aborted" : "failed", undefined, (error as Error).message);
		} finally {
			clearTimeout(wallClock);
			runner?.dispose();
		}
	}

	/** One level of workflow() nesting: child shares the runner/signal, gets the remaining caps. */
	private async runChild(
		parent: RunHandle,
		runner: AgentRunner,
		options: StartRunOptions,
		nameOrRef: unknown,
		childArgs: unknown,
		parentState: () => ScriptRunState,
	): Promise<unknown> {
		let source: string;
		let label: string;
		if (typeof nameOrRef === "string") {
			const saved = findSavedWorkflow(options.cwd, os.homedir(), nameOrRef);
			if (!saved) throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "nestedUnknown", name: nameOrRef }));
			source = readFileSync(saved.path, "utf8");
			label = nameOrRef;
		} else if (nameOrRef && typeof nameOrRef === "object" && typeof (nameOrRef as { scriptPath?: unknown }).scriptPath === "string") {
			const path = (nameOrRef as { scriptPath: string }).scriptPath;
			if (!existsSync(path)) throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "nestedPathMissing", path }));
			source = readFileSync(path, "utf8");
			label = path;
		} else {
			throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "nestedBadRef" }));
		}

		const { meta, body } = parseWorkflowScript(source);
		const state = parentState();
		const eventSource = randomUUID();

		// Child calls are not journaled in v1: resume replays the parent's own
		// agent() prefix only. Progress is forwarded under a "▸ name" phase.
		const { globals } = createScriptGlobals({
			agentCall: (prompt, opts, onUpdate) => runner.run(prompt, opts, parent.signal, onUpdate),
			args: childArgs,
			// One budget, limiter and agent cap for the whole tree.
			admission: state.admission,
			signal: parent.signal,
			onEvent: (event) =>
				parent.record({
					...event,
					// Each invocation restarts callIndex at zero, even for the same script.
					source: eventSource,
					phase: `▸ ${meta.name}${event.phase ? ` · ${event.phase}` : ""}`,
				}),
		});
		return runWorkflowScript(body, globals, `${label}.js`, { signal: parent.signal });
	}
}

function defaultConcurrency(): number {
	return Math.min(MAX_CONCURRENCY, Math.max(1, os.cpus().length - 2));
}

/**
 * Human/LLM-facing completion report, delivered as the followUp message. A
 * script value too large to send whole is saved in the run's directory (under
 * the session's, which the model may read) and the report carries its path
 * and a preview.
 */
export function buildRunReport(handle: RunHandle): string {
	const state = handle.state;
	const seconds = handle.finishedAt ? Math.round((handle.finishedAt - handle.startedAt) / 1000) : 0;
	// The isolation worktrees the run's agents left work in: their edits and
	// commits live only there, so the model must be told where to review and
	// merge them.
	const keptWorktrees = handle.agents
		.list()
		.filter((agent) => agent.worktree)
		.map((agent) => ({ label: agent.label, path: agent.worktree!.path, ...(agent.worktree!.branch ? { branch: agent.worktree!.branch } : {}) }));
	const completed = handle.status === "completed";
	const result = handle.reportedResult();
	return workflowResultText.report({
		name: handle.meta.name,
		runId: handle.runId,
		status: handle.status as "completed" | "failed" | "aborted",
		...(state ? { stats: { agents: state.agentCount(), outputTokens: state.outputTokens(), cost: state.cost() } } : {}),
		seconds,
		...(result !== undefined ? { result } : {}),
		...(completed ? {} : { reason: handle.errorMessage }),
		progress: completed ? [] : handle.recentEvents.slice(-5),
		keptWorktrees,
	});
}
