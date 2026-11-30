import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import effortExtension from "../../extensions/ui/effort/index.ts";
import pluginsExtension from "../../extensions/tools/plugins/index.ts";
import skillExtension from "../../extensions/tools/skill/index.ts";
import workflowExtension from "../../extensions/agents/workflow/index.ts";
import memoryExtension from "../../extensions/context/memory/index.ts";
import { editorHint } from "../../extensions/context/memory/open-external.ts";

vi.mock("../../extensions/context/memory/open-external.ts", async (importOriginal) => ({
	...await importOriginal<typeof import("../../extensions/context/memory/open-external.ts")>(),
	openPath: vi.fn(async () => ({ ok: true })),
}));
import { localCommandBlocks } from "../../extensions/lib/ui/local-command.ts";
import { BUNDLED_SKILLS_DIR } from "../../extensions/lib/plugins/skill-scan.ts";
import { REMINDER_CHANNEL, type ReminderPayload } from "../../extensions/lib/request/reminders.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { stubHome } from "./helpers/home.ts";
import { writePlugin, writeRegistry } from "./helpers/plugin-roots.ts";

let home: string;
let cwd: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "command-results-"));
	cwd = join(home, "project");
	mkdirSync(cwd);
	stubHome(home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "agent"));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function mount(extension: (pi: never) => void) {
	const fake = createFakePi();
	const blocks: string[] = [];
	fake.events.on(REMINDER_CHANNEL, (data) => {
		const payload = data as ReminderPayload;
		if (payload.placement === "user-prepend" && payload.text !== undefined) blocks.push(payload.text);
	});
	extension(fake.pi as never);
	return { fake, blocks, ctx: createFakeCtx({ cwd, hasUI: true, mode: "tui" }) };
}

describe.each([
	{ name: "skills", extension: skillExtension, listing: "demo:helper" },
	{ name: "plugins", extension: pluginsExtension, listing: "1 skill" },
])("one-shot /$name output", ({ name, extension, listing }) => {
	it.each(["print", "json"])("shows the installed catalog on the correct stream in %s mode", async (mode) => {
		const root = join(home, "agent", "plugins");
		writeRegistry(root, { "demo@market": [{ scope: "user", installPath: writePlugin(root, "demo", { skill: "helper" }) }] });
		const { fake, blocks } = mount(extension);
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		await fake.commands.get(name)!.handler("", createFakeCtx({ cwd, mode, hasUI: false }));
		const output = mode === "print" ? stdout : stderr;
		expect(output.mock.calls).toEqual([[expect.stringContaining(listing)]]);
		expect(mode === "print" ? stderr : stdout).not.toHaveBeenCalled();
		expect(blocks).toEqual(localCommandBlocks({ name, stdout: name === "skills" ? output.mock.calls[0][0] : "" }));
	});
});

describe("Claude Code 2.1.296 local-command results", () => {
	it("records dynamic workflows dialog dismissal", async () => {
		const { fake, ctx, blocks } = mount(workflowExtension);
		await fake.commands.get("workflows")!.handler("", ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "workflows", stdout: "Dynamic workflows dialog dismissed" }));
		await fake.fire("session_shutdown", {}, ctx);
	});

	it("records the opened memory file with one newline before the editor hint", async () => {
		const { fake, ctx, blocks } = mount(memoryExtension);
		(ctx.ui as { custom: ReturnType<typeof vi.fn> }).custom.mockResolvedValue({ path: join(cwd, "CLAUDE.md"), kind: "file" });
		await fake.commands.get("memory")!.handler("", ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "memory", stdout: `Opened ./CLAUDE.md\n${editorHint()}` }));
	});

	it("records the text-mode workflows result the user saw", async () => {
		const { fake, blocks } = mount(workflowExtension);
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "rpc" });
		await fake.commands.get("workflows")!.handler("stop missing-run", ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "workflows", args: "stop missing-run", stdout: "No running workflow missing-run" }));
		await fake.fire("session_shutdown", {}, ctx);
	});

	it("records the text-mode skills result the user saw", async () => {
		const { fake, blocks } = mount(skillExtension);
		const ctx = createFakeCtx({ cwd, hasUI: true, mode: "rpc" });
		await fake.commands.get("skills")!.handler("", ctx);
		// The read-only notice and the listing: everything the user saw.
		const shown = (ctx._notified as Array<{ message: string }>).map((n) => n.message);
		expect(shown[0]).toContain("read-only");
		expect(blocks).toEqual(localCommandBlocks({ name: "skills", stdout: shown.join("\n") }));
	});

	it("labels the bundled catalog's skills bundled in the /skills panel", async () => {
		const { fake, ctx } = mount(skillExtension);
		let lines: string[] = [];
		(ctx.ui as { custom: ReturnType<typeof vi.fn> }).custom.mockImplementation(async (factory: (...args: unknown[]) => { render(width: number): string[] }) => {
			const component = factory({ terminal: { rows: 60, columns: 160 }, requestRender: () => {} }, undefined, {}, () => {});
			lines = component.render(160);
		});
		await fake.commands.get("skills")!.handler("", ctx);
		const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
		// A skill the profile in force ships in its catalog.
		const name = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true }).find((entry) => entry.isDirectory())!.name;
		const row = lines.map(strip).find((line) => new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`).test(line));
		expect(row).toContain("· bundled ·");
		expect(lines.map(strip).some((line) => line.includes("· project ·"))).toBe(false);
	});

	it("records the skills dismissal after the panel closes", async () => {
		const { fake, ctx, blocks } = mount(skillExtension);
		let close!: () => void;
		(ctx.ui as { custom: ReturnType<typeof vi.fn> }).custom.mockImplementation(() => new Promise<void>((resolve) => { close = resolve; }));
		const pending = fake.commands.get("skills")!.handler("", ctx);
		expect(blocks).toEqual([]);
		close();
		await pending;
		expect(blocks).toEqual(localCommandBlocks({ name: "skills", stdout: "Skills dialog dismissed" }));
		expect(fake.sentUserMessages).toEqual([]);
	});

	it.each([
		["low", "Quick, straightforward implementation with minimal overhead"],
		["medium", "Balanced approach with standard implementation and testing"],
		["high", "Comprehensive implementation with extensive testing and documentation"],
		["xhigh", "Deeper reasoning than high, just below maximum (on supported models)"],
		["max", "Maximum capability with deepest reasoning. May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks."],
	])("records the actual session-only effort result for %s", async (level, description) => {
		// No model in the context, so nothing is saved (effort-persistence.test.ts covers saving).
		const { fake, ctx, blocks } = mount(effortExtension);
		fake.pi.getThinkingLevel = () => level;
		await fake.commands.get("effort")!.handler(level, ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "effort", args: level, stdout: `Set effort level to ${level} (this session only): ${description}` }));
		await fake.fire("session_shutdown", {}, ctx);
	});

	it("says ultracode is off when a plain level replaces it", async () => {
		const { fake, ctx, blocks } = mount(effortExtension);
		await fake.commands.get("effort")!.handler("ultracode", ctx);
		blocks.length = 0;
		fake.pi.getThinkingLevel = () => "high";
		await fake.commands.get("effort")!.handler("high", ctx);
		expect(blocks).toEqual(localCommandBlocks({ name: "effort", args: "high", stdout: "Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation · Ultracode off" }));
		await fake.fire("session_shutdown", {}, ctx);
	});

	it("records effort slider cancellation without claiming a change", async () => {
		const { fake, ctx, blocks } = mount(effortExtension);
		(ctx.ui as { custom: ReturnType<typeof vi.fn> }).custom.mockResolvedValue(null);
		await fake.commands.get("effort")!.handler("", ctx);
		expect(fake.pi.setThinkingLevel).not.toHaveBeenCalled();
		expect(blocks).toEqual(localCommandBlocks({ name: "effort", stdout: "Cancelled" }));
	});
});
