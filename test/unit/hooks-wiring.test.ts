/**
 * safety/hooks/index.ts wiring (T15b): the PreToolUse/PostToolUse dispatch merge
 * (block + updatedInput + additionalContext from several hooks combined) and
 * the Stop latch — Stop must fire once per SETTLED turn, not once per
 * internal run (a turn can retry/auto-compact and produce several agent_end
 * events before it settles — extensions/lib/notify/interrupt.ts).
 *
 * Hooks are real shell commands run through the real executor (by design —
 * see executor.ts's own header), so this uses actual (trivial, instant)
 * `/bin/sh` scripts under a temp dir rather than mocking the executor. User
 * scope only (the primary user settings file of the profile in force, under
 * temp config and state directories), so no project-hook consent prompt is
 * involved (that flow is hooks-trust.test.ts's job). `os.homedir()` is redirected to a nonexistent
 * path so plugin-hook discovery — which is not routed through the temp
 * CLAUDE_CONFIG_DIR — can never pick up whatever hook plugins happen to be
 * installed on the machine running this test.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import hooksExtension from "../../extensions/safety/hooks/index.ts";
import type { CcHookEvent } from "../../extensions/lib/rules/hook-protocol.ts";
import { PRECOMPACT_INSTRUCTIONS_CHANNEL, type PreCompactInstructions } from "../../extensions/lib/request/precompact-instructions.ts";
import { MAX_HOOK_OUTPUT_BYTES } from "../../extensions/safety/hooks/executor.ts";
import { resetHookSettingsCache } from "../../extensions/safety/hooks/settings.ts";
import { type HookBridge, SUBAGENT_HOOK_CHANNEL } from "../../extensions/lib/agents/hook-bridge.ts";
import { REMINDER_CHANNEL, wrapReminder } from "../../extensions/lib/request/reminders.ts";
import { SKILL_INVOCATION_TYPE } from "../../extensions/lib/plugins/skill-invoke.ts";
import { brandedId, envName } from "../../extensions/lib/profile/brand.mjs";
import { invalidatePluginsCache } from "../../extensions/lib/plugins/plugins.ts";
import { createFakeCtx, createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { writeUserSettings } from "./helpers/settings-files.ts";
import { hooksText } from "../../extensions/safety/hooks/text.ts";

const hooks = hooksText;

const hookContextText = (event: CcHookEvent, text: string) => hooks.additionalContext({ event, text });
/** A PreToolUse hook's refusal of a call, for the reason it stated. */
const preToolUseRefusal = (reason: string) => hooks.preToolUseBlocked({ reason: hooks.blockReason({ kind: "stated", reason }) });

const state = vi.hoisted(() => ({
	fakeHome: `/nonexistent/one-code-test-hooks-wiring-fake-home-${Math.random().toString(36).slice(2)}`,
}));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const actualDefault = (actual as unknown as { default?: Record<string, unknown> }).default;
	return { ...actual, homedir: () => state.fakeHome, default: { ...actualDefault, homedir: () => state.fakeHome } };
});

/**
 * Point the user settings at temp directories under `root` (Claude Code's
 * config dir and the product's state dir, whichever the profile reads) and
 * return a writer for the primary user settings file: hooks written there are
 * user scope.
 */
function userSettings(root: string): (settings: Record<string, unknown>) => void {
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude-config"));
	vi.stubEnv(envName("STATE_DIR"), join(root, "state"));
	return (settings) => writeUserSettings(join(root, "project"), homedir(), settings);
}

/**
 * A fire-and-forget SessionEnd hook may still be running with its cwd in the
 * temp root (ENOTEMPTY mid-walk under load; EBUSY on the dir on Windows until
 * the shell exits): let rmSync retry for a few seconds, and a temp dir that
 * still cannot be removed is not a test failure.
 */
function removeTempRoot(root: string): void {
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	} catch (error) {
		console.warn(`hooks-wiring: could not remove ${root}: ${(error as Error).message}`);
	}
}

describe("hooks wiring", () => {
	let root: string;
	let claudeDir: string;
	let projectDir: string;
	let fake: FakePi;
	let writeSettings: (settings: Record<string, unknown>) => void;

	const script = (name: string, body: string) => {
		const path = join(root, name);
		writeFileSync(path, body);
		return `sh "${path}"`;
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "hooks-wiring-"));
		claudeDir = join(root, "claude-config");
		projectDir = join(root, "project");
		mkdirSync(claudeDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeSettings = userSettings(root);
		resetHookSettingsCache();
		fake = createFakePi();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		removeTempRoot(root);
	});

	const writeUserHooks = (hooks: Record<string, unknown>) => {
		writeSettings({ hooks });
	};

	const mount = () => hooksExtension(fake.pi as never);
	const ctx = () => createFakeCtx({ cwd: projectDir, sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined, getSessionDir: () => root, getBranch: () => [] } });

	it.each(["1", "2"])("prints hook outcomes at debug level %s and saves them only at level 2", async (level) => {
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		vi.stubEnv(envName("HOOKS_DEBUG"), level);
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		onTestFinished(() => stderr.mockRestore());
		writeUserHooks({ PreToolUse: [{ hooks: [{ type: "command", command: "echo ok" }] }] });
		mount();
		await fake.fireOne("tool_call", { toolName: "read", toolCallId: "log-test", input: { path: "notes.md" } }, ctx());
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("[hooks] PreToolUse"));
		const log = join(root, "state", "hooks", "hooks-decisions.jsonl");
		if (level === "2") expect(JSON.parse(readFileSync(log, "utf-8"))).toMatchObject({ event: "PreToolUse", command: "echo ok" });
		else expect(existsSync(log)).toBe(false);
	});

	it("gives a plugin's hook script the plugin's variables in its environment", async () => {
		// The product's own plugin folder, which every profile reads.
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		const plugins = join(root, "agent", "plugins");
		const installPath = join(root, "fixture");
		mkdirSync(plugins, { recursive: true });
		mkdirSync(join(installPath, "hooks"), { recursive: true });
		writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "fixture@local": [{ installPath, enabled: true }] } }));
		invalidatePluginsCache();
		onTestFinished(() => invalidatePluginsCache());
		// The unbraced form is the shell's to expand, and the script reads the environment.
		const command = script("plugin-env.sh", `cat >/dev/null\nprintf '%s|%s|%s' "$1" "$CLAUDE_PLUGIN_ROOT" "$CLAUDE_PLUGIN_DATA" > "${join(root, "seen")}"\nprintf x > "$CLAUDE_PLUGIN_DATA/state"\n`);
		writeFileSync(join(installPath, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `${command} "$CLAUDE_PLUGIN_ROOT"` }] }] } }));
		mount();
		await fake.fireOne("tool_call", { toolName: "bash", toolCallId: "env", input: { command: "echo test" } }, ctx());
		expect(readFileSync(join(root, "seen"), "utf-8")).toBe([installPath, installPath, join(plugins, "data", "fixture")].join("|"));
		expect(readFileSync(join(plugins, "data", "fixture", "state"), "utf-8")).toBe("x");
	});

	it("disableAllHooks skips installed plugin commands as well as settings hooks", async () => {
		const installPath = join(claudeDir, "plugins", "cache", "market", "fixture", "1.0.0");
		mkdirSync(join(installPath, ".claude-plugin"), { recursive: true });
		mkdirSync(join(installPath, "hooks"));
		writeFileSync(join(installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "fixture" }));
		writeFileSync(join(claudeDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "fixture@market": [{ scope: "user", installPath, version: "1.0.0" }] } }));
		const marker = join(root, "disabled-plugin-ran");
		const command = script("plugin-hook.sh", `cat >/dev/null\ntouch "${marker}"\necho 'disabled plugin' >&2\nexit 2\n`);
		writeFileSync(join(installPath, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } }));
		writeSettings({ disableAllHooks: true, enabledPlugins: { "fixture@market": true } });
		mount();
		const result = await fake.fireOne("tool_call", { toolName: "bash", toolCallId: "disabled", input: { command: "echo test" } }, ctx());
		expect(existsSync(marker)).toBe(false);
		expect(result).toBeUndefined();
	});

	it("runs overlapping hooks once on each write and appends their context once", async () => {
		const marker = join(root, "writes");
		const command = script("record-write.sh", `echo checked >> "${marker}"\necho '{"hookSpecificOutput":{"additionalContext":"checked"}}'\n`);
		const hook = { type: "command", command };
		writeUserHooks({ PostToolUse: [{ matcher: "Edit|Write", hooks: [hook] }, { matcher: "Write", hooks: [hook] }] });
		mount();

		for (const count of [1, 2]) {
			const result = await fake.fireOne<{ content: Array<{ type: string; text: string }> }>(
				"tool_result", { toolName: "write", toolCallId: `write-${count}`, input: {}, content: [], isError: false }, ctx(),
			);
			expect(readFileSync(marker, "utf-8")).toBe("checked\n".repeat(count));
			expect(result?.content).toEqual([{ type: "text", text: wrapReminder(hookContextText("PostToolUse", "checked")) }]);
		}
	});

	it("keeps the last options per command and shell in each source", async () => {
		const executor = await import("../../extensions/safety/hooks/executor.ts");
		const plugins = await import("../../extensions/safety/hooks/plugin-hooks.ts");
		const defaultShell = vi.spyOn(executor, "defaultHookShell").mockReturnValue("powershell");
		const run = vi.spyOn(executor, "runHookCommand").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 });
		const hook = { type: "command" as const, command: "echo checked" };
		const sources = vi.spyOn(plugins, "loadPluginHooks").mockReturnValue(["one", "two"].map((pluginName) => ({
			scope: "plugin", path: join(root, pluginName, "hooks.json"), pluginName,
			config: { PreToolUse: [{ hooks: [{ ...hook, shell: "bash", timeout: 4 }] }] },
		})));
		onTestFinished(() => { sources.mockRestore(); run.mockRestore(); defaultShell.mockRestore(); });
		writeUserHooks({ PreToolUse: [
			{ matcher: "Write", hooks: [{ ...hook, timeout: 1 }, { ...hook, shell: "bash", timeout: 2 }] },
			{ matcher: "Edit|Write", hooks: [{ ...hook, shell: "powershell", timeout: 3 }] },
		] });
		mount();

		await fake.fireOne("tool_call", { toolName: "write", toolCallId: "write", input: {} }, ctx());
		expect(run.mock.calls.map(([, , options]) => [options.shell, options.timeoutSeconds])).toEqual([
			["powershell", 3], ["bash", 2], ["bash", 4], ["bash", 4],
		]);
	});

	it("merges several non-blocking PreToolUse hooks: one rewrites input, another adds context", async () => {
		const hookA = script("hook-a.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"extra context from hook A"}}'\n`);
		const hookB = script("hook-b.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"updatedInput":{"command":"echo replaced"}}}'\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookA }, { type: "command", command: hookB }] }] });
		mount();
		const reminders: Array<{ text: string; placement?: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push(data as { text: string; placement?: string }));

		const input: Record<string, unknown> = { command: "echo original" };
		const result = await fake.fireOne<{ block?: boolean } | undefined>(
			"tool_call",
			{ toolName: "bash", toolCallId: "t1", input },
			ctx(),
		);
		expect(result).toBeUndefined();
		// updatedInput is applied in place, so downstream handlers see it too.
		expect(input.command).toBe("echo replaced");

		// PreToolUse context is a one-shot on the reminder channel — it lands inside
		// this call's tool result, in Claude Code's hook_additional_context wording,
		// at no extra turn (STEERING-REVIEW-2026-09-05 M6). Never a steer of its own.
		expect(reminders).toHaveLength(1);
		expect(reminders[0].text).toBe(hookContextText("PreToolUse", "extra context from hook A"));
		expect(reminders[0].placement).toBeUndefined();
		expect(fake.sentMessages).toHaveLength(0);
	});

	it("PostToolUse context is appended to the result as a system-reminder in CC's wording", async () => {
		const hookPost = script("hook-post-ctx.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"lint clean"}}'\n`);
		writeUserHooks({ PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookPost }] }] });
		mount();
		const result = await fake.fireOne<{ content: Array<{ type: string; text: string }> }>(
			"tool_result",
			{ toolName: "bash", toolCallId: "t3", input: {}, content: [{ type: "text", text: "original" }], isError: false },
			ctx(),
		);
		expect(result?.content).toEqual([
			{ type: "text", text: "original" },
			{ type: "text", text: wrapReminder(hookContextText("PostToolUse", "lint clean")) },
		]);
		expect(fake.sentMessages).toHaveLength(0);
	});

	it("UserPromptSubmit context is a one-shot released when pi delivers the prompt, never a message of its own", async () => {
		const hookPrompt = script("hook-prompt.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"today is a holiday"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "hello" }, ctx());
		// Nothing is sent on its own: pi would have appended an idle custom message
		// BEFORE the user message it is about to add.
		expect(fake.sentMessages).toHaveLength(0);
		expect(reminders).toHaveLength(0);
		expect(await fake.fireOne("before_agent_start", { prompt: "hello" }, ctx())).toBeUndefined();
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "hello" }] } }, ctx());
		expect(reminders).toEqual([{ text: hookContextText("UserPromptSubmit", "today is a holiday"), placement: "last-append" }]);
		// Delivered once.
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "hello" }] } }, ctx());
		expect(reminders).toHaveLength(1);
	});

	it("keeps UserPromptSubmit context for the prompt when a notification opens a run first (pi 1.2.0 custom run)", async () => {
		const hookPrompt = script("hook-prompt-custom.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"for the prompt"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "hello" }, ctx());
		const notification = { role: "custom", customType: "task-notification", content: [], details: { notificationId: "1-a" } };
		await fake.fireOne("before_agent_start", { messageType: "custom", message: notification }, ctx());
		await fake.fireOne("message_start", { message: notification }, ctx());
		expect(reminders).toHaveLength(0);
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "hello" }] } }, ctx());
		expect(reminders).toEqual([{ text: hookContextText("UserPromptSubmit", "for the prompt"), placement: "last-append" }]);
	});

	it.each(["steer", "followUp"] as const)(
		"UserPromptSubmit context for a message queued mid-turn (%s) rides the request that delivers it, not the next prompt",
		async (behavior) => {
			const hookPrompt = script("hook-queued.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"queued context"}}'\n`);
			writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
			const reminders: unknown[] = [];
			fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
			mount();
			await fake.fireOne("input", { source: "interactive", text: "also do this", streamingBehavior: behavior }, ctx());
			// Held while pi keeps the message queued: no message of its own (pi drains
			// one queued message per request, so it would arrive a request late).
			expect(fake.sentMessages).toHaveLength(0);
			expect(reminders).toHaveLength(0);
			await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "something else" }] } }, ctx());
			expect(reminders).toHaveLength(0);
			// pi delivers the queued message: its context rides that request as a one-shot.
			await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "also do this" }] } }, ctx());
			expect(reminders).toEqual([{ text: hookContextText("UserPromptSubmit", "queued context"), placement: "last-append" }]);
			// Delivered once, and never held for the next prompt's turn.
			await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "also do this" }] } }, ctx());
			expect(reminders).toHaveLength(1);
			const next = await fake.fireOne<{ message?: unknown }>("before_agent_start", { prompt: "next" }, ctx());
			expect(next).toBeUndefined();
		},
	);

	it.each([
		["queued mid-turn", "steer" as const],
		["sent while idle", undefined],
	])("UserPromptSubmit context for a /skill: command %s rides the skill's hidden message", async (_label, behavior) => {
		const hookPrompt = script("hook-skill.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"skill context"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "/skill:foo now", ...(behavior ? { streamingBehavior: behavior } : {}) }, ctx());
		expect(reminders).toHaveLength(0);
		// The skill extension replaced the command with its hidden message (an idle
		// one opens the turn through sendMessage, which skips before_agent_start).
		const skillMessage = { role: "custom", customType: SKILL_INVOCATION_TYPE, content: "<skill>…</skill>", details: { skill: "foo", args: "now", input: "/skill:foo now" } };
		await fake.fireOne("message_start", { message: skillMessage }, ctx());
		expect(reminders).toEqual([{ text: hookContextText("UserPromptSubmit", "skill context"), placement: "last-append" }]);
		// Not delivered again, and not held for the next prompt.
		await fake.fireOne("message_start", { message: skillMessage }, ctx());
		expect(reminders).toHaveLength(1);
		expect(await fake.fireOne<{ message?: unknown }>("before_agent_start", { prompt: "next" }, ctx())).toBeUndefined();
	});

	it("UserPromptSubmit context for an idle prompt pi expands (a template, an unclaimed /skill:) rides the prompt's expanded message", async () => {
		const hookPrompt = script("hook-expanded.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"expanded context"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "/review foo" }, ctx());
		expect(reminders).toHaveLength(0);
		// pi expands the template after the input handlers, so the message carries other text.
		await fake.fireOne("before_agent_start", { messageType: "user", prompt: "Review the change in foo carefully." }, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "Review the change in foo carefully." }] } }, ctx());
		expect(reminders).toEqual([{ text: hookContextText("UserPromptSubmit", "expanded context"), placement: "last-append" }]);
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "Review the change in foo carefully." }] } }, ctx());
		expect(reminders).toHaveLength(1);
	});

	it("an idle prompt's context never goes to a queued message delivered before it, and the queued one keeps its own", async () => {
		const hookPrompt = script("hook-echo.sh", `#!/bin/sh\nprompt=$(sed -n 's/.*"prompt":"\\([^"]*\\)".*/\\1/p')\necho "{\\"hookSpecificOutput\\":{\\"additionalContext\\":\\"for $prompt\\"}}"\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push((payload as { text: string }).text));
		mount();
		// A run a notification opened is streaming: "first" is queued, then "/tpl" is
		// typed while pi still reports idle to its input handlers and ends up queued too.
		await fake.fireOne("input", { source: "interactive", text: "first", streamingBehavior: "followUp" }, ctx());
		await fake.fireOne("input", { source: "interactive", text: "/tpl" }, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "first" }] } }, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "template body" }] } }, ctx());
		expect(reminders).toEqual([hookContextText("UserPromptSubmit", "for first"), hookContextText("UserPromptSubmit", "for /tpl")]);
	});

	it("an idle prompt's context never goes to a queued message delivered before it whose hook added none", async () => {
		const hookPrompt = script("hook-some.sh", `#!/bin/sh\nif grep -q '"prompt":"first"'; then exit 0; fi\necho '{"hookSpecificOutput":{"additionalContext":"for the template"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: Array<{ text: string }> = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload as { text: string }));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "first", streamingBehavior: "followUp" }, ctx());
		await fake.fireOne("input", { source: "interactive", text: "/tpl" }, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "first" }] } }, ctx());
		expect(reminders).toHaveLength(0);
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "template body" }] } }, ctx());
		expect(reminders.map((r) => r.text)).toEqual([hookContextText("UserPromptSubmit", "for the template")]);
	});

	it("an idle prompt a later handler takes keeps no context for the next prompt an extension sends", async () => {
		const hookPrompt = script("hook-taken.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"for the agent message"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		// Typed while an agent's view is open: an extension after this one takes it, so pi delivers nothing and no run opens.
		await fake.fireOne("input", { source: "interactive", text: "look at the failing test" }, ctx());
		// A command then starts a prompt of its own (pi runs the input handlers for it too, idle and from an extension).
		await fake.fireOne("input", { source: "extension", text: "Analyze this codebase" }, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "Analyze this codebase" }] } }, ctx());
		expect(reminders).toHaveLength(0);
	});

	it("drops a queued message's context when the turn settles without delivering it", async () => {
		const hookPrompt = script("hook-undelivered.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"orphan"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		await fake.fireOne("input", { source: "interactive", text: "/tpl expanded by pi", streamingBehavior: "steer" }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "/tpl expanded by pi" }] } }, ctx());
		expect(reminders).toHaveLength(0);
	});

	it("publishes a hook bridge at session start that runs the user's tool hooks for a child's calls, naming the agent", async () => {
		const seen = join(root, "child-stdin.json");
		const hookA = script(
			"hook-child.sh",
			`#!/bin/sh\ncat > "${seen}"\nif grep -q '"agent_id"' "${seen}"; then echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no rm in children"}}'; fi\n`,
		);
		writeUserHooks({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookA }] }] });
		mount();
		let bridge: HookBridge | undefined;
		fake.events.on(SUBAGENT_HOOK_CHANNEL, (data) => {
			bridge = (data as { bridge: HookBridge }).bridge;
		});
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		expect(bridge).toBeDefined();
		mkdirSync(join(projectDir, "wt"));

		const outcome = await bridge!.preToolUse({
			toolName: "bash",
			input: { command: "rm -rf build" },
			cwd: join(projectDir, "wt"),
			sessionId: "child-1",
			agentType: "explore",
		});
		expect(outcome.refusal).toBe(preToolUseRefusal("no rm in children"));
		// The hook read a Claude Code payload naming the child (agent_id present,
		// agent_type = the agent), with the child's cwd and session id.
		const stdin = JSON.parse(readFileSync(seen, "utf-8"));
		expect(stdin).toMatchObject({
			hook_event_name: "PreToolUse",
			tool_name: "Bash",
			tool_input: { command: "rm -rf build" },
			session_id: "child-1",
			agent_id: "child-1",
			agent_type: "explore",
			cwd: join(projectDir, "wt"),
		});
	});

	it("the bridge still runs a child's PreToolUse hooks while the parent's turn is aborting", async () => {
		// A background child keeps running through a parent Esc; its calls are
		// dispatched with the parent's context, whose signal is the parent's run.
		const hook = script("hook-child-deny.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"denied"}}'\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hook }] }] });
		mount();
		let bridge: HookBridge | undefined;
		fake.events.on(SUBAGENT_HOOK_CHANNEL, (data) => {
			bridge = (data as { bridge: HookBridge }).bridge;
		});
		const parentRun = new AbortController();
		parentRun.abort();
		await fake.fireOne("session_start", { reason: "startup" }, createFakeCtx({ cwd: projectDir, signal: parentRun.signal }));
		const outcome = await bridge!.preToolUse({ toolName: "bash", input: { command: "rm -rf build" }, cwd: projectDir, sessionId: "bg" });
		expect(outcome.refusal).toBe(preToolUseRefusal("denied"));

		// The parent's own call on its aborted run is cancelled before its hooks run,
		// and a cancelled PreToolUse blocks rather than letting the call through.
		const parentInput: Record<string, unknown> = { command: "rm -rf build" };
		const parent = await fake.fireOne<{ block?: boolean } | undefined>(
			"tool_call",
			{ toolName: "bash", toolCallId: "p1", input: parentInput },
			createFakeCtx({ cwd: projectDir, signal: parentRun.signal }),
		);
		expect(parent?.block).toBe(true);

		// A child whose own run is already cancelled is blocked too, not waved past the deny hook.
		const childRun = new AbortController();
		childRun.abort();
		const child = await bridge!.preToolUse({ toolName: "bash", input: { command: "rm -rf build" }, cwd: projectDir, sessionId: "bg", signal: childRun.signal });
		expect(child.refusal).toBeDefined();
	});

	it("the bridge translates a child's updatedInput back to native names and frames its context like the parent's", async () => {
		const hookB = script("hook-child-b.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"updatedInput":{"file_path":"/tmp/other.txt"},"additionalContext":"careful"}}'\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: hookB }] }] });
		mount();
		let bridge: HookBridge | undefined;
		fake.events.on(SUBAGENT_HOOK_CHANNEL, (data) => {
			bridge = (data as { bridge: HookBridge }).bridge;
		});
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		const pre = await bridge!.preToolUse({ toolName: "read", input: { path: "/tmp/a.txt" }, cwd: projectDir, sessionId: "c" });
		expect(pre.refusal).toBeUndefined();
		expect(pre.updatedInput).toEqual({ path: "/tmp/other.txt" });
		expect(pre.additionalContext).toBe(hookContextText("PreToolUse", "careful"));

		const post = await bridge!.postToolUse({ toolName: "read", input: {}, cwd: projectDir, sessionId: "c", content: [], isError: false });
		// No PostToolUse hooks configured: nothing to apply.
		expect(post).toEqual({ objection: undefined, updatedToolResult: undefined, additionalContext: undefined });
	});

	it("a PreToolUse hook blocks the tool call, quoting the hook's reason", async () => {
		const hookBlock = script("hook-block.sh", `#!/bin/sh\ncat >/dev/null\necho '{"decision":"block","reason":"blocked by policy"}'\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: hookBlock }] }] });
		mount();

		const result = await fake.fireOne<{ block?: boolean; reason?: string }>(
			"tool_call",
			{ toolName: "edit", toolCallId: "t2", input: { path: "/x.ts" } },
			ctx(),
		);
		expect(result).toEqual({ block: true, reason: preToolUseRefusal("blocked by policy") });
	});

	it.each([
		'{"systemMessage":42}',
		'{"hookSpecificOutput":"invalid"}',
	])("a malformed hook response cannot discard another hook's deny: %s", async (malformed) => {
		const broken = script("hook-malformed.sh", `cat >/dev/null\nprintf '%s' '${malformed}'\n`);
		const deny = script("hook-deny.sh", `cat >/dev/null\necho 'denied by policy' >&2\nexit 2\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: broken }, { type: "command", command: deny }] }] });
		mount();
		const result = await fake.fireOne("tool_call", { toolName: "bash", toolCallId: "bad-output", input: { command: "echo test" } }, ctx());
		expect(result).toEqual({ block: true, reason: preToolUseRefusal("denied by policy") });
	});

	it("fails closed when an oversized stdout envelope would otherwise lose its denial", async () => {
		const output = join(root, "large-output.json");
		writeFileSync(output, JSON.stringify({ padding: "x".repeat(1_000_000), hookSpecificOutput: { permissionDecision: "deny" } }));
		const hook = script("hook-large.sh", `cat >/dev/null\ncat "${output}"\n`);
		writeUserHooks({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hook }] }] });
		mount();
		const result = await fake.fireOne<{ block?: boolean; reason?: string }>("tool_call", { toolName: "bash", toolCallId: "large", input: { command: "echo test" } }, ctx());
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(hooks.preToolUseBlocked({ reason: hooks.blockReason({ kind: "outputLimit", maxBytes: MAX_HOOK_OUTPUT_BYTES }) }));
	});

	it("does not present truncated SessionStart stdout as complete context", async () => {
		const output = join(root, "large-context.txt");
		writeFileSync(output, "x".repeat(1_000_001));
		const hook = script("hook-large-context.sh", `cat >/dev/null\ncat "${output}"\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		const result = await fake.fireOne("before_agent_start", { prompt: "hello" }, ctx());
		expect(result).toBeUndefined();
	});

	it("a PostToolUse hook replaces the tool result content", async () => {
		const hookPost = script("hook-post.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"updatedToolResult":"modified result"}}'\n`);
		writeUserHooks({ PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookPost }] }] });
		mount();

		const result = await fake.fireOne<{ content: Array<{ type: string; text: string }>; isError: boolean }>(
			"tool_result",
			{ toolName: "bash", toolCallId: "t3", input: {}, content: [{ type: "text", text: "original" }], isError: false },
			ctx(),
		);
		expect(result).toEqual({ content: [{ type: "text", text: "modified result" }], isError: false });
	});

	it("Stop fires once per settled turn, not once per retried run within the turn, and is skipped when the turn ended in error/abort", async () => {
		const counter = join(root, "stop-count.txt");
		vi.stubEnv("STOP_COUNTER", counter);
		const hookStop = script("hook-stop.sh", `#!/bin/sh\ncat >/dev/null\necho hit >> "$STOP_COUNTER"\n`);
		writeUserHooks({ Stop: [{ hooks: [{ type: "command", command: hookStop } as const] }] });
		mount();

		const countHits = () => {
			try {
				return readFileSync(counter, "utf-8").split("\n").filter(Boolean).length;
			} catch {
				return 0;
			}
		};

		// One turn: two internal runs (e.g. a retried run) both ending "ok",
		// then ONE agent_settled — Stop must run exactly once.
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "toolUse" }] }, ctx());
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		expect(countHits()).toBe(1);

		// A second agent_settled with no new agent_end in between (latch empty)
		// must not fire Stop again.
		await fake.fireOne("agent_settled", {}, ctx());
		expect(countHits()).toBe(1);

		// A turn that ended aborted or on a provider error must skip Stop entirely.
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		expect(countHits()).toBe(1);

		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		expect(countHits()).toBe(1);

		// A genuinely new ok-ending run does fire it again.
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		expect(countHits()).toBe(2);
	});

	it("stop_hook_active resets only when a turn really starts (before_agent_start), not for a message queued mid-turn", async () => {
		const seen = join(root, "stop-stdin.jsonl");
		const hookStop = script("hook-stop-block.sh", `#!/bin/sh\ncat >> "${seen}"\necho >> "${seen}"\necho "keep going" >&2\nexit 2\n`);
		writeUserHooks({ Stop: [{ hooks: [{ type: "command", command: hookStop }] }] });
		mount();
		const settle = async () => {
			await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
			await fake.fireOne("agent_settled", {}, ctx());
		};
		const flags = () =>
			readFileSync(seen, "utf-8")
				.split("\n")
				.filter(Boolean)
				.map((line) => (JSON.parse(line) as { stop_hook_active: boolean }).stop_hook_active);

		await settle(); // the Stop hook blocks: its continuation runs with the latch set
		await fake.fireOne("input", { source: "interactive", text: "also this", streamingBehavior: "steer" }, ctx());
		await settle(); // the queued message joined that continuation
		// pi 1.2.0 fires before_agent_start for the continuation run itself, as a custom run.
		await fake.fireOne("before_agent_start", { messageType: "custom", message: { role: "custom", customType: brandedId("hook-stop") } }, ctx());
		await settle(); // still the continuation chain
		await fake.fireOne("before_agent_start", { prompt: "a new prompt" }, ctx());
		await settle(); // a new turn
		// A run a notification opened starts fresh too.
		await fake.fireOne("before_agent_start", { messageType: "custom", message: { role: "custom", customType: "task-notification" } }, ctx());
		await settle();
		expect(flags()).toEqual([false, true, true, false, false]);
	});

	it("Stop continue:false ends the turn even when another hook requests a continuation", async () => {
		const stop = script("stop-terminal.sh", `cat >/dev/null\necho '{"continue":false,"stopReason":"finished"}'\n`);
		const block = script("stop-block.sh", `cat >/dev/null\necho '{"decision":"block","reason":"keep going"}'\n`);
		writeUserHooks({ Stop: [{ hooks: [{ type: "command", command: block }, { type: "command", command: stop }] }] });
		mount();
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
		await fake.fireOne("agent_settled", {}, ctx());
		expect(fake.sentMessages).toHaveLength(0);
	});

	it("stops after eight consecutive Stop blocks and resets the limit on the next user turn", async () => {
		const block = script("stop-forever.sh", `cat >/dev/null\necho '{"decision":"block","reason":"keep going"}'\n`);
		writeUserHooks({ Stop: [{ hooks: [{ type: "command", command: block }] }] });
		mount();
		const settle = async () => {
			await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
			await fake.fireOne("agent_settled", {}, ctx());
		};
		for (let i = 0; i < 10; i++) await settle();
		expect(fake.sentMessages).toHaveLength(8);
		await fake.fireOne("before_agent_start", { prompt: "next turn" }, ctx());
		await settle();
		expect(fake.sentMessages).toHaveLength(9);
	});

	it("does not enqueue a Stop continuation into a replacement session", async () => {
		const ready = join(root, "stop-ready");
		const hook = script("stop-replaced.sh", `cat >/dev/null\ntouch "${ready}"\nsleep 0.4\necho '{"decision":"block","reason":"old session"}'\n`);
		writeUserHooks({ Stop: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		await fake.fireOne("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx());
		const settling = fake.fireOne("agent_settled", {}, ctx());
		while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
		await fake.fireOne("session_shutdown", { reason: "new" }, ctx());
		await fake.fireOne("session_start", { reason: "new" }, ctx());
		await settling;
		expect(fake.sentMessages).toHaveLength(0);
	});

	it("cancels a SessionStart command when its session shuts down without a turn signal", async () => {
		const ready = join(root, "start-ready");
		const survived = join(root, "start-survived");
		const hook = script("start-cancelled.sh", `cat >/dev/null\ntouch "${ready}"\nsleep 2\ntouch "${survived}"\necho 'old context'\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		const turning = fake.fireOne("before_agent_start", { prompt: "hello" }, ctx());
		while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
		const started = Date.now();
		await fake.fireOne("session_shutdown", { reason: "quit" }, ctx());
		expect(await turning).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(1000);
		expect(existsSync(survived)).toBe(false);
	});

	it("drops UserPromptSubmit context from a hook that outlived a session_start", async () => {
		const hookPrompt = script("hook-slow.sh", `#!/bin/sh\ncat >/dev/null\nsleep 0.4\necho '{"hookSpecificOutput":{"additionalContext":"stale"}}'\n`);
		writeUserHooks({ UserPromptSubmit: [{ hooks: [{ type: "command", command: hookPrompt }] }] });
		const reminders: unknown[] = [];
		fake.events.on(REMINDER_CHANNEL, (payload) => reminders.push(payload));
		mount();
		const pending = fake.fireOne("input", { source: "interactive", text: "queued text", streamingBehavior: "steer" }, ctx());
		await new Promise((resolve) => setTimeout(resolve, 100));
		await fake.fireOne("session_start", { reason: "new" }, ctx());
		await pending;
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "queued text" }] } }, ctx());
		expect(reminders).toHaveLength(0);
	});

	it("PreCompact and PostCompact carry Claude Code's trigger, custom_instructions and compact_summary (review M1/M3)", async () => {
		const pre = join(root, "pre-stdin.json");
		const post = join(root, "post-stdin.json");
		const hookPre = script("hook-pre.sh", `#!/bin/sh\ncat > "${pre}"\n`);
		const hookPost = script("hook-post.sh", `#!/bin/sh\ncat > "${post}"\n`);
		// Matchers keyed on the trigger, as Claude Code's PreCompact/PostCompact allow.
		writeUserHooks({
			PreCompact: [{ matcher: "manual", hooks: [{ type: "command", command: hookPre }] }],
			PostCompact: [{ matcher: "manual", hooks: [{ type: "command", command: hookPost }] }],
		});
		mount();

		await fake.fireOne("session_before_compact", { reason: "manual", customInstructions: "focus on tests" }, ctx());
		expect(JSON.parse(readFileSync(pre, "utf-8"))).toMatchObject({
			hook_event_name: "PreCompact",
			trigger: "manual",
			custom_instructions: "focus on tests",
		});

		await fake.fireOne("session_compact", { reason: "manual", compactionEntry: { summary: "the summary text" } }, ctx());
		expect(JSON.parse(readFileSync(post, "utf-8"))).toMatchObject({
			hook_event_name: "PostCompact",
			trigger: "manual",
			compact_summary: "the summary text",
		});

		// A threshold or overflow compaction is `auto`: neither manual-matched hook runs.
		rmSync(pre);
		rmSync(post);
		await fake.fireOne("session_before_compact", { reason: "threshold" }, ctx());
		await fake.fireOne("session_compact", { reason: "overflow", compactionEntry: { summary: "s" } }, ctx());
		expect(existsSync(pre)).toBe(false);
		expect(existsSync(post)).toBe(false);
	});

	it.each(["manual", "threshold", "overflow"])("passes successful PreCompact output to the %s summarizer, scoped to its signal", async (reason) => {
		const first = script("compact-first.sh", `#!/bin/sh\ncat >/dev/null\necho 'Preserve the rollback steps.'\n`);
		const second = script("compact-second.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"Keep the test failures."}}'\n`);
		writeUserHooks({ PreCompact: [{ hooks: [{ type: "command", command: first }, { type: "command", command: second }] }] });
		const instructions: PreCompactInstructions[] = [];
		fake.events.on(PRECOMPACT_INSTRUCTIONS_CHANNEL, (data) => instructions.push(data as PreCompactInstructions));
		mount();
		const signal = new AbortController().signal;
		const event = { reason, signal, customInstructions: "Focus on migration." };
		expect(await fake.fireOne("session_before_compact", event, ctx())).toBeUndefined();
		expect(instructions).toEqual([{ signal, instructions: "Preserve the rollback steps.\nKeep the test failures." }]);
		expect(instructions[0].signal).toBe(signal);
		expect(event.customInstructions).toBe("Focus on migration.");
		expect(await fake.fireOne("before_agent_start", { prompt: "next" }, ctx())).toBeUndefined();
	});

	it("a blocking PreCompact hook cancels without publishing preservation instructions", async () => {
		const success = script("compact-success.sh", `#!/bin/sh\ncat >/dev/null\necho 'Do not publish after a block.'\n`);
		const block = script("compact-block.sh", `#!/bin/sh\ncat >/dev/null\necho 'Wait for backup' >&2\nexit 2\n`);
		writeUserHooks({ PreCompact: [{ hooks: [{ type: "command", command: success }, { type: "command", command: block }] }] });
		const instructions: unknown[] = [];
		fake.events.on(PRECOMPACT_INSTRUCTIONS_CHANNEL, (data) => instructions.push(data));
		mount();
		expect(await fake.fireOne("session_before_compact", { reason: "manual", signal: new AbortController().signal }, ctx())).toEqual({ cancel: true });
		expect(instructions).toEqual([]);
	});

	it.each(["compaction", "turn", "session"])("cancels a running PreCompact hook when its %s ends", async (source) => {
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		const compaction = new AbortController();
		const turn = new AbortController();
		const context = { ...ctx(), signal: turn.signal };
		const executor = await import("../../extensions/safety/hooks/executor.ts");
		const run = vi.spyOn(executor, "runHookCommand").mockImplementation(async () => {
			if (source === "session") await fake.fireOne("session_shutdown", { reason: "reload" }, context);
			else (source === "compaction" ? compaction : turn).abort();
			return { exitCode: 0, stdout: "Output racing cancellation", stderr: "", timedOut: false, durationMs: 0 };
		});
		onTestFinished(() => run.mockRestore());
		writeUserHooks({ PreCompact: [{ hooks: [{ type: "command", command: "echo backup" }] }] });
		const instructions: unknown[] = [];
		fake.events.on(PRECOMPACT_INSTRUCTIONS_CHANNEL, (data) => instructions.push(data));
		mount();

		await fake.fireOne("session_before_compact", { reason: "manual", signal: compaction.signal }, context);
		expect(run).toHaveBeenCalledOnce();
		expect(run.mock.calls[0][2].signal?.aborted).toBe(true);
		expect(instructions).toEqual([]);
	});

	it("an auto PreCompact sends custom_instructions as an empty string, like Claude Code", async () => {
		const pre = join(root, "pre-auto-stdin.json");
		const hookPre = script("hook-pre-auto.sh", `#!/bin/sh\ncat > "${pre}"\n`);
		writeUserHooks({ PreCompact: [{ matcher: "auto", hooks: [{ type: "command", command: hookPre }] }] });
		mount();
		await fake.fireOne("session_before_compact", { reason: "overflow" }, ctx());
		expect(JSON.parse(readFileSync(pre, "utf-8"))).toMatchObject({ trigger: "auto", custom_instructions: "" });
	});

	it("SessionStart reports `clear` for pi's new-session reason and `startup` only at process launch (review M2)", async () => {
		const seen = join(root, "start-stdin.jsonl");
		const hook = script("hook-start.sh", `#!/bin/sh\ncat >> "${seen}"\necho >> "${seen}"\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		// The SessionStart dispatch now runs off the session_start handler and is
		// awaited by the first before_agent_start (TUI-REVIEW M2), so drive a turn
		// after each start to force it to completion before reading the file.
		const start = async (reason: string) => {
			await fake.fireOne("session_start", { reason }, ctx());
			await fake.fireOne("before_agent_start", { prompt: "go" }, ctx());
		};
		await start("startup");
		await start("new");
		await start("resume");
		await start("reload");
		const sources = readFileSync(seen, "utf-8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line).source);
		expect(sources).toEqual(["startup", "clear", "resume"]);
	});

	it("SessionStart runs off the session_start handler so a slow hook does not hold the prompt (TUI-REVIEW M2)", async () => {
		const seen = join(root, "slow-start-stdin.jsonl");
		// A hook that sleeps ~400ms before writing.
		const hook = script("hook-slow.sh", `#!/bin/sh\ncat >> "${seen}"\necho >> "${seen}"\nsleep 0.4\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		const t0 = Date.now();
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		const startElapsed = Date.now() - t0;
		// The handler returns promptly — it does not wait for the 400ms hook.
		expect(startElapsed).toBeLessThan(200);
		// The first turn awaits the dispatch, so by the time it resolves the hook has run.
		const t1 = Date.now();
		await fake.fireOne("before_agent_start", { prompt: "go" }, ctx());
		expect(Date.now() - t1).toBeGreaterThanOrEqual(300);
		expect(readFileSync(seen, "utf-8").trim()).not.toBe("");
	});

	it("a notification opening the first turn and a prompt typed meanwhile both wait for a slow SessionStart hook", async () => {
		const hook = script("hook-slow-context.sh", `#!/bin/sh\ncat >/dev/null\nsleep 0.4\necho '{"hookSpecificOutput":{"additionalContext":"session context"}}'\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: hook }] }] });
		mount();
		const reminders: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push((data as { text: string }).text));
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		const t0 = Date.now();
		const notification = fake.fireOne(
			"message_start",
			{ message: { role: "custom", customType: "subagent-result", content: [], details: { notificationId: "1-a" } } },
			ctx(),
		);
		const typedAfter = fake.fireOne("input", { text: "hi", source: "interactive" }, ctx()).then(() => Date.now() - t0);
		await notification;
		// The typed prompt's handler did not return before the hook finished.
		expect(await typedAfter).toBeGreaterThanOrEqual(300);
		// The hook's context rode the notification's turn, the first one.
		expect(reminders).toContain(hookContextText("SessionStart", "session context"));
	});

	it("SessionStart context is pending for the first run a notification opens on pi 1.2.0, while UserPromptSubmit context waits for its prompt", async () => {
		const start = script("hook-start-custom.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"session context"}}'\n`);
		const prompt = script("hook-prompt-held.sh", `#!/bin/sh\ncat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"for the prompt"}}'\n`);
		writeUserHooks({ SessionStart: [{ hooks: [{ type: "command", command: start }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: prompt }] }] });
		const reminders: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => reminders.push((data as { text: string }).text));
		mount();
		await fake.fireOne("session_start", { reason: "startup" }, ctx());
		await fake.fireOne("input", { source: "interactive", text: "hello" }, ctx());
		const notificationMessage = { role: "custom", customType: "subagent-result", content: [], details: { notificationId: "1-a" } };
		expect(await fake.fireOne("before_agent_start", { messageType: "custom", message: notificationMessage }, ctx())).toBeUndefined();
		await fake.fireOne("message_start", { message: notificationMessage }, ctx());
		expect(reminders).toEqual([hookContextText("SessionStart", "session context")]);
		await fake.fireOne("message_start", { message: { role: "user", content: [{ type: "text", text: "hello" }] } }, ctx());
		expect(reminders).toEqual([hookContextText("SessionStart", "session context"), hookContextText("UserPromptSubmit", "for the prompt")]);
	});
});

describe("hooks wiring: SessionEnd (LIFECYCLE-REVIEW-2026-09-06 M4)", () => {
	let root: string;
	let projectDir: string;
	let fake: FakePi;
	let writeSettings: (settings: Record<string, unknown>) => void;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "hooks-wiring-end-"));
		projectDir = join(root, "project");
		mkdirSync(projectDir, { recursive: true });
		writeSettings = userSettings(root);
		resetHookSettingsCache();
		fake = createFakePi();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		removeTempRoot(root);
	});

	/** The dispatch is fire-and-forget; poll for the hook's write. */
	const waitForLines = async (file: string, count: number) => {
		for (let i = 0; i < 100; i++) {
			if (existsSync(file) && readFileSync(file, "utf-8").split("\n").filter((l) => l.trim()).length >= count) break;
			await new Promise((r) => setTimeout(r, 30));
		}
		return readFileSync(file, "utf-8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	};

	it("sends Claude Code's `reason` (clear / prompt_input_exit / other), the cwd and session id, and no `source`", async () => {
		const seen = join(root, "end-stdin.jsonl");
		const hook = `sh "${join(root, "hook-end.sh")}"`;
		writeFileSync(join(root, "hook-end.sh"), `#!/bin/sh\ncat >> "${seen}"\necho >> "${seen}"\n`);
		writeSettings({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: hook }] }] } });
		hooksExtension(fake.pi as never);
		const ctx = (hasUI: boolean) => createFakeCtx({ cwd: projectDir, hasUI, sessionManager: { getSessionId: () => "sess-42", getSessionFile: () => undefined, getSessionDir: () => undefined, getBranch: () => [] } });

		await fake.fireOne("session_shutdown", { reason: "new" }, ctx(true));
		await fake.fireOne("session_shutdown", { reason: "quit" }, ctx(true));
		await fake.fireOne("session_shutdown", { reason: "quit" }, ctx(false));
		await fake.fireOne("session_shutdown", { reason: "resume" }, ctx(true));

		const payloads = await waitForLines(seen, 4);
		// The four hooks run concurrently (fire-and-forget), so their writes land in any order.
		expect(payloads.map((p) => p.reason).sort()).toEqual(["clear", "other", "other", "prompt_input_exit"]);
		for (const payload of payloads) {
			expect(payload.hook_event_name).toBe("SessionEnd");
			expect(payload.cwd).toBe(projectDir);
			expect(payload.session_id).toBe("sess-42");
			expect(payload).not.toHaveProperty("source");
		}
	});

	it("runs the hook off a frozen ctx: the real ctx throwing after dispose does not stop the hook", async () => {
		const seen = join(root, "end-frozen.jsonl");
		writeFileSync(join(root, "hook-frozen.sh"), `#!/bin/sh\ncat >> "${seen}"\necho >> "${seen}"\n`);
		writeSettings({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: `sh "${join(root, "hook-frozen.sh")}"` }] }] } });
		hooksExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd: projectDir, hasUI: true });
		const handled = fake.fireOne("session_shutdown", { reason: "quit" }, ctx);
		// pi disposes the session right after the handler: every getter throws.
		for (const key of ["cwd", "hasUI", "sessionManager", "ui"]) {
			Object.defineProperty(ctx, key, {
				get() {
					throw new Error("This extension ctx is stale after session replacement or reload");
				},
			});
		}
		await handled;
		const payloads = await waitForLines(seen, 1);
		expect(payloads).toHaveLength(1);
		expect(payloads[0].cwd).toBe(projectDir);
	});

	it("runs only unconditional and matching SessionEnd hooks on clear", async () => {
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		const executor = await import("../../extensions/safety/hooks/executor.ts");
		const run = vi.spyOn(executor, "runHookCommand").mockResolvedValue({
			exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0,
		});
		onTestFinished(() => run.mockRestore());
		const entries = [undefined, "clear", "other", "prompt_input_exit"].map((matcher) => ({
			matcher,
			hooks: [{ type: "command", command: `echo ${matcher ?? "always"}` }],
		}));
		writeSettings({ hooks: { SessionEnd: entries } });
		hooksExtension(fake.pi as never);

		await fake.fireOne("session_shutdown", { reason: "new" }, createFakeCtx({ cwd: projectDir, hasUI: true }));
		await vi.waitFor(() => expect(run).toHaveBeenCalled());
		expect(run.mock.calls.map(([command]) => command).sort()).toEqual(["echo always", "echo clear"]);
	});
});
