/**
 * Stopping agents: one (task_stop, the strip's x, teardown) or every running
 * one at the user's word (ctrl+x ctrl+k, pressed twice). A stop is recorded
 * before the kill, so the turn that ends reads as stopped, not as completed
 * or failed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildOutcome } from "./outcome.ts";
import type { RunRegistry } from "./runs.ts";
import type { LiveRunRegistry } from "./live-runs.ts";
import type { SubagentWidget } from "./panel-widget.ts";
import { StopAllPresses } from "./stop-all.ts";
import { claimChordKey } from "../../lib/ui/ctrl-x-chord.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import type { StopKind } from "./run-shapes.ts";
import type { createHandBack } from "./hand-back.ts";

export function createStops(
	deps: {
		pi: ExtensionAPI;
		registry: RunRegistry;
		liveRuns: LiveRunRegistry;
		liveHandles: Map<string, { kill(): void | Promise<void>; result?: Promise<unknown> }>;
		stoppedTaskIds: Map<string, StopKind>;
		panel: SubagentWidget;
	} & Pick<ReturnType<typeof createHandBack>, "notify">,
) {
	const { pi, registry, liveRuns, liveHandles, stoppedTaskIds, panel, notify } = deps;
	/**
	 * The stop that ended a turn, read when it ends: a stop counts only when the
	 * turn was cut short. One that lands as the agent finishes on its own (the
	 * kill finds a turn pi already ended) leaves a completed turn, whose report
	 * is delivered; a stop of every agent drops only the notifications of the
	 * turns it really stopped (notifyHandBack).
	 */
	const stopThatEnded = (taskId: string, outcome: ChildOutcome): StopKind | undefined =>
		outcome.aborted ? stoppedTaskIds.get(taskId) : undefined;

	/** Stop an agent, recording its persistent id before kill can settle its turn. */
	const stopAgent = (taskId: string, handle = liveHandles.get(taskId), how: StopKind = "one") => {
		// An old task can still await review after the agent has resumed. Its
		// captured handle must not mark the replacement run as stopped.
		if (handle && liveHandles.get(taskId) === handle) stoppedTaskIds.set(taskId, how);
		return handle?.kill();
	};
	/** Stop every live agent; returns one settle promise per agent (a resident's exit, a blocking run's result). */
	const stopAllAgents = (): Promise<unknown>[] => {
		const exits: Promise<unknown>[] = [];
		for (const [taskId, handle] of liveHandles) {
			const killed = stopAgent(taskId, handle);
			const settled = handle.result ?? killed;
			if (settled) exits.push(settled);
		}
		return exits;
	};

	// --- ctrl+x ctrl+k: stop every background agent, from the prompt or the strip (stop-all.ts) ---

	/**
	 * The agents a stop of every agent stops and names: the main conversation's
	 * own (a nested run goes with its parent, and the model never launched it)
	 * that are running and can be stopped (a resident still starting has no
	 * handle yet).
	 */
	const runningAgents = () => liveRuns.list().filter((run) => run.status === "running" && run.depth === 0 && liveHandles.has(run.taskId));
	const runningAgentIds = () => runningAgents().map((run) => run.taskId);
	const stopAllPresses = new StopAllPresses();
	// The strip's note and hint read the chord's own predicate, so they name the
	// key exactly while it would act.
	panel.setStopAll((now) => {
		const running = runningAgentIds();
		return { applies: running.length > 0, asking: stopAllPresses.asking(now, running) };
	});
	/**
	 * Stop every running agent at the user's word, as Claude Code does: idle
	 * residents stay, and the agents' own notifications are dropped
	 * (notifyHandBack) for one line naming them all.
	 */
	const stopAllByUser = () => {
		const running = runningAgents();
		for (const run of running) void stopAgent(run.taskId, undefined, "all");
		notify("subagent-result", subagentResultText().stoppedByUser({ descriptions: running.map((run) => registry.resolve(run.taskId)?.description ?? run.name) }));
		panel.refresh();
	};
	/** One press of the chord: the first asks (the strip's ticker takes the prompt down), a second inside the window stops. */
	const pressStopAll = () => {
		if (stopAllPresses.press(Date.now(), runningAgentIds()) === "stop") stopAllByUser();
		else panel.refresh();
	};
	// ctrl+x ctrl+k, from the prompt (lib/ui/ctrl-x-chord.ts); the focused strip decodes its own.
	claimChordKey(pi.events, "ctrl+k", { applies: () => panel.editorFocused() && runningAgents().length > 0, act: pressStopAll });

	return { stopThatEnded, stopAgent, stopAllAgents };
}
