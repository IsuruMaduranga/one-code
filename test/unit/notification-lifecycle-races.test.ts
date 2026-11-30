import { afterEach, describe, expect, it, vi } from "vitest";
import {
	abortKeepsQueue,
	createTaskNotifier,
	NOTIFICATION_ID_KEY,
	TASK_COMPLETION_KEY,
	TASK_OUTPUT_DELIVERED_CHANNEL,
	taskNotification,
} from "../../extensions/lib/notify/notifications.ts";
import { createFakeCtx, createFakePi, type FakePi } from "./helpers/fake-pi.ts";

const completion = (taskId: string) => taskNotification({ kind: "shell", taskId, status: "completed", summary: `${taskId} finished` });
/** A completion's details, as its producer marks them. */
const completes = (taskId: string) => ({ taskId, [TASK_COMPLETION_KEY]: true });
const textAt = (fake: FakePi, index: number) => (fake.sentMessages[index].message.content as Array<{ text: string }>)[0].text;
/** An abort in `mode`: the TUI's (Esc) clears pi's queues first, the others (RPC `abort`) keep them. */
const interrupt = async (fake: FakePi, mode = "tui") => {
	await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
	await fake.fire("agent_settled", {}, createFakeCtx({ mode }));
};
/** pi drains a queued steer: the message_end carrying the details it was sent with. */
const drain = (fake: FakePi, index: number) => fake.fire("message_end", { message: { role: "custom", details: fake.sentMessages[index].message.details } });

describe("abortKeepsQueue", () => {
	it("is false only where pi clears its queues before an abort (the TUI) or the mode is unknown", () => {
		expect(abortKeepsQueue("tui")).toBe(false);
		expect(abortKeepsQueue(undefined)).toBe(false);
		for (const mode of ["rpc", "json", "print"]) expect(abortKeepsQueue(mode)).toBe(true);
	});
});

describe("a notification steered just before an abort", () => {
	const steerThenAbort = async (mode: string) => {
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 0 });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		notify("task-notification", completion("b1"), { taskId: "b1" });
		expect(fake.sentMessages[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
		await interrupt(fake, mode);
		return fake;
	};

	it("RPC abort: pi keeps the steer, so the next prompt carries it once and the notifier sends no copy", async () => {
		const fake = await steerThenAbort("rpc");
		expect(fake.sentMessages).toHaveLength(1);
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		// The new run drains pi's queue before its first request.
		await drain(fake, 0);
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await fake.fire("agent_settled", {}, createFakeCtx({ mode: "rpc" }));
		expect(fake.sentMessages).toHaveLength(1);
	});

	it("keeps the queued completion when an RPC user aborts during provider retry backoff", async () => {
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 0 });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
		notify("task-notification", completion("b1"), { taskId: "b1" });
		// No further agent_end fires when the user cancels the retry.
		await fake.fire("agent_settled", { aborted: true }, createFakeCtx({ mode: "rpc" }));
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		await drain(fake, 0);
		expect(fake.sentMessages).toHaveLength(1);
	});

	it("RPC abort after the client cleared pi's queue: the next settle finds it undelivered and sends it once", async () => {
		const fake = await steerThenAbort("rpc");
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await fake.fire("agent_settled", {}, createFakeCtx({ mode: "rpc" }));
		expect(fake.sentMessages).toHaveLength(2);
		expect(textAt(fake, 1)).toContain("<task-id>b1</task-id>");
		// Not confirmed again: dropped, not looped.
		await fake.fire("agent_start", {});
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await fake.fire("agent_settled", {}, createFakeCtx({ mode: "rpc" }));
		expect(fake.sentMessages).toHaveLength(2);
	});

	it("RPC abort twice before pi drains it: pi still holds the steer, so no copy is sent and the next run's drain confirms it", async () => {
		const fake = await steerThenAbort("rpc");
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		await interrupt(fake, "rpc");
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		expect(fake.sentMessages).toHaveLength(1);
		await drain(fake, 0);
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await fake.fire("agent_settled", {}, createFakeCtx({ mode: "rpc" }));
		expect(fake.sentMessages).toHaveLength(1);
	});

	it("TUI abort (Esc): pi cleared the queue, so the next prompt carries the held copy, once", async () => {
		const fake = await steerThenAbort("tui");
		expect(fake.sentMessages).toHaveLength(1);
		await fake.fire("before_agent_start", {});
		expect(fake.sentMessages).toHaveLength(2);
		expect(fake.sentMessages[1].options).toEqual({ deliverAs: "nextTurn" });
		expect(textAt(fake, 1)).toContain("<task-id>b1</task-id>");
		await fake.fire("agent_start", {});
		await drain(fake, 1);
		await fake.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await fake.fire("agent_settled", {}, createFakeCtx({ mode: "tui" }));
		expect(fake.sentMessages).toHaveLength(2);
	});
});

describe("notification lifecycle races", () => {
	afterEach(() => vi.useRealTimers());

	it("a run an extension opened (pi 1.2.0 messageType custom) does not release held frames as riding a user prompt", async () => {
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 0 });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		await interrupt(fake);
		notify("task-notification", completion("held"), { taskId: "held" });
		const sentBefore = fake.sentMessages.length;
		await fake.fire("before_agent_start", { messageType: "custom", message: { role: "custom" } });
		expect(fake.sentMessages).toHaveLength(sentBefore);
		await fake.fire("agent_start", {});
		expect(fake.sentMessages).toHaveLength(sentBefore + 1);
		expect(fake.sentMessages[sentBefore].options).not.toEqual({ deliverAs: "nextTurn" });
	});

	it("confirming one producer cannot acknowledge another producer's simultaneous notification", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
		const fake = createFakePi();
		const shellNotify = createTaskNotifier(fake.pi as never, { coalesceMs: 0 });
		const monitorNotify = createTaskNotifier(fake.pi as never, { coalesceMs: 0 });
		await fake.fire("before_agent_start", {}, createFakeCtx());
		await fake.fire("agent_start", {});
		shellNotify("task-notification", completion("shell"), { taskId: "shell" });
		monitorNotify("task-notification", completion("monitor"), { taskId: "monitor" });
		const firstDetails = fake.sentMessages[0].message.details as Record<string, unknown>;
		const secondDetails = fake.sentMessages[1].message.details as Record<string, unknown>;
		await fake.fire("message_end", { message: { role: "custom", details: firstDetails } });
		// Esc discarded only the monitor's still-queued completion.
		await interrupt(fake);
		await fake.fire("before_agent_start", {});
		expect(fake.sentMessages).toHaveLength(3);
		expect(textAt(fake, 2)).toContain("<task-id>monitor</task-id>");
		expect(textAt(fake, 2)).not.toContain("<task-id>shell</task-id>");
		expect(firstDetails[NOTIFICATION_ID_KEY]).not.toBe(secondDetails[NOTIFICATION_ID_KEY]);
	});

	it.each(["discarded mid-turn", "arrived during hold"])("withdraws one task from a coalesced completion that was %s", async (arrival) => {
		vi.useFakeTimers();
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 250, withdrawOnDelivery: true });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		if (arrival === "arrived during hold") await interrupt(fake);
		notify("task-notification", completion("first"), completes("first"));
		notify("task-notification", completion("second"), completes("second"));
		await vi.advanceTimersByTimeAsync(250);
		if (arrival === "discarded mid-turn") await interrupt(fake);
		// A finished task_output delivers the first task before the held group is released.
		fake.events.emit(TASK_OUTPUT_DELIVERED_CHANNEL, { taskId: "first" });
		const sentBefore = fake.sentMessages.length;
		await fake.fire("before_agent_start", {});
		expect(fake.sentMessages).toHaveLength(sentBefore + 1);
		const released = textAt(fake, sentBefore);
		expect(released).not.toContain("<task-id>first</task-id>");
		expect(released).toContain("<task-id>second</task-id>");
	});

	it("leaves a sent completion in pi's queue, never sends it again after an interrupt, and withdraws one still coalescing", async () => {
		vi.useFakeTimers();
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 250, withdrawOnDelivery: true });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		notify("task-notification", completion("first"), completes("first"));
		notify("task-notification", completion("second"), completes("second"));
		await vi.advanceTimersByTimeAsync(250);
		notify("task-notification", completion("third"), completes("third"));
		const sentBefore = fake.sentMessages.length;
		// task_output returns the output of a task whose completion already waits
		// in pi's queue (it lands as well: a duplicate, accepted) and of one still
		// in the coalescing window (withdrawn).
		fake.events.emit(TASK_OUTPUT_DELIVERED_CHANNEL, { taskId: "first" });
		fake.events.emit(TASK_OUTPUT_DELIVERED_CHANNEL, { taskId: "third" });
		await vi.advanceTimersByTimeAsync(250);
		expect(fake.sentMessages).toHaveLength(sentBefore);
		// Esc discards pi's queue: the resend keeps its peer and drops the completion task_output returned.
		await interrupt(fake);
		const afterInterrupt = fake.sentMessages.length;
		await fake.fire("before_agent_start", {});
		expect(fake.sentMessages).toHaveLength(afterInterrupt + 1);
		const released = textAt(fake, afterInterrupt);
		expect(released).not.toContain("<task-id>first</task-id>");
		expect(released).toContain("<task-id>second</task-id>");
		expect(released).not.toContain("<task-id>third</task-id>");
	});

	it("withdraws only the task's completion: its progress message and other tasks' notifications stay", async () => {
		vi.useFakeTimers();
		const fake = createFakePi();
		const notify = createTaskNotifier(fake.pi as never, { coalesceMs: 250, withdrawOnDelivery: true });
		await fake.fire("before_agent_start", {});
		await fake.fire("agent_start", {});
		notify("subagent-message", "<agent-message from=\"a1\">checking one last file</agent-message>", { taskId: "a1", name: "a1" });
		notify("task-notification", completion("a1"), completes("a1"));
		notify("task-notification", completion("other"), completes("other"));
		fake.events.emit(TASK_OUTPUT_DELIVERED_CHANNEL, { taskId: "a1" });
		await vi.advanceTimersByTimeAsync(250);
		const sent = fake.sentMessages.map((_, index) => textAt(fake, index)).join("\n");
		expect(sent).toContain("checking one last file");
		expect(sent).toContain("<task-id>other</task-id>");
		expect(sent).not.toContain("<task-id>a1</task-id>");
	});
});
