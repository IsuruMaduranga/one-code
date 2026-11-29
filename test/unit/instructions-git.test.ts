/** Only the main session takes the git snapshot; a child session's context block has none. */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import instructionsExtension from "../../extensions/context/instructions/index.ts";
import { GIT_SNAPSHOT_OWNER_CHANNEL } from "../../extensions/lib/context/git-status.ts";
import { makeRecord, RECORD } from "../../extensions/lib/request/ledger/records.ts";
import { REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { stubHome } from "./helpers/home.ts";
import { contextWords } from "../../extensions/lib/context/context-words.ts";

/**
 * A `git` first on PATH that logs each harness `user.email` lookup as it starts and
 * ends, holding it until `release()`, then runs the real git. A blocking
 * lookup could not return before it ended.
 */
function holdEmailLookups(dir: string) {
	const bin = join(dir, "bin");
	const log = join(dir, "email-lookups.log");
	const release = join(dir, "release");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), [
		"#!/bin/sh",
		// Only the harness's own lookups (its config flags mark them), not this test's `git config user.email <value>`.
		`case " $* " in *" core.fsmonitor=false "*" user.email "*) echo start >> '${log}'; i=0; while [ ! -e '${release}' ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; echo end >> '${log}';; esac`,
		`PATH='${process.env.PATH}' exec git "$@"`,
	].join("\n"));
	chmodSync(join(bin, "git"), 0o755);
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
	return {
		lines: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
		release: () => writeFileSync(release, ""),
	};
}

describe("the instructions extension's git snapshot", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "instructions-git-"));
		stubHome(dir);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, ".claude"));
		vi.stubEnv("GIT_AUTHOR_EMAIL", "a@b.com");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		writeFileSync(join(dir, "f.txt"), "x");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	async function contextBlock(owner: boolean, branch: unknown[] = []): Promise<string | undefined> {
		const fake = createFakePi();
		const texts: Array<{ key?: string; text?: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (data) => texts.push(data as never));
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: dir, sessionManager: { getBranch: () => branch } });
		await fake.fireOne("session_start", {}, ctx);
		if (owner) fake.events.emit(GIT_SNAPSHOT_OWNER_CHANNEL, {});
		await fake.fireOne("turn_start", {}, ctx);
		return texts.find((t) => t.key === "instructions-context")?.text;
	}

	/** The context block, the snapshot the base rendered into it, and the email spy. */
	async function snapshotIn(owner: boolean, branch: unknown[] = []) {
		const words = contextWords();
		const gitStatus = vi.spyOn(words, "gitStatus");
		const email = vi.spyOn(words, "email");
		const block = await contextBlock(owner, branch);
		// The snapshot the session took (the base renders it at "start", and a
		// refreshed block swaps the profile's start heading for its compaction one).
		const taken = gitStatus.mock.calls.map((call) => call[0].snapshot).find((snapshot) => snapshot.status === "?? f.txt");
		gitStatus.mockRestore();
		/** Whether the block carries the snapshot rendered `at`. */
		const carries = (at: "start" | "compaction") => taken !== undefined && block !== undefined && block.includes(words.gitStatus({ snapshot: taken, at }));
		return { block, taken, email, carries };
	}

	it("is in the main session's context block", async () => {
		const { carries } = await snapshotIn(true);
		expect(carries("start")).toBe(true);
		expect(carries("compaction")).toBe(false);
	});

	it("is left out in a session nobody claimed it for (a child), which keeps the email", async () => {
		const { block, taken, email } = await snapshotIn(false);
		// No snapshot of this repository was rendered at all.
		expect(taken).toBeUndefined();
		expect(email).toHaveBeenCalledWith({ email: "a@b.com" });
		expect(block).toContain(email.mock.results.at(-1)!.value);
	});

	it("is the compaction's, not the conversation start's, when a process starts before the compaction's epoch opened (R3-L11)", async () => {
		const identity = { api: "anthropic-messages", provider: "acme", model: "m", auth: "key" };
		const branch = [
			{ type: "custom", id: "r1", parentId: null, customType: RECORD.request, data: makeRecord("request", "test", { identity, keep: 0, append: [], head: "h", blobs: { h: {} }, consumed: [], covers: { count: 1, role: "user", timestamp: 1 } }) },
			{ type: "message", id: "a1", parentId: "r1", message: { role: "assistant" } },
			{ type: "compaction", id: "c1", parentId: "a1" },
		];
		const { block, email, carries } = await snapshotIn(true, branch);
		expect(carries("compaction")).toBe(true);
		expect(carries("start")).toBe(false);
		// The compaction's block awaits the email as well.
		expect(email).toHaveBeenCalledWith({ email: "a@b.com" });
		expect(block).toContain(email.mock.results.at(-1)!.value);
	});

	it("is the compaction's after a reload when no request settled before the compaction", async () => {
		const branch = [
			{ type: "message", id: "u1", parentId: null, message: { role: "user" } },
			{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", stopReason: "error" } },
			{ type: "compaction", id: "c1", parentId: "a1" },
		];
		const { carries } = await snapshotIn(true, branch);
		expect(carries("compaction")).toBe(true);
		expect(carries("start")).toBe(false);
	});

	it.skipIf(process.platform === "win32")("looks the email up at the first turn, never in session start, and once per directory in a process", async () => {
		vi.unstubAllEnvs();
		stubHome(dir);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, ".claude"));
		execFileSync("git", ["config", "user.email", "first@example.invalid"], { cwd: dir });
		const lookups = holdEmailLookups(dir);
		const email = vi.spyOn(contextWords(), "email");
		const fake = createFakePi();
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: dir, sessionManager: { getBranch: () => [] } });
		await fake.fireOne("session_start", {}, ctx);
		// A session that ends with no turn leaves no git process behind: give a
		// lookup that session_start started time to reach the fake git.
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(lookups.lines()).toEqual([]);
		// The first turn starts the lookup and waits for it.
		const turn = fake.fireOne("turn_start", {}, ctx);
		await vi.waitFor(() => expect(lookups.lines()).toEqual(["start"]), { timeout: 4_000 });
		lookups.release();
		await turn;
		expect(lookups.lines()).toEqual(["start", "end"]);
		execFileSync("git", ["config", "user.email", "second@example.invalid"], { cwd: dir });
		await fake.fireOne("session_start", { reason: "new" }, ctx);
		await fake.fireOne("turn_start", {}, ctx);
		// The block carries the first answer each time, and git was asked once.
		expect(email.mock.calls.map((call) => call[0].email)).toEqual(["first@example.invalid", "first@example.invalid"]);
		expect(lookups.lines()).toEqual(["start", "end"]);
	});

	it("does not keep a missing email: one configured later is read at the next session's first turn", async () => {
		vi.unstubAllEnvs();
		stubHome(dir);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, ".claude"));
		// No global or system config either, so the first lookup finds nothing.
		vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "no-gitconfig"));
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		const email = vi.spyOn(contextWords(), "email");
		const fake = createFakePi();
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: dir, sessionManager: { getBranch: () => [] } });
		await fake.fireOne("session_start", {}, ctx);
		await fake.fireOne("turn_start", {}, ctx);
		expect(email).not.toHaveBeenCalled();
		execFileSync("git", ["config", "user.email", "later@example.invalid"], { cwd: dir });
		await fake.fireOne("session_start", { reason: "new" }, ctx);
		await fake.fireOne("turn_start", {}, ctx);
		expect(email.mock.calls.map((call) => call[0].email)).toEqual(["later@example.invalid"]);
	});

	it("drops a snapshot that returns after its session ended", async () => {
		const fake = createFakePi();
		const texts: Array<{ key?: string; text?: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (data) => texts.push(data as never));
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: dir, sessionManager: { getBranch: () => [] } });
		await fake.fireOne("session_start", {}, ctx);
		fake.events.emit(GIT_SNAPSHOT_OWNER_CHANNEL, {});
		const turn = fake.fireOne("turn_start", {}, ctx);
		// Past the handler's first checks: git is running when the session ends.
		await new Promise((resolve) => setImmediate(resolve));
		await fake.fireOne("session_shutdown", {}, ctx);
		await turn;
		expect(texts.some((t) => t.key === "instructions-context" && t.text !== undefined)).toBe(false);
	});
});
