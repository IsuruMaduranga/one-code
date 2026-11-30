/**
 * In-process turn tracking for a resident subagent session — the successor to
 * rpc-turns.ts's `RpcTurnTracker`, which parsed a `pi --mode rpc` child's JSONL
 * wire. Here it consumes `AgentSession.subscribe` events directly (no JSON
 * parsing, no process).
 *
 * Turn-end fires on `agent_settled`, not `agent_end`: `agent_end` can be
 * followed by an internal retry/auto-compaction/continue loop before the run is
 * really done, whereas `agent_settled` is emitted exactly once the session
 * becomes idle (see pi's AgentSession `_emitAgentSettled`). Busy/idle is read
 * from the live `AgentSession` getters, so this only accumulates per-turn stats.
 */

import { recordAction, type ChildAction } from "../../lib/rules/auto-mode-actions.ts";
import { SUBAGENT_HANDBACK, type HandbackSlot } from "../../lib/agents/subagent-handback.ts";
import type { ChildOutcome } from "./outcome.ts";
import { addUsage, emptyUsage, type UsageTotals } from "../../lib/agents/usage.ts";
import { type RunFailure, subagentResultText } from "../../lib/agents/subagent-text.ts";
import { savedFilesNote } from "../../lib/agents/web-fetch-agent.ts";

/** Where a guard in the child reports that it stopped the turn (the tracker; runner.ts wires it to the child's bus). */
export interface TurnFailureSink {
	recordTurnFailure(reason: string): void;
}

/** Why a turn was cut short: stopped, or the wall-clock cap. */
export type AbortReason = Extract<RunFailure, { kind: "aborted" }>["why"];

/** The subset of AgentSession events this tracker reads. */
interface TrackedEvent {
	type?: string;
	toolName?: string;
	args?: unknown;
	message?: { role?: string; content?: unknown; usage?: unknown; stopReason?: string; errorMessage?: string };
	/** A finished tool call's result (`tool_execution_end`). */
	result?: { details?: unknown };
}

/**
 * The tracker is also the run's `HandbackSlot`: a `SubagentHandback` call
 * records the turn's report here, and the turn's outcome is that report, or
 * the turn's final assistant text when the child never called the tool.
 */
export class SessionTurnTracker implements HandbackSlot, TurnFailureSink {
	toolCalls = 0;
	/** What the child did this turn, for auto mode's return review. */
	actions: ChildAction[] = [];
	usage: UsageTotals = emptyUsage();
	/** Final assistant text of the turn in progress (or the last finished one). */
	turnText = "";
	/** Set when the turn's last assistant message ended with a provider error; cleared by a later success. */
	providerError: string | undefined;
	/**
	 * Set when the turn was cut short, so its partial text is never reported as
	 * a completion (SUBAGENT-REVIEW M3). The runner's `markAborted` is the
	 * authoritative setter: every `session.abort()` the runner issues marks the
	 * tracker first, and an abort that lands during a tool call leaves no
	 * aborted assistant message to observe. The `stopReason: "aborted"` branch
	 * in `process` is belt-and-braces for an abort the runner did not initiate.
	 */
	aborted: AbortReason | undefined;
	/** Every turn's final text joined, for task_output on a resident agent. */
	transcript = "";
	/** The report this turn handed back through SubagentHandback, if it did. */
	handback: string | undefined;
	/** Why a guard in the child stopped this turn, when one did (`TURN_FAILED_CHANNEL` on the child's bus). */
	harnessStop: string | undefined;
	/**
	 * pi started this turn's run (`agent_start`). With the session idle again
	 * the run has ended, even before `agent_settled` reaches this tracker (pi
	 * awaits the child's extension handlers first): a kill then finds a turn
	 * that finished on its own (runner.ts `markInterruptedTurn`).
	 */
	runStarted = false;
	/**
	 * Set for the built-in web-fetch agent (`trackSavedWebFiles`): the folder
	 * its web_fetch saves binary bodies in, and the files this turn saved.
	 */
	private savedWeb: { dir: string; paths: Set<string> } | undefined;

	/** This run is the built-in web-fetch agent: its turns' outcomes carry the saved-files note for the hand-back. */
	trackSavedWebFiles(dir: string): void {
		this.savedWeb = { dir, paths: new Set() };
	}

	/** Call when a new turn is started (a prompt sent while idle). */
	beginTurn(): void {
		// A stopped turn can still receive final usage before the next turn starts.
		// Give the new turn its own totals so it cannot change the previous report.
		this.usage = { ...this.usage };
		this.savedWeb?.paths.clear();
		this.turnText = "";
		this.providerError = undefined;
		this.aborted = undefined;
		this.handback = undefined;
		this.harnessStop = undefined;
		this.runStarted = false;
		// Per turn, not per session: the review that reads this judges the turn just finished.
		this.actions = [];
	}

	/** The runner cut this turn short (kill, wall-clock cap, cancelled signal); the report says which. */
	markAborted(reason: AbortReason = "stopped"): void {
		// First reason wins: a wall-clock cap followed by a shutdown kill in the same
		// abort-settling window keeps the more specific explanation.
		this.aborted ??= reason;
	}

	/** A guard in the child stopped the turn; the first reason wins. */
	recordTurnFailure(reason: string): void {
		this.harnessStop ??= reason;
	}

	recordHandback(message: string): boolean {
		if (this.handback !== undefined) return false;
		this.handback = message;
		return true;
	}

	/** What the turn returns: the handed-back report, else the final assistant text. */
	private get result(): string {
		return this.handback ?? this.turnText;
	}

	/** Feed one subscribed event. Returns true when a turn just settled. */
	process(event: TrackedEvent): boolean {
		switch (event.type) {
			case "agent_start":
				this.runStarted = true;
				return false;
			case "tool_execution_start": {
				this.toolCalls++;
				// The hand-back call's message is the report, which the review gets
				// framed and defused as its last entry; recorded raw, it could close
				// the review's transcript.
				if (event.toolName && event.toolName !== SUBAGENT_HANDBACK) recordAction(this.actions, event.toolName, event.args);
				return false;
			}
			case "tool_execution_end": {
				// The tool's own details, never the model's text: web_fetch names the file it saved (tools/web-fetch/index.ts).
				const saved = event.toolName === "web_fetch" ? (event.result?.details as { savedFile?: unknown } | undefined)?.savedFile : undefined;
				if (typeof saved === "string") this.savedWeb?.paths.add(saved);
				return false;
			}
			case "message_end": {
				if (event.message?.role !== "assistant") return false;
				addUsage(this.usage, event.message.usage);
				this.providerError =
					event.message.stopReason === "error" ? event.message.errorMessage || "unknown provider error" : undefined;
				if (event.message.stopReason === "aborted") this.aborted ??= "stopped";
				const blocks = Array.isArray(event.message.content) ? event.message.content : [];
				const text = blocks
					.filter((b): b is { type: string; text: string } => (b as { type?: string }).type === "text")
					.map((b) => b.text)
					.join("");
				if (text.trim()) this.turnText = text;
				return false;
			}
			case "agent_settled": {
				if (this.result.trim()) {
					this.transcript = this.transcript ? `${this.transcript}\n\n---\n\n${this.result}` : this.result;
				}
				return true;
			}
			default:
				return false;
		}
	}

	/** The outcome of the turn that just settled. */
	turnOutcome(): ChildOutcome {
		const outcome = finishOutcome(this.result, this.providerError, this.toolCalls, this.usage, this.actions, this.aborted, this.harnessStop);
		if (!this.savedWeb) return outcome;
		return { ...outcome, harnessNote: savedFilesNote(this.savedWeb.dir, [...this.savedWeb.paths]) };
	}
}

/**
 * Shape a run/turn's collected state into a ChildOutcome, matching the spawned
 * child's messages. `aborted` (a reason) wins over everything: an aborted turn's
 * partial text is reported as terminated and failed, never as the answer.
 *
 * The text is kept whole. Every consumer bounds it with `persistIfLarge`, which
 * saves an oversized report to a file and points at it; a cut here left the
 * persist step nothing over its limit, so a long report lost its end with no
 * marker (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M1).
 */
export function finishOutcome(
	output: string,
	providerError: string | undefined,
	toolCalls: number,
	usage: UsageTotals,
	actions: ChildAction[],
	aborted?: AbortReason,
	harnessStop?: string,
): ChildOutcome {
	// A guard's stop is also an abort: its reason is the more specific report.
	if (harnessStop) {
		return {
			output: subagentResultText().failure({ kind: "harnessStop", reason: harnessStop, output }),
			toolCalls,
			usage,
			actions,
			failed: true,
			failureReason: harnessStop.replace(/\.$/, ""),
			...(aborted ? { aborted } : {}),
		};
	}
	if (aborted) {
		return {
			output: subagentResultText().failure({ kind: "aborted", why: aborted, output }),
			toolCalls,
			usage,
			actions,
			failed: true,
			aborted,
		};
	}
	if (providerError) {
		return {
			output: subagentResultText().failure({ kind: "providerError", error: providerError, output }),
			toolCalls,
			usage,
			actions,
			failed: true,
		};
	}
	if (output.trim()) return { output, toolCalls, usage, actions };
	return { output: subagentResultText().noOutput, toolCalls, usage, actions };
}
