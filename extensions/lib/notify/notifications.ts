/**
 * The frames the harness injects into the conversation on its own — Claude
 * Code 2.1.278's two typed channels, byte-exact where the text is CC's:
 *
 * 1. `<task-notification>` — every background task completion (an agent, a
 *    background shell command, a monitor, a workflow, an MCP task), with a
 *    per-kind `<summary>` line; a monitor's mid-run batch rides the same
 *    envelope with `<event>` in place of `<result>` and no `<status>`.
 * 2. `Another Claude session sent a message:` + `<agent-message from="…">` —
 *    the inter-agent channel, closed by CC's permission-laundering guard. A
 *    subagent's FINAL REPORT rides it as a hand-back: the `[Subagent hand-back]`
 *    preamble, then every report line indented two spaces (a frame-like line at
 *    column zero inside the report is thereby forged). Its completion is a
 *    separate kind=agent `<task-notification>` whose `<result>` only points at
 *    that message — CC's two-message split (working-docs/decisions/subagents-workflows.md).
 *
 * A message from another session on the machine has a frame of its own,
 * `<peer-message>`, in peer-message.ts beside this file: its sender is not an
 * agent of this session, so it shares none of the words below.
 *
 * Wakeups are neither: CC re-invokes the session with the scheduled prompt
 * verbatim (findings §21), so `tools/background/wakeup.ts` sends the prompt as-is.
 *
 * On the wire every `<task-notification>` still sits under CC's
 * `[SYSTEM NOTIFICATION - NOT USER INPUT]` preamble (a variant when it rides
 * with a genuine user prompt), and one that opens a turn of its own is wrapped
 * in `<system-reminder>`. CC adds all of that at send time — its transcripts
 * store the bare block, which is how it was first missed — so the notifier
 * applies it at dispatch (`frameForDelivery`), never the producers.
 *
 * Every literal below was read out of real CC transcripts and the shipped
 * 2.1.278 binary (working-docs/findings/24-claude-code-notifications.md) and is locked
 * by test/unit/notification-fidelity.test.ts. The delivery engine
 * (`createTaskNotifier`, further down) is unchanged by the frame shape.
 */
import { redactSecretValues } from "../profile/secrets.ts";
import { brandedId } from "../profile/brand.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type ExtensionAPI, type ExtensionContext, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { withKeepAlive } from "../core/keep-alive.ts";
import { ONE_SHOT_COMMAND_FAILED_CHANNEL, RunOutcomeLatch } from "./interrupt.ts";
import { escapeXml } from "../core/xml.ts";
import { piFiresBeforeAgentStartForCustomRuns } from "../app/pi-version.ts";
import { isUserRun, PROMPT_OPTIONS_CHANNEL } from "../ui/prompt-options.ts";
import { wrapReminder } from "../request/reminders.ts";
import { HAND_BACK_POINTER_PREFIX, type NotificationWords, type OneShotWork } from "./notifications-text.ts";
import { notificationWords } from "./notification-words.ts";
import { escapeRegExp, indentReport, memoOn } from "../core/text-spans.ts";

/** pi's session-mode union, derived from the context (the package root does not export ExtensionMode itself). */
type ExtensionMode = ExtensionContext["mode"];

// ---------------------------------------------------------------------------
// The inter-agent message channel (CC's `agent-message` type)
// ---------------------------------------------------------------------------

export interface AgentMessageFields {
	/** The sender's address — the value SendMessage reaches it by (its task id). */
	from: string;
	body: string;
	/** A final report: the hand-back preamble, then `body` indented two spaces. */
	handBack?: boolean;
	/**
	 * The harness's notes above a hand-back (`notesAbove`: auto mode's verdict,
	 * `handBackWarning`, then a note such as the web-fetch agent's saved
	 * files): placed above the preamble, indented two spaces and joined by a
	 * single newline — CC's SubagentHandback assembly (`warning\npreamble\nreport`).
	 * Hand-backs only.
	 */
	warning?: string;
	/** Delivered while the receiving session is mid-turn: CC's other opener plus the reply hint — for hand-backs too. */
	midTurn?: boolean;
}

/** Prepend a review flag (auto mode's hand-back verdict) to a body, when there is one. */
export function withReview(body: string, flag: string | undefined): string {
	return flag ? `${flag}\n\n${body}` : body;
}

/** The harness's notes that go above a report, in order (auto mode's flag, then a note such as the web-fetch agent's saved files), as one block; undefined when there are none. */
export function notesAbove(...notes: (string | undefined)[]): string | undefined {
	return notes.filter(Boolean).join("\n\n") || undefined;
}

/** CC's `<agent-message>` envelope: opener, the framed body, a blank line, the guard. */
export function agentMessage(fields: AgentMessageFields): string {
	const words = notificationWords().agentMessage;
	const report = fields.handBack ? `${words.handBackPreamble}\n${indentReport(fields.body)}` : fields.body;
	const body = fields.handBack && fields.warning ? `${indentReport(fields.warning)}\n${report}` : report;
	const midTurn = fields.midTurn === true;
	const opener = midTurn ? words.openerMidTurn : words.opener;
	const hint = midTurn ? words.replyHint : "";
	const from = fields.from.replace(/"/g, "&quot;"); // a task id today; the attribute must survive any address
	return `${opener}\n<agent-message from="${from}">\n${body}\n</agent-message>\n\n${words.guard}${hint}`;
}

// ---------------------------------------------------------------------------
// `<task-notification>` (CC's task kinds: agent / workflow / shell / monitor / mcp)
// ---------------------------------------------------------------------------

export type TaskKind = "agent" | "workflow" | "shell" | "monitor";
/** CC's `<status>` values One Code produces (`killed` is a task_stop / panel stop; CC's rare `stopped` has no producer here). */
export type TaskStatus = "completed" | "failed" | "killed";

/**
 * A producer's own terminal status onto CC's: One Code's `stopped` and a
 * workflow's `aborted` are CC's `killed`; `failed` is `failed`; the rest
 * completed. The one mapping every producer shares (the shell tool derives
 * its status from the finish summary instead — `shellFinish`).
 */
export function taskStatusOf(status: "completed" | "failed" | "stopped" | "aborted" | "killed" | "running"): TaskStatus {
	// `running` is in the union only because the producers' own status enums carry
	// it; a completion notification must never be built from one. Fail loud rather
	// than map it to a false `completed` success (the codebase's no-plausible-wrong
	// rule) — callers pass a terminal status, so this never fires in practice.
	if (status === "running") throw new Error("taskStatusOf received a non-terminal 'running' status; a completion notification must carry a terminal status.");
	if (status === "failed") return "failed";
	if (status === "stopped" || status === "aborted" || status === "killed") return "killed";
	return "completed";
}

/** The `<note>` every agent notification carries, in the profile's words. */
export const agentNote = (): string => notificationWords().agentNote;

/**
 * The `<result>` of an agent's completion notification when its report went
 * out as a hand-back message: a pointer, never the report again. `flagged` is
 * the auto-mode variant (the warning sits above the report in that message).
 * "SubagentHandback" is CC's name for the call a subagent delivers its report
 * through; One Code has no tool by that name, and the reading model only needs
 * the correlation, so the wording stays CC's (notifications-text.ts).
 */
export function handBackPointer(from: string, flagged: boolean): string {
	return notificationWords().handBackPointer({ from, flagged });
}

/** Auto mode's verdict on a resident's finished turn, as the hand-back review answers it. */
export type HandBackVerdict = { kind: "blocked"; reason: string } | { kind: "unavailable"; reason: string };

/**
 * The warning above a flagged hand-back, in the profile's words: `blocked`
 * (the reason's trailing period dropped) or `unavailable` (the review timed
 * out or threw; findings §24). Both reasons are clipped to 500
 * characters: the `unavailable` reason can carry a thrown error's `.message` (a
 * provider body, a stack), and this is the choke point where it enters the
 * model-facing warning, so it must not go in unbounded. The clip is a bound on
 * a diagnostic clause, not on output the model works from, so it is not
 * persisted (working-docs/decisions/subagents-workflows.md, 2026-09-21); the
 * `unavailable` variant marks a clipped reason with an ellipsis, the `blocked`
 * one stays byte-exact with CC.
 */
export function handBackWarning(verdict: HandBackVerdict): string {
	const clipped = verdict.reason.length > 500;
	const reason = verdict.reason.slice(0, 500).replace(/\.$/, "");
	return notificationWords().handBackWarning({ kind: verdict.kind, reason, clipped });
}

/**
 * A flagged hand-back's warning as a tool result carries it: a text block of
 * its own, framed as a system reminder, ahead of the result. The foreground
 * Agent result and `task_output`'s result for a flagged agent task both use
 * it, so the flag reads the same whichever route brings the report.
 */
export function handBackFlagBlock(warning: string): string {
	return wrapReminder(warning);
}

export interface TaskUsage {
	subagentTokens: number;
	toolUses: number;
	durationMs: number;
}

export interface TaskNotificationFields {
	kind: TaskKind;
	taskId: string;
	/** The originating tool call (agent, shell, workflow, a monitor's end). */
	toolUseId?: string;
	/** Where the full output is spooled, when it is. */
	outputFile?: string;
	/** Absent for a monitor's mid-run batch. */
	status?: TaskStatus;
	/** One of the `*Summary` helpers below. */
	summary: string;
	/** Agent only — `agentNote()`. */
	note?: string;
	/** The `<result>` body (`<event>` for a monitor). Escaped on the wire like CC's. */
	result?: string;
	/** Agent only. */
	usage?: TaskUsage;
}

/** CC escapes `&`, `<`, `>` inside `<summary>`, `<result>` and `<event>` (the agent-message body stays raw). */
export const escapeTaskText = escapeXml;

const UNESCAPES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&" };
/** The inverse, for display. */
export function unescapeTaskText(text: string): string {
	return text.replace(/&(?:lt|gt|amp);/g, (entity) => UNESCAPES[entity]);
}

/** CC's `<task-notification>` envelope, tags in CC's order; an absent optional field emits no tag. */
export function taskNotification(fields: TaskNotificationFields): string {
	const lines = ["<task-notification>", `<task-id>${fields.taskId}</task-id>`];
	if (fields.toolUseId) lines.push(`<tool-use-id>${fields.toolUseId}</tool-use-id>`);
	if (fields.outputFile) lines.push(`<output-file>${fields.outputFile}</output-file>`);
	if (fields.status) lines.push(`<status>${fields.status}</status>`);
	lines.push(`<summary>${escapeTaskText(fields.summary)}</summary>`);
	if (fields.note) lines.push(`<note>${fields.note}</note>`);
	if (fields.result !== undefined) {
		const tag = fields.kind === "monitor" ? "event" : "result";
		lines.push(`<${tag}>${escapeTaskText(fields.result)}</${tag}>`);
	}
	if (fields.usage) {
		const u = fields.usage;
		lines.push(
			`<usage><subagent_tokens>${Math.round(u.subagentTokens)}</subagent_tokens><tool_uses>${u.toolUses}</tool_uses><duration_ms>${Math.max(0, Math.round(u.durationMs))}</duration_ms></usage>`,
		);
	}
	lines.push("</task-notification>");
	return lines.join("\n");
}

/** `Agent "NAME" finished` / `failed: REASON` / `was stopped by user`. */
export function agentSummary(name: string, status: TaskStatus, reason?: string): string {
	return notificationWords().summary({ kind: "agent", name, status, ...(reason ? { reason } : {}) });
}

/**
 * `Background command "DESC" completed (exit code 0)` / `failed with exit code N`
 * / `was stopped`. `detail` (a timeout, a signal) is appended in parentheses —
 * One Code's addition; CC's variants carry an exit code or nothing.
 */
export function shellSummary(description: string, status: TaskStatus, exitCode: number | null, detail?: string): string {
	return notificationWords().summary({ kind: "shell", description, status, exitCode, ...(detail ? { detail } : {}) });
}

/** A monitor's mid-run batch. */
export function monitorEventSummary(description: string): string {
	return notificationWords().summary({ kind: "monitorEvent", description });
}

/**
 * A monitor's end. CC's tokens: `" stream ended`, `" ended without producing
 * output`, `" script failed`, `" stopped`. `reason` (an error, a deadline) is
 * appended after a colon — One Code's addition.
 */
export function monitorEndedSummary(description: string, status: TaskStatus, produced: boolean, reason?: string): string {
	return notificationWords().summary({ kind: "monitorEnded", description, status, produced, ...(reason ? { reason } : {}) });
}

/**
 * Claude Code 2.1.330's workflow summary: `Dynamic workflow "NAME" completed`,
 * `Dynamic workflow "NAME" failed: REASON` (`Unknown error` when there is no
 * reason) and `Dynamic workflow "NAME" was stopped` (never a reason). Its
 * `<recovery>` and `<diagnostics>` tags are not mirrored.
 */
export function workflowSummary(name: string, status: TaskStatus, reason?: string): string {
	return notificationWords().summary({ kind: "workflow", name, status, ...(reason ? { reason } : {}) });
}

// ---------------------------------------------------------------------------
// Delivery framing: CC's preamble and <system-reminder> wrapper, applied at dispatch
// ---------------------------------------------------------------------------


/**
 * How a notification reaches the model: steered into a running turn, opening a
 * turn of its own (the session was idle), or appended to the user's next
 * prompt (the post-interrupt hold).
 */
export type Delivery = "mid-turn" | "opens-turn" | "with-user-prompt";

const TASK_BLOCK_RE = /<task-notification>\n[\s\S]*?\n<\/task-notification>/g;

/**
 * CC's send-time framing of the `<task-notification>` blocks in a message: the
 * preamble above each (the with-user-turn variant when it rides a prompt),
 * and, when the message opens a turn, each wrapped in `<system-reminder>`
 * with any closing tag inside it neutralised the way CC does. Agent messages
 * and re-invocations pass through untouched.
 */
export function frameForDelivery(text: string, delivery: Delivery): string {
	const preamble = notificationWords().preamble;
	// A task's output tail rides the frame: a product's secret values leave it here, as they leave tool results.
	return redactSecretValues(text).replace(TASK_BLOCK_RE, (block) => {
		if (delivery === "with-user-prompt") return `${preamble.withUserTurn}${block}`;
		if (delivery === "mid-turn") return `${preamble.alone}${block}`;
		const safe = block.replaceAll(/<\s*\/\s*system-reminder\s*>/gi, "&lt;/system-reminder&gt;");
		return wrapReminder(`${preamble.alone}${safe}`);
	});
}

/**
 * The patterns that read the frames back, built from the same words
 * that build them, so a wording change cannot leave the parsers behind:
 * `delivery` matches everything `frameForDelivery` adds, `frame` both frames.
 */
const framing = memoOn((words: NotificationWords): { delivery: RegExp; frame: RegExp } => {
	const { preamble, agentMessage: message } = words;
	const delivery = new RegExp(
		[
			`<system-reminder>\\n(?=${escapeRegExp(preamble.alone)}|${escapeRegExp(preamble.withUserTurn)})`,
			"(?<=</task-notification>)\\n</system-reminder>",
			escapeRegExp(preamble.alone),
			escapeRegExp(preamble.withUserTurn),
		].join("|"),
		"g",
	);
	const frame = new RegExp(
		[
			"<task-notification>\\n([\\s\\S]*?)\\n</task-notification>",
			`(?:${escapeRegExp(message.openerMidTurn)}|${escapeRegExp(message.opener)})\\n<agent-message from="([^"]*)">\\n([\\s\\S]*?)\\n</agent-message>\\n\\n${escapeRegExp(message.guard)}(?:${escapeRegExp(message.replyHint)})?`,
		].join("|"),
		"g",
	);
	return { delivery, frame };
});
const framingPatterns = () => framing(notificationWords());

/** The inverse for display: drop the wrapper and either preamble, leaving the frames. */
export function unframeDelivery(text: string): string {
	return text.replace(framingPatterns().delivery, "");
}

// ---------------------------------------------------------------------------
// Display: the frames back to something a transcript line can show
// ---------------------------------------------------------------------------

const TAG_RE = {
	summary: /<summary>([\s\S]*?)<\/summary>/,
	result: /<result>([\s\S]*?)<\/result>/,
	event: /<event>([\s\S]*?)<\/event>/,
	status: /<status>([\s\S]*?)<\/status>/,
	durationMs: /<duration_ms>(\d+)<\/duration_ms>/,
};

function tagBody(block: string, tag: keyof typeof TAG_RE): string | undefined {
	return block.match(TAG_RE[tag])?.[1];
}

/** One frame of a notification's wire text, for display. */
export type NotificationFrame =
	| { kind: "agent-message"; from: string; body: string; handBack: boolean }
	| {
			kind: "task";
			summary: string;
			body: string;
			pointer: boolean;
			/** `<status>`, when the frame has one (an agent or shell completion). */
			status?: string;
			/** `<usage>`'s `<duration_ms>`: an agent frame's run time. */
			durationMs?: number;
	  }
	| { kind: "text"; text: string };

/**
 * Split a notification's wire text — one frame, or several coalesced — into
 * its frames: an agent message (its raw body: for a hand-back the preamble and
 * the indented report, any warning above), a task notification (summary and
 * unescaped result/event; `pointer` marks an agent completion whose result
 * only points at the hand-back message), or loose text. The send-time framing
 * (preamble, reminder wrapper) and the guard are model-only and dropped.
 */
export function parseNotificationFrames(wire: string): NotificationFrame[] {
	const text = unframeDelivery(wire);
	const frames: NotificationFrame[] = [];
	let last = 0;
	const preamble = notificationWords().agentMessage.handBackPreamble;
	for (const match of text.matchAll(framingPatterns().frame)) {
		const gap = text.slice(last, match.index).trim();
		if (gap) frames.push({ kind: "text", text: gap });
		if (match[1] !== undefined) {
			const block = match[1];
			const body = tagBody(block, "result") ?? tagBody(block, "event");
			const result = body === undefined ? "" : unescapeTaskText(body).trim();
			const durationMs = tagBody(block, "durationMs");
			frames.push({
				kind: "task",
				summary: unescapeTaskText(tagBody(block, "summary") ?? ""),
				body: result,
				pointer: result.startsWith(HAND_BACK_POINTER_PREFIX),
				status: tagBody(block, "status"),
				durationMs: durationMs === undefined ? undefined : Number(durationMs),
			});
		} else {
			frames.push({ kind: "agent-message", from: match[2], body: match[3], handBack: match[3].includes(preamble) });
		}
		last = match.index + match[0].length;
	}
	const tail = text.slice(last).trim();
	if (tail) frames.push({ kind: "text", text: tail });
	return frames;
}

function displayAgentMessage(from: string, body: string): string {
	const preamble = notificationWords().agentMessage.handBackPreamble;
	const at = body.indexOf(preamble);
	if (at < 0) return `Message from agent ${from}:\n${body}`;
	const dedent = (text: string) =>
		text
			.split("\n")
			.map((line) => line.replace(/^ {2}/, ""))
			.join("\n");
	const warning = dedent(body.slice(0, at)).trim();
	const report = dedent(body.slice(at + preamble.length).replace(/^\n/, ""));
	return [`Report from agent ${from}:`, warning, report].filter(Boolean).join("\n");
}

/**
 * Turn a notification's wire text — one frame, or several coalesced ones — into
 * display text: a task notification becomes its summary line plus the
 * result/event body (unescaped); an agent message its sender line plus the body,
 * a hand-back with the preamble removed and the indentation undone; the guard
 * and the preamble are model-only and dropped. Unframed text is returned
 * trimmed.
 */
export function notificationBody(wire: string): string {
	return framesToText(parseNotificationFrames(wire));
}

/** The plain-text reduction of already-parsed frames (what `notificationBody` returns). */
export function framesToText(frames: NotificationFrame[]): string {
	return frames
		.map((frame) => {
			if (frame.kind === "text") return frame.text;
			if (frame.kind === "task") return frame.body ? `${frame.summary}\n${frame.body}` : frame.summary;
			return displayAgentMessage(frame.from, frame.body);
		})
		.join("\n\n");
}

/**
 * One message carrying several notifications that arrived together, in arrival
 * order. Each frame is self-delimiting, so they are joined by a blank line —
 * the way Claude Code delivers all pending task notifications in one round;
 * pi's steering queue drains one message per LLM call, so merging is the only
 * way N completions cost one call rather than N. Order is preserved, so a
 * hand-back's `<agent-message>` stays ahead of the `<task-notification>` that
 * points at it.
 */
export function mergeNotificationTexts(texts: string[]): string {
	return texts.join("\n\n");
}

/** `details` key carrying a notification's outbox id, so delivery can be matched on `message_end`. */
export const NOTIFICATION_ID_KEY = "notificationId";
/** `details` key on a coalesced message: the `{customType, details}` of each notification it carries, in arrival order. */
export const NOTIFICATION_BATCH_KEY = "notifications";
/**
 * `details` key, `true` on a notification that delivers a task's completion
 * (its report or final output), as opposed to a progress message or a
 * monitor's event batch under the same `taskId`. Only such a notification is
 * withdrawn when `task_output` returns the task's output
 * (`TASK_OUTPUT_DELIVERED_CHANNEL`), so a producer sets it only where that
 * result holds everything the notification says. An agent's hand-back that
 * carries auto mode's review flag never has it (the flag must reach the model
 * by every route), nor does a later turn's update under the agent's first
 * task id (task_output returns the first turn's report).
 */
export const TASK_COMPLETION_KEY = "completesTask";

/** Inject a harness notification (a task/agent completion, a monitor event, a review note) into the conversation. */
export interface TaskNotifier {
	(customType: string, text: string, details?: Record<string, unknown>): void;
	/**
	 * True while notifications are held after an interrupted turn (see
	 * `createTaskNotifier`). A producer that emits a stream of batches (a
	 * monitor) keeps accumulating its own bounded batch while this is true,
	 * instead of adding one held message per flush.
	 */
	holding(): boolean;
}

/**
 * Inert while a profile switches `task_output` off (One Code's does: Claude
 * Code 2.1.327 has no output tool, findings §94); kept for profiles that turn
 * it on.
 *
 * `task_output` announces here that it returns a FINISHED task's output in a
 * tool result, which it always does. A notifier created with
 * `withdrawOnDelivery` then drops that task's completion notification
 * (`TASK_COMPLETION_KEY`) where it has not handed it to pi yet: in its
 * coalescing window, held after an interrupt, or handed to pi but discarded
 * by an interrupt and about to be sent again. That is the background-shell
 * `delivered_as_tool_result` withdrawal, applied to every task kind. Progress
 * messages and other tasks' notifications stay. A completion pi already
 * queued is delivered as well: the model then sees the output twice, which is
 * the lesser harm than a report it never gets.
 */
export const TASK_OUTPUT_DELIVERED_CHANNEL = brandedId("task-output-delivered");
export interface TaskOutputDelivered {
	taskId: string;
}

/** The ExtensionAPI slice the notifier uses (`events` only for `withdrawOnDelivery`). */
export type TaskNotifierApi = Pick<ExtensionAPI, "sendMessage" | "sendUserMessage" | "on"> & {
	events?: { on(channel: string, handler: (data: unknown) => void): unknown; emit?(channel: string, data: unknown): void };
};

/**
 * The yield tool's view of every notifier (each extension has its own, so it
 * asks over the bus): a synchronous query each notifier adds its backlog to,
 * and an event each time one hands a notification to pi. A notification
 * still coalescing has not reached pi yet, so a wait must not end on it; one
 * handed to pi is delivered after the tool call that is waiting.
 */
export const NOTIFIER_BACKLOG_CHANNEL = brandedId("notifier-backlog");
export interface NotifierBacklogQuery {
	/** Notifications in a coalescing window, not yet handed to pi. */
	coalescing: number;
	/** Notifications handed to pi and not yet delivered to the model. */
	handed: number;
}
export const NOTIFICATION_HANDED_CHANNEL = brandedId("notification-handed");

export interface TaskNotifierOptions {
	/**
	 * Notifications arriving within this many milliseconds of the first one are
	 * merged into one message (see `mergeNotificationTexts`). Claude Code batches
	 * within 200 ms; 250 covers "finished together" (parallel agents, a fan-out of
	 * background commands) without a perceptible delay. `0` dispatches
	 * synchronously with no merging.
	 */
	coalesceMs?: number;
	/**
	 * Drop a notification whose `details.taskId` `task_output` has just delivered
	 * as a tool result (`TASK_OUTPUT_DELIVERED_CHANNEL`) while it still waits in
	 * the coalescing window. The shell tools (CC's own withdrawal) and the
	 * subagent runner set it: One Code's task_output returns an agent's full
	 * report, so its hand-back would only repeat it.
	 */
	withdrawOnDelivery?: boolean;
	/**
	 * Whether pi fires `before_agent_start` for a run `sendMessage` opens from
	 * idle (pi 1.2.0 and later). Then such a run builds One Code's system
	 * prompt like a typed one, and no notification needs the user-message
	 * path (see "First turn of a session"). Defaults to the running pi's
	 * version; tests set it to model an older pi.
	 */
	customRunsFireBeforeAgentStart?: boolean;
	/**
	 * Runs once a notification this notifier sent reaches the conversation,
	 * with its customType and the details it was sent with: at its
	 * `message_end`, or at the send for one delivered as a user message (see
	 * "First turn of a session"), whose message carries no details for pi to
	 * hand back. A producer whose message makes something true for the model
	 * (a `/loop` fire's instructions) records that here, not when it calls the
	 * notifier: the notifier may still hold the message, and a `/reload`
	 * drops it.
	 */
	onDelivered?: (customType: string, details: Record<string, unknown>) => void;
}

/**
 * Custom types that are a turn's INPUT rather than a harness frame (a fired
 * wakeup or cron job delivers the model's prompt verbatim). Such a message is
 * never merged with frames — it goes out on its own, in arrival order — or the
 * prompt would abut a `<task-notification>` with nothing marking the switch,
 * and the wrong renderer would draw the pair.
 */
export const REINVOCATION_TYPES: ReadonlySet<string> = new Set(["wakeup", "cron"]);

/**
 * Whether a steer pi queued survives an abort in this run mode (`ctx.mode`).
 * The TUI clears both queues before every abort; RPC, print, json and an
 * in-process child abort without clearing (see `createTaskNotifier`, "An abort
 * keeps the queue outside the TUI"). An unknown mode reads as clearing, the
 * case where a held copy is the only one.
 */
export function abortKeepsQueue(mode: string | undefined): boolean {
	return mode !== undefined && mode !== "tui";
}

/** Default coalescing window (ms). */
export const DEFAULT_COALESCE_MS = 250;

/**
 * Build the notifier for one extension. Call once at factory scope: it
 * registers the `message_end` / `agent_end` / `agent_settled` /
 * `session_start` handlers that make delivery reliable.
 *
 * Delivery policy, written once for every producer: **steered, not a
 * follow-up** — mid-turn the message lands after the current tool batch, so
 * the model can act on a finished task while other work continues (Claude
 * Code's task notifications arrive the same way); a followUp would wait for
 * the whole turn and drain one per settle. When the session is idle,
 * `triggerTurn` starts a turn. The one deliberate exception is a message sent
 * FROM `agent_settled` (the hooks extension), where the turn is already over
 * and only followUp semantics exist.
 *
 * Coalescing: pi drains its steering queue one message per LLM call
 * (`steeringMode` defaults to `one-at-a-time`, a user setting that also
 * governs their own typed steers, so it is not ours to flip), and three
 * background completions arriving in the same second cost three model calls
 * and three replies (STEERING-REVIEW-2026-09-05 M1, measured). Notifications
 * that arrive within `coalesceMs` of each other are therefore merged into one
 * custom message — one frame, N bodies — the way Claude Code delivers all
 * pending task notifications in one round.
 *
 * Delivery guarantee: pi's steering queue is not durable. Esc aborts the turn
 * by clearing BOTH queues and restoring only the user's own queued text to the
 * editor, so a completion steered in mid-turn and not yet drained would vanish
 * — the task reads "completed" while the model never hears of it. Each
 * notification therefore sits in an outbox until pi emits `message_end` for
 * the custom message carrying its id. pi drains every queued steer before a
 * run it was not asked to abort settles (its post-run loop continues while
 * messages are queued), so anything still pending at such an `agent_settled`
 * was discarded (an abort is the exception below); the session is idle by then,
 * so a re-send starts a fresh turn (the same "idle → new turn" path a
 * notification takes when nothing is running). One re-send per notification:
 * if the second copy is not confirmed either, the entry is dropped rather than
 * looping a turn per settle.
 *
 * An abort keeps the queue outside the TUI. pi's `AgentSession.abort()` never
 * touches the queues; the TUI clears them before every abort (Esc, tree
 * navigation and an extension's `ctx.abort()` all go through
 * `restoreQueuedMessagesToEditor`), but RPC `abort`, print and json runs, the
 * SDK and in-process children abort without clearing. A run aborted while
 * streaming returns before it polls the steering queue, so the steer is still
 * there and the next run drains it before its first request. So after an
 * `aborted` settle outside `ctx.mode === "tui"`, an unconfirmed entry stays
 * pending as `queued` (pi still holds it): neither re-sent nor held, and the
 * next run's `message_end` confirms it. Re-sending it there delivered the
 * notification twice. If a client cleared the queue itself (RPC
 * `clear_queue`), the next settle that was not an abort finds the entry still unconfirmed and treats
 * it as discarded then. `abortKeepsQueue` reads the mode.
 *
 * After an interrupt, notifications wait for the user. A turn the user stopped
 * with Esc settles `aborted`; re-sending its discarded notification with
 * `triggerTurn` restarted, within milliseconds, the very work the user had just
 * interrupted (review M2). So once a turn has settled `aborted` or `error`
 * (a turn that died on a provider error should not be restarted by a
 * notification either), every notification — the re-sends and any new one
 * arriving while idle — is held by the notifier itself, not started as a turn.
 * The hold is bounded and ends with the next turn, however it starts:
 *
 * - The user's next prompt (`before_agent_start`) takes everything held as
 *   `nextTurn` messages, which pi appends to that prompt
 *   (`_pendingNextTurnMessages`, filled synchronously before pi reads it),
 *   exactly Claude Code's behaviour after an interrupt. The held frames merge
 *   into one message, as a coalescing window would merge them, so a long
 *   absence costs one message, not one per arrival.
 * - Any other turn start (`agent_start`: a typed skill such as `/loop`, which
 *   pi runs through `sendMessage` and never through `prompt()`, or a scheduled
 *   fire) ends the hold too, and what was held is steered into that turn. A
 *   turn that then settles cleanly leaves no hold behind; before, only a typed
 *   prompt ended it, so one Esc early in a session silenced every later
 *   `/loop` tick.
 * - A fresh re-invocation (a cron or wakeup fire, `REINVOCATION_TYPES`) is
 *   never held: it is the turn's input, scheduled by the user or the loop, so
 *   it opens its turn as it would have without the interrupt. Only a re-send
 *   of one Esc discarded waits. Producers that stream (a monitor) ask
 *   `holding()` and keep their own bounded batch meanwhile.
 *
 * Dead sessions: a producer's callback can outlive the session it belongs to
 * (a background shell finishing after `/clear` replaced the session, or after
 * a `-p` run settled and pi disposed it). pi's extension API then throws from
 * `assertActive`, and from a stream/child-process callback that is an uncaught
 * exception — it took the whole process down (STEERING-REVIEW-2026-09-05 H3,
 * measured both ways). The notifier goes inert on `session_shutdown` and drops
 * anything dispatched afterwards; a throwing `sendMessage` is swallowed as a
 * second line.
 *
 * First turn of a session, on pi before 1.2.0: pi's idle
 * `sendMessage(…, {triggerTurn: true})` calls `_runAgentPrompt` directly and
 * skips the `prompt()` preamble, so no `before_agent_start` fires — and our
 * system prompt is set from that hook.
 * A session whose first input was `/loop …` therefore ran its first request on
 * pi's stock system prompt with no reminder stack (review H1, measured). Until
 * no `prompt()` has run in this process, an idle notification is delivered as a
 * user message (`sendUserMessage`, source "extension"), which takes the full
 * prompt path; the cost is that this one notification renders as a user bubble
 * (the user-message extension's markdown transformer shows only its headline).
 * The usual first-turn case avoids it: the command that started the work (the
 * `/btw` fork) announces pi's prompt options (lib/ui/prompt-options.ts), which
 * system-prompt builds from, and the notification goes the custom-message way
 * with Claude Code's one-line render. Every later notification goes that way. Its turn skips
 * `before_agent_start` too, and pi drops a run's prompt when the run settles,
 * so the system-prompt extension installs the prompt for it from
 * `context_with_system` (`request/system-prompt/idle-turn.ts`). Upstream ask:
 * working-docs/upstream_prs.md #17.
 *
 * pi 1.2.0 fires `before_agent_start` for that run too, so there every
 * notification goes the custom-message way from the start. Before, the
 * fallback ran on every pi, and a `/reload` re-runs the factory, which starts
 * over as if no prompt had run: a re-armed `/loop` wakeup went out as a plain
 * user message and lost its customType and no-op fold (lifecycle grid
 * R3-M17). On an older pi the fallback is still right after a reload: the
 * system-prompt extension has lost the options too, and the user-message
 * path is the only one that rebuilds the prompt.
 */
export function createTaskNotifier(pi: TaskNotifierApi, options: TaskNotifierOptions = {}): TaskNotifier {
	interface Pending {
		customType: string;
		text: string;
		details: Record<string, unknown>;
		resent: boolean;
		/** Handed to pi before an abort that kept pi's queue: pi still holds it and its next run drains it. */
		queued?: boolean;
		/** Unmerged arrivals so a held group can withdraw one task without losing its peers. */
		items: Incoming[];
	}
	interface Incoming {
		customType: string;
		text: string;
		details: Record<string, unknown>;
	}
	const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
	const customRunsPrompt = options.customRunsFireBeforeAgentStart ?? piFiresBeforeAgentStartForCustomRuns(PI_VERSION);
	const pending = new Map<string, Pending>();
	// Every notifier hears every message_end; simultaneous producers must not share an outbox id.
	const producerId = randomUUID();
	let seq = 0;
	const nextId = () => `${producerId}-${++seq}`;
	/** False once the session this notifier belongs to has shut down. */
	let active = true;
	/**
	 * True once an idle turn can be built without `prompt()`: always on pi
	 * 1.2.0 and later; before it, once a prompt has run (the only path that
	 * emits before_agent_start there) or a command announced pi's prompt
	 * options.
	 */
	let prompted = customRunsPrompt;
	/** True between agent_start and agent_settled. */
	let busy = false;
	/** True from a turn settling aborted/errored until the next turn starts: hold, do not start turns. */
	let interrupted = false;
	/** What the hold kept, in arrival order; released as one merged message (see the header). */
	let held: Incoming[] = [];
	const outcome = new RunOutcomeLatch();
	/** Notifications waiting for the coalescing window to close. */
	let batch: Incoming[] = [];
	let batchTimer: ReturnType<typeof setTimeout> | undefined;
	/** Completions handed to pi whose output task_output has since returned: dropped if they are ever sent again. */
	const returned = new WeakSet<Incoming>();

	const dispatch = (id: string, entry: Pending) => {
		if (!active) {
			pending.delete(id);
			return;
		}
		// Held after an interrupt (see the header): kept here, out of reach of
		// Esc's queue clearing, so it leaves the outbox now; a re-send at a
		// later settle would duplicate it. A fresh re-invocation is the one
		// exception: it opens its own turn.
		if (interrupted && !busy && (entry.resent || !REINVOCATION_TYPES.has(entry.customType))) {
			pending.delete(id);
			held.push(...entry.items);
			return;
		}
		try {
			if (!prompted && !busy) {
				// No confirmation possible for a user-role message (no details), and
				// prompt() cannot be cleared by Esc before it starts: count it delivered.
				pending.delete(id);
				// followUp: pi 1.2.0 counts a starting run as busy and rejects a
				// bare send there; when idle, the option changes nothing.
				pi.sendUserMessage(frameForDelivery(entry.text, "opens-turn"), { deliverAs: "followUp" });
				options.onDelivered?.(entry.customType, entry.details);
				return;
			}
			pi.sendMessage(
				{
					customType: entry.customType,
					content: [{ type: "text", text: frameForDelivery(entry.text, busy ? "mid-turn" : "opens-turn") }],
					display: true,
					details: { ...entry.details, [NOTIFICATION_ID_KEY]: id },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
			pi.events?.emit?.(NOTIFICATION_HANDED_CHANNEL, { customType: entry.customType });
		} catch {
			// The session was disposed under us (assertActive). Dropping the notice
			// beats taking the process down from a stream callback.
			pending.delete(id);
		}
	};

	/** One entry for a group: a lone notification as it came, several merged under one text. */
	const merge = (group: Incoming[]): Incoming =>
		group.length === 1
			? group[0]
			: {
					customType: group[0].customType,
					text: mergeNotificationTexts(group.map((n) => n.text)),
					// Keep any pre-batched metadata flat.
					details: {
						[NOTIFICATION_BATCH_KEY]: group.flatMap(
							(n) => (n.details[NOTIFICATION_BATCH_KEY] as unknown[] | undefined) ?? [{ customType: n.customType, details: n.details }],
						),
					},
				};

	/** One outbox entry per group. */
	const enqueue = (group: Incoming[]) => {
		if (group.length === 0) return;
		const id = nextId();
		const entry: Pending = { ...merge(group), resent: false, items: group };
		pending.set(id, entry);
		dispatch(id, entry);
	};

	/**
	 * Split arrivals into delivery groups: frames merge, a standalone
	 * (turn-input) message stands alone, arrival order is kept across the two.
	 */
	const groups = (incoming: Incoming[]): Incoming[][] => {
		const out: Incoming[][] = [];
		let frames: Incoming[] = [];
		for (const item of incoming) {
			if (!REINVOCATION_TYPES.has(item.customType)) {
				frames.push(item);
				continue;
			}
			if (frames.length > 0) out.push(frames);
			frames = [];
			out.push([item]);
		}
		if (frames.length > 0) out.push(frames);
		return out;
	};

	/** Close the coalescing window. */
	const flush = () => {
		batchTimer = undefined;
		const incoming = batch;
		batch = [];
		for (const group of groups(incoming)) enqueue(group);
	};
	const clearBatch = () => {
		if (batchTimer !== undefined) clearTimeout(batchTimer);
		batchTimer = undefined;
		batch = [];
	};

	/** End the hold. `withPrompt`: the user's prompt is being built, so ride it as nextTurn; else steer into the turn that started. */
	const release = (withPrompt: boolean) => {
		interrupted = false;
		const released = held;
		held = [];
		if (!active || released.length === 0) return;
		for (const group of groups(released)) {
			if (!withPrompt) {
				enqueue(group);
				continue;
			}
			const entry = merge(group);
			try {
				// Synchronous up to pi's push onto `_pendingNextTurnMessages`, which
				// the prompt being built reads right after this hook; pi keeps it out
				// of reach of Esc's queue clearing, so no outbox entry.
				pi.sendMessage(
					{
						customType: entry.customType,
						content: [{ type: "text", text: frameForDelivery(entry.text, "with-user-prompt") }],
						display: true,
						details: { ...entry.details, [NOTIFICATION_ID_KEY]: nextId() },
					},
					{ deliverAs: "nextTurn" },
				);
			} catch {
				// Disposed under us (see dispatch).
			}
		}
	};

	pi.events?.on(NOTIFIER_BACKLOG_CHANNEL, (data) => {
		if (!active) return;
		const query = data as NotifierBacklogQuery;
		query.coalescing += batch.length;
		query.handed += pending.size;
	});

	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; customType?: string; details?: unknown };
		if (message.role !== "custom") return;
		const details = message.details as Record<string, unknown> | undefined;
		const id = details?.[NOTIFICATION_ID_KEY];
		if (typeof id !== "string") return;
		pending.delete(id);
		// Every notifier hears every message_end: only its own ids are its deliveries.
		if (details && id.startsWith(`${producerId}-`)) options.onDelivered?.(message.customType ?? "", details);
	});
	pi.on("agent_end", (event, ctx) => {
		outcome.record(event.messages, ctx.signal?.aborted);
	});
	pi.on("agent_settled", (event, ctx) => {
		busy = false;
		const settled = outcome.take();
		// Cancelling a retry after agent_end leaves the last assistant message marked as an error.
		const aborted = event.aborted || settled === "aborted";
		if (aborted || settled === "error") interrupted = true;
		const stillQueued = aborted && abortKeepsQueue(ctx?.mode);
		for (const [id, entry] of [...pending]) {
			// pi kept it through the abort (see the header): its next run drains it.
			// A run aborted again before it drained the queue leaves it there too.
			if (stillQueued) {
				entry.queued = true;
				continue;
			}
			// Queued through an earlier abort and a run that was not aborted went
			// by without draining it: the client cleared pi's queue, so it was discarded.
			entry.queued = false;
			if (entry.resent) {
				pending.delete(id);
				continue;
			}
			// pi discarded it unsent: a completion task_output returned meanwhile goes, its peers stay.
			const items = entry.items.filter((item) => !returned.has(item));
			if (items.length === 0) {
				pending.delete(id);
				continue;
			}
			if (items.length < entry.items.length) Object.assign(entry, merge(items), { items });
			entry.resent = true;
			dispatch(id, entry);
		}
	});
	pi.on("agent_start", () => {
		busy = true;
		// A turn the user did not type (a skill such as /loop, a scheduled fire):
		// the session is working again, so what was held steers into it.
		if (interrupted) release(false);
	});
	pi.on("before_agent_start", (event) => {
		prompted = true;
		// A run an extension opened (pi 1.2.0 fires this for it too) has no user
		// message to ride; agent_start releases into it as before.
		if (isUserRun(event)) release(true);
	});
	pi.events?.on(PROMPT_OPTIONS_CHANNEL, () => {
		prompted = true;
	});
	// A replaced session (/clear, /new, resume) has no use for the old one's undelivered notices.
	pi.on("session_start", () => {
		pending.clear();
		clearBatch();
		held = [];
		active = true;
		prompted = customRunsPrompt;
		busy = false;
		interrupted = false;
	});
	pi.on("session_shutdown", () => {
		active = false;
		clearBatch();
		held = [];
	});
	if (options.withdrawOnDelivery) {
		pi.events?.on(TASK_OUTPUT_DELIVERED_CHANNEL, (data) => {
			const taskId = (data as TaskOutputDelivered | undefined)?.taskId;
			if (taskId === undefined) return;
			const completes = (item: Incoming) => item.details.taskId === taskId && item.details[TASK_COMPLETION_KEY] === true;
			batch = batch.filter((item) => !completes(item));
			held = held.filter((item) => !completes(item));
			// One already in pi's queue lands after the tool call (a duplicate, accepted);
			// if an interrupt discards it instead, it is not sent again.
			for (const entry of pending.values()) for (const item of entry.items) if (completes(item)) returned.add(item);
		});
	}

	const notify = (customType: string, text: string, details: Record<string, unknown> = {}) => {
		if (!active) return;
		batch.push({ customType, text, details });
		if (coalesceMs <= 0) {
			flush();
			return;
		}
		if (batchTimer === undefined) {
			batchTimer = setTimeout(flush, coalesceMs);
			(batchTimer as { unref?: () => void }).unref?.();
		}
	};
	return Object.assign(notify, { holding: () => active && interrupted && !busy });
}

/**
 * Whether this session survives past the current turn, i.e. whether a
 * notification queued for later can ever be delivered. One-shot modes
 * (`-p` prints, `--mode json`) dispose the session as soon as the prompt
 * settles, so work that reports back via a task notifier must run
 * blocking there instead of detaching. Exhaustive over pi's ExtensionMode,
 * so a mode pi adds later fails the typecheck here instead of silently
 * falling into either branch.
 */
export function sessionOutlivesTurn(mode: ExtensionMode): boolean {
	switch (mode) {
		case "tui":
		case "rpc":
			return true;
		case "print":
		case "json":
			return false;
		default:
			return assertNever(mode);
	}
}

/**
 * What a one-shot session (`-p`, `--mode json`) changes for the model, said
 * before its first call. Without it the tool descriptions promise detached
 * work, notifications and questions the session cannot deliver, and the model
 * learns otherwise only from a result: in the 2026-10-04 Codex battery both
 * GPT-6 models planned around background shells, agents, monitors, cron jobs
 * and the question dialog, then had to retract. One Code's own text; Claude
 * Code sends no such block.
 */
export function oneShotSessionNote(): string {
	return notificationWords().oneShotSession;
}

/**
 * The notice that a session whose first message said it was one-shot runs
 * interactively now (a `-p` session continued in the TUI). One Code's own text.
 */
export function interactiveSessionNote(): string {
	return notificationWords().interactiveSession;
}

function assertNever(mode: never): never {
	throw new Error(`Unhandled session mode: ${String(mode)}`);
}

/**
 * Submit a user turn and keep a one-shot command alive through preflight AND
 * settlement. Create once at extension factory scope, not once per command.
 *
 * Unlike sendMessage, sendUserMessage awaits input hooks/auth/before_agent_start
 * before marking the run active. waitForIdle alone therefore returns too soon.
 * Serialize one-shot commands across extensions and wait out any active run
 * before sending: a queued message need not emit agent_start. Correlate that
 * event with the sending async context, never the next unrelated start. Then
 * waitForIdle covers tools, follow-ups and retries. TUI/RPC stay fire-and-forget.
 *
 * pi's void API reports preflight errors separately, without a completion event.
 * Bound the start wait so an error or an input hook consuming the prompt cannot
 * hang a print process forever. The timeout applies only to startup, not the run.
 */
export function createUserMessageSender(pi: Pick<ExtensionAPI, "on" | "sendUserMessage" | "events">) {
	type Waiter = { start(): void; stop(): void };
	const pending = new Set<Waiter>();
	const sending = new AsyncLocalStorage<Waiter>();
	let active = true;
	let previous = Promise.resolve();
	// Each extension has its own module instance. Reserve the same position in
	// all senders through the session bus, not shared module state.
	pi.events.on(brandedId("user-turn-queue"), (data) => {
		if (!active) return;
		const reservation = data as { before: Promise<void>[]; done: Promise<void> };
		reservation.before.push(previous);
		previous = reservation.done;
	});
	pi.on("agent_start", () => {
		// Async preflight preserves the sending call's context, including input
		// transformations. An unrelated turn must not release this command.
		sending.getStore()?.start();
	});
	pi.on("session_shutdown", () => {
		active = false;
		for (const waiter of pending) waiter.stop();
		pending.clear();
		sending.disable();
	});
	// A replacement session (/new, /resume) reuses this extension instance:
	// its commands report their failures again, and never queue behind a
	// reservation the old session left unreleased.
	pi.on("session_start", () => {
		active = true;
		previous = Promise.resolve();
	});
	return async (
		ctx: Parameters<typeof awaitOneShotTurn>[0],
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
		options?: Parameters<ExtensionAPI["sendUserMessage"]>[1],
	): Promise<void> => {
		if (!active) throw new Error("Session shut down before the command's user turn completed.");
		if (sessionOutlivesTurn(ctx.mode)) {
			// followUp by default: pi 1.2.0 counts a starting run as busy and
			// rejects a send without deliverAs there; when idle it changes nothing.
			pi.sendUserMessage(content, { ...options, deliverAs: options?.deliverAs ?? "followUp" });
			return;
		}
		let release!: () => void;
		const reservation = { before: [] as Promise<void>[], done: new Promise<void>((resolve) => { release = resolve; }) };
		pi.events.emit(brandedId("user-turn-queue"), reservation);
		await withKeepAlive(async () => {
			let start!: () => void;
			let fail!: (error: Error) => void;
			const started = new Promise<void>((resolve) => { start = resolve; });
			const stopped = new Promise<never>((_resolve, reject) => { fail = reject; });
			const waiter = { start, stop: () => fail(new Error("Session shut down before the command's user turn completed.")) };
			let timer: ReturnType<typeof setTimeout> | undefined;
			pending.add(waiter);
			try {
				await Promise.race([Promise.all(reservation.before), stopped]);
				// A queued user message can be consumed in an existing run without
				// another agent_start. One-shot commands run after that run settles.
				if (!ctx.isIdle()) await Promise.race([awaitOneShotTurn(ctx), stopped]);
				if (!active) throw new Error("Session shut down before the command's user turn completed.");
				timer = setTimeout(() => fail(new Error("Command's user turn did not start within 30 seconds. Check model authentication and extension input hooks, then retry.")), 30_000);
				// A raw extension send can still start during preflight. Without a
				// per-send queue acknowledgement, reject that race rather than run
				// a queued command we would then incorrectly report as not started.
				sending.run(waiter, () => pi.sendUserMessage(content, options ? { ...options, deliverAs: undefined } : undefined));
				await Promise.race([started, stopped]);
				clearTimeout(timer);
				await Promise.race([awaitOneShotTurn(ctx), stopped]);
			} finally {
				clearTimeout(timer);
				pending.delete(waiter);
				release();
			}
		}).catch((error) => {
			// pi logs command-handler rejections but runPrintMode still returns
			// success. Tell the session's run-status extension without touching the
			// process-wide code here (a later prompt may succeed, or this may be
			// a child). A shutdown rejection must not act on a disposed session.
			if (active) pi.events.emit(ONE_SHOT_COMMAND_FAILED_CHANNEL, {});
			throw error;
		});
	};
}

/**
 * Block until the current agent run settles, but only in one-shot modes.
 *
 * A command handler that starts a turn through `pi.sendMessage`/`sendUserMessage`
 * returns before that turn runs — the call is fire-and-forget. In `-p`/`--mode
 * json` pi's runner disposes the session the moment the command handler returns
 * (`session.prompt()` awaits nothing more for a `/command`), so the process exits
 * before the triggered turn produces anything. Awaiting here keeps the one-shot
 * alive until the run it kicked off has settled. Interactive/RPC keep the live
 * event loop, so they detach as before and this returns immediately.
 *
 * `waitForIdle()` exists on a command context; a plain event-handler context
 * (e.g. the `input` hook) only exposes `isIdle()`, so poll that as the fallback.
 * `pi.sendMessage` marks the run active synchronously. `sendUserMessage` does
 * not: use createUserMessageSender for that API so its preflight finishes first.
 */
export async function awaitOneShotTurn(ctx: {
	mode: ExtensionMode;
	isIdle(): boolean;
	waitForIdle?: () => Promise<void>;
}): Promise<void> {
	if (sessionOutlivesTurn(ctx.mode)) return;
	if (ctx.waitForIdle) {
		await ctx.waitForIdle();
		return;
	}
	while (!ctx.isIdle()) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * The sentence a tool adds to its result when `sessionOutlivesTurn` was false
 * and it ran its normally-detached work to completion instead. One wording for
 * bash, monitor and workflow, so the model reads the same rule everywhere.
 */
export function oneShotNote(work: OneShotWork): string {
	return notificationWords().oneShotNote(work);
}
