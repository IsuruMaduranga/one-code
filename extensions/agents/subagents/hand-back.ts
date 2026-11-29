/**
 * What reaches the main conversation from an agent: a message it sends while
 * it runs, the hand-back of a finished turn, and its output file. Every
 * notification goes through the task notifier, and nothing is sent once the
 * session is shutting down. Text past the cap is saved to a file, never cut.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildOutcome } from "./outcome.ts";
import { type AgentRunRecord, FORK_AGENT, type RunRegistry } from "./runs.ts";
import {
	agentNote,
	agentMessage,
	agentSummary,
	createTaskNotifier,
	TASK_COMPLETION_KEY,
	type HandBackVerdict,
	handBackPointer,
	handBackWarning,
	notesAbove,
	taskNotification,
	type TaskStatus,
	withReview,
} from "../../lib/notify/notifications.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { isOutputLink, linkOutputFile } from "./output-link.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import type { Resident, SharedFlags, StopKind } from "./run-shapes.ts";
import { writeSpool } from "./run-files.ts";

export function createHandBack(
	deps: {
		pi: ExtensionAPI;
		shared: Readonly<SharedFlags>;
		registry: RunRegistry;
		residents: Map<string, Resident>;
	},
) {
	const { pi, shared, registry, residents } = deps;
	// task_output on a finished agent returns its report, and the hand-back is
	// withdrawn where pi does not hold it yet; one pi already queued lands as
	// well (lib/notify/notifications.ts TASK_OUTPUT_DELIVERED_CHANNEL).
	const notifier = createTaskNotifier(pi, { withdrawOnDelivery: true });
	/** Every subagent notification; silent during shutdown (a teardown kill is not news). */
	const notify = (customType: string, text: string, details?: Record<string, unknown>) => {
		if (shared.shuttingDown) return;
		notifier(customType, text, details);
	};

	/**
	 * Anything a child sends the parent — a mid-run message or its final report —
	 * is unmetered model output landing in the parent's context, N children at
	 * once (review S4). Past the cap it is PERSISTED, not cut: the full text goes
	 * to `<session-dir>/tool-results/<id>.txt` (Claude Code's convention, the
	 * same block MCP results use) and the notification carries a preview plus
	 * the path, so nothing is lost — the parent reads the file when it needs it.
	 */
	const MESSAGE_TO_MAIN_CAP = 10_000;
	const bounded = (text: string, id: string, maxBytes: number): string =>
		persistIfLarge(text, { dir: sessionResultsDir(shared.lastCtx), id, maxBytes });

	/**
	 * Route a nested run's SendMessage {to: "main"}: to the CHILD that spawned it
	 * (steered into the turn that is blocking on the grandchild's result) when
	 * that child is a live resident, else to the main conversation. Without this
	 * the spawning child never saw the message and the main model was told about
	 * work it did not delegate (SUBAGENT-REVIEW L4).
	 */
	const relayToParent = (parentTaskId: string, from: string, name: string, message: string, summary?: string) => {
		// Bounded once: the fallback reuses the same body (and persisted file).
		const body = boundedMessage(name, message);
		const toMain = () => announceAgentMessage(from, name, body);
		const parent = residents.get(parentTaskId);
		if (!parent || parent.handle.exited()) {
			toMain();
			return;
		}
		void parent.handle.send(subagentResultText().fromSubagent({ name, summary, body })).catch(toMain);
	};

	const boundedMessage = (name: string, message: string) => bounded(message, `message-${name}-${Date.now()}`, MESSAGE_TO_MAIN_CAP);
	/**
	 * A child's mid-run message as CC's `<agent-message>` (no hand-back preamble:
	 * it is not a report), addressed from the child's task id — the address
	 * SendMessage reaches it by. CC's frame has no slot for the child's own
	 * one-line summary, so it is dropped here (it still labels the relay to a
	 * parent child).
	 */
	const announceAgentMessage = (from: string, name: string, body: string) =>
		notify("subagent-message", agentMessage({ from, body, midTurn: shared.parentBusy }), { taskId: from, name });
	/** Relay a child's send_message {to: "main"} into this conversation. */
	const notifyAgentMessage = (from: string, name: string, message: string) => announceAgentMessage(from, name, boundedMessage(name, message));

	/** A resident's output file (the launch line and the notification's `<output-file>`). */
	const outputLogPath = (record: AgentRunRecord): string | undefined => record.outputFile;

	/**
	 * Keep a resident's output file current: a link to its session file once
	 * pi has written one (output-link.ts), and until then, or where a link
	 * cannot be made, a spool of the turn's text so far. True once it is the link.
	 */
	const updateOutputFile = (record: AgentRunRecord, text: string): boolean => {
		const path = record.outputFile;
		if (!path) return false;
		const sessionFile = registry.sessionFileFor(record);
		if (sessionFile && linkOutputFile(path, sessionFile)) return true;
		// Never through a link: the write would replace the run's transcript.
		if (!isOutputLink(path)) writeSpool(path, text);
		return false;
	};

	/**
	 * The hand-back for a resident agent's finished turn (its first report, an
	 * update, a reply). Claude Code 2.1.283 sends one `<task-notification>` with
	 * the report inline in `<result>` for a fork in every mode and for every agent
	 * outside auto mode (findings §40). In auto mode a non-fork agent keeps the
	 * two-message form: the report goes out as an `<agent-message>` from the
	 * agent — the preamble, every line indented, auto mode's review flag above it
	 * — and the agent's own `<task-notification>` follows, its `<result>` a
	 * pointer at that message, never the report again. A turn that failed or was
	 * stopped delivered no report, so it is always one notification with the
	 * output (and any flag) inline. Both go through the same notifier, in this
	 * order, so a coalesced round keeps the report ahead of the pointer.
	 */
	const notifyHandBack = (opts: {
		/** The agent's persistent id: `from=` on the message, the SendMessage address. */
		from: string;
		/** The registered task this turn is (the agent's own id, or a SendMessage task's). */
		taskId: string;
		name: string;
		toolUseId?: string;
		outputFile?: string;
		/** The turn's outcome: its status, tool count and tokens come from here. */
		outcome: ChildOutcome;
		/** The turn ended because the user or the model stopped the agent (CC's `killed`); "all" when every agent was stopped at once. Set only when the stop cut the turn short (stopThatEnded). */
		stopped?: StopKind;
		/** Start of the span `outcome`'s tokens and tool uses cover, for CC's `<duration_ms>`. */
		startedAt: number;
		/** The bounded report text (a failed turn's output rides `<result>` instead). */
		report: string;
		review: HandBackVerdict | undefined;
		details?: Record<string, unknown>;
	}) => {
		// A stop of every agent sends one line naming them all (stop-all.ts); the
		// kind was read when the turn ended, as `stopped` is, so a resume during
		// the hand-back review cannot change it.
		// Auto mode's flag on the stopped turn still goes out, as it does after a
		// single stop: the flag must reach the model by every route.
		const warning = opts.review ? handBackWarning(opts.review) : undefined;
		if (opts.stopped === "all" && warning === undefined) return;
		const status: TaskStatus = opts.stopped ? "killed" : opts.outcome.failed ? "failed" : "completed";
		const record = registry.resolve(opts.from);
		// task_output may withdraw only a hand-back its own result repeats: not
		// one carrying auto mode's flag or the turn's own note (task_output
		// returns the report alone), and not a later turn's update, since
		// task_output returns the first turn's report for that task id.
		const withdrawable = warning === undefined && opts.outcome.harnessNote === undefined && opts.details?.update !== true;
		const details = {
			...opts.details,
			taskId: opts.taskId,
			name: opts.name,
			failed: status === "failed",
			reviewed: opts.review !== undefined,
			...(withdrawable ? { [TASK_COMPLETION_KEY]: true } : {}),
		};
		const envelope = (result: string) =>
			taskNotification({
				kind: "agent",
				taskId: opts.taskId,
				toolUseId: opts.toolUseId,
				outputFile: opts.outputFile,
				status,
				summary: agentSummary(record?.description ?? opts.name, status, status === "failed" ? opts.outcome.failureReason : undefined),
				note: agentNote(),
				result,
				usage: { subagentTokens: opts.outcome.usage.total, toolUses: opts.outcome.toolCalls, durationMs: Date.now() - opts.startedAt },
			});
		// The harness's notes above the report: auto mode's flag, then the turn's own note (the web-fetch agent's saved files).
		const above = notesAbove(warning, opts.outcome.harnessNote);
		if (status !== "completed" || record?.agent === FORK_AGENT || shared.permissionMode !== "auto") {
			notify("subagent-result", envelope(withReview(opts.report, above)), details);
			return;
		}
		// CC's mid-turn form applies to hand-backs too (observed live: a report
		// landing while the parent works takes the other opener and the hint).
		notify("subagent-message", agentMessage({ from: opts.from, body: opts.report, handBack: true, warning: above, midTurn: shared.parentBusy }), details);
		notify("subagent-result", envelope(handBackPointer(opts.from, opts.review !== undefined)), details);
	};

	return { notify, bounded, relayToParent, notifyAgentMessage, outputLogPath, updateOutputFile, notifyHandBack };
}
