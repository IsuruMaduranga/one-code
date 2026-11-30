/**
 * Scheduled jobs survive /reload (design.md section 13, answer 5): the process
 * keeps running, so the session's crons and wakeups come back from the branch.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "../../extensions/lib/profile/brand.mjs";
import { describe, expect, it } from "vitest";
import { CronStore, JOB_FIRED_ENTRY, scheduledJobsOnBranch, WAKEUP_ARMED_ENTRY } from "../../extensions/lib/agents/cron.ts";

const cronSession = "current";
const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });
const result = (toolCallId: string, toolName: string, details: Record<string, unknown>, timestamp = 1_000) => ({ type: "message", message: { role: "toolResult", toolCallId, toolName, content: [], details: { cronSession, ...details }, timestamp } });
const fire = (customType: "cron" | "wakeup", jobId: string, final: boolean) => ({ type: "custom_message", customType, details: { jobId, final } });

it("restores scheduled work only within the process and session that created it", () => {
	const dir = mkdtempSync(join(tmpdir(), "cron-session-"));
	const probe = fileURLToPath(new URL("./fixtures/cron-session.mjs", import.meta.url));
	const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [probe, dir, ...args], {
		encoding: "utf8", timeout: 30_000,
		env: { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), [envName("STATE_DIR")]: dir },
	}));
	try {
		const original = run();
		expect(original).toMatchObject({ startup: 0, beforeScheduling: 0, afterTree: 2, afterReload: 2, afterFork: 0, afterNew: 0, afterResume: 0 });
		expect(readFileSync(original.file, "utf8")).toContain("Review the calendar.");
		expect(run(original.file)).toMatchObject({ startup: 0, beforeScheduling: 0, afterTree: 0, afterReload: 0, withNewJob: 1 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("scheduledJobsOnBranch", () => {
	it("ignores an older keepalive and scheduling results without a session marker", () => {
		const branch = [
			call("old", "cron_create", { prompt: "old reminder" }),
			result("old", "cron_create", { jobId: "old", cron: "0 12 * * *", cronSession: undefined }),
			call("w", "schedule_wakeup", { prompt: "new wakeup" }),
			result("w", "schedule_wakeup", { jobId: "w", scheduledFor: 61_000 }),
			{ type: "custom", customType: WAKEUP_ARMED_ENTRY, data: { id: "k", prompt: "old keepalive", fireAt: 900_000, cronSession: "earlier" } },
		];
		expect(scheduledJobsOnBranch(branch, cronSession).map((job) => job.id)).toEqual(["w"]);
	});

	it("keeps created crons with their prompts, minus deletes and final fires", () => {
		const branch = [
			call("c1", "cron_create", { cron: "*/5 * * * *", prompt: "check the build" }),
			result("c1", "cron_create", { jobId: "j1", cron: "*/5 * * * *", recurring: true }),
			call("c2", "cron_create", { cron: "0 9 * * *", prompt: "standup", recurring: false }),
			result("c2", "cron_create", { jobId: "j2", cron: "0 9 * * *", recurring: false }),
			call("c3", "cron_create", { cron: "0 * * * *", prompt: "gone" }),
			result("c3", "cron_create", { jobId: "j3", cron: "0 * * * *", recurring: true }),
			call("c4", "cron_delete", { id: "j3" }),
			result("c4", "cron_delete", { jobId: "j3" }),
			fire("cron", "j2", true),
			fire("cron", "j1", false),
		];
		expect(scheduledJobsOnBranch(branch, cronSession)).toEqual([{ id: "j1", cron: "*/5 * * * *", prompt: "check the build", recurring: true, source: "model", createdAt: 1_000 }]);
	});

	it("reads a fire from its own record, which a fire sent as a plain user message after a /reload still writes", () => {
		const branch = [
			call("c1", "cron_create", { cron: "30 14 21 10 *", prompt: "once", recurring: false }),
			result("c1", "cron_create", { jobId: "j1", cron: "30 14 21 10 *", recurring: false }),
			call("c2", "cron_create", { cron: "*/5 * * * *", prompt: "tick" }),
			result("c2", "cron_create", { jobId: "j2", cron: "*/5 * * * *", recurring: true }),
			{ type: "custom", customType: JOB_FIRED_ENTRY, data: { jobId: "j1", final: true, source: "model" } },
			{ type: "custom", customType: JOB_FIRED_ENTRY, data: { jobId: "j2", final: false, source: "model" }, timestamp: "2026-10-21T10:00:00.000Z" },
		];
		expect(scheduledJobsOnBranch(branch, cronSession).map((job) => [job.id, job.lastFiredAt])).toEqual([["j2", Date.parse("2026-10-21T10:00:00.000Z")]]);
	});

	it("cancels the pending wakeup at a schedule past the loop's age, and re-arms the keepalive's own", () => {
		const wakeup = (id: string, prompt: string, scheduledFor: number) => [call(id, "schedule_wakeup", { delaySeconds: 60, prompt, reason: "r", noop: false }), result(id, "schedule_wakeup", { scheduledFor })];
		expect(scheduledJobsOnBranch([...wakeup("w1", "tick", 61_000), ...wakeup("w2", "tick", 0)], cronSession)).toEqual([]);
		const keepalive = { type: "custom", customType: WAKEUP_ARMED_ENTRY, data: { id: "k1", prompt: "tick", fireAt: 900_000, cronSession } };
		expect(scheduledJobsOnBranch([...wakeup("w1", "tick", 61_000), fire("wakeup", "x", false), keepalive], cronSession).map((job) => [job.id, job.fireAt])).toEqual([["k1", 900_000]]);
	});

	it("replays a wakeup under the store's id, so a cron_delete of it holds, with its loop start", () => {
		const branch = [
			call("w1", "schedule_wakeup", { delaySeconds: 60, prompt: "tick", reason: "r", noop: false }),
			result("w1", "schedule_wakeup", { scheduledFor: 61_000, jobId: "abc12345", startedAt: 500 }),
		];
		expect(scheduledJobsOnBranch(branch, cronSession).map((job) => [job.id, job.chainStartedAt])).toEqual([["abc12345", 500]]);
		expect(scheduledJobsOnBranch([...branch, call("d1", "cron_delete", { id: "abc12345" }), result("d1", "cron_delete", { jobId: "abc12345" })], cronSession)).toEqual([]);
	});

	it("keeps only the latest wakeup, until it fires or the loop stops", () => {
		const wakeup = (id: string, prompt: string, scheduledFor: number) => [call(id, "schedule_wakeup", { delaySeconds: 60, prompt, reason: "r", noop: false }), result(id, "schedule_wakeup", { scheduledFor })];
		const scheduled = [...wakeup("w1", "first", 61_000), ...wakeup("w2", "second", 121_000)];
		expect(scheduledJobsOnBranch(scheduled, cronSession).map((job) => [job.prompt, job.fireAt])).toEqual([["second", 121_000]]);
		expect(scheduledJobsOnBranch([...scheduled, fire("wakeup", "x", true)], cronSession)).toEqual([]);
		expect(scheduledJobsOnBranch([...scheduled, call("s", "schedule_wakeup", { stop: true }), result("s", "schedule_wakeup", { stopped: true })], cronSession)).toEqual([]);
	});
});

describe("CronStore.restore", () => {
	it("re-arms a job under its own id, and drops a recurring one past its age", () => {
		const store = new CronStore({ jitter: false, maxAgeMs: 10_000 });
		const now = Date.parse("2026-10-21T10:02:00");
		expect(store.restore({ id: "j1", cron: "*/5 * * * *", prompt: "p", recurring: true, source: "model", createdAt: now - 1_000 }, now)).toBe(true);
		expect(store.get("j1")?.nextFireAt).toBe(Date.parse("2026-10-21T10:05:00"));
		expect(store.restore({ id: "old", cron: "*/5 * * * *", prompt: "p", recurring: true, source: "model", createdAt: now - 20_000 }, now)).toBe(false);
		expect(store.restore({ id: "w", cron: "3 10 * * *", prompt: "wake", recurring: false, source: "wakeup", createdAt: now, fireAt: now + 60_000 }, now)).toBe(true);
		expect(store.get("w")?.nextFireAt).toBe(now + 60_000);
	});

	it("makes a fire missed during the reload due at once, counting from the job's last fire on the branch", () => {
		const store = new CronStore({ jitter: false, maxAgeMs: 3_600_000 });
		const now = Date.parse("2026-10-21T10:07:00");
		// Created at 9:58, last fired at 10:00; the 10:05 fire fell during the reload.
		store.restore({ id: "j1", cron: "*/5 * * * *", prompt: "p", recurring: true, source: "model", createdAt: Date.parse("2026-10-21T09:58:00"), lastFiredAt: Date.parse("2026-10-21T10:00:00") }, now);
		expect(store.get("j1")?.nextFireAt).toBe(Date.parse("2026-10-21T10:05:00"));
		// A one-shot due during the reload.
		store.restore({ id: "j2", cron: "6 10 21 10 *", prompt: "once", recurring: false, source: "model", createdAt: Date.parse("2026-10-21T10:01:00") }, now);
		expect(store.get("j2")?.nextFireAt).toBe(Date.parse("2026-10-21T10:06:00"));
	});

	it("reads a recurring job's last fire from the branch", () => {
		const branch = [
			call("c1", "cron_create", { cron: "*/5 * * * *", prompt: "check the build" }),
			result("c1", "cron_create", { jobId: "j1", cron: "*/5 * * * *", recurring: true }),
			{ ...fire("cron", "j1", false), timestamp: "2026-10-21T10:00:00.000Z" },
		];
		expect(scheduledJobsOnBranch(branch, cronSession)[0]?.lastFiredAt).toBe(Date.parse("2026-10-21T10:00:00.000Z"));
	});
});
