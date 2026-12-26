/**
 * Keep pi's foreground shell spill file readable.
 *
 * When a foreground `bash` or `powershell` run prints more than pi keeps, pi
 * writes the whole output to `<os.tmpdir()>/pi-<shell>-<16 hex>.log` and ends
 * the text with `[… Full output: <path>]`, on success and on a failure: a
 * non-zero exit is an error result from pi 0.99 on and a thrown error before
 * it, and a timeout or an abort is always thrown. `os.tmpdir()` is outside
 * every root the permission gate treats as readable, so the "full output is
 * one read away" promise held only where outside reads skip the gate. So the
 * file is moved into the session's persisted-results dir (a readable root)
 * and the path in the text is rewritten to match.
 *
 * Only a file pi produced is moved: the path must sit directly in the temp
 * dir and carry pi's name shape, so a command that prints a look-alike line
 * cannot make the harness move some other file.
 *
 * The output is also cut Claude Code's way instead of pi's. pi
 * keeps the last 2,000 lines or 50 KB and drops the head, so a batched
 * command lost its first commands' output. Claude Code keeps the head: the
 * whole output up to its inline cap, past it the persisted block naming the
 * file, with the first 2 KB as the preview. pi's spill file holds the whole
 * output, so the block names it and nothing is copied.
 */

import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { persistedFilePreview, persistIfLarge } from "../request/persisted-output.ts";

const MARKER = "Full output: ";
const PI_SPILL_NAME = /^pi-[a-z]+-[0-9a-f]{16}\.log$/;
/** The note pi ends a cut output with: `\n\n[Showing lines …` or `\n\n[Showing last …`. */
const PI_NOTE = "\n\n[Showing ";
/** pi can append the shell's exit details to the timeout line when a child keeps the output pipe open. */
const PI_STATUS = /(?:^|\n\n)Command (?:exited with code -?\d+|timed out after \S+ seconds(?:\. The shell exited with code -?\d+ [^\n]*)?|aborted|terminated without an exit code|stopped: its output exceeded [^\n]*)$/;

/** How a shell's output is cut: whole up to `inlineMax` bytes, past it persisted as `<id>.txt` when pi did not spill it. */
export interface OutputBound {
	inlineMax: number;
	id: string;
}

/** The spill path pi named at the end of `text`, when it is one pi produced in `tmp`. Pure. */
export function piSpillPath(text: string, tmp: string = tmpdir()): string | undefined {
	const at = text.lastIndexOf(MARKER);
	if (at === -1) return undefined;
	// The note's final bracket follows the filename, even if the temp directory contains a bracket.
	const close = text.lastIndexOf("]");
	if (close < at + MARKER.length) return undefined;
	const path = text.slice(at + MARKER.length, close);
	if (!PI_SPILL_NAME.test(basename(path))) return undefined;
	if (resolve(dirname(path)) !== resolve(tmp)) return undefined;
	return path;
}

/** Where a run's spill file is kept: `tool-results/<id>.txt`, the name `persistIfLarge` gives the same run's output. */
function movedSpillPath(resultsDir: string, bound: OutputBound): string {
	return join(resultsDir, "tool-results", `${bound.id}.txt`);
}

/** Move `from` to `to`; the new path, or undefined when it could not move. */
function moveTo(from: string, to: string): string | undefined {
	try {
		mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
		try {
			renameSync(from, to);
		} catch {
			// A different filesystem: copy, then drop the original.
			copyFileSync(from, to);
			unlinkSync(from);
		}
		return to;
	} catch {
		return undefined;
	}
}

/**
 * `text` with its spill file moved and pi's tail cut replaced by Claude
 * Code's head-first one. A spill file that cannot be moved keeps pi's text;
 * one that cannot be read, or a text not in pi's shape, keeps pi's text with
 * only the path rewritten.
 */
export function boundSpillIn(text: string, resultsDir: string, bound: OutputBound, failed = true, tmp: string = tmpdir()): string {
	return boundSpillOutcome(text, resultsDir, bound, failed, tmp).text;
}

/** Include the actual move so the text and both metadata paths agree. */
function boundSpillOutcome(text: string, resultsDir: string, bound: OutputBound, failed: boolean, tmp: string = tmpdir()): { text: string; moved?: { from: string; to: string } } {
	// pi appends a status only to a run that did not exit 0; a successful
	// command's own last line can look like one.
	const status = failed ? PI_STATUS.exec(text) : null;
	const end = status ? status.index : text.length;
	const output = text.slice(0, end);
	const from = piSpillPath(output, tmp);
	if (!from) return { text: persistIfLarge(output, { dir: resultsDir, id: bound.id, maxBytes: bound.inlineMax }) + text.slice(end) };
	const to = moveTo(from, movedSpillPath(resultsDir, bound));
	if (!to) return { text };
	// pi's note ends the output; anything else keeps pi's text.
	const whole = output.includes(PI_NOTE) && output.endsWith(`${from}]`) ? wholeOutput(to, bound.inlineMax) : undefined;
	return { text: whole === undefined ? text.split(from).join(to) : whole + text.slice(end), moved: { from, to } };
}

/** The spill file inline while it fits `inlineMax`, past it the persisted block; undefined when unreadable. */
function wholeOutput(path: string, inlineMax: number): string | undefined {
	try {
		return statSync(path).size <= inlineMax ? readFileSync(path, "utf8") : persistedFilePreview(path);
	} catch {
		return undefined;
	}
}

/** Delete the spill file an abandoned run's error names, when pi wrote one. */
export function dropSpill(error: unknown): void {
	const from = error instanceof Error ? piSpillPath(error.message) : undefined;
	try {
		if (from) rmSync(from, { force: true });
	} catch {
		// Best effort: a file that cannot be deleted (held open, on Windows) is left behind.
	}
}

/**
 * The error of a run stopped for writing too much: the end of its output,
 * then `status` in place of pi's "Command aborted". Its spill file, as large
 * as the limit, is deleted, and pi's note naming it goes with it.
 */
export function overLimitError(error: unknown, status: string): unknown {
	if (!(error instanceof Error)) return error;
	const spilled = piSpillPath(error.message) !== undefined;
	dropSpill(error);
	const end = PI_STATUS.exec(error.message)?.index ?? error.message.length;
	const output = error.message.slice(0, end);
	return new Error([spilled ? output.slice(0, output.lastIndexOf(PI_NOTE)) : output, status].filter(Boolean).join("\n\n"));
}

type TextResult = { content: Array<{ type: string; text?: string }>; details?: unknown; structuredContent?: unknown; isError?: boolean };

/**
 * Run a foreground shell execute and keep its spill file readable: on a
 * returned result the text, details and structured output point to the moved file, and a
 * thrown error is rethrown with its message rewritten, the output cut
 * Claude Code's way (`bound`).
 */
export async function keepSpillReadable<R extends TextResult>(run: () => Promise<R>, resultsDir: string, bound: OutputBound): Promise<R> {
	let result: R;
	try {
		result = await run();
	} catch (error) {
		if (error instanceof Error) {
			const message = boundSpillIn(error.message, resultsDir, bound);
			if (message !== error.message) {
				const moved = new Error(message);
				moved.stack = error.stack;
				throw moved;
			}
		}
		throw error;
	}
	const details = result.details;
	const text = result.content.find((block) => block.type === "text" && typeof block.text === "string");
	if (!text?.text) return result;
	const { text: rewritten, moved } = boundSpillOutcome(text.text, resultsDir, bound, result.isError === true);
	if (rewritten === text.text && !moved) return result;
	const structured = result.structuredContent as { full_output_path?: unknown } | undefined;
	return {
		...result,
		content: result.content.map((block) => (block === text ? { ...block, text: rewritten } : block)),
		details: details && typeof details === "object" && moved ? { ...details, fullOutputPath: moved.to } : result.details,
		...(moved && structured?.full_output_path === moved.from && { structuredContent: { ...structured, full_output_path: moved.to } }),
	};
}
