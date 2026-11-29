/**
 * The shapes the subagent extension's modules pass between them: a run as it
 * is requested, prepared and reported, a resident agent, and the flags the
 * modules share for one session. Types and three small functions; no state.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../../lib/agents/agent-catalog.ts";
import { modelSpec } from "../../lib/models/model-policy.ts";
import type { SubagentModelResolution } from "../../lib/models/subagent-model.ts";
import type { BackgroundTask } from "../../lib/agents/task-registry.ts";
import type { ChildAction } from "../../lib/rules/auto-mode-actions.ts";
import type { ChildOutcome, RpcChildHandle } from "./outcome.ts";
import type { AgentRunRecord } from "./runs.ts";
import type { SubagentRuntime } from "./runner.ts";
import type { UsageTotals } from "../../lib/agents/usage.ts";
import type { HandBackVerdict } from "../../lib/notify/notifications.ts";
import { type SubagentRefusal, refusalShownLine, subagentResultText } from "../../lib/agents/subagent-text.ts";
import { shownLine } from "../../lib/ui/tui-render.ts";

export interface RunRequest {
	agent: string;
	task: string;
	name: string;
	/** Inherit the caller's conversation instead of starting from an agent prompt. */
	fork?: boolean;
	model?: string;
	/**
	 * Session model to fall back to if `model` (a non-per-call automatic/default
	 * pick) cannot spawn. Unset for a per-call model, which surfaces its error to
	 * the main model to retry rather than being silently swapped. See the runner's
	 * buildChildSession.
	 */
	fallbackModel?: string;
	thinking?: string;
	worktree?: boolean;
	/** Claude Code's `description`: the run's title (AgentRunRecord.description). */
	description?: string;
}

/**
 * The session model a broken *automatic* pick should fall back to at spawn.
 * Undefined for a per-call model (source "call") — that surfaces its error to
 * the main model to retry rather than being silently swapped — and when the
 * pick already IS the session model. `resolvedSpec` is the caller's already-
 * computed `provider/id` for the resolved model.
 */
export function spawnFallbackModel(
	resolvedSpec: string | undefined,
	source: SubagentModelResolution["source"],
	sessionModel: { provider: string; id: string } | undefined,
): string | undefined {
	if (!sessionModel || source === "call" || !resolvedSpec) return undefined;
	const sessionSpec = modelSpec(sessionModel);
	return resolvedSpec !== sessionSpec ? sessionSpec : undefined;
}

export interface TaskResult {
	agent: string;
	name: string;
	taskId: string;
	task: string;
	output: string;
	toolCalls: number;
	usage: UsageTotals;
	failed?: boolean;
	worktreePath?: string;
	/** The kept worktree's branch, which holds any commits the agent made. */
	worktreeBranch?: string;
	worktreeKept?: boolean;
	/** The harness's note above the report (outcome.ts `ChildOutcome.harnessNote`). */
	harnessNote?: string;
}

/**
 * A finished run: the result the tool reports and may save, and, apart from
 * it, what the child did. The actions carry every call's whole input, so they
 * go only to auto mode's return review, never into a saved result.
 */
export interface RunOutcome {
	result: TaskResult;
	actions: ChildAction[];
}

/** Floor between interim spool rewrites (onProgress fires per tool call/message). */
export const LOG_WRITE_INTERVAL_MS = 250;
/** Idle time after which a resident agent session is released (its session file keeps it reachable). */
export const RESIDENT_IDLE_MS = 15 * 60_000;

/** How an agent was stopped: on its own (task_stop, the strip's x, teardown) or with every agent at once (stop-all.ts). */
export type StopKind = "one" | "all";

/** A background agent's process, kept alive after its run so it can be messaged. */
export interface Resident {
	handle: RpcChildHandle;
	/** When the resident was started: its hand-backs report tokens and tool uses cumulatively, so the duration is too. */
	startedAt: number;
	/**
	 * FIFO — the head entry handles the next turn_end (initial task, then one per
	 * idle-time message). `review` is auto mode's rendered hand-back flag for
	 * that turn (undefined when clean or auto mode is off); the handler puts it
	 * ahead of the report in its notification. `stopped`: how the user or the
	 * model stopped the turn (stoppedTaskIds), read when it ended.
	 */
	turnHandlers: Array<(outcome: ChildOutcome, review: HandBackVerdict | undefined, stopped: StopKind | undefined) => void>;
	/** Finished turns whose hand-back is still waiting on auto mode's review, so not yet delivered. */
	reviewing: number;
	/** The task of the latest turn a SendMessage started on the idle resident (under its own task id). */
	turnTask?: BackgroundTask;
}

/**
 * Whether a resident has a report still to deliver: a turn is running, a turn's
 * handler is queued, or a finished turn waits on its review. A resident that
 * has delivered stays alive and idle for SendMessage; counting it as pending
 * told a cheap-tier model to retract an answer the agent really gave
 * (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M4).
 */
export function residentPending(resident: Resident): boolean {
	return !resident.handle.exited() && (resident.handle.busy() || resident.turnHandlers.length > 0 || resident.reviewing > 0);
}

/** A live run's kill handle: a resident's kill resolves when it has exited; a blocking run exposes `result`. */
export type LiveHandle = { kill(): void | Promise<void>; result?: Promise<unknown> };

/**
 * The flags more than one part of the extension reads or sets during a
 * session. One object, so a part that lives in another module sees the
 * others' writes.
 */
export interface SharedFlags {
	/**
	 * The session's permission mode as the permissions extension last announced
	 * it; auto (the shipped default) until the first announcement. It picks the
	 * hand-back's shape (notifyHandBack).
	 */
	permissionMode: string;
	/** The latest session_start's context; undefined once the session shut down. */
	lastCtx: ExtensionContext | undefined;
	/** Set by session_shutdown: nothing launches or notifies after it. */
	shuttingDown: boolean;
	/** True between agent_start and agent_settled: a child's mid-run message then lands mid-turn (CC's other opener). */
	parentBusy: boolean;
}

export interface PreparedRun {
	request: RunRequest;
	record: AgentRunRecord;
	agentDef?: AgentDefinition;
}

/**
 * How deep Agent-in-Agent nesting goes: a run at depth < MAX_SPAWN_DEPTH
 * gets the spawn tool, so main(–) → child(0) → grandchild(1) and no further.
 * Matches CC (its subagents/forks spawn their own agents) while bounding
 * runaway fan-out — every session shares one in-process event loop.
 */
export const MAX_SPAWN_DEPTH = 1;

/**
 * What index.ts builds once and several modules call. Named here so each
 * module states the ones it takes and the signatures live in one place.
 */
export interface SubagentHost {
	/** The models a run may use: the registry's, without the ones this account refused. */
	usableModels: (ctx: ExtensionContext) => Model<Api>[];
	/** Where the session works: the entered worktree, if any, else its own directory. */
	workCwd: (ctx: ExtensionContext) => string;
	/** The runtime, or the startup error as a message a failed run can report. */
	runtimeOrError: (ctx: ExtensionContext) => Promise<SubagentRuntime | string>;
	/** The main session's tool call that started a run's current turn (a nested run answers with its parent's). */
	mainCallOf: (taskId: string) => string | undefined;
	/** Record a task and announce it to the background extension's registry. */
	registerTask: (task: BackgroundTask) => void;
}

/** A refused Agent call (the nested Agent tool's too). */
export const refuseCall = (r: SubagentRefusal) => {
	const line = refusalShownLine(r);
	return { content: [{ type: "text" as const, text: subagentResultText().refused(r) }], details: line ? shownLine(line, "error") : {}, isError: true };
};
