/**
 * Path resolution and containment for the shell pre-gate (pure apart from fs
 * reads).
 *
 * Two fixes over the sandbox this derives from:
 *
 * 1. **The symlink leaf is inspected** (review finding N9). The original's
 *    ENOENT fallback joined literal basenames onto the nearest resolved
 *    ancestor without ever lstat-ing the leaf, so `ln -s /outside/x link`
 *    followed by `echo hi > link` resolved to `<project>/link` — inside the
 *    project — while bash wrote through the symlink to `/outside/x`.
 * 2. **Resolution failure is reported, not swallowed.** The original returned a
 *    best-effort path on failure, so the caller could not tell a real
 *    containment pass from a guess. Here an unresolvable path is `undefined`
 *    and every caller treats that as "not provably contained".
 */

import { type Dirent, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { comparablePath, expandTilde, gitBashPathToNative, isPathAtOrUnder, tryRealpath } from "../profile/paths.ts";

/**
 * Tools whose calls write to a path. Lives here — the lowest shared layer both
 * the shell safety floor and the permission gate import — so the two write-gates
 * share one source of truth for "which tools write" (was duplicated).
 */
export const WRITING_TOOLS = new Set(["edit", "write", "notebook_edit"]);

export function isWritingTool(toolName: string): boolean {
	return WRITING_TOOLS.has(toolName);
}

/**
 * The path a file tool call targets (`path` for pi's built-ins, `file_path`
 * for Claude Code-shaped calls, `notebook_path` for notebook_edit), or
 * undefined. The one place that knows the field names, shared by every
 * path-based gate.
 */
export function pathArgument(input: Record<string, unknown> | undefined): string | undefined {
	const path = input?.path ?? input?.file_path ?? input?.notebook_path;
	return typeof path === "string" ? path : undefined;
}

/**
 * The path fields a call spells its target in when they hold different
 * values (`path` and `file_path`), undefined otherwise. The tool
 * validator keeps both and the tool reads only one, so a gate that picked the
 * other judged a file the call never touches
 * (AUTO-MODE-SECURITY-REVIEW-2026-09-24 H1).
 */
export function conflictingPathArguments(input: Record<string, unknown> | undefined): string[] | undefined {
	const fields = ["path", "file_path", "notebook_path"].filter((key) => input?.[key] !== undefined);
	return new Set(fields.map((key) => input?.[key])).size < 2 ? undefined : fields;
}

/** The shared comparison form (lib/profile/paths.ts): `/` separators, case-folded on darwin/win32. */
const normalize = comparablePath;

/**
 * Resolve a path for containment checks, following a symlink leaf that does not
 * yet have a target. Returns undefined when nothing about the path can be
 * resolved — callers must not treat that as contained.
 */
export function resolveForContainment(target: string): string | undefined {
	const resolved = resolveThroughLinks(target);
	return resolved === undefined ? undefined : normalize(resolved);
}

/**
 * {@link resolveForContainment} in the filesystem's own spelling (not
 * case-folded), for showing where a path lands.
 */
export function resolveThroughLinks(target: string, hops = 0): string | undefined {
	const absolute = resolve(target);

	const direct = tryRealpath(absolute);
	if (direct) return direct;

	// The leaf may be a dangling symlink: realpath fails on it, but writes still
	// follow it. Read the link and resolve its target instead of assuming the
	// literal path (N9).
	try {
		const stats = lstatSync(absolute);
		// A link cycle (`a -> a`) stops at the kernel's usual 40 hops, then
		// resolves like any other leaf, below, instead of overflowing the stack.
		if (stats.isSymbolicLink() && hops < 40) {
			const linkTarget = readlinkSync(absolute);
			// A relative target counts from the link's real folder: read from the
			// folder as written, `../` through a linked folder lands elsewhere.
			const folder = dirname(absolute);
			const resolvedTarget = isAbsolute(linkTarget) ? linkTarget : resolve(tryRealpath(folder) ?? folder, linkTarget);
			// One hop is enough: the target's own realpath covers the rest of a chain.
			return resolveThroughLinks(resolvedTarget, hops + 1) ?? resolvedTarget;
		}
	} catch {
		// Does not exist yet — fall through to ancestor resolution below.
	}

	// A path being created (`> newfile`): resolve the nearest existing ancestor
	// and re-attach the tail, so a symlinked *parent* directory is still followed.
	const tail: string[] = [];
	let cursor = absolute;
	for (;;) {
		const parent = dirname(cursor);
		if (parent === cursor) return undefined;
		tail.unshift(basename(cursor));
		const realParent = tryRealpath(parent);
		if (realParent) return join(realParent, ...tail);
		cursor = parent;
	}
}

/** True only when `target` is provably at or under `base` (lib/profile/paths.ts `isPathAtOrUnder`, argument order kept for the callers here). */
export function isWithin(base: string, target: string): boolean {
	return isPathAtOrUnder(target, base);
}

/**
 * Expand a leading `~`, then resolve relative to `cwd`. Kept separate from
 * resolveForContainment so callers can report the *original* token in messages:
 * a resolved path can embed an expanded environment-variable value, and echoing
 * that back to the model leaks the secret it was meant to protect (review
 * finding N18).
 */
export function toAbsolute(cwd: string, token: string, home: string): string {
	if (token === "~") return home;
	if (token === "~" || token.startsWith("~/")) return resolve(expandTilde(token, home));
	if (isAbsolute(token)) return resolve(token);
	return resolve(cwd, token);
}

/**
 * {@link toAbsolute} for a token taken from a bash command line. On Windows the
 * bash tool runs Git Bash, whose absolute paths are MSYS spellings — `/c/proj/f`
 * is `C:\proj\f`, `/tmp/f` sits under the user's temp dir — so the token is
 * converted first (lib/profile/paths.ts gitBashPathToNative). `path.resolve` alone reads
 * `/c/proj/f` as `<cwd drive>:\c\proj\f`, which no gate recognises as the
 * project: the error fell towards escalate/prompt, never towards allow, but every
 * in-project write spelled that way went to the classifier. File-tool paths keep
 * `toAbsolute`: pi's read/edit/write resolve them natively, and a gate must
 * judge the path the tool acts on, not the one Git Bash would reach.
 */
export function toAbsoluteBash(cwd: string, token: string, home: string): string {
	return toAbsolute(cwd, gitBashPathToNative(token), home);
}

/**
 * Whether moving, copying or removing `source` touches a path `guarded`
 * flags beneath it: walks `source` without following symlinks, at most
 * `budget` entries, and tests each entry's counterpart under `target` (the
 * same path for a removal). A walk that runs out of budget counts as touching
 * one, so the command is judged, not cleared. A file source walks nothing.
 * `guarded` also gets the source's directory entry (a symbolic link is one).
 */
export function touchesGuardedPath(source: string, target: string, guarded: (path: string, entry: Dirent) => boolean, budget = 5_000): boolean {
	return walkTree(source, (child, entry) => (guarded(join(target, child), entry) ? "stop" : undefined), budget) !== "done";
}

/**
 * Folders a walk for the files a rule names stays out of unless the rule
 * names one: a dependency tree or git's object store alone runs past any
 * budget.
 */
const UNWALKED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", ".git"]);

/** Whether a walk for the files `patterns` name stays out of this directory. */
export function staysOutOf(directory: string, patterns: readonly string[]): boolean {
	return UNWALKED_DIRECTORIES.has(directory) && !patterns.some((pattern) => pattern.includes(directory));
}

/** The most directory entries one walk for the files a rule names visits (about 60 ms on a laptop's warm disk). */
export const RULE_WALK_BUDGET = 20_000;

/**
 * Walk the tree under `root` without following symbolic links, visiting at
 * most `budget` entries. `visit` gets each entry's path relative to `root`
 * and its directory entry, and answers `stop` to end the walk or `skip` to
 * stay out of a directory. A directory that cannot be listed for a reason
 * other than being gone goes to `unreadable` (relative, `""` for the root).
 * Returns `stopped`, `over budget` (the walk saw more entries than the
 * budget), or `done`.
 */
export function walkTree(root: string, visit: (relative: string, entry: Dirent) => "stop" | "skip" | undefined, budget: number, unreadable?: (relative: string) => void): "done" | "stopped" | "over budget" {
	const stack = [""];
	let seen = 0;
	while (stack.length > 0) {
		const relative = stack.pop() as string;
		const path = join(root, relative);
		let entries;
		try {
			// The entry was a directory when its parent was listed, but
			// `readdirSync` follows a symbolic link: one swapped in since then
			// would list a folder outside `root` under in-root names. Checking
			// again just before the read narrows that window without closing it
			// (Node has no portable no-follow directory open); a swapped entry is
			// left out, as a walk that never follows links would treat a link.
			if (relative !== "" && !lstatSync(path).isDirectory()) continue;
			entries = readdirSync(path, { withFileTypes: true });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") unreadable?.(relative);
			continue;
		}
		for (const entry of entries) {
			const child = join(relative, entry.name);
			if (++seen > budget) return "over budget";
			const answer = visit(child, entry);
			if (answer === "stop") return "stopped";
			if (answer !== "skip" && entry.isDirectory()) stack.push(child);
		}
	}
	return "done";
}
