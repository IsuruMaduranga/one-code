/**
 * The /memory panel's rows with One Code's source provider on: Claude Code's
 * CLAUDE.md files (user, project and ancestors), AGENTS.md beside them only
 * when one imports it, and the product's ONECODE.md files. The base's rows:
 * test/unit/memory-entries.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import memoryExtension from "../../extensions/context/memory/index.ts";
import { persistExternalIncludesApproval } from "../../extensions/lib/context/external-includes.ts";
import { openInstructions } from "../../extensions/lib/context/instructions.ts";
import { createFakeCtx, createFakePi } from "../../test/unit/helpers/fake-pi.ts";
import { stubHome } from "../../test/unit/helpers/home.ts";
import { memoryEntriesIn, writeUnder } from "../../test/unit/helpers/memory-entries.ts";
import { resetConfigModeForTest } from "../claude-code/mode.ts";
import { sources } from "../claude-code/sources.ts";

describe("buildMemoryEntries with Claude Code's files", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "mem-entries-"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	const write = (rel: string, content?: string) => writeUnder(root, rel, content);
	const build = (cwd: string) => memoryEntriesIn(root, cwd);

	async function warnsAboutAgents(cwd: string) {
		const fake = createFakePi();
		memoryExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd, hasUI: true, model: { contextWindow: 100_000 } });
		await fake.fire("session_start", {}, ctx);
		const notices = ctx._notified as { message: string }[];
		return notices.some(({ message }) => message.includes("AGENTS.md is over"));
	}

	it("shows AGENTS.md only when a loaded file @-imports it; ONECODE.md always", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		write("proj/CLAUDE.md", "@AGENTS.md\n"); // references AGENTS.md
		write("proj/AGENTS.md");
		write("proj/ONECODE.md");
		const entries = build(cwd);
		expect(entries).toContainEqual(
			expect.objectContaining({ title: "Agent instructions", path: join(cwd, "AGENTS.md") }),
		);
		expect(entries).toContainEqual(
			expect.objectContaining({ title: "One Code instructions", path: join(cwd, "ONECODE.md") }),
		);
	});

	it.each(["omitted", "empty"])("respects %s import metadata in the AGENTS.md row and size warning", async (metadata) => {
		stubHome(root);
		const cwd = join(root, "proj");
		write("proj/CLAUDE.md", "@AGENTS.md\n@../AGENTS.md\n");
		const agents = write("proj/AGENTS.md", "x".repeat(40_001));
		const outside = write("AGENTS.md");
		const view = sources.open({ home: root });
		const instructions = view.instructions!;
		const provider = vi.spyOn(sources, "open").mockReturnValue({
			...view,
			instructions: {
				...instructions,
				files: (...args) => instructions.files(...args).map(({ imported, ...file }) =>
					metadata === "omitted" ? file : { ...file, imported: [] }),
			},
		});
		onTestFinished(() => { provider.mockRestore(); });

		const expected = metadata === "omitted";
		const paths = build(cwd).map((entry) => entry.path);
		expect(paths).not.toContain(outside);
		expect({ listed: paths.includes(agents), warned: await warnsAboutAgents(cwd) })
			.toEqual({ listed: expected, warned: expected });
	});

	it.each(["default", "approved", "independent"] as const)("lists and warns about an ancestor AGENTS.md only when %s sources load it", async (source) => {
		stubHome(root);
		const cwd = join(root, "proj", "package");
		mkdirSync(cwd, { recursive: true });
		write("proj/CLAUDE.md", "@AGENTS.md\n");
		const agents = write("proj/AGENTS.md", `Ancestor instructions.\n${"x".repeat(40_000)}`);
		if (source === "approved") persistExternalIncludesApproval(cwd, root, true);
		if (source === "independent") resetConfigModeForTest("independent");

		const { contextFiles } = openInstructions(root, undefined).sections({ cwd });
		const loaded = contextFiles.some((file) => file.content.includes("Ancestor instructions."));
		expect(loaded).toBe(source !== "default");
		expect(build(cwd).some((entry) => entry.path === agents)).toBe(loaded);

		expect(await warnsAboutAgents(cwd)).toBe(loaded);
	});

	it("lists a loaded file outside the fixed layout by its path, before the memory folder", () => {
		const cwd = join(root, "proj");
		mkdirSync(join(cwd, ".git"), { recursive: true });
		write("proj/CLAUDE.md", "# Project\n");
		const inner = write("proj/.claude/CLAUDE.md", "# Inner\n");
		const entries = build(cwd);
		const paths = entries.map((entry) => entry.path);
		// It is in the context, so it is in the list, once.
		expect(paths.filter((listed) => listed === inner)).toHaveLength(1);
		expect(entries.find((entry) => entry.path === inner)?.title).toBe("./.claude/CLAUDE.md");
		expect(entries.at(-1)).toMatchObject({ kind: "folder" });
		expect(paths.indexOf(inner)).toBeGreaterThan(paths.indexOf(join(cwd, "CLAUDE.md")));
	});

	it("omits AGENTS.md when a CLAUDE.md exists and does not import it (CLAUDE.md wins)", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		write("proj/CLAUDE.md", "# Project\n"); // no @AGENTS.md import
		write("proj/AGENTS.md");
		const entries = build(cwd);
		expect(entries.some((e) => e.path === join(cwd, "AGENTS.md"))).toBe(false);
	});

	it("shows AGENTS.md as the fallback when the directory has no CLAUDE.md", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		write("proj/AGENTS.md"); // no CLAUDE.md here
		const entries = build(cwd);
		expect(entries).toContainEqual(
			expect.objectContaining({ title: "Agent instructions", path: join(cwd, "AGENTS.md") }),
		);
	});

	it("includes a global ONECODE.md and ends with the auto-memory folder", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const globalProduct = write(".onecode/ONECODE.md");
		const entries = build(cwd);
		expect(entries).toContainEqual(
			expect.objectContaining({ title: "One Code user instructions", path: globalProduct }),
		);
		const last = entries[entries.length - 1];
		expect(last).toMatchObject({ title: "Open auto-memory folder", kind: "folder", path: join(root, "mem") });
	});

	it("always offers the global user CLAUDE.md and project CLAUDE.md, even when absent", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const entries = build(cwd);
		const user = entries.find((e) => e.title === "User instructions");
		const project = entries.find((e) => e.title === "Project instructions");
		expect(user).toMatchObject({ path: join(root, ".claude", "CLAUDE.md"), exists: false });
		expect(project).toMatchObject({ path: join(cwd, "CLAUDE.md"), exists: false });
	});

	it("describes cwd files as ./name (CC's relative form), not the absolute path", () => {
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const entries = build(cwd);
		const project = entries.find((e) => e.title === "Project instructions");
		expect(project?.description).toBe("Checked in at ./CLAUDE.md");
	});

	it("shows ancestor CLAUDE.md files by path, farthest first, before the project one", () => {
		const cwd = join(root, "a", "b");
		mkdirSync(cwd, { recursive: true });
		write("a/CLAUDE.md");
		const entries = build(cwd);
		const ancestorIdx = entries.findIndex((e) => e.path === join(root, "a", "CLAUDE.md"));
		const projectIdx = entries.findIndex((e) => e.title === "Project instructions");
		expect(ancestorIdx).toBeGreaterThanOrEqual(0);
		expect(ancestorIdx).toBeLessThan(projectIdx);
		// Ancestor entries are labelled by their (tildified) path, not a friendly name.
		expect(entries[ancestorIdx].title).toBe("~/a/CLAUDE.md");
	});
});
