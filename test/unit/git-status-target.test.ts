/**
 * The classifier's gitStatus line says what the session's own tree holds, so it
 * calls a tree clean only for a command that stays in that tree.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";
import { MODE_CHANNEL } from "../../extensions/lib/rules/plan-mode-channels.ts";
import { CLASSIFIER_TOOL_META } from "../../extensions/safety/permissions/auto-mode/history.ts";
import permissionsExtension from "../../extensions/safety/permissions/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { useShippedProfileWithAllTools } from "./helpers/profile.ts";

useShippedProfileWithAllTools();
let root: string;
let cwd: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });

beforeAll(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "git-status-target-")));
	cwd = join(root, "project");
	for (const dir of ["project", "other"]) {
		mkdirSync(join(root, dir, "src"), { recursive: true });
		writeFileSync(join(root, dir, "src", "a.txt"), "x\n");
		git("-C", join(root, dir), "init", "-q");
		git("-C", join(root, dir), "add", ".");
		git("-C", join(root, dir), "commit", "-qm", "init");
	}
	writeFileSync(join(root, "other", "src", "a.txt"), "uncommitted work\n");
	vi.stubEnv(envName("STATE_DIR"), join(root, brand.stateDir));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "cfg"));
	vi.stubEnv("HOME", root);
});
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** The gitStatus fact the gate recorded for `command`, judged from the clean project. */
async function gitStatusFor(command: string): Promise<unknown> {
	const fake = createFakePi();
	permissionsExtension(fake.pi as never);
	const ctx = createFakeCtx({
		cwd,
		hasUI: false,
		model: { provider: "anthropic", id: "claude-haiku-4-5", contextWindow: 200_000 },
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "s1", getSessionDir: () => join(root, "session"), getBranch: () => [] },
	});
	await fake.fire("session_start", { reason: "startup" }, ctx);
	fake.events.emit(MODE_CHANNEL, { mode: "auto" });
	await fake.fireOne("tool_call", { toolName: "bash", input: { command }, toolCallId: "c1" }, ctx);
	return fake.appendedEntries.filter((entry) => entry.customType === CLASSIFIER_TOOL_META).map((entry) => (entry.data as { gitStatus?: unknown }).gitStatus)[0];
}

describe("the gitStatus line", () => {
	it("calls the tree clean for a command that stays in it", async () => {
		for (const command of ["git reset --hard", "rm -rf src", `cd ${JSON.stringify(cwd)} && git reset --hard`, "cd src && git reset --hard", "rm -rf src 2>/dev/null"]) expect(await gitStatusFor(command), command).toEqual({ clean: true });
	});

	it("does not call another tree clean", async () => {
		for (const command of ["cd ../other && git reset --hard", "git -C ../other status && git reset --hard", `rm -rf ${JSON.stringify(join(root, "other"))}`, "rm -rf ../other", "rm -rf ~/other", 'cd "$OTHER" && git reset --hard', "cd - && git reset --hard", "cd && git reset --hard", "GIT_DIR=/other/.git GIT_WORK_TREE=/other git reset --hard", "rm -rf ~someone/x"]) expect(await gitStatusFor(command), command).toBeUndefined();
	});
});
