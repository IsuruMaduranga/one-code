/**
 * tools/skill/index.ts wiring for scheduled work: a session's first skill turn goes
 * out as a user message (so pi's prompt preamble runs), a generated body
 * replaces the file's (lib/plugins/skill-body.ts, `/loop`), and a fired slash command
 * expands to the skill it names. Every path delivers Claude Code's typed-skill
 * message: the command breadcrumb, then the skill's text.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import skillExtension from "../../extensions/tools/skill/index.ts";
import { SKILL_BODY_CHANNEL, type SkillBodyQuery, SLASH_EXPAND_CHANNEL, type SlashExpandQuery } from "../../extensions/lib/plugins/skill-body.ts";
import { invalidatePluginsCache, pathInText } from "../../extensions/lib/plugins/plugins.ts";
import { REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { skillResultText } from "../../extensions/tools/skill/text.ts";
import { SKILL_INVOCATION_TYPE, typedSkillContent, withBaseDir } from "../../extensions/lib/plugins/skill-invoke.ts";
import { USER_MARKDOWN_CHANNEL, type UserMarkdownQuery, userRowTransform } from "../../extensions/lib/ui/user-message.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";

/** A skill's text with its folder named first, in the profile's words. */
const withDir = (dir: string, text: string) => withBaseDir({ dir, text });

const root = mkdtempSync(join(tmpdir(), "skill-wiring-"));
// Project skills sit in the base's own folder, `.agents/skills`, which every profile reads.
const cwd = join(root, "project");
const agentDir = join(root, "agent");
const skillDir = join(cwd, ".agents", "skills", "demo");
const argsSkillDir = join(cwd, ".agents", "skills", "every");

beforeAll(() => {
	mkdirSync(skillDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: A demo skill\n---\nDo the demo.\n");
	mkdirSync(argsSkillDir, { recursive: true });
	writeFileSync(join(argsSkillDir, "SKILL.md"), '---\nname: every\ndescription: Repeat a prompt\nargument-hint: "[interval] [prompt]"\n---\nRepeat it.\n');
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("HOME", root);
});
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function mount() {
	const fake = createFakePi();
	skillExtension(fake.pi as never);
	fake.setActiveTools(["skill"]);
	const ctx = createFakeCtx({ cwd, mode: "tui", hasUI: true });
	await fake.fire("session_start", { reason: "startup" }, ctx);
	return { fake, ctx };
}

it("shows the settings path and keeps the selected skill usable after a failed toggle", async () => {
	const dir = join(agentDir, "plugins");
	const path = join(dir, "skill-overrides.json");
	mkdirSync(dir, { recursive: true });
	writeFileSync(path, '{"project:other":"off",}');
	const { fake } = await mount();
	type Panel = { handleInput(key: string): void; render(width: number): string[] };
	try {
		const ctx = createFakeCtx({ cwd, mode: "tui", hasUI: true, ui: {
			custom: async (make: (...args: unknown[]) => Panel) => {
				const panel = make({ requestRender() {}, terminal: { rows: 30 } }, {}, {}, () => {});
				for (const key of ["/", "demo", "\r"]) panel.handleInput(key);
				expect(panel.render(240).join("\n")).toContain(path);
				expect(readFileSync(path, "utf8")).toBe('{"project:other":"off",}');
				writeFileSync(path, '{"project:other":"off"}');
				panel.handleInput("\r");
				expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "project:other": "off", "project:demo": "name-only" });
			},
		} });
		await fake.commands.get("skills")!.handler("", ctx);
	} finally {
		rmSync(path, { force: true });
	}
});

/** A rendered row as the terminal shows it: no OSC or SGR sequences, no trailing padding. */
const visibleText = (row: string): string => row.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
type RowRenderer = (message: unknown, options: { expanded: boolean; outputPad: number }, theme: unknown) => { render(width: number): string[] } | undefined;

describe("skill wiring: the row of a skill typed after the first turn", () => {
	const [breadcrumb, text] = typedSkillContent("greet", "Alice", "Reply with exactly one line: hello Alice");
	const message = { role: "custom", customType: SKILL_INVOCATION_TYPE, content: [{ type: "text", text: breadcrumb }, { type: "text", text }], display: true };
	const rows = (fake: ReturnType<typeof createFakePi>) => {
		const render = fake.messageRenderers.get(SKILL_INVOCATION_TYPE) as RowRenderer | undefined;
		expect(render).toBeDefined();
		return render!(message, { expanded: false, outputPad: 1 }, undefined)!.render(80).map(visibleText).filter(Boolean);
	};
	beforeAll(() => initTheme("dark"));

	it("goes through the user-message rewrite its owner answers with, never showing the skill's text", async () => {
		const { fake } = await mount();
		fake.events.on(USER_MARKDOWN_CHANNEL, (data) => {
			(data as UserMarkdownQuery).transform = (markdown) => `» ${userRowTransform({})(markdown)}`;
		});
		expect(rows(fake)).toEqual([" » /greet Alice"]);
	});

	it("shows the command line alone when the user-message extension is not loaded", async () => {
		const { fake } = await mount();
		expect(rows(fake)).toEqual([" /greet Alice"]);
	});
});

describe("skill wiring: scheduled work", () => {
	it("sends a session's first skill turn as a user message, later ones as a displayed custom message", async () => {
		const { fake, ctx } = await mount();
		await fake.commands.get("demo")!.handler("now", ctx);
		expect(fake.sentUserMessages).toHaveLength(1);
		expect(fake.sentUserMessages[0].content).toEqual([
			{ type: "text", text: "<command-message>demo</command-message>\n<command-name>/demo</command-name>\n<command-args>now</command-args>\n" },
			{ type: "text", text: `${withDir(skillDir, "Do the demo.\n\nARGUMENTS: now")}\n` },
		]);
		expect(fake.sentMessages).toHaveLength(0);

		await fake.fire("before_agent_start", { systemPromptOptions: { skills: [] } }, ctx);
		await fake.commands.get("demo")!.handler("again", ctx);
		expect(fake.sentUserMessages).toHaveLength(1);
		expect(fake.sentMessages).toHaveLength(1);
		// Same bytes for the model; displayed, so its renderer draws the `❯ /demo again` row.
		expect(fake.sentMessages[0].message).toMatchObject({
			display: true,
			content: [
				{ type: "text", text: "<command-message>demo</command-message>\n<command-name>/demo</command-name>\n<command-args>again</command-args>\n" },
				{ type: "text", text: `${withDir(skillDir, "Do the demo.\n\nARGUMENTS: again")}\n` },
			],
			details: { skill: "demo", args: "again" },
		});
	});

	it("uses a generated body, which carries its own arguments", async () => {
		const { fake, ctx } = await mount();
		fake.events.on(SKILL_BODY_CHANNEL, (data) => {
			const query = data as SkillBodyQuery;
			if (query.skill === "demo") query.body = `generated for ${query.args}`;
		});
		await fake.commands.get("demo")!.handler("5m x", ctx);
		const [breadcrumb, text] = fake.sentUserMessages[0].content as Array<{ text: string }>;
		expect(breadcrumb.text).toContain("<command-args>5m x</command-args>");
		expect(text.text).toBe(`${withDir(skillDir, "generated for 5m x")}\n`);
	});

	it("fills in the folders a skill's text names, and a plugin's own only in that plugin's skills", async () => {
		const plugin = join(root, "kit");
		const pluginSkill = join(plugin, "skills", "probe");
		mkdirSync(pluginSkill, { recursive: true });
		writeFileSync(join(pluginSkill, "SKILL.md"), "---\nname: probe\ndescription: d\n---\nRun ${CLAUDE_PLUGIN_ROOT}/a.sh and ${CLAUDE_SKILL_DIR}/b.sh.\n");
		mkdirSync(join(agentDir, "plugins"), { recursive: true });
		const registry = join(agentDir, "plugins", "installed_plugins.json");
		writeFileSync(registry, JSON.stringify({ plugins: { "kit@local": [{ installPath: plugin, enabled: true }], "a-outer@local": [{ installPath: root, enabled: true }] } })); // a-outer's folder holds kit's
		const own = join(cwd, ".agents", "skills", "own");
		mkdirSync(own, { recursive: true });
		writeFileSync(join(own, "SKILL.md"), "---\nname: own\ndescription: d\n---\nRun ${CLAUDE_SKILL_DIR}/c.sh, not ${CLAUDE_PLUGIN_ROOT}.\n");
		invalidatePluginsCache();
		onTestFinished(() => {
			rmSync(registry);
			rmSync(own, { recursive: true });
			invalidatePluginsCache();
		});
		const { fake, ctx } = await mount();
		const loaded = (await fake.tools.get("skill")!.execute("c", { skill: "kit:probe" }, undefined, undefined, ctx)) as { content: Array<{ text: string }> };
		expect(loaded.content.at(-1)?.text).toBe(withDir(pluginSkill, `Run ${pathInText(plugin)}/a.sh and ${pathInText(pluginSkill)}/b.sh.`));
		const fired: SlashExpandQuery = { text: "/own", cwd };
		fake.events.emit(SLASH_EXPAND_CHANNEL, fired);
		expect(fired.expanded).toContain(withDir(own, `Run ${pathInText(own)}/c.sh, not \${CLAUDE_PLUGIN_ROOT}.`));
	});

	it("expands a fired slash command naming a skill, bare or /skill:, and leaves anything else", async () => {
		const { fake } = await mount();
		const bare: SlashExpandQuery = { text: "/demo go", cwd };
		fake.events.emit(SLASH_EXPAND_CHANNEL, bare);
		expect(bare.expanded).toBe(
			`<command-message>demo</command-message>\n<command-name>/demo</command-name>\n<command-args>go</command-args>\n${withDir(skillDir, "Do the demo.\n\nARGUMENTS: go")}\n`,
		);
		const prefixed: SlashExpandQuery = { text: "/skill:demo", cwd };
		fake.events.emit(SLASH_EXPAND_CHANNEL, prefixed);
		expect(prefixed.expanded).toBe(`<command-message>demo</command-message>\n<command-name>/demo</command-name>\n${withDir(skillDir, "Do the demo.")}\n`);
		const unknown: SlashExpandQuery = { text: "/nope", cwd };
		fake.events.emit(SLASH_EXPAND_CHANNEL, unknown);
		expect(unknown.expanded).toBeUndefined();
	});
});

describe("skill wiring: a typed skill as the session's first prompt", () => {
	const demoMessage =
		`<command-message>demo</command-message>\n<command-name>/demo</command-name>\n<command-args>now</command-args>\n\n` +
		`${withDir(skillDir, "Do the demo.\n\nARGUMENTS: now")}\n`;

	async function mountIn(mode: "json" | "print" | "tui") {
		const fake = createFakePi();
		skillExtension(fake.pi as never);
		const ctx = createFakeCtx({ cwd, mode, hasUI: mode === "tui" });
		await fake.fire("session_start", { reason: "startup" }, ctx);
		return { fake, ctx };
	}
	const input = (fake: ReturnType<typeof createFakePi>, ctx: unknown, text: string) =>
		fake.fireOne<{ action: string; text?: string }>("input", { text, source: "interactive" }, ctx);

	// A one-shot run ends when its prompt returns; a second prompt started from
	// the hook was still in its preflight then, so the skill never ran.
	it.each(["json", "print"] as const)("%s: /skill:<name> becomes the prompt's own text, with no second prompt", async (mode) => {
		const { fake, ctx } = await mountIn(mode);
		expect(await input(fake, ctx, "/skill:demo now")).toEqual({ action: "transform", text: demoMessage, images: undefined });
		expect(fake.sentUserMessages).toHaveLength(0);
		expect(fake.sentMessages).toHaveLength(0);
	});

	it.each(["json", "print"] as const)("%s: bare /<name> is no command, and the input hook transforms it", async (mode) => {
		const { fake, ctx } = await mountIn(mode);
		expect(fake.commands.has("demo")).toBe(false);
		expect(await input(fake, ctx, "/demo now")).toEqual({ action: "transform", text: demoMessage, images: undefined });
		expect(fake.sentUserMessages).toHaveLength(0);
	});

	it("one-shot: a later skill rides the hidden custom message, and other text is left alone", async () => {
		const { fake, ctx } = await mountIn("json");
		await fake.fire("before_agent_start", { systemPromptOptions: { skills: [] } }, ctx);
		expect(await input(fake, ctx, "/demo again")).toEqual({ action: "handled" });
		expect(fake.sentMessages).toHaveLength(1);
		expect(await input(fake, ctx, "/nope now")).toEqual({ action: "continue" });
		expect(await input(fake, ctx, "demo now")).toEqual({ action: "continue" });
	});

	it("tui: bare /<name> stays a command, and a typed /skill:<name> is transformed the same way", async () => {
		const { fake, ctx } = await mountIn("tui");
		expect(fake.commands.has("demo")).toBe(true);
		expect(await input(fake, ctx, "/demo now")).toEqual({ action: "continue" });
		expect(await input(fake, ctx, "/skill:demo now")).toEqual({ action: "transform", text: demoMessage, images: undefined });
		expect(fake.sentUserMessages).toHaveLength(0);
	});
});

describe("skill tool: a skill that takes arguments, called without any", () => {
	async function call(params: { skill: string; args?: string }): Promise<string> {
		const { fake, ctx } = await mount();
		// The tool reads the skills pi resolved for the turn.
		const skills = ["demo", "every"].map((name) => ({ name, filePath: join(cwd, ".agents", "skills", name, "SKILL.md") }));
		await fake.fire("before_agent_start", { systemPromptOptions: { skills } }, ctx);
		const result = (await fake.tools.get("skill")!.execute("t1", params, undefined, undefined, ctx)) as { content: { text: string }[] };
		expect(result.content[0].text).toBe(skillResultText.launching(params.skill));
		return result.content[1].text;
	}

	it("opens the result with a note naming the arguments", async () => {
		const note = skillResultText.missingArguments("[interval] [prompt]");
		expect(await call({ skill: "every" })).toBe(`${note.before}\n\n${withDir(argsSkillDir, "Repeat it.")}\n\n${note.after}`);
	});

	it("adds no note when arguments are passed or the skill declares none", async () => {
		expect(await call({ skill: "every", args: "5m ping" })).toBe(withDir(argsSkillDir, "Repeat it.\n\nARGUMENTS: 5m ping"));
		const note = skillResultText.missingArguments("[interval] [prompt]");
		expect(await call({ skill: "every", args: "  " })).toBe(`${note.before}\n\n${withDir(argsSkillDir, "Repeat it.")}\n\n${note.after}`);
		expect(await call({ skill: "demo" })).toBe(withDir(skillDir, "Do the demo."));
	});
});

describe("skill tool: disable-model-invocation", () => {
	const deployDir = join(cwd, ".agents", "skills", "deploy");
	const quotedDir = join(cwd, ".agents", "skills", "release");
	beforeAll(() => {
		mkdirSync(deployDir, { recursive: true });
		writeFileSync(join(deployDir, "SKILL.md"), "---\nname: deploy\ndescription: Ship to production\ndisable-model-invocation: true\n---\nDeploy it.\n");
		mkdirSync(quotedDir, { recursive: true });
		writeFileSync(join(quotedDir, "SKILL.md"), '---\nname: release\ndescription: Cut a release\ndisable-model-invocation: "true"\n---\nRelease it.\n');
	});

	async function turn() {
		const { fake, ctx } = await mount();
		const listings: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const reminder = data as { key?: string; text: string };
			if (reminder.key === "skills") listings.push(reminder.text);
		});
		const skills = [
			{ name: "demo", filePath: join(skillDir, "SKILL.md") },
			// pi reads a YAML `true` into the flag; the quoted form arrives unset.
			{ name: "deploy", filePath: join(deployDir, "SKILL.md"), disableModelInvocation: true },
			{ name: "release", filePath: join(quotedDir, "SKILL.md") },
		];
		await fake.fire("before_agent_start", { systemPromptOptions: { skills } }, ctx);
		const call = async (params: Record<string, unknown>) =>
			(await fake.tools.get("skill")!.execute("t1", params, undefined, undefined, ctx)) as { content: { text: string }[]; isError?: boolean };
		return { fake, ctx, listing: listings.at(-1) ?? "", call };
	}

	it("leaves the skill out of the model's listing, yaml or quoted flag", async () => {
		const { listing, call } = await turn();
		expect(listing).toContain("- demo");
		expect(listing).not.toContain("deploy");
		expect(listing).not.toContain("release");
		expect((await call({ list: true })).content[0].text).not.toMatch(/deploy|release/);
	});

	it("refuses the skill in the tool with the profile's message", async () => {
		const { call } = await turn();
		for (const name of ["deploy", "release", "/deploy"]) {
			const result = await call({ skill: name });
			expect(result.isError, name).toBe(true);
			expect(result.content[0].text).toBe(skillResultText.manualOnly(name.replace(/^\//, "")));
			expect(result.content[0].text).not.toContain("Deploy it.");
		}
	});

	it("refuses a skill from the turn after its flag was added", async () => {
		const lateDir = join(cwd, ".agents", "skills", "late");
		mkdirSync(lateDir, { recursive: true });
		const file = join(lateDir, "SKILL.md");
		writeFileSync(file, "---\nname: late\ndescription: Added later\n---\nLate body.\n");
		const { fake, ctx } = await mount();
		await fake.fire("before_agent_start", { systemPromptOptions: { skills: [{ name: "late", filePath: file }] } }, ctx);
		const call = async () =>
			(await fake.tools.get("skill")!.execute("t1", { skill: "late" }, undefined, undefined, ctx)) as { content: { text: string }[]; isError?: boolean };
		expect((await call()).isError).toBeFalsy();
		writeFileSync(file, '---\nname: late\ndescription: Added later\ndisable-model-invocation: "true"\n---\nLate body.\n');
		const later = new Date(Date.now() + 5_000);
		utimesSync(file, later, later);
		// The next turn re-reads the flag (the old cache kept the first read for the session).
		await fake.fire("before_agent_start", { systemPromptOptions: { skills: [{ name: "late", filePath: file }] } }, ctx);
		expect((await call()).content[0].text).toBe(skillResultText.manualOnly("late"));
	});

	it("still runs when the user types the command", async () => {
		const { fake, ctx } = await turn();
		await fake.commands.get("deploy")!.handler("", ctx);
		expect(JSON.stringify([...fake.sentUserMessages, ...fake.sentMessages])).toContain("Deploy it.");
	});
});
