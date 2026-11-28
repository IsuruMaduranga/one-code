/**
 * Where a run's files go: its session folder and output file, and the write
 * of a resident's spool. Plain functions of the session context.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionResultsDir, taskOutputPath } from "../../lib/request/persisted-output.ts";

/**
 * Write a resident's spool. It sits in the temp folder, which the system may
 * clear while the agent idles, so the folder is made again; a failed write
 * costs only this copy (the hand-back carries the report), never the turn's
 * end.
 */
export const writeSpool = (path: string, text: string) => {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	} catch {
		// the hand-back below still reports the turn
	}
};

/**
 * A new run's folders: its session folder, and its output file, the
 * starting session's `tasks/<task id>.output` beside background shells,
 * where Claude Code keeps an agent's output file (`taskOutputPath`). A run
 * with no session folder has no output file.
 */
export const runFiles = (ctx: ExtensionContext, taskId: string): { sessionSearchDir: string; outputFile?: string } => {
	const sessionSearchDir = runSessionDir(ctx, taskId);
	return sessionSearchDir ? { sessionSearchDir, outputFile: taskOutputPath(ctx, taskId) } : { sessionSearchDir: "" };
};
/**
 * Session dir for a run's persisted child session; undefined → child runs
 * --no-session. Under the session's harness dir (`sessionResultsDir`): a
 * session-less parent's is its private temp dir, where the bare session dir
 * ("") put `subagents/` in the project.
 */
export const runSessionDir = (ctx: ExtensionContext, taskId: string): string | undefined => {
	try {
		const dir = join(sessionResultsDir(ctx), "subagents", taskId);
		mkdirSync(dir, { recursive: true });
		return dir;
	} catch {
		return undefined;
	}
};
