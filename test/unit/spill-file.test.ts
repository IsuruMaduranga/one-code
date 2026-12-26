/**
 * pi's foreground shell spills a long output to os.tmpdir(), outside every
 * readable root. The wrapper moves the file into the session's results dir
 * and rewrites the path, on success, on the error result pi 0.99 returns for a
 * failing command and on the error older pi throws, so reading the full
 * output is a working-space read in every mode.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { detachable, ForegroundRun } from "../../extensions/lib/shell-run/foreground-run.ts";
import { createBashOperations } from "../../extensions/lib/shell-run/shell-spawn.ts";
import { boundSpillIn, dropSpill, keepSpillReadable, overLimitError, piSpillPath } from "../../extensions/lib/shell-run/spill-file.ts";
import { decide } from "../../extensions/lib/rules/matcher.ts";
import { createFakeCtx } from "./helpers/fake-pi.ts";
import { toolResultsText } from "../../extensions/lib/request/tool-results-text.ts";
import { formatSize } from "../../extensions/lib/ui/text-width.ts";

const cwd = mkdtempSync(join(tmpdir(), "spill-cwd-"));
const resultsDir = mkdtempSync(join(tmpdir(), "spill-results-"));
afterAll(() => {
	rmSync(cwd, { recursive: true, force: true });
	rmSync(resultsDir, { recursive: true, force: true });
});

const bash = createBashToolDefinition(cwd);
const cap = 30_000;
const bound = { inlineMax: cap, id: "bash-t1" };
async function run(command: string, timeout?: number) {
	const result = await keepSpillReadable(
		() => bash.execute("t1", { command, timeout }, undefined, undefined, createFakeCtx({ cwd }) as never),
		resultsDir,
		bound,
	);
	const first = result.content[0];
	if (first?.type !== "text") throw new Error("Expected Bash to return text.");
	return { ...result, text: first.text };
}
/** The profile's line naming a saved output, as the base writes it for `file`. */
const persistedLine = (file: string) => toolResultsText.persisted({ size: formatSize(statSync(file).size), file });
/** The file in the results dir a persisted block names, by the profile's line for it. */
const savedPath = (text: string) =>
	(readdirSync(resultsDir, { recursive: true }) as string[])
		.map((name) => join(resultsDir, name))
		.find((file) => statSync(file).isFile() && text.includes(persistedLine(file)));
/** The profile's heading over a 2 KB preview, with the line break the block puts after it. */
const previewHeading = () => `${toolResultsText.previewHeading({ kb: 2 })}\n`;

describe("a foreground run past the output limit", () => {
	const limited = createBashToolDefinition(cwd, { operations: detachable(createBashOperations()) });
	const text = { earlierTruncated: "", spoolLost: () => "", emptyOutput: "" };

	it("ends with the end of its output and the limit, and leaves no spill file", async () => {
		const run = new ForegroundRun(undefined, text, undefined, { outputLimit: 200_000, detaches: false });
		const stopped = await limited.execute("t1", { command: "yes runaway" }, run.signal, undefined, createFakeCtx({ cwd }) as never).catch((error: unknown) => error);
		const spill = piSpillPath((stopped as Error).message);
		expect(spill && existsSync(spill)).toBe(true);
		const error = overLimitError(stopped, "Command stopped.");
		expect(run.overLimit).toBe(true);
		expect((error as Error).message).toMatch(/runaway\nrunaway[\s\S]*\n\nCommand stopped\.$/);
		expect((error as Error).message).not.toContain("Full output");
		expect(existsSync(spill as string)).toBe(false);
	}, 30_000);

	it("says only the limit when the run printed nothing pi kept", () => {
		expect((overLimitError(new Error("Command aborted"), "Command stopped.") as Error).message).toBe("Command stopped.");
	});
});

describe("keepSpillReadable", () => {
	it("points the text, details and structured result to the same readable spill file", async () => {
		const result = await run("seq 1 200000");
		const { text } = result;
		const path = savedPath(text);
		expect(path?.startsWith(resultsDir)).toBe(true);
		expect(readFileSync(path!, "utf8").startsWith("1\n")).toBe(true);
		expect(result.details?.fullOutputPath).toBe(path);
		expect(result.structuredContent).toMatchObject({ truncated: true, full_output_path: path, exit_code: 0 });
		expect(text).not.toContain(tmpdir() + "/pi-bash-");
	});

	it("rewrites the path in the error result pi returns for a failing command", async () => {
		const result = await run("seq 1 20000; exit 3");
		expect(result.isError).toBe(true);
		const { text } = result;
		expect(text).toContain("Command exited with code 3");
		const path = savedPath(text);
		expect(path?.startsWith(resultsDir)).toBe(true);
		expect(existsSync(path!)).toBe(true);
	});

	it("rewrites the path in the error pi before 0.99 throws for a failing command", async () => {
		const spill = (await run("seq 1 6000")).text;
		// Recreate a spill file in the temp dir, as pi 0.87 names it in the error it throws.
		const piPath = join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
		writeFileSync(piPath, spill);
		const failure = await keepSpillReadable(() => Promise.reject(new Error(`out\n\nCommand exited with code 3 [Full output: ${piPath}]`)), resultsDir, bound).catch((error: Error) => error);
		expect(failure).toBeInstanceOf(Error);
		const path = /Full output: ([^\]]+)\]/.exec((failure as Error).message)?.[1];
		expect(path?.startsWith(resultsDir)).toBe(true);
		expect(existsSync(path!)).toBe(true);
		expect(existsSync(piPath)).toBe(false);
	});

	it("leaves a short output alone", async () => {
		const result = await run("echo hi");
		expect(result.text).toBe("hi\n");
	});

	it("makes the full output a working-space read in default and dontAsk mode", async () => {
		const result = await run("seq 1 20000");
		const path = savedPath(result.text)!;
		for (const mode of ["default", "dontAsk"] as const) {
			const decision = decide({ toolName: "read", subject: path, cwd, mode, deny: [], ask: [], allow: [], resultsDirPath: resultsDir });
			expect(decision.decision, mode).toBe("allow");
		}
	});
});

// Claude Code keeps a shell output's head: whole up to 30,000, past it a
// persisted block whose preview is the first 2 KB. pi keeps the last 2,000
// lines or 50 KB, which lost a batched command's first outputs.
describe("keepSpillReadable with Claude Code's cut", () => {
	it("returns a long output that fits the cap whole, with no truncation note", async () => {
		// 6,000 lines, 28,893 bytes: over pi's 2,000 lines, under the cap.
		const text = (await run("seq 1 6000")).text;
		const lines = text.trimEnd().split("\n");
		expect(lines[0]).toBe("1");
		expect(lines.at(-1)).toBe("6000");
		expect(text).not.toContain("[Showing");
	});

	it("persists an output past the cap with its head as the preview", async () => {
		const text = (await run("seq 1 20000")).text;
		const path = savedPath(text);
		expect(text.startsWith(`<persisted-output>\n${persistedLine(path!)}\n`)).toBe(true);
		expect(text).toContain(`${previewHeading()}1\n2\n3\n`);
		expect(path?.startsWith(resultsDir)).toBe(true);
		const saved = readFileSync(path!, "utf8").trimEnd().split("\n");
		expect([saved[0], saved.at(-1)]).toEqual(["1", "20000"]);
		expect(text).not.toContain("[Showing");
	});

	it("keeps pi's exit status after the persisted block", async () => {
		const result = await run("seq 1 20000; exit 3");
		const { text } = result;
		expect(result.isError).toBe(true);
		expect(text.startsWith("<persisted-output>")).toBe(true);
		expect(text.endsWith("</persisted-output>\n\nCommand exited with code 3")).toBe(true);
	});

	it("keeps a successful command's status-shaped last line in the saved output", async () => {
		const text = (await run("for i in $(seq 1 1000); do echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done; printf '\\nCommand exited with code 3'")).text;
		expect(text.endsWith("</persisted-output>")).toBe(true);
		expect(readFileSync(savedPath(text)!, "utf8").endsWith("Command exited with code 3")).toBe(true);
	});

	it("persists an output pi did not spill once it passes the cap", async () => {
		// 1,000 lines of 44 bytes: under pi's limits, over the cap.
		const text = (await run("for i in $(seq 1 1000); do echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done")).text;
		const file = join(resultsDir, "tool-results", "bash-t1.txt");
		expect(text.startsWith(`<persisted-output>\n${toolResultsText.persisted({ size: "43KB", file })}\n`)).toBe(true);
	});

	it("bounds the output in the error pi throws on a timeout", async () => {
		const failure = await run("seq 1 20000; sleep 5", 1).catch((error: Error) => error);
		const message = (failure as Error).message;
		expect(message.startsWith("<persisted-output>")).toBe(true);
		expect(message).toContain(`${previewHeading()}1\n2\n`);
		expect(message.endsWith("\n\nCommand timed out after 1 seconds")).toBe(true);
	});

	it("keeps pi's timeout explanation visible when the shell exited and a child kept the output pipe open", () => {
		const status = "Command timed out after 2 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.";
		const output = "x".repeat(cap + 1);
		const text = boundSpillIn(`${output}\n\n${status}`, resultsDir, bound);
		expect(text).toMatch(/^<persisted-output>/);
		expect(text.endsWith(`</persisted-output>\n\n${status}`)).toBe(true);
		expect(readFileSync(savedPath(text)!, "utf8")).toBe(output);
	});

});

describe("piSpillPath", () => {
	it("reads pi's complete filename when the temp directory contains brackets", () => {
		const tmp = join(tmpdir(), "build[2]");
		const file = join(tmp, "pi-bash-0123456789abcdef.log");
		const note = `output\n\n[Showing lines 1-2 of 9. Full output: ${file}]`;
		expect(piSpillPath(note, tmp)).toBe(file);
		expect(piSpillPath(`${note}\n\nCommand timed out after 2 seconds`, tmp)).toBe(file);
	});

	it("accepts only a pi-named file directly in the temp dir", () => {
		const tmp = "/tmp/t";
		expect(piSpillPath("x\n\n[Showing lines 1-2 of 9. Full output: /tmp/t/pi-bash-0123456789abcdef.log]", tmp)).toBe("/tmp/t/pi-bash-0123456789abcdef.log");
		expect(piSpillPath("[Showing lines 1-2 of 9. Full output: /etc/passwd]", tmp)).toBeUndefined();
		expect(piSpillPath("[Full output: /tmp/t/sub/pi-bash-0123456789abcdef.log]", tmp)).toBeUndefined();
		expect(piSpillPath("[Full output: /tmp/t/pi-bash-short.log]", tmp)).toBeUndefined();
		expect(piSpillPath("no marker", tmp)).toBeUndefined();
	});

	it("does not move a file a command merely names", () => {
		const decoy = join(tmpdir(), "decoy.log");
		writeFileSync(decoy, "x");
		expect(boundSpillIn(`[Full output: ${decoy}]`, resultsDir, bound)).toBe(`[Full output: ${decoy}]`);
		expect(existsSync(decoy)).toBe(true);
		rmSync(decoy);
	});
});

describe("dropSpill", () => {
	it("deletes the spill file an abandoned run's error names", () => {
		const file = join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
		writeFileSync(file, "output");
		dropSpill(new Error(`aborted\n\n[Full output: ${file}]`));
		expect(existsSync(file)).toBe(false);
	});

	it("does not raise when the file cannot be deleted", () => {
		// A folder under the spill's name: a plain delete of it fails on every platform.
		const folder = join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
		mkdirSync(folder);
		try {
			expect(() => dropSpill(new Error(`aborted\n\n[Full output: ${folder}]`))).not.toThrow();
			expect(existsSync(folder)).toBe(true);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
});
