/**
 * Claude Code's `# gitStatus` section — part of the context reminder on the
 * first user message (context/instructions/instructions.ts buildContextBlock) in a git repo,
 * identical across model tiers, and a one-time snapshot:
 * CC states it is "the git status at the start of the conversation" and "will not
 * update during the conversation", so it is computed once per session and frozen.
 *
 * Format and commands reverse-engineered from real CC captures
 * (git-cc-sonnet.json / git-cc-haiku.json): `git branch --show-current`, the main
 * branch from `origin/HEAD` (falling back to a local main/master), `git config
 * user.name`, `git status --porcelain`, and `git log -5 --format='%h %s'`. Both
 * the status and the log are whole-output `.trim()`ed — which is why a leading
 * `??`/` M` porcelain line renders flush-left in the capture.
 *
 * Bounded the way Claude Code bounds it: the status is clipped at 2,000
 * characters with Claude Code's note, a clean tree reads `(clean)`, an empty
 * user name drops the `Git user:` line, and a `git status` that fails or hangs
 * past the timeout drops the whole block, as Claude Code does on a failed
 * snapshot.
 *
 * The module is pure apart from its two default runners; both collectors take
 * an injectable runner so the git commands can be faked in unit tests.
 * `collectGitStatusAsync` is the one a session's turn uses, so the terminal
 * keeps painting while git runs; `collectGitStatus` holds the logic and serves
 * the one caller that cannot wait (the resumed-session check, inside a render).
 */

import { brandedId } from "../profile/brand.mjs";
import { execFile, execFileSync } from "node:child_process";
import { HARNESS_GIT_CONFIG } from "./git.ts";
import { contextWords } from "./context-words.ts";

export interface GitSnapshot {
	branch: string;
	mainBranch: string;
	user: string;
	/** `git status --porcelain`, trimmed. */
	status: string;
	/** `git log -5 --format='%h %s'`, trimmed. */
	commits: string;
}


/** The main session's system-prompt extension claims the snapshot on this channel; a child session never does. */
export const GIT_SNAPSHOT_OWNER_CHANNEL = brandedId("git-snapshot-owner");

/** Claude Code's limit on the status inside the block, in characters. */
export const GIT_STATUS_MAX_CHARS = 2000;

/** Each git command's time limit: a hung `git status` (a network filesystem) must not block the first turn. */
export const GIT_TIMEOUT_MS = 10_000;

/**
 * The status as the block carries it: cut at 2,000 characters with Claude
 * Code's note, which names the shell tool the model has.
 */
export function clipGitStatus(status: string, shellTool = "bash"): string {
	if (status.length <= GIT_STATUS_MAX_CHARS) return status;
	return `${status.substring(0, GIT_STATUS_MAX_CHARS)}${contextWords().gitStatusClipped({ maxChars: GIT_STATUS_MAX_CHARS, shellTool })}`;
}

/** The git status block for a snapshot, in the profile's words. */
export function formatGitStatus(s: GitSnapshot): string {
	return contextWords().gitStatus({ snapshot: s, at: "start" });
}

/** Runs one git command in `cwd`, returning trimmed stdout or null on any failure. */
export type GitRunner = (args: string[]) => string | null;

/** The same, without blocking: resolves to trimmed stdout or null on any failure. */
export type AsyncGitRunner = (args: string[]) => Promise<string | null>;

const RUN_OPTIONS = {
	encoding: "utf8",
	timeout: GIT_TIMEOUT_MS,
	// A status over the 1 MiB default would fail instead of being clipped.
	maxBuffer: 64 * 1024 * 1024,
} as const;

function defaultRunner(cwd: string): GitRunner {
	return (args) => {
		try {
			return execFileSync("git", [...HARNESS_GIT_CONFIG, ...args], { ...RUN_OPTIONS, cwd, stdio: ["ignore", "pipe", "ignore"] }).trim();
		} catch {
			return null;
		}
	};
}

function defaultAsyncRunner(cwd: string): AsyncGitRunner {
	return (args) =>
		new Promise((resolve) => {
			execFile("git", [...HARNESS_GIT_CONFIG, ...args], { ...RUN_OPTIONS, cwd, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim()));
		});
}

const IS_WORK_TREE = ["rev-parse", "--is-inside-work-tree"];
const ORIGIN_HEAD = ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
const LOCAL_MAIN_CANDIDATES = ["main", "master"];
const verifyBranch = (name: string) => ["rev-parse", "--verify", "--quiet", name];
const CURRENT_BRANCH = ["branch", "--show-current"];
const USER_NAME = ["config", "user.name"];
const STATUS = ["status", "--porcelain"];
const RECENT_COMMITS = ["log", "-5", "--format=%h %s"];
/** Every command a snapshot of a work tree can ask for: what `collectGitStatusAsync` runs together. */
const WORK_TREE_COMMANDS = [CURRENT_BRANCH, ORIGIN_HEAD, ...LOCAL_MAIN_CANDIDATES.map(verifyBranch), USER_NAME, STATUS, RECENT_COMMITS];

/** The main branch: `origin/HEAD` if set, else a local `main`/`master`, else the current branch. */
function resolveMainBranch(run: GitRunner, branch: string): string {
	const originHead = run(ORIGIN_HEAD);
	if (originHead) return originHead.replace(/^origin\//, "");
	for (const candidate of LOCAL_MAIN_CANDIDATES) {
		if (run(verifyBranch(candidate))) return candidate;
	}
	return branch;
}

/**
 * CC's `gitStatus:` block for `cwd`, or null when `cwd` is not inside a git work
 * tree or `git status` fails (or times out): an empty status would claim a
 * clean tree. Other command failures degrade to empty fields rather than
 * dropping the whole block. `shellTool` is the tool the clip note tells the
 * model to run `git status` with.
 */
export function collectGitStatus(cwd: string, runner?: GitRunner, shellTool = "bash"): string | null {
	const run = runner ?? defaultRunner(cwd);
	if (run(IS_WORK_TREE) !== "true") return null;

	const branch = run(CURRENT_BRANCH) ?? "";
	const mainBranch = resolveMainBranch(run, branch);
	const user = run(USER_NAME) ?? "";
	const status = run(STATUS);
	if (status === null) return null;
	return formatGitStatus({
		branch,
		mainBranch,
		user,
		status: clipGitStatus(status, shellTool),
		commits: run(RECENT_COMMITS) ?? "",
	});
}

/**
 * `collectGitStatus` without blocking the event loop: the same block from the
 * same commands. After the work-tree check, every command the snapshot can
 * ask for runs at once, and `collectGitStatus` reads the answers. A command
 * it asks for that was not run is a bug here, so it throws.
 */
export async function collectGitStatusAsync(cwd: string, runner?: AsyncGitRunner, shellTool = "bash"): Promise<string | null> {
	const run = runner ?? defaultAsyncRunner(cwd);
	const key = (args: string[]) => args.join("\0");
	if ((await run(IS_WORK_TREE)) !== "true") return null;
	const answers = new Map<string, string | null>([[key(IS_WORK_TREE), "true"]]);
	await Promise.all(WORK_TREE_COMMANDS.map(async (args) => answers.set(key(args), await run(args))));
	return collectGitStatus(
		cwd,
		(args) => {
			const answer = answers.get(key(args));
			if (answer === undefined) throw new Error(`git snapshot: \`git ${args.join(" ")}\` was not run`);
			return answer;
		},
		shellTool,
	);
}
