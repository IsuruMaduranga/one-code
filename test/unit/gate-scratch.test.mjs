import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sessionScratchpadDir } from "../../extensions/lib/core/scratchpad.ts";
import { claimGateScratch } from "../e2e/lib/harness.mjs";

let project, scratch;
beforeEach(() => {
	project = realpathSync(mkdtempSync(join(tmpdir(), "gate-ownership-")));
	mkdirSync(join(project, ".git"));
	scratch = dirname(dirname(sessionScratchpadDir(project, "test")));
	expect(existsSync(scratch)).toBe(false);
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

it("cleans only a scratch tree it reserved before the session started", () => {
	const release = claimGateScratch(project);
	try {
		expect(release).toBeTypeOf("function");
		mkdirSync(join(scratch, "session"));
		expect(claimGateScratch(project)).toBeUndefined();
		release();
		expect(existsSync(scratch)).toBe(false);
	} finally {
		release?.();
	}
});

it("preserves a replacement at the same path and ignores an enclosing repository's scratch tree", () => {
	const release = claimGateScratch(project);
	const moved = scratch + "-moved";
	renameSync(scratch, moved);
	try {
		mkdirSync(scratch);
		writeFileSync(join(scratch, "another-session"), "keep");
		release();
		expect(readFileSync(join(scratch, "another-session"), "utf8")).toBe("keep");
		const nested = join(project, "nested");
		mkdirSync(nested);
		expect(claimGateScratch(nested)).toBeUndefined();
	} finally {
		rmSync(scratch, { recursive: true, force: true });
		renameSync(moved, scratch);
		release();
	}
});
