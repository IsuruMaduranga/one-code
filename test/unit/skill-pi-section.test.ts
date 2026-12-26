/**
 * One skills instruction per session: pi's own section is always stripped
 * from the prompt. With the skill tool, the listing is framed for that tool;
 * without it (a child agent limited to read and bash), for reading each
 * skill's file.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import skillExtension from "../../extensions/tools/skill/index.ts";
import { withoutPiSkillsBlock } from "../../extensions/tools/skill/listing.ts";
import { REMINDER_CHANNEL } from "../../extensions/lib/request/reminders.ts";
import { pluginRoot } from "../../extensions/lib/plugins/plugin-root.ts";
import { setSkillState } from "../../extensions/lib/plugins/skill-overrides.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { stubHome } from "./helpers/home.ts";
// pi's own renderer, by file: the strip must match what the installed pi produces.
import { buildSystemPrompt } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import { skillResultText } from "../../extensions/tools/skill/text.ts";

const PI_SECTION =
	"\n\nThe following skills provide specialized instructions for specific tasks.\nUse the read tool to load a skill's file when the task matches its description.\n\n<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>";

describe("withoutPiSkillsBlock", () => {
	it("removes pi's section and leaves the rest of the prompt", () => {
		expect(withoutPiSkillsBlock(`You are an agent.${PI_SECTION}\nCurrent date: today`)).toBe("You are an agent.\nCurrent date: today");
	});

	it("removes the section the installed pi renders into an agent's own prompt", () => {
		const rendered: string = buildSystemPrompt({
			customPrompt: "You are a reviewing agent.",
			selectedTools: ["read", "bash"],
			cwd: "/p",
			skills: [{ name: "demo", description: "A demo skill", filePath: "/p/.claude/skills/demo/SKILL.md", baseDir: "/p/.claude/skills/demo", source: "project", disableModelInvocation: false }],
		} as never);
		expect(rendered).toContain("Use the read tool to load a skill's file");
		const stripped = withoutPiSkillsBlock(rendered);
		expect(stripped).not.toContain("The following skills provide specialized instructions");
		expect(stripped).not.toContain("<available_skills>");
		expect(stripped).toContain("You are a reviewing agent.");
	});

	it("returns a prompt without the section unchanged", () => {
		expect(withoutPiSkillsBlock("You are an agent.")).toBe("You are an agent.");
	});
});

describe("skill extension: one skills instruction per session", () => {
	// A fresh home and agent dir, so no skill or plugin installed on this machine joins the listing.
	beforeEach(() => {
		stubHome(mkdtempSync(join(tmpdir(), "skill-pi-section-home-")));
		vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(tmpdir(), "skill-pi-section-agent-")));
	});
	afterEach(() => vi.unstubAllEnvs());

	const turn = async (active: string[], extra: Array<{ name: string; description: string }> = [], tail = "") => {
		const fake = createFakePi();
		skillExtension(fake.pi as never);
		fake.setActiveTools(active);
		const listings: string[] = [];
		fake.events.on(REMINDER_CHANNEL, (data) => {
			const payload = data as { key?: string; text?: string };
			if (payload.key === "skills" && payload.text) listings.push(payload.text);
		});
		const cwd = mkdtempSync(join(tmpdir(), "skill-pi-section-"));
		const ctx = createFakeCtx({ cwd, mode: "tui", hasUI: true });
		await fake.fire("session_start", { reason: "startup" }, ctx);
		const skills = [{ name: "demo", description: "A demo skill" }, ...extra].map((skill) => ({ ...skill, filePath: join(cwd, skill.name, "SKILL.md") }));
		const result = await fake.fireOne<{ systemPrompt?: string }>(
			"before_agent_start",
			{ prompt: "hi", systemPrompt: `You are an agent.${PI_SECTION}${tail}`, systemPromptOptions: { skills } },
			ctx,
		);
		return { listings, result, cwd };
	};

	it("with the skill tool: lists skills for it and strips pi's section", async () => {
		const { listings, result } = await turn(["read", "skill"]);
		expect(listings).toEqual([`${skillResultText.listingHeader}\n\n- demo: A demo skill`]);
		expect(result?.systemPrompt).toBe("You are an agent.");
	});

	it("the prompt it forces carries no model section: the request-time strip passes a forced text by", async () => {
		const sections = "\n\n<model>\nYou are powered by the model Sonnet (id: sonnet, provider: anthropic).\n</model>\n\n<cwd>\n/p\n</cwd>";
		const { result } = await turn(["read", "skill"], [], sections);
		expect(result?.systemPrompt).toBe("You are an agent.\n\n<cwd>\n/p\n</cwd>");
	});

	it("without the skill tool: strips pi's section and lists each skill's file to read", async () => {
		const { listings, result, cwd } = await turn(["read", "bash"]);
		expect(result?.systemPrompt).toBe("You are an agent.");
		expect(listings).toEqual([skillResultText.readableListing({ lines: [`- demo: A demo skill (${join(cwd, "demo", "SKILL.md")})`], reader: "read" })]);
	});

	it("without the skill tool: hides user-only and off skills, and a name-only skill's description", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "skill-pi-section-agent-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		setSkillState(pluginRoot(agentDir), "project:hidden", "user-only");
		setSkillState(pluginRoot(agentDir), "project:gone", "off");
		setSkillState(pluginRoot(agentDir), "project:terse", "name-only");
		const { listings } = await turn(["read", "bash"], [
			{ name: "hidden", description: "Secret steps" },
			{ name: "gone", description: "Disabled steps" },
			{ name: "terse", description: "Long description" },
		]);
		expect(listings[0]).toContain("- demo: A demo skill");
		expect(listings[0]).toMatch(/- terse \(.*terse[\\/]SKILL\.md\)/);
		expect(listings[0]).not.toContain("Long description");
		expect(listings[0]).not.toContain("hidden");
		expect(listings[0]).not.toContain("gone");
	});
});
