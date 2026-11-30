/** Regression probes from the instructions independent-mode audit. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import instructionsExtension from "../../extensions/context/instructions/index.ts";
import systemReminderExtension from "../../extensions/request/system-reminder/index.ts";
import { discoverProductFiles, openInstructions } from "../../extensions/lib/context/instructions.ts";
import { resetConfigModeForTest } from "../claude-code/mode.ts";
import { REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { createFakeCtx, createFakePi, renderRequest } from "../../test/unit/helpers/fake-pi.ts";
import { stubHome } from "../../test/unit/helpers/home.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "instructions-audit-"));
	stubHome(join(root, "home"));
	vi.stubEnv("ONECODE_STATE_DIR", join(root, "onecode-state"));
	resetConfigModeForTest("independent");
});
afterEach(() => {
	vi.unstubAllEnvs();
	resetConfigModeForTest();
	rmSync(root, { recursive: true, force: true });
});

describe("instructions audit", () => {
	it("honors CLAUDE_CONFIG_DIR for startup and conditional user rules, but not in independent mode", async () => {
		const config = join(root, "relocated-config");
		mkdirSync(join(config, "rules"), { recursive: true });
		writeFileSync(join(config, "rules", "always.md"), "RELOCATED STARTUP RULE\n");
		writeFileSync(join(config, "rules", "conditional.md"), "---\npaths: '*.ts'\n---\nRELOCATED CONDITIONAL RULE\n");
		writeFileSync(join(root, "source.ts"), "export {};\n");
		vi.stubEnv("CLAUDE_CONFIG_DIR", config);
		for (const mode of ["claude-compatible", "independent"] as const) {
			resetConfigModeForTest(mode);
			const fake = createFakePi();
			const text: string[] = [];
			fake.events.on(REMINDER_CHANNEL, (data) => {
				const payload = data as { text?: string };
				if (payload.text) text.push(payload.text);
			});
			instructionsExtension(fake.pi as never);
			const ctx = createFakeCtx({ cwd: root });
			await fake.fireOne("session_start", {}, ctx);
			expect(text.join("\n").includes("RELOCATED STARTUP RULE")).toBe(mode === "claude-compatible");
			expect(text.join("\n")).not.toContain("RELOCATED CONDITIONAL RULE");
			await fake.fire("tool_result", { toolName: "bash", input: { command: "cat source.ts" }, isError: false, content: [] }, ctx);
			expect(text.join("\n")).not.toContain("RELOCATED CONDITIONAL RULE");
			await fake.fire("tool_result", { toolName: "read", input: { path: "source.ts" }, isError: false, content: [] }, ctx);
			expect(text.join("\n").includes("RELOCATED CONDITIONAL RULE")).toBe(mode === "claude-compatible");
		}
	});
	it("puts a symlinked ancestor's AGENTS.md in startup context only once", async () => {
		mkdirSync(join(root, "child"), { recursive: true });
		writeFileSync(join(root, "AGENTS.md"), "UNIQUE AGENT INSTRUCTION\n");
		writeFileSync(join(root, "ONECODE.md"), "UNIQUE ONECODE INSTRUCTION\n");
		symlinkSync(root, join(root, "alias"));

		const fake = createFakePi();
		const reminders: Array<{ key?: string; text?: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push(data as never));
		instructionsExtension(fake.pi as never);
		await fake.fireOne("session_start", {}, createFakeCtx({ cwd: join(root, "alias", "child") }));

		const startup = reminders.find((reminder) => reminder.key === "instructions")?.text ?? "";
		const product = reminders.find((reminder) => reminder.key === "one-code-context")?.text ?? "";
		expect([startup.match(/UNIQUE AGENT INSTRUCTION/g)?.length, product.match(/UNIQUE ONECODE INSTRUCTION/g)?.length]).toEqual([1, 1]);
	});

	it.each([
		{ input: { limit: 1 }, details: undefined },
		{ input: { offset: 2 }, details: undefined },
		{ input: {}, details: { truncation: { truncated: true } } },
	])("does not treat a partial instruction read as the entire file: %j", async ({ input, details }) => {
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "AGENTS.md"), "Title\nUNSEEN INSTRUCTION\n");
		writeFileSync(join(root, "src", "source.ts"), "export {};\n");
		const fake = createFakePi();
		const attached: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { text?: string; placement?: string };
			if (!payload.placement && payload.text) attached.push(payload.text);
		});
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: root });
		await fake.fireOne("session_start", {}, ctx);
		await fake.fire("tool_result", { toolName: "read", toolCallId: "partial", input: { path: "src/AGENTS.md", ...input }, details, content: [{ type: "text", text: "Title" }], isError: false }, ctx);
		await fake.fire("tool_result", { toolName: "read", toolCallId: "source", input: { path: "src/source.ts" }, isError: false, content: [] }, ctx);
		expect(attached.filter((text) => text.includes("UNSEEN INSTRUCTION"))).toHaveLength(1);
	});

	it.each(["compaction", "smaller model"])("attaches a startup import on read once the new epoch omits it after %s", async (change) => {
		mkdirSync(join(root, "src"), { recursive: true });
		const product = join(root, "ONECODE.md");
		writeFileSync(product, `@src/AGENTS.md\n${"x".repeat(8_000)}`);
		writeFileSync(join(root, "src", "AGENTS.md"), "ONECODE-IMPORTED AGENT RULE\n");
		writeFileSync(join(root, "src", "source.ts"), "export {};\n");

		const fake = createFakePi();
		const attached: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { text?: string; placement?: string };
			if (!payload.placement && payload.text) attached.push(payload.text);
		});
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: root, model: { contextWindow: 100_000 } });
		const read = (toolCallId: string) => fake.fire("tool_result", { toolName: "read", toolCallId, input: { path: "src/source.ts" }, isError: false, content: [] }, ctx);
		await fake.fireOne("session_start", {}, ctx);
		renderRequest(fake.events, { epoch: true });
		await read("first");
		expect(attached).toEqual([]);

		if (change === "compaction") {
			writeFileSync(product, "Project rules.\n");
			await fake.fire("session_compact", {}, ctx);
		} else {
			await fake.fire("model_select", { model: { contextWindow: 2_000 } }, ctx);
		}
		renderRequest(fake.events, { epoch: true });
		await read("second");
		await read("third");
		expect(attached).toHaveLength(1);
		expect(attached[0]).toContain("ONECODE-IMPORTED AGENT RULE");
	});

	it.each([false, true])("keeps retained nested attachments deduped (persisted into next result: %s)", async (persisted) => {
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "AGENTS.md"), "RETAINED NESTED RULE\n");
		writeFileSync(join(root, "src", "source.ts"), "export {};\n");
		const fake = createFakePi();
		const attached: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { text?: string; placement?: string };
			if (!payload.placement && payload.text?.includes("RETAINED NESTED RULE")) attached.push(payload.text);
		});
		systemReminderExtension(fake.pi as never);
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: root });
		const read = (toolCallId = "read-1") => fake.fire("tool_result", { toolName: "read", toolCallId, input: { path: "src/source.ts" }, isError: false, content: [] }, ctx);
		await fake.fireOne("session_start", {}, ctx);
		await read();
		if (persisted) await fake.fire("tool_result", { toolName: "bash", toolCallId: "parallel-result", input: { command: "true" }, isError: false, content: [] }, ctx);
		// The later system-reminder hook either persisted the one-shot into the
		// parallel result above, or pins it on the next request below.
		await fake.fireOne("context", {
			messages: [
				{ role: "user", content: [{ type: "text", text: "read it" }], timestamp: 1 },
				{ role: "assistant", content: [], timestamp: 2 },
				{ role: "toolResult", toolCallId: "read-1", content: [], timestamp: 3 },
			],
		}, ctx);
		const branch = [
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/source.ts" } }] } },
			{ type: "message", id: "r1", message: { role: "toolResult", toolCallId: "read-1", isError: false } },
			...(persisted ? [{ type: "message", id: "r2", message: { role: "toolResult", toolCallId: "parallel-result", isError: false } }] : []),
			{ type: "compaction", id: "c1", firstKeptEntryId: "a1", timestamp: new Date().toISOString() },
		];
		await fake.fire("session_compact", { compactionEntry: branch.at(-1), fromExtension: false, reason: "manual", willRetry: false }, createFakeCtx({ cwd: root, sessionManager: { getBranch: () => branch } }));
		await read("read-2");

		expect(attached).toHaveLength(1);
		// Once the carrier is really discarded, a subsequent read must restore the instruction.
		await fake.fire("session_compact", {}, createFakeCtx({ cwd: root, sessionManager: { getBranch: () => [] } }));
		await read("read-3");
		expect(attached).toHaveLength(2);
	});

	it("removes deleted startup instructions when session_start runs again", async () => {
		// Use global locations and / as cwd so the second startup has no ancestor
		// project file that happens to replace the stale key.
		resetConfigModeForTest("claude-compatible");
		const claudeConfig = join(root, "claude-config");
		const productState = join(root, "onecode-state");
		mkdirSync(claudeConfig, { recursive: true });
		mkdirSync(productState, { recursive: true });
		const claude = join(claudeConfig, "CLAUDE.md");
		const product = join(productState, "ONECODE.md");
		writeFileSync(claude, "STALE CLAUDE INSTRUCTION\n");
		writeFileSync(product, "STALE ONECODE INSTRUCTION\n");
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
		vi.stubEnv("ONECODE_STATE_DIR", productState);
		const fake = createFakePi();
		// The queue must be installed before instructions, as it is in the extension load order.
		systemReminderExtension(fake.pi as never);
		instructionsExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: "/" });
		const request = (text: string) => [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }] as never;
		await fake.fireOne("session_start", {}, ctx);
		await fake.fireOne("context", { messages: request("first session") }, ctx);

		rmSync(claude);
		rmSync(product);
		await fake.fireOne("session_start", {}, ctx);
		const afterClear = await fake.fireOne<{ messages: unknown[] }>("context", { messages: request("after clear") }, ctx);

		expect(JSON.stringify(afterClear?.messages)).not.toContain("STALE");
	});

	it("does not discover startup AGENTS.md through an alias into .claude", () => {
		const hidden = join(root, ".claude");
		mkdirSync(join(hidden, "child"), { recursive: true });
		writeFileSync(join(hidden, "AGENTS.md"), "HIDDEN STARTUP RULE\n");
		symlinkSync(hidden, join(root, "alias"));
		// Independent mode: the base's lists behind the provider's allowPath (profile/claude-code/sources.ts).
		const files = openInstructions(root, undefined).sections({ cwd: join(root, "alias", "child"), includeExternal: false }).contextFiles;
		expect(files.some((file) => file.content.includes("HIDDEN STARTUP RULE"))).toBe(false);
	});

	it("does not read Claude locations through AGENTS/ONECODE imports", () => {
		mkdirSync(join(root, ".claude"));
		writeFileSync(join(root, ".claude", "private.md"), "HIDDEN IMPORT RULE\n");
		writeFileSync(join(root, "AGENTS.md"), "@.claude/private.md\n");
		writeFileSync(join(root, "ONECODE.md"), "@.claude/private.md\n");
		const files = openInstructions(root, undefined).sections({ cwd: root, includeExternal: false }).contextFiles;
		const product = discoverProductFiles({ cwd: root, home: root, homeProductDir: join(root, "home-onecode") });
		expect([...files, ...product].some((file) => file.content.includes("HIDDEN IMPORT RULE"))).toBe(false);
	});

	it("does not enter a .claude directory through a project symlink when attaching nested AGENTS.md", () => {
		mkdirSync(join(root, ".claude", "nested"), { recursive: true });
		writeFileSync(join(root, ".claude", "AGENTS.md"), "CLAUDE-LOCATION AGENTS\n");
		writeFileSync(join(root, ".claude", "nested", "source.ts"), "export {};\n");
		symlinkSync(join(root, ".claude"), join(root, "alias"));

		expect(openInstructions(root, undefined).nested({ cwd: root, filePath: join(root, "alias", "nested", "source.ts"), includeExternal: false })).toEqual([]);
	});
});
