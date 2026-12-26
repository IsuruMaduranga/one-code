/**
 * worktree extension — Claude Code's EnterWorktree/ExitWorktree.
 *
 * enter_worktree creates (or switches into) a git worktree under
 * `.claude/worktrees/` (`.onecode/worktrees/` in independent mode) and "moves"
 * the session there. pi fixes a session's cwd
 * at creation, so the move is enforced on the tool_call hook: bash commands
 * are prefixed with `cd`, relative paths resolve against the worktree (see
 * rewrite.ts), and an every-turn reminder keeps the model oriented. State
 * rides in tool-result details so a resumed or branched session restores it;
 * a /clear or /new keeps the worktree, as Claude Code does, by recording it on
 * the new branch.
 */

import { feature } from "../../lib/profile/feature.ts";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { StringEnum } from "../../lib/core/string-enum.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { restoreLatestDetails } from "../../lib/request/branch-restore.ts";
import { checkoutRunsOwnProgram } from "../../lib/shell/git-checkout-programs.ts";
import { deferBaseTool } from "../../lib/request/deferred.ts";
import { REMINDER_CHANNEL } from "../../lib/request/reminders.ts";
import { absoluteFrom, comparablePath, tryRealpath } from "../../lib/profile/paths.ts";
import { WORKTREE_CHANNEL, type WorktreeLocation } from "../../lib/agents/worktree-channel.ts";
import { namesGit, unlistedWorktreesReason, worktreeBashGuardReason } from "../../lib/rules/worktree-guards.ts";
import { worktreePowershellGuardReason } from "../../lib/rules/worktree-powershell-guards.ts";
import { bashParserReady } from "../../lib/shell/bash-parser.ts";
import { ORIGINAL_COMMAND_CHANNEL, type OriginalCommandRecord } from "../../lib/shell/original-command.ts";
import { requireText } from "../../lib/profile/profile.ts";
import type { EnterWorktreeFailure, RemoveBlocker } from "./text.ts";
import type { WorktreeGuardRefusal } from "../../lib/rules/worktree-guard-text.ts";
import { rewriteToolInput, validateWorktreeName } from "./rewrite.ts";
import { shownLine, toolRenderers, withResultDisplay } from "../../lib/ui/tui-render.ts";
import { findProjectRoot, HARNESS_GIT_CONFIG, HARNESS_GIT_NO_HOOKS, repositoryWorktrees } from "../../lib/context/git.ts";
import { projectConfigDir, projectConfigDirName } from "../../lib/profile/sources.ts";
import { readState, readStringsState, recordState } from "../../lib/request/ledger/state.ts";
import { processState } from "../../lib/profile/process-state.ts";
import { worktreeGuardText } from "../../lib/rules/worktree-guard-text.ts";
import { worktreeResultText } from "./text.ts";

const run = promisify(execFile);
const REMINDER_KEY = "cc-worktree-session";
const WORKTREE_TOOLS = new Set(["enter_worktree", "exit_worktree"]);

interface WorktreeState {
	path: string;
	branch?: string;
	baseCommit?: string;
	createdByUs: boolean;
	originalCwd: string;
	/** The physical directory at entry. Older records have only the displayed originalCwd. */
	physicalCwd?: string;
	/** Root of the main checkout, even when the session started in a linked worktree. */
	sharedRoot: string;
}

interface WorktreeDetails {
	/** null = session exited the worktree; undefined = tool did not change state. */
	worktreeState?: WorktreeState | null;
	/** How exit_worktree left, for the transcript row only. */
	exited?: { action: "keep" | "remove"; branch?: string; originalCwd: string };
	/** Why the branch of an attached worktree could not be read, for the transcript row only. */
	branchError?: string;
}

/** Why exit_worktree kept the worktree, for the transcript: what blocks removal, without the model's next steps. */
function removeRefusedLine(blockers: readonly RemoveBlocker[]): string {
	const what = blockers.map((b) => (b.kind === "uncommitted" ? "uncommitted changes" : b.kind === "commitsAhead" ? `${b.count} unmerged commit(s)` : "its changes could not be checked"));
	return `Worktree not removed: ${[...new Set(what)].join(", ")}`;
}

/** Claude Code's enter_worktree row: the model reads where commands now run and how to return. */
function enteredDisplay(details: WorktreeDetails | undefined): string | undefined {
	const state = details?.worktreeState;
	if (!state) return undefined;
	return `Switched to worktree${state.branch ? ` on branch ${state.branch}` : ""}\n${state.path}${details.branchError ? `\nCould not read its branch: ${details.branchError}` : ""}`;
}

/** Claude Code's exit_worktree row. */
function exitedDisplay(details: WorktreeDetails | undefined): string | undefined {
	const exited = details?.exited;
	if (!exited) return undefined;
	return `${exited.action === "keep" ? "Kept" : "Removed"} worktree${exited.branch ? ` (branch ${exited.branch})` : ""}\nReturned to ${exited.originalCwd}`;
}

async function git(args: string[], cwd: string): Promise<string> {
	const { stdout } = await run("git", [...HARNESS_GIT_CONFIG, ...HARNESS_GIT_NO_HOOKS, ...args], { cwd, maxBuffer: 10 * 1024 * 1024 });
	return stdout.trim();
}

async function listWorktreePaths(cwd: string): Promise<string[]> {
	const args = ["worktree", "list", "--porcelain"];
	const out = await git([...args, "-z"], cwd).catch((error) => {
		if (error.code !== 129) throw error;
		return git(args, cwd); // Git before 2.36 supports only the line-based listing.
	});
	return out
		.split(out.includes("\0") ? "\0" : "\n")
		.filter((field) => field.startsWith("worktree "))
		.map((field) => field.slice("worktree ".length));
}

async function commonGitDir(cwd: string): Promise<string> {
	const dir = resolve(cwd, await git(["rev-parse", "--git-common-dir"], cwd));
	return tryRealpath(dir) ?? dir;
}

/** The `one-code:state` key of the worktree paths the branch was already told are gone. */
const MISSING_REPORTED_STATE = "worktree:missing-reported";

/** The `one-code:state` key of the worktree a /clear or /new carried onto its new branch. */
const CARRIED_STATE = "worktree:carried";

/**
 * The worktree the session is in, as process state (lib/profile/process-state.ts): a
 * /clear or /new starts an empty branch, and Claude Code keeps the session in
 * its worktree across that (decisions/tools.md). Children never load this
 * extension, so only the main session writes it.
 */
const liveWorktree = () => processState<{ state?: WorktreeState }>("worktree:live", () => ({}));

function isWorktreeState(value: unknown): value is WorktreeState {
	const s = value as Partial<WorktreeState> | null | undefined;
	return typeof s?.path === "string" && typeof s.originalCwd === "string" && typeof s.sharedRoot === "string" && typeof s.createdByUs === "boolean";
}

function canonicalPath(path: string): string {
	return comparablePath(tryRealpath(path) ?? path);
}

/** A fork into another directory does not inherit the original directory's worktree. */
function worktreeEnteredFrom(state: WorktreeState | null | undefined, cwd: string): WorktreeState | undefined {
	if (typeof state?.originalCwd !== "string") return undefined;
	const origin = state.physicalCwd ?? tryRealpath(state.originalCwd) ?? state.originalCwd;
	return typeof origin === "string" && comparablePath(origin) === canonicalPath(cwd) ? state : undefined;
}

function worktreeExtension(pi: ExtensionAPI) {
	const text = requireText("worktree");
	const block = (refusal: WorktreeGuardRefusal) => ({ block: true, reason: worktreeGuardText.refusal(refusal) });
	let state: WorktreeState | undefined;

	const applyState = (next: WorktreeState | undefined, toolCallId?: string) => {
		state = next;
		liveWorktree().state = next;
		const location: WorktreeLocation | null = next ? { path: next.path, branch: next.branch, sharedRoot: next.sharedRoot } : null;
		pi.events.emit(WORKTREE_CHANNEL, location);
		if (next) {
			pi.events.emit(REMINDER_CHANNEL, {
				text: worktreeResultText.reminder(next),
				key: REMINDER_KEY,
				placement: "sticky-append",
				toolCallId,
			});
		} else {
			pi.events.emit(REMINDER_CHANNEL, { key: REMINDER_KEY, remove: true });
		}
	};

	/**
	 * The worktree a /clear or /new keeps: the one this process was in, when it
	 * belongs to this directory and still exists, recorded on the new branch so
	 * a resume of it reads it back. A branch with its own worktree tool results
	 * follows them instead (they come after the carry).
	 */
	const carriedState = (ctx: ExtensionContext, reason: string | undefined): WorktreeState | undefined => {
		const recorded = readState(ctx, CARRIED_STATE);
		if (isWorktreeState(recorded)) return worktreeEnteredFrom(recorded, ctx.cwd);
		if (reason !== "new") return undefined;
		const live = worktreeEnteredFrom(liveWorktree().state, ctx.cwd);
		if (!live || !existsSync(live.path)) return undefined;
		recordState(pi, CARRIED_STATE, live);
		return live;
	};

	const reconstructState = (ctx: ExtensionContext, reason?: string) => {
		const details = restoreLatestDetails<WorktreeDetails>(ctx.sessionManager.getBranch(), WORKTREE_TOOLS, (d) => d?.worktreeState !== undefined);
		let restored = details ? worktreeEnteredFrom(details.worktreeState, ctx.cwd) : carriedState(ctx, reason);
		if (restored && !existsSync(restored.path)) {
			// Nothing in the tool details records that the session left, so every
			// later restore finds the same stale state; tell the branch once, and
			// record that it was told (a resume, /reload or /tree reads it back).
			const reported = readStringsState(ctx, MISSING_REPORTED_STATE);
			if (!reported.includes(restored.path)) {
				recordState(pi, MISSING_REPORTED_STATE, [...reported, restored.path]);
				pi.events.emit(REMINDER_CHANNEL, {
					text: worktreeResultText.missingOnRestore(restored),
				});
			}
			restored = undefined;
		}
		// Sessions persisted before sharedRoot existed: originalCwd is the best guess.
		if (restored && !restored.sharedRoot) restored = { ...restored, sharedRoot: restored.originalCwd };
		applyState(restored);
	};

	pi.on("session_start", (event, ctx) => reconstructState(ctx, event.reason));
	pi.on("session_tree", (_event, ctx) => reconstructState(ctx));

	/** The repository's worktrees for a git command's target check; undefined when git cannot list them. */
	const otherWorktrees = async (command: string, cwd: string): Promise<string[] | undefined> =>
		namesGit(command) ? repositoryWorktrees(cwd) : [];

	pi.on("tool_call", async (event) => {
		if (!state) return;
		if (WORKTREE_TOOLS.has(event.toolName)) return;
		if (!existsSync(state.path)) {
			return { block: true, reason: worktreeResultText.activeMissing(state) };
		}
		if (["Agent", "SendMessage", "workflow"].includes(event.toolName)) return;
		if (event.toolName === "bash" || event.toolName === "monitor") {
			// Guard before rewriting (and before the permission prompt — this
			// extension loads ahead of permissions): git must verifiably target
			// this worktree, and shared-stash footguns are refused with the recipe.
			// A monitor's command runs through the same bash, so it is judged the same way.
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command === "string") {
				await bashParserReady();
				const others = await otherWorktrees(command, state.path);
				if (others === undefined) return block(unlistedWorktreesReason(state.path));
				const refusal = worktreeBashGuardReason({ command, worktreePath: state.path, sharedRoot: state.sharedRoot, otherWorktrees: others });
				if (refusal) return block(refusal);
			}
		}
		if (event.toolName === "powershell") {
			// The same invariants for PowerShell, the primary shell on Windows.
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command === "string") {
				const others = await otherWorktrees(command, state.path);
				if (others === undefined) return block(unlistedWorktreesReason(state.path));
				const refusal = worktreePowershellGuardReason({ command, worktreePath: state.path, sharedRoot: state.sharedRoot, otherWorktrees: others });
				if (refusal) return block(refusal);
			}
		}
		const { originalCommand } = rewriteToolInput(event.toolName, event.input as Record<string, unknown>, state.path);
		if (originalCommand !== undefined) {
			const record: OriginalCommandRecord = { toolCallId: event.toolCallId, command: originalCommand, cwd: state.path };
			pi.events.emit(ORIGINAL_COMMAND_CHANNEL, record);
		}
	});

	pi.registerTool({
		name: "enter_worktree",
		label: "Enter Worktree",
		...withResultDisplay(toolRenderers("Enter Worktree"), (result) => enteredDisplay(result.details as WorktreeDetails | undefined)),
		description: text.descriptions.enter_worktree(projectConfigDirName()),
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: text.params.enter.name })),
			path: Type.Optional(Type.String({ description: text.params.enter.path })),
		}),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const fail = (failure: EnterWorktreeFailure) => ({ content: [{ type: "text" as const, text: worktreeResultText.enter.failed(failure) }], details: {} as WorktreeDetails, isError: true });

			if (params.name && params.path) return fail({ kind: "nameAndPath" });
			// An empty `path` string is falsy, so without this it would fall through
			// to *creating* a new worktree instead of reporting the bad argument —
			// the mirror of the empty-`name` case, which is already rejected below.
			if (params.path !== undefined && params.path.length === 0) {
				return fail({ kind: "emptyPath" });
			}

			const physicalCwd = tryRealpath(ctx.cwd);
			if (!physicalCwd) return fail({ kind: "notARepository" });
			const origin = { originalCwd: ctx.cwd, physicalCwd };
			let repoRoot: string;
			try {
				// git prints `C:/…` on Windows; resolve gives the native form every path built from it shares.
				repoRoot = resolve(await git(["rev-parse", "--show-toplevel"], physicalCwd));
			} catch {
				return fail({ kind: "notARepository" });
			}

			const sharedRoot = findProjectRoot(repoRoot) ?? repoRoot;
			if (params.path) {
				const known = await listWorktreePaths(physicalCwd);
				// git lists `C:/…` on Windows, while the model passes the `C:\…` we showed it.
				const requested = absoluteFrom(ctx.cwd, params.path);
				const wanted = canonicalPath(requested);
				const listed = known.find((p) => canonicalPath(p) === wanted);
				const target = listed === undefined ? undefined : resolve(listed);
				if (!target) return fail({ kind: "notListed", path: params.path, known });
				if (!existsSync(target)) return fail({ kind: "listedMissing", path: target });
				// The branch is display-only here (footer, reminder): a detached HEAD
				// leaves it unset silently, a failing git is reported in the result text.
				let branch: string | undefined;
				let branchError: string | undefined;
				try {
					const ref = await git(["rev-parse", "--abbrev-ref", "HEAD"], target);
					if (ref && ref !== "HEAD") branch = ref;
				} catch (error) {
					branchError = (error as Error).message.split("\n")[0];
				}
				const next: WorktreeState = { path: target, branch, createdByUs: false, ...origin, sharedRoot };
				applyState(next, toolCallId);
				return {
					content: [{ type: "text", text: worktreeResultText.enter.switched({ session: next, branchError }) }],
					details: { worktreeState: next, branchError } satisfies WorktreeDetails,
				};
			}

			// Any active worktree session blocks creating another — not just ones we
			// created. A session entered via `path` has createdByUs:false, and
			// without gating on `state` alone a create-new call silently abandoned it.
			if (state) {
				return fail({ kind: "alreadyActive", path: state.path });
			}

			const name = params.name ?? `wt-${randomBytes(3).toString("hex")}`;
			const nameProblem = validateWorktreeName(name);
			if (nameProblem) return fail({ kind: "invalidName", name, problem: nameProblem });

			// Hooks are disabled by the git wrapper; checkout filters must go through
			// the normal shell permission gate rather than execute implicitly here.
			const program = checkoutRunsOwnProgram(repoRoot, homedir(), []);
			if (program) return fail({ kind: "checkoutRunsProgram", program });

			// `.onecode/worktrees` in independent mode (lib/profile/sources.ts).
			const worktreesDir = join(projectConfigDir(repoRoot), "worktrees");
			mkdirSync(worktreesDir, { recursive: true });
			// Self-ignoring directory: worktrees never show up as untracked files.
			const ignorePath = join(worktreesDir, ".gitignore");
			if (!existsSync(ignorePath)) writeFileSync(ignorePath, "*\n");

			const path = join(worktreesDir, name);
			if (existsSync(path)) return fail({ kind: "exists", path });

			const branch = name.replace(/\//g, "-");
			let baseCommit: string;
			try {
				baseCommit = await git(["rev-parse", "HEAD"], physicalCwd);
				await git(["worktree", "add", "-b", branch, path, "HEAD"], repoRoot);
			} catch (error) {
				return fail({ kind: "createFailed", osMessage: (error as Error).message });
			}

			const next: WorktreeState = { path, branch, baseCommit, createdByUs: true, ...origin, sharedRoot };
			applyState(next, toolCallId);
			return {
				content: [{ type: "text", text: worktreeResultText.enter.created({ session: next, baseCommit }) }],
				details: { worktreeState: next } satisfies WorktreeDetails,
			};
		},
	});

	pi.registerTool({
		name: "exit_worktree",
		label: "Exit Worktree",
		...withResultDisplay(toolRenderers("Exit Worktree"), (result) => exitedDisplay(result.details as WorktreeDetails | undefined)),
		description: text.descriptions.exit_worktree,
		parameters: Type.Object({
			action: StringEnum(["keep", "remove"] as const, { description: text.params.exit.action }),
			discard_changes: Type.Optional(Type.Boolean({ description: text.params.exit.discard_changes })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!state) {
				return {
					content: [{ type: "text", text: worktreeResultText.exit.noSession }],
					details: {} satisfies WorktreeDetails,
				};
			}
			const current = state;

			if (params.action === "keep") {
				applyState(undefined);
				return {
					content: [{ type: "text", text: worktreeResultText.exit.kept({ session: current, exists: existsSync(current.path) }) }],
					details: { worktreeState: null, exited: { action: "keep", branch: current.branch, originalCwd: current.originalCwd } } satisfies WorktreeDetails,
				};
			}

			if (!current.createdByUs) {
				return {
					content: [{ type: "text", text: worktreeResultText.exit.notCreatedHere(current) }],
					details: {} satisfies WorktreeDetails,
					isError: true,
				};
			}

			if (!params.discard_changes) {
				const blockers: RemoveBlocker[] = [];
				try {
					const dirty = await git(["status", "--porcelain", "--untracked-files=all"], current.path);
					if (dirty) blockers.push({ kind: "uncommitted", files: dirty });
					if (current.baseCommit && current.branch) {
						const ahead = await git(["rev-list", "--count", "HEAD", `refs/heads/${current.branch}`, `^${current.baseCommit}`], current.path);
						if (ahead !== "0") blockers.push({ kind: "commitsAhead", count: ahead, branch: current.branch });
					} else {
						blockers.push({ kind: "baseUnknown" });
					}
				} catch {
					blockers.push({ kind: "statusUnknown" });
				}
				if (blockers.length > 0) {
					return {
						content: [{ type: "text", text: worktreeResultText.exit.removeRefused({ session: current, blockers }) }],
						details: shownLine(removeRefusedLine(blockers), "error"),
						isError: true,
					};
				}
			}

			let gitCwd: string;
			try {
				// Both mutations use the same repository even if the entry subdirectory is gone.
				const checkout = findProjectRoot(current.sharedRoot) ?? current.physicalCwd ?? current.originalCwd;
				gitCwd = await commonGitDir(checkout);
				const known = await listWorktreePaths(checkout);
				const target = canonicalPath(current.path);
				const registered = known.some((path) => canonicalPath(path) === target);
				if (!registered || (existsSync(current.path) && comparablePath(await commonGitDir(current.path)) !== comparablePath(gitCwd))) {
					throw new Error(worktreeResultText.enter.failed({ kind: "notListed", path: current.path, known }));
				}
				await git(["--git-dir=.", "worktree", "remove", ...(params.discard_changes ? ["--force"] : []), current.path], gitCwd);
			} catch (error) {
				return {
					content: [{ type: "text", text: worktreeResultText.exit.removeFailed((error as Error).message) }],
					details: {} satisfies WorktreeDetails,
					isError: true,
				};
			}
			applyState(undefined);
			if (current.branch) {
				try {
					// The commit check above (or discard consent) already cleared the branch;
					// -d would also refuse a tip the original checkout's current HEAD lacks.
					await git(["--git-dir=.", "branch", "-D", current.branch], gitCwd);
				} catch (error) {
					return {
						content: [{ type: "text", text: worktreeResultText.exit.branchDeleteFailed({ session: current, branch: current.branch, osMessage: (error as Error).message }) }],
						details: { worktreeState: null } satisfies WorktreeDetails,
						isError: true,
					};
				}
			}
			return {
				content: [{ type: "text", text: worktreeResultText.exit.removed(current) }],
				details: { worktreeState: null, exited: { action: "remove", branch: current.branch, originalCwd: current.originalCwd } } satisfies WorktreeDetails,
			};
		},
	});

	for (const name of ["enter_worktree", "exit_worktree"] as const) {
		deferBaseTool(pi.events, name, text.searchKeywords[name]);
	}
}

export default feature("worktree", worktreeExtension);
