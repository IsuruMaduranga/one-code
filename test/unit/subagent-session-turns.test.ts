import { describe, expect, it } from "vitest";
import { SessionTurnTracker } from "../../extensions/agents/subagents/session-turns.ts";
import { subagentResultText } from "../../extensions/lib/agents/subagent-text.ts";


/** Hand-built AgentSession events (the shapes session.subscribe delivers). */
const toolStart = (toolName: string, args: unknown) => ({ type: "tool_execution_start", toolName, args });
const assistantEnd = (text: string, usage?: unknown, stopReason?: string, errorMessage?: string) => ({
	type: "message_end",
	message: { role: "assistant", content: [{ type: "text", text }], usage, stopReason, errorMessage },
});
const settled = { type: "agent_settled" };

describe("SessionTurnTracker", () => {
	// SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M1: the outcome was cut at 50,000
	// characters, so the consumers' persistIfLarge never saw anything to persist.
	it("keeps a report past 50,000 characters whole, for the consumers to persist", () => {
		const report = `${"row\n".repeat(17_500)}Verdict: the migration is safe.`;
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(assistantEnd(report));
		t.process(settled);
		expect(report.length).toBeGreaterThan(70_000);
		expect(t.turnOutcome().output).toBe(report);
		expect(t.turnOutcome().failed).toBeUndefined();
	});

	it("tracks a full turn: tool count, usage, final text, and settle", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		expect(t.process(toolStart("read", { path: "a.ts" }))).toBe(false);
		expect(t.process(toolStart("bash", { command: "ls" }))).toBe(false);
		expect(t.process(assistantEnd("all done", { output: 12, totalTokens: 20, cost: { total: 0.001 } }))).toBe(false);
		expect(t.process(settled)).toBe(true);

		expect(t.toolCalls).toBe(2);
		expect(t.actions.map((a) => a.toolName)).toEqual(["read", "bash"]);
		expect(t.turnText).toBe("all done");
		expect(t.usage.output).toBe(12);
		expect(t.turnOutcome().output).toBe("all done");
		expect(t.turnOutcome().failed).toBeUndefined();
	});

	it("resets per-turn state on beginTurn but keeps the transcript and cumulative counts", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(toolStart("read", {}));
		t.process(assistantEnd("first"));
		t.process(settled);
		expect(t.transcript).toBe("first");

		t.beginTurn();
		expect(t.turnText).toBe("");
		expect(t.actions).toEqual([]);
		t.process(toolStart("bash", { command: "echo" }));
		t.process(assistantEnd("second"));
		t.process(settled);

		expect(t.toolCalls).toBe(2); // cumulative across turns
		expect(t.transcript).toBe("first\n\n---\n\nsecond");
		expect(t.turnText).toBe("second");
	});

	it("keeps a finished report's usage while the resident works on its next turn", () => {
		const tracker = new SessionTurnTracker();
		tracker.beginTurn();
		tracker.process(assistantEnd("first", { totalTokens: 30, cost: { total: 0.01 } }));
		tracker.process(settled);
		const first = tracker.turnOutcome();

		tracker.beginTurn();
		tracker.process(assistantEnd("second", { totalTokens: 70, cost: { total: 0.02 } }));
		tracker.process(settled);
		expect(tracker.turnOutcome().usage).toMatchObject({ total: 100, cost: 0.03 });
		expect(first.usage).toMatchObject({ total: 30, cost: 0.01 });
	});

	it("includes the final provider usage in a stopped turn's pending report", () => {
		const tracker = new SessionTurnTracker();
		tracker.beginTurn();
		tracker.markAborted();
		const stopped = tracker.turnOutcome();
		tracker.process(assistantEnd("", { totalTokens: 17 }, "aborted"));
		tracker.process(settled);
		expect(stopped.usage.total).toBe(17);
	});

	it("captures a provider error and clears it on a later successful message", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(assistantEnd("", { output: 0 }, "error", "429 rate limited"));
		expect(t.providerError).toBe("429 rate limited");
		const failed = t.turnOutcome();
		expect(failed.failed).toBe(true);
		expect(failed.output).toBe(subagentResultText().failure({ kind: "providerError", error: "429 rate limited", output: "" }));

		t.process(assistantEnd("recovered", { output: 3 }));
		expect(t.providerError).toBeUndefined();
	});

	it("ignores non-assistant message_end and unknown events", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		expect(t.process({ type: "message_end", message: { role: "user", content: [] } })).toBe(false);
		expect(t.process({ type: "turn_start" })).toBe(false);
		expect(t.toolCalls).toBe(0);
		expect(t.turnText).toBe("");
	});
});

describe("SessionTurnTracker — aborted turns (SUBAGENT-REVIEW M3)", () => {
	it("reports pi's aborted assistant message as terminated, never as the answer", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(toolStart("bash", { command: "sleep 100" }));
		t.process(assistantEnd("I was about to", undefined, "aborted"));
		t.process(settled);
		const outcome = t.turnOutcome();
		expect(outcome.failed).toBe(true);
		expect(outcome.output).toBe(subagentResultText().failure({ kind: "aborted", why: "stopped", output: "I was about to" }));
	});

	it("markAborted covers an abort that lands during a tool call (no aborted assistant message)", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(assistantEnd("partial", undefined, "toolUse"));
		t.process(toolStart("bash", { command: "sleep 100" }));
		t.markAborted("wallClock");
		t.process(settled);
		expect(t.turnOutcome()).toMatchObject({ failed: true, output: subagentResultText().failure({ kind: "aborted", why: "wallClock", output: "partial" }) });
	});

	it("reports a guard's stop with its reason ahead of the abort it caused, and clears it per turn", () => {
		const reason = 'The model kept repeating "Lspnull" in a bash call\'s arguments for over 8,192 characters without finishing the call, so the turn was stopped.';
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.recordTurnFailure(reason);
		t.recordTurnFailure("a later reason loses");
		t.process(assistantEnd("", undefined, "aborted"));
		t.process(settled);
		expect(t.turnOutcome()).toMatchObject({
			failed: true,
			failureReason: reason.replace(/\.$/, ""),
			output: subagentResultText().failure({ kind: "harnessStop", reason, output: "" }),
		});
		expect(t.turnOutcome().output).toBe(`The harness stopped the subagent's turn: ${reason}`);
		t.beginTurn();
		t.process(assistantEnd("fresh answer"));
		t.process(settled);
		expect(t.turnOutcome()).toEqual(expect.objectContaining({ output: "fresh answer" }));
		expect(t.turnOutcome().failureReason).toBeUndefined();
	});

	it("an aborted turn with no text says so, and beginTurn clears the flag", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.markAborted();
		expect(t.turnOutcome()).toMatchObject({ failed: true, output: subagentResultText().failure({ kind: "aborted", why: "stopped", output: "" }) });
		t.beginTurn();
		t.process(assistantEnd("fresh answer"));
		t.process(settled);
		expect(t.turnOutcome()).toMatchObject({ output: "fresh answer" });
		expect(t.turnOutcome().failed).toBeUndefined();
	});
});

describe("turnFailureExtension", () => {
	it("hands a guard's reason from the child's bus to the run's tracker", async () => {
		const { turnFailureExtension } = await import("../../extensions/agents/subagents/runner.ts");
		const { TURN_FAILED_CHANNEL } = await import("../../extensions/lib/notify/interrupt.ts");
		const handlers = new Map<string, (data: unknown) => void>();
		const pi = { events: { on: (channel: string, handler: (data: unknown) => void) => void handlers.set(channel, handler), emit: () => {} } };
		const t = new SessionTurnTracker();
		t.beginTurn();
		turnFailureExtension(t)(pi as never);
		handlers.get(TURN_FAILED_CHANNEL)!({ reason: "The model kept repeating text." });
		handlers.get(TURN_FAILED_CHANNEL)!({});
		expect(t.harnessStop).toBe("The model kept repeating text.");
	});
});

describe("SessionTurnTracker and the web-fetch agent's saved files", () => {
	const fetchEnd = (savedFile?: string, toolName = "web_fetch") => ({ type: "tool_execution_end", toolName, result: { details: savedFile ? { savedFile } : {} } });

	it("puts the turn's saved files in the outcome's note, once each, and starts over each turn", () => {
		const t = new SessionTurnTracker();
		t.trackSavedWebFiles("/r/tool-results");
		t.beginTurn();
		t.process(fetchEnd("/r/tool-results/webfetch-1-a.pdf"));
		t.process(fetchEnd("/r/tool-results/webfetch-1-a.pdf"));
		t.process(fetchEnd("/elsewhere/x.pdf", "bash"));
		t.process(assistantEnd("A PDF."));
		t.process(settled);
		const note = t.turnOutcome().harnessNote ?? "";
		expect(note).toContain("\n- /r/tool-results/webfetch-1-a.pdf\n");
		expect(note.match(/webfetch-1-a\.pdf/g)).toHaveLength(1);
		expect(note).not.toContain("/elsewhere");
		expect(t.turnOutcome().output).toBe("A PDF.");

		t.beginTurn();
		t.process(fetchEnd());
		t.process(assistantEnd("A page."));
		t.process(settled);
		expect(t.turnOutcome().harnessNote).toContain("web_fetch saved no files during this run.");
	});

	it("adds no note for any other agent", () => {
		const t = new SessionTurnTracker();
		t.beginTurn();
		t.process(fetchEnd("/r/tool-results/webfetch-1-a.pdf"));
		t.process(assistantEnd("done"));
		t.process(settled);
		expect(t.turnOutcome().harnessNote).toBeUndefined();
	});
});

