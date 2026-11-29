/**
 * The harness's note on a hand-back (agents/subagents/hand-back.ts): the
 * web-fetch agent's saved-files note goes above the report on each route the
 * report takes, below auto mode's flag, and never inside the indented report.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandBack } from "../../extensions/agents/subagents/hand-back.ts";
import { RunRegistry } from "../../extensions/agents/subagents/runs.ts";
import type { ChildOutcome } from "../../extensions/agents/subagents/outcome.ts";
import { emptyUsage } from "../../extensions/lib/agents/usage.ts";
import { HAND_BACK_PREAMBLE } from "../../extensions/lib/notify/notifications-text.ts";
import { TASK_COMPLETION_KEY } from "../../extensions/lib/notify/notifications.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

const NOTE = "[Harness note, not part of the agent's report: web_fetch saved no files during this run.]";

/** The text the parent receives for one finished turn, in permission mode `mode`. */
async function delivered(mode: string, harnessNote: string | null = NOTE, withdrawable?: (marked: boolean) => void): Promise<string> {
	vi.useFakeTimers();
	const fake = createFakePi();
	const shared = { permissionMode: mode, lastCtx: undefined, shuttingDown: false, parentBusy: false };
	const { notifyHandBack } = createHandBack({ pi: fake.pi as never, shared, registry: new RunRegistry(), residents: new Map() });
	const outcome: ChildOutcome = { output: "A PDF.", toolCalls: 1, usage: emptyUsage(), actions: [], ...(harnessNote ? { harnessNote } : {}) };
	notifyHandBack({ from: "a1", taskId: "a1", name: "web-fetch-1", outcome, startedAt: Date.now(), report: "A PDF.", review: undefined });
	await vi.runAllTimersAsync();
	withdrawable?.(fake.sentMessages.some((sent) => (sent.message as { details?: Record<string, unknown> }).details?.[TASK_COMPLETION_KEY] === true));
	return fake.sentMessages
		.flatMap((sent) => (sent.message as { content: { text: string }[] }).content)
		.map((block) => block.text)
		.join("\n");
}

afterEach(() => vi.useRealTimers());

describe("the hand-back's harness note", () => {
	it("goes above the report in the task notification's result", async () => {
		const text = await delivered("default");
		expect(text).toContain(`${NOTE}\n\nA PDF.`);
	});

	it("goes above the preamble, indented like auto mode's flag, in auto mode's agent message", async () => {
		const text = await delivered("auto");
		expect(text).toContain(`  ${NOTE}\n${HAND_BACK_PREAMBLE}\n  A PDF.`);
	});

	it("is absent when the outcome has none", async () => {
		const text = await delivered("default", null);
		expect(text).not.toContain("Harness note");
	});

	it("is never withdrawn by task_output, which returns the report alone", async () => {
		let marked: boolean | undefined;
		await delivered("default", NOTE, (m) => (marked = m));
		expect(marked).toBe(false);
		await delivered("default", null, (m) => (marked = m));
		expect(marked).toBe(true);
	});
});
