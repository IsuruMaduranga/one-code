/**
 * The text a completed agent run ended on (pure, no pi imports): its last
 * assistant message's text, read only when the run completed
 * (interrupt.ts `runOutcome` is "ok").
 *
 * Not the same reading as `finalAssistantText` (lib/agents/agent-loader.ts,
 * an agent run's returned value), which skips back past an assistant message
 * with no text, joins text blocks with nothing between them and returns ""
 * for none; nor `answerText` (lib/side-calls/side-call.ts), which reads one
 * completion's content blocks. Here the last assistant message alone counts,
 * its text is `customMessageText` trimmed, and no text is `undefined`.
 */

import { customMessageText } from "../ui/tui-render.ts";
import { type RunMessage, runOutcome } from "./interrupt.ts";

/** The text of the last assistant message of a run, when the run completed. */
export function completedRunText(messages: ReadonlyArray<RunMessage & { content?: unknown }> | undefined, aborted: boolean): string | undefined {
	if (!messages || runOutcome(messages, aborted) !== "ok") return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") return customMessageText(messages[i].content).trim() || undefined;
	}
	return undefined;
}
