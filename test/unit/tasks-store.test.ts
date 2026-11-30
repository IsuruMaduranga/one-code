import { describe, expect, it } from "vitest";
import { formatHiddenTaskWidget, formatTaskWidget, TaskStore } from "../../extensions/tools/tasks/store.ts";

describe("TaskStore", () => {
	it("creates tasks with incrementing ids and pending status", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "first" });
		const b = store.create({ subject: "B", description: "second" });
		expect([a.id, b.id]).toEqual(["1", "2"]);
		expect(a.status).toBe("pending");
	});

	it("updates fields and merges metadata with null-deletes", () => {
		const store = new TaskStore();
		const task = store.create({ subject: "A", description: "d", metadata: { keep: 1, drop: 2 } });
		store.update(task.id, { status: "in_progress", owner: "me", metadata: { drop: null, added: true } });
		const updated = store.get(task.id)!;
		expect(updated.status).toBe("in_progress");
		expect(updated.owner).toBe("me");
		expect(updated.metadata).toEqual({ keep: 1, added: true });
	});

	it("names the fields an update changed, in Claude Code's order, and only those", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "d" });
		store.create({ subject: "B", description: "" });
		expect(store.update(a.id, { subject: "A", description: "new", status: "in_progress", owner: "me", metadata: { k: 1 }, addBlocks: ["2"] }).updatedFields).toEqual([
			"description",
			"owner",
			"metadata",
			"status",
			"blocks",
		]);
		// The same values again change nothing; a known link is not new.
		expect(store.update(a.id, { status: "in_progress", owner: "me", addBlocks: ["2"] }).updatedFields).toEqual([]);
	});

	it("accepts an id written with a leading # (#3 is task 3), in dependency lists too", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		const b = store.create({ subject: "B", description: "" });
		expect(store.get("#1")).toBe(a);
		const outcome = store.update("#2", { status: "in_progress", addBlockedBy: ["#1"] });
		expect(outcome).toEqual({ task: b, updatedFields: ["status", "blockedBy"] });
		expect(b.blockedBy).toEqual(["1"]);
		expect(a.blocks).toEqual(["2"]);
		expect(store.update("#1", { addBlocks: ["#1"] }).problems).toEqual([{ kind: "selfReference", id: "1" }]);
		expect(store.update("#1", { status: "deleted" })).toEqual({ deleted: true });
		expect(store.get("1")).toBeUndefined();
		expect(b.blockedBy).toEqual([]);
	});

	it("keeps dependency links reciprocal in both directions", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		const b = store.create({ subject: "B", description: "" });
		const c = store.create({ subject: "C", description: "" });
		store.update(a.id, { addBlocks: [b.id] });
		store.update(c.id, { addBlockedBy: [a.id] });
		expect(store.get(a.id)!.blocks.sort()).toEqual([b.id, c.id].sort());
		expect(store.get(b.id)!.blockedBy).toEqual([a.id]);
		expect(store.get(c.id)!.blockedBy).toEqual([a.id]);
	});

	it("treats completed and deleted blockers as resolved", () => {
		const store = new TaskStore();
		const blocker = store.create({ subject: "A", description: "" });
		const blocked = store.create({ subject: "B", description: "" });
		store.update(blocked.id, { addBlockedBy: [blocker.id] });
		expect(store.openBlockers(store.get(blocked.id)!)).toEqual([blocker.id]);
		store.update(blocker.id, { status: "completed" });
		expect(store.openBlockers(store.get(blocked.id)!)).toEqual([]);
	});

	it("deleting a task removes it and strips it from other tasks' links", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		const b = store.create({ subject: "B", description: "" });
		store.update(a.id, { addBlocks: [b.id] });
		const outcome = store.update(a.id, { status: "deleted" });
		expect(outcome.deleted).toBe(true);
		expect(store.get(a.id)).toBeUndefined();
		expect(store.get(b.id)!.blockedBy).toEqual([]);
	});

	it("reports unknown ids and unknown dependency targets", () => {
		const store = new TaskStore();
		expect(store.update("99", { status: "completed" })).toEqual({ notFound: true });
		const a = store.create({ subject: "A", description: "" });
		expect(store.update(a.id, { addBlocks: ["7"] }).problems).toEqual([{ kind: "unknownDependencies", ids: ["7"] }]);
	});

	it("distinguishes a self-reference from an unknown dependency id", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		expect(store.update(a.id, { addBlocks: [a.id] }).problems).toEqual([{ kind: "selfReference", id: a.id }]);
		// A valid self-reference alongside a genuinely unknown id reports both.
		expect(store.update(a.id, { addBlockedBy: [a.id, "7"] }).problems).toEqual([
			{ kind: "selfReference", id: a.id },
			{ kind: "unknownDependencies", ids: ["7"] },
		]);
	});

	it("round-trips through snapshot/restore preserving the id counter", () => {
		const store = new TaskStore();
		store.create({ subject: "A", description: "" });
		const snapshot = store.snapshot();
		const restored = new TaskStore();
		restored.restore(snapshot);
		expect(restored.create({ subject: "B", description: "" }).id).toBe("2");
		expect(restored.get("1")!.subject).toBe("A");
	});

	it("formats the widget like Claude Code's pinned task list", () => {
		const store = new TaskStore();
		expect(formatTaskWidget(store)).toEqual([]);
		const a = store.create({ subject: "Set up project", description: "" });
		expect(formatTaskWidget(store)[0]).toBe("  1 task (0 done, 0 in progress, 1 open)");
		const b = store.create({ subject: "Build endpoints", description: "" });
		store.create({ subject: "Add tests", description: "" });
		store.update(a.id, { status: "completed" });
		store.update(b.id, { status: "in_progress" });
		expect(formatTaskWidget(store)).toEqual([
			"  3 tasks (1 done, 1 in progress, 1 open)",
			"  ✔ Set up project",
			"  ◼ Build endpoints",
			"  ◻ Add tests",
		]);
	});

	it.each([
		["pending", "◻"],
		["in_progress", "◼"],
		["completed", "✔"],
	] as const)("displays a multiline %s subject on a single row", (status, mark) => {
		const store = new TaskStore();
		const subject = 'Review "June  report.csv"\r\n\x1b[32m日本語 🧪\x1b[0m';
		const task = store.create({ subject, description: "" });
		store.update(task.id, { status });
		expect(formatTaskWidget(store)[1]).toBe(`  ${mark} Review "June  report.csv" 日本語 🧪`);
		expect(task.subject).toBe(subject);
	});

	it("collapses the widget past maxTasks", () => {
		const store = new TaskStore();
		for (let i = 1; i <= 5; i++) store.create({ subject: `T${i}`, description: "" });
		const lines = formatTaskWidget(store, 3);
		expect(lines).toHaveLength(5); // summary + 3 tasks + overflow
		expect(lines.at(-1)).toBe("  … +2 more");
	});

	it("is finished only when non-empty and every task is completed", () => {
		const store = new TaskStore();
		expect(store.isFinished()).toBe(false);
		const a = store.create({ subject: "A", description: "" });
		const b = store.create({ subject: "B", description: "" });
		store.update(a.id, { status: "completed" });
		expect(store.isFinished()).toBe(false);
		store.update(b.id, { status: "completed" });
		expect(store.isFinished()).toBe(true);
	});

	it("keeps the id counter across a clear, as Claude Code's reset does", () => {
		const store = new TaskStore();
		store.create({ subject: "A", description: "" });
		store.create({ subject: "B", description: "" });
		store.clear();
		expect(store.list()).toEqual([]);
		expect(store.create({ subject: "C", description: "" }).id).toBe("3");
	});

	it("restores a finished snapshot as empty, keeping the id counter", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		store.update(a.id, { status: "completed" });
		const restored = new TaskStore();
		restored.restore(store.snapshot());
		expect(restored.list()).toEqual([]);
		expect(restored.create({ subject: "B", description: "" }).id).toBe("2");
	});

	it("restores an unfinished snapshot as it was", () => {
		const store = new TaskStore();
		const a = store.create({ subject: "A", description: "" });
		store.create({ subject: "B", description: "" });
		store.update(a.id, { status: "completed" });
		const restored = new TaskStore();
		restored.restore(store.snapshot());
		expect(restored.list().map((t) => t.status)).toEqual(["completed", "pending"]);
	});

	it("appends the toggle hint to the summary line, and hides to one line that names the key", () => {
		const store = new TaskStore();
		expect(formatHiddenTaskWidget(store, "alt+t to show")).toEqual([]);
		store.create({ subject: "A", description: "" });
		store.create({ subject: "B", description: "" });
		expect(formatTaskWidget(store, 12, undefined, "alt+t to hide")[0]).toBe("  2 tasks (0 done, 0 in progress, 2 open) · alt+t to hide");
		expect(formatHiddenTaskWidget(store, "alt+t to show")).toEqual(["  2 tasks hidden · alt+t to show"]);
	});
});
