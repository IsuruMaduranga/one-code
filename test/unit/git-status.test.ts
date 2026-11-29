/**
 * The git status block at the start of a conversation (lib/context/git-status.ts):
 * the snapshot the base gathers from git, clipped where the status is long.
 * The block's words: git-status-wording.test.ts.
 */
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectGitStatus, formatGitStatus, GIT_STATUS_MAX_CHARS, gitUserEmail, sharedUserEmail, type GitSnapshot } from "../../extensions/lib/context/git-status.ts";
import { fakeRunner, IN_WORK_TREE } from "./helpers/git-runner.ts";
import { contextWords } from "../../extensions/lib/context/context-words.ts";

const context = contextWords();
/** The profile's block for a snapshot taken at the start of a conversation. */
const block = (snapshot: GitSnapshot) => context.gitStatus({ snapshot, at: "start" });

describe("formatGitStatus", () => {
	it("is the profile's block for the snapshot", () => {
		const snapshot = { branch: "feature/x", mainBranch: "main", user: "Ada Lovelace", status: "M src/a.ts\n?? new.txt", commits: "abc123 First\ndef456 Second" };
		expect(formatGitStatus(snapshot)).toBe(block(snapshot));
	});
});

describe("collectGitStatus", () => {
	const base = IN_WORK_TREE;
	const snapshot = { branch: "feature/x", mainBranch: "feature/x", user: "Ada", status: "M a.ts", commits: "abc First" };

	it("returns null outside a git work tree", async () => {
		expect(await collectGitStatus("/x", fakeRunner({}))).toBeNull();
	});

	it("derives the main branch from origin/HEAD, stripping the origin/ prefix", async () => {
		const collected = await collectGitStatus("/x", fakeRunner({ ...base, "symbolic-ref --short refs/remotes/origin/HEAD": "origin/trunk" }));
		expect(collected).toBe(block({ ...snapshot, mainBranch: "trunk" }));
	});

	it("falls back to a local main, then master, then the current branch", async () => {
		const withMain = fakeRunner({ ...base, "rev-parse --verify --quiet main": "sha" });
		expect(await collectGitStatus("/x", withMain)).toBe(block({ ...snapshot, mainBranch: "main" }));

		const withMaster = fakeRunner({ ...base, "rev-parse --verify --quiet master": "sha" });
		expect(await collectGitStatus("/x", withMaster)).toBe(block({ ...snapshot, mainBranch: "master" }));

		// No origin/HEAD and no local main/master: the current branch stands in.
		expect(await collectGitStatus("/x", fakeRunner(base))).toBe(block(snapshot));
	});

	it("degrades a failing field to empty rather than dropping the block", async () => {
		const noUser = { ...base };
		delete (noUser as Record<string, string>)["config user.name"];
		expect(await collectGitStatus("/x", fakeRunner(noUser))).toBe(block({ ...snapshot, user: "" }));
	});

	it("passes a clean tree as an empty status", async () => {
		expect(await collectGitStatus("/x", fakeRunner({ ...base, "status --porcelain": "" }))).toBe(block({ ...snapshot, status: "" }));
	});

	it("drops the block when git status fails or times out, rather than claiming a clean tree", async () => {
		const noStatus = { ...base };
		delete (noStatus as Record<string, string>)["status --porcelain"];
		expect(await collectGitStatus("/x", fakeRunner(noStatus))).toBeNull();
	});

	it("clips a long status at 2,000 characters with the profile's note naming the shell tool", async () => {
		const lines = Array.from({ length: 5000 }, (_, i) => `?? generated/file-${i}.txt`);
		const status = lines.join("\n");
		const clipped = (shellTool: string) => `${status.substring(0, GIT_STATUS_MAX_CHARS)}${context.gitStatusClipped({ maxChars: GIT_STATUS_MAX_CHARS, shellTool })}`;
		expect(await collectGitStatus("/x", fakeRunner({ ...base, "status --porcelain": status }))).toBe(block({ ...snapshot, status: clipped("bash") }));
		expect(await collectGitStatus("/x", fakeRunner({ ...base, "status --porcelain": status }), "powershell")).toBe(block({ ...snapshot, status: clipped("powershell") }));
		// At the limit exactly, nothing is cut.
		const exact = "x".repeat(GIT_STATUS_MAX_CHARS);
		expect(await collectGitStatus("/x", fakeRunner({ ...base, "status --porcelain": exact }))).toBe(block({ ...snapshot, status: exact }));
	});

	it("asks git nothing more outside a work tree", async () => {
		const asked: string[] = [];
		const block = await collectGitStatus("/x", (args) => {
			asked.push(args.join(" "));
			return null;
		});
		expect(block).toBeNull();
		expect(asked).toEqual(["rev-parse --is-inside-work-tree"]);
	});

	it("starts the work tree's commands together, not one after another", async () => {
		const started: string[] = [];
		const release: Array<() => void> = [];
		const answer = fakeRunner(base);
		const pending = collectGitStatus("/x", (args) => {
			const key = args.join(" ");
			if (key === "rev-parse --is-inside-work-tree") return answer(args);
			started.push(key);
			return new Promise((resolve) => release.push(() => resolve(answer(args))));
		});
		await new Promise((resolve) => setImmediate(resolve));
		// Nothing has answered yet, and every command is already running.
		expect(started).toEqual(expect.arrayContaining(["branch --show-current", "config user.name", "status --porcelain", "log -5 --format=%h %s"]));
		for (const go of release) go();
		expect(await pending).toBe(block(snapshot));
	});

	it("is null, not a rejection, when git cannot even start in the directory", async () => {
		// A working directory that is a file: Node throws from the spawn itself.
		expect(await collectGitStatus(fileURLToPath(import.meta.url))).toBeNull();
	});
});

describe("gitUserEmail", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("is git's user.email, else the author environment, else null", async () => {
		vi.stubEnv("GIT_AUTHOR_EMAIL", " author@example.invalid ");
		vi.stubEnv("EMAIL", "env@example.invalid");
		expect(await gitUserEmail("/x", fakeRunner({ "config user.email": "git@example.invalid" }))).toBe("git@example.invalid");
		expect(await gitUserEmail("/x", fakeRunner({ "config user.email": "" }))).toBe("author@example.invalid");
		vi.stubEnv("GIT_AUTHOR_EMAIL", "");
		expect(await gitUserEmail("/x", fakeRunner({}))).toBe("env@example.invalid");
		vi.stubEnv("EMAIL", "");
		expect(await gitUserEmail("/x", fakeRunner({}))).toBeNull();
	});

	it("is null, not a rejection, when git cannot even start in the directory", async () => {
		vi.stubEnv("GIT_AUTHOR_EMAIL", "");
		vi.stubEnv("EMAIL", "");
		expect(await gitUserEmail(fileURLToPath(import.meta.url))).toBeNull();
	});
});

describe("sharedUserEmail", () => {
	it("shares one lookup per directory and keeps a found email", async () => {
		const known = new Map<string, Promise<string | null>>();
		const lookUp = vi.fn(async (cwd: string) => `${cwd}@example.invalid`);
		const [a, b] = [sharedUserEmail(known, "/a", lookUp), sharedUserEmail(known, "/a", lookUp)];
		expect(a).toBe(b);
		expect(await a).toBe("/a@example.invalid");
		expect(await sharedUserEmail(known, "/a", lookUp)).toBe("/a@example.invalid");
		await sharedUserEmail(known, "/b", lookUp);
		expect(lookUp.mock.calls.map(([cwd]) => cwd)).toEqual(["/a", "/b"]);
	});

	it("drops a lookup that found nothing, so the next one asks again", async () => {
		const known = new Map<string, Promise<string | null>>();
		const answers: (string | null)[] = [null, "later@example.invalid"];
		const lookUp = vi.fn(async () => answers.shift() ?? null);
		expect(await sharedUserEmail(known, "/a", lookUp)).toBeNull();
		expect(await sharedUserEmail(known, "/a", lookUp)).toBe("later@example.invalid");
		expect(lookUp).toHaveBeenCalledTimes(2);
	});
});
