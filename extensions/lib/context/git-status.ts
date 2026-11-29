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
 * The module is pure apart from `defaultRunner` (and the environment
 * fallback `gitUserEmail` reads); `collectGitStatus` takes an
 * injectable runner so the git commands can be faked in unit tests. It never
 * blocks: after the work-tree check every command runs at once, so the
 * terminal keeps painting while git works.
 */

import { brandedId } from "../profile/brand.mjs";
import { gitStatusOutput } from "./git.ts";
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

/** Runs one git command in `cwd`: trimmed stdout, or null on any failure. A test's fake may answer at once. */
export type GitRunner = (args: string[]) => Promise<string | null> | string | null;

function defaultRunner(cwd: string): GitRunner {
	// A status over the 1 MiB default would fail instead of being clipped.
	return async (args) => (await gitStatusOutput(cwd, args, { timeoutMs: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }))?.trim() ?? null;
}

const IS_WORK_TREE = ["rev-parse", "--is-inside-work-tree"];
/** What a snapshot asks git once `cwd` is a work tree, by the name of each answer. */
const COMMANDS = {
	branch: ["branch", "--show-current"],
	originHead: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
	main: ["rev-parse", "--verify", "--quiet", "main"],
	master: ["rev-parse", "--verify", "--quiet", "master"],
	user: ["config", "user.name"],
	status: ["status", "--porcelain"],
	commits: ["log", "-5", "--format=%h %s"],
} as const;
type Answer = keyof typeof COMMANDS;

/**
 * CC's `gitStatus:` block for `cwd`, or null when `cwd` is not inside a git work
 * tree or `git status` fails (or times out): an empty status would claim a
 * clean tree. Other command failures degrade to empty fields rather than
 * dropping the whole block. `shellTool` is the tool the clip note tells the
 * model to run `git status` with.
 */
export async function collectGitStatus(cwd: string, runner?: GitRunner, shellTool = "bash"): Promise<string | null> {
	const run = runner ?? defaultRunner(cwd);
	if ((await run(IS_WORK_TREE)) !== "true") return null;

	const names = Object.keys(COMMANDS) as Answer[];
	const answers = await Promise.all(names.map((name) => run([...COMMANDS[name]])));
	const git = Object.fromEntries(names.map((name, i) => [name, answers[i]])) as Record<Answer, string | null>;
	if (git.status === null) return null;
	const branch = git.branch ?? "";
	// The main branch: `origin/HEAD` if set, else a local `main`/`master`, else the current branch.
	const mainBranch = git.originHead ? git.originHead.replace(/^origin\//, "") : git.main ? "main" : git.master ? "master" : branch;
	return formatGitStatus({ branch, mainBranch, user: git.user ?? "", status: clipGitStatus(git.status, shellTool), commits: git.commits ?? "" });
}

/**
 * The account email Claude Code stamps as `# userEmail`: git config is our
 * proxy, the author environment the fallback, null when neither is set. It
 * never rejects or blocks; a session starts it where it awaits it, when the
 * context block is built.
 */
export async function gitUserEmail(cwd: string, runner?: GitRunner): Promise<string | null> {
	const run = runner ?? defaultRunner(cwd);
	return (await run(["config", "user.email"])) || process.env.GIT_AUTHOR_EMAIL?.trim() || process.env.EMAIL?.trim() || null;
}

/**
 * The email lookup for `cwd` through `known`, one map for the process: a
 * lookup in flight or found is shared, and one that finds nothing is dropped,
 * so an email configured later is read by the next lookup.
 */
export function sharedUserEmail(known: Map<string, Promise<string | null>>, cwd: string, lookUp: (cwd: string) => Promise<string | null> = gitUserEmail): Promise<string | null> {
	const cached = known.get(cwd);
	if (cached) return cached;
	const lookup = lookUp(cwd);
	known.set(cwd, lookup);
	void lookup.then((email) => {
		if (!email && known.get(cwd) === lookup) known.delete(cwd);
	});
	return lookup;
}
