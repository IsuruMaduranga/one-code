/**
 * The profile in force (lib/profile/profile.ts), the feature() wrapper's view of pi
 * (lib/profile/feature.ts), and the permission gate's use of the tool switches.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sourceFiles } from "./helpers/import-graph.ts";
import { tempHome } from "./helpers/temp-home.ts";
import { childExtensionPaths } from "../../extensions/lib/agents/child-extensions.ts";
import { feature, profiledPi } from "../../extensions/lib/profile/feature.ts";
import { activeProfile, resolveProfile, setActiveProfileForTest, TEXT_GROUP_READERS } from "../../extensions/lib/profile/profile.ts";
import { BUNDLED_SKILL_TOOLS, FEATURE_CORE_TOOLS, isFeatureId, TOOL_FEATURES, TOOL_NEEDS } from "../../extensions/lib/profile/features.ts";
import type { Profile } from "../../extensions/lib/profile/profile-contract.ts";
import { profile as shippedProfile } from "./helpers/default-profile.ts";
import { discoverPlugins, invalidatePluginsCache } from "../../extensions/lib/plugins/plugins.ts";
import { autoMemoryEnabled, resetAutoMemoryForTest } from "../../extensions/lib/context/auto-memory.ts";
import { DEFER_CHANNEL } from "../../extensions/lib/request/deferred.ts";
import { watchMcpTools } from "../../extensions/lib/plugins/mcp-share.ts";
import { scanSkills } from "../../extensions/lib/plugins/skill-scan.ts";
import { decide, parseRules } from "../../extensions/lib/rules/matcher.ts";
import { ALLOWLIST_ESSENTIALS, agentToolOptions } from "../../extensions/lib/agents/agent-catalog.ts";
import { PINNED_TOOLS } from "../../extensions/lib/profile/profile.ts";
import { WITHHOLD_CHANNEL } from "../../extensions/lib/request/deferred.ts";
import toolSearchExtension from "../../extensions/request/tool-search/index.ts";
import { createFakePi } from "./helpers/fake-pi.ts";
import { makeToolSearchFakePi } from "./helpers/tool-search-fake-pi.ts";
import { envName } from "../../extensions/lib/profile/brand.mjs";

const empty: Profile = { features: {}, tools: {}, childExtensions: [], text: shippedProfile.text };
const use = (profile: Partial<Profile>, env: NodeJS.ProcessEnv = {}) =>
	setActiveProfileForTest(resolveProfile({ ...empty, ...profile }, env, "/profile"));

afterEach(() => setActiveProfileForTest(undefined));

const endsWith = (paths: string[], entry: string) => paths.some((p) => p.replaceAll("\\", "/").endsWith(entry));
const tool = (name: string) => ({ name, label: name, description: name, parameters: {}, execute: async () => ({ content: [], details: {} }) });

describe("a profile's source provider", () => {
	const exportError = 'export a named "sources" object with an open({ home }) method';
	const viewError = "sources.open({ home }) must return a source view object synchronously";
	it.each([
		["export const sources = { open: () => ({ name: 'Fixture source' }) };", "Fixture source", ""],
		["export const sources = { open: () => ({}) };", "undefined", ""],
		["export default { open: () => ({ name: 'Fixture source' }) };", "", exportError],
		["export const sources = {};", "", exportError],
		["export const sources = { async open() { return { name: 'Fixture source' }; } };", "", viewError],
		["export const sources = { open: () => undefined };", "", viewError],
	])("opens a source view or names the invalid part of the provider (%s)", (source, name, error) => {
		const { cwd } = tempHome("profile-sources-");
		const path = join(cwd, "provider.mjs");
		writeFileSync(path, source);
		const profileModule = new URL("../../extensions/lib/profile/profile.ts", import.meta.url).href;
		const sourcesModule = new URL("../../extensions/lib/profile/sources.ts", import.meta.url).href;
		const script = `
			import { setActiveProfileForTest } from ${JSON.stringify(profileModule)};
			import { openSources } from ${JSON.stringify(sourcesModule)};
			setActiveProfileForTest({ sourcesModule: process.argv[1] });
			console.log(openSources(process.cwd()).name);
		`;
		const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, path], { cwd, encoding: "utf8" });
		expect(run.status, run.stderr).toBe(error ? 1 : 0);
		if (error) {
			expect(run.stderr).toContain(path);
			expect(run.stderr).toContain(error);
		} else expect(run.stdout.trim()).toBe(name);
	});
});

describe("resolveProfile", () => {
	it("ONECODE_TOOLS_OFF only turns tools off", () => {
		const resolved = resolveProfile({ ...empty, tools: { web_fetch: { deferred: false } } }, { [envName("TOOLS_OFF")]: "web_fetch, notebook_edit" }, "/p");
		expect(resolved.tools.get("web_fetch")).toEqual({ deferred: false, enabled: false });
		expect(resolved.tools.get("notebook_edit")).toEqual({ enabled: false });
	});

	it("pins every tool a child cannot work without", () => {
		for (const name of ALLOWLIST_ESSENTIALS) expect(PINNED_TOOLS.has(name), name).toBe(true);
		expect(() => resolveProfile({ ...empty, tools: { SubagentHandback: { enabled: false } } }, {}, "/p")).toThrow(/"SubagentHandback" cannot be turned off/);
		expect(() => resolveProfile(empty, { [envName("TOOLS_OFF")]: "structured_output" }, "/p")).toThrow(/"structured_output" cannot be turned off/);
	});

	it("lets only a profile, never the environment, turn off a guard feature", () => {
		expect(resolveProfile({ ...empty, features: { hooks: false } }, {}, "/p").features.has("hooks")).toBe(false);
		expect(() => resolveProfile(empty, { [envName("FEATURES_OFF")]: "hooks" }, "/p")).toThrow(/cannot turn off "hooks": it guards tool calls/);
		expect(() => resolveProfile(empty, { [envName("FEATURES_OFF")]: "file-tracker" }, "/p")).toThrow(/cannot turn off "file-tracker"/);
		// Turning plugins off drops the hooks installed plugins bring.
		expect(() => resolveProfile(empty, { [envName("FEATURES_OFF")]: "plugins" }, "/p")).toThrow(/cannot turn off "plugins"/);
	});

	it("checks the thinking level a profile declares per model tier", () => {
		expect(resolveProfile({ ...empty, defaultThinkingLevels: { cheap: "low", frontier: "max" } }, {}, "/p").defaultThinkingLevels).toEqual({ cheap: "low", frontier: "max" });
		expect(resolveProfile(empty, {}, "/p").defaultThinkingLevels).toEqual({});
		const bad = { cheapest: "low", tiny: "lowest", workhorse: 3 } as unknown as Profile["defaultThinkingLevels"];
		expect(() => resolveProfile({ ...empty, defaultThinkingLevels: bad }, {}, "/p")).toThrow(
			'Invalid profile: defaultThinkingLevels names "cheapest", which is not a model tier (frontier, workhorse, cheap, tiny); defaultThinkingLevels.tiny is "lowest", which is not a thinking level (off, minimal, low, medium, high, xhigh, max); defaultThinkingLevels.workhorse is 3, which is not a thinking level (off, minimal, low, medium, high, xhigh, max).',
		);
		// The effort feature applies them: off in the profile, the levels would never take effect.
		expect(() => resolveProfile({ ...empty, features: { effort: false }, defaultThinkingLevels: { cheap: "low" } }, {}, "/p")).toThrow(/declares defaultThinkingLevels but turns off "effort", the feature that applies them/);
		expect(resolveProfile({ ...empty, features: { effort: false } }, {}, "/p").features.has("effort")).toBe(false);
		// The environment's off-switch only stops them from applying.
		expect(resolveProfile({ ...empty, defaultThinkingLevels: { cheap: "low" } }, { [envName("FEATURES_OFF")]: "effort" }, "/p").features.has("effort")).toBe(false);
	});

	it("takes pi's built-in bash out of the session when the bash feature is off", () => {
		for (const resolved of [resolveProfile({ ...empty, features: { bash: false } }, {}, "/p"), resolveProfile(empty, { [envName("FEATURES_OFF")]: "bash" }, "/p")]) {
			expect(resolved.disabledTools.has("bash")).toBe(true);
			expect(resolved.live.has("bash")).toBe(false);
		}
		// A feature whose tool pi does not ship needs no entry: its factory never registers the tool.
		expect([...resolveProfile({ ...empty, features: { powershell: false, mcp: false } }, {}, "/p").disabledTools]).toEqual([]);
		expect(resolveProfile(empty, {}, "/p").disabledTools.has("bash")).toBe(false);
	});

	it("refuses a switch that misses a base tool by spelling, and passes a product's own tool", () => {
		expect(() => resolveProfile(empty, { [envName("TOOLS_OFF")]: "Bash,WebFetch" }, "/p")).toThrow(/_TOOLS_OFF: no tool is named "Bash": the switch for "bash" is spelled "bash"; \w+_TOOLS_OFF: no tool is named "WebFetch".*"web_fetch"/);
		expect(() => resolveProfile({ ...empty, tools: { Write: { enabled: false } } }, {}, "/p")).toThrow(/no tool is named "Write"/);
		expect(() => resolveProfile({ ...empty, tools: { toolsearch: { deferred: false } } }, {}, "/p")).toThrow(/spelled "tool_search"/);
		const resolved = resolveProfile({ ...empty, tools: { product_tool: { autoAllow: true }, mcp__srv__Read: { enabled: false }, Agent: { deferred: true } } }, {}, "/p");
		expect(resolved.disabledTools.has("mcp__srv__Read")).toBe(true);
	});

	it("refuses autoAllow on a base tool, which would remove its gate", () => {
		expect(() => resolveProfile({ ...empty, tools: { bash: { autoAllow: true }, write: { autoAllow: true } } }, {}, "/p")).toThrow(/"bash" is a base tool and cannot be marked autoAllow.*"write" is a base tool/);
		expect(() => resolveProfile({ ...empty, tools: { web_fetch: { autoAllow: true } } }, {}, "/p")).toThrow(/"web_fetch" is a base tool/);
		expect(resolveProfile({ ...empty, tools: { bash: { autoAllow: false, deferred: false } } }, {}, "/p").tools.get("bash")?.autoAllow).toBe(false);
	});

	it("refuses a profile that leaves out a text group a feature that is on reads", () => {
		const without = (...groups: string[]): Profile["text"] => (env) => Object.fromEntries(Object.entries(shippedProfile.text(env)).filter(([group]) => !groups.includes(group))) as ReturnType<Profile["text"]>;
		// The owner off is not enough while another reader is on: /doctor words a model resolution through subagentModels.
		expect(() => resolveProfile({ ...empty, features: { subagents: false, workflow: false }, text: without("subagentModels") }, {}, "/p")).toThrow(/no text for "subagentModels", which "doctor" reads/);
		// A workflow agent's worktree and tool-list errors are worded by the subagents group.
		expect(() => resolveProfile({ ...empty, features: { subagents: false }, text: without("subagents") }, {}, "/p")).toThrow(/no text for "subagents", which "workflow" reads/);
		expect(() => resolveProfile({ ...empty, text: without("notebook", "shell") }, {}, "/p")).toThrow(/no text for "notebook", which "notebook" reads; it has no text for "shell", which "bash", "powershell", "sandbox", "background" read/);
		const off = { worktree: false, subagents: false, workflow: false, doctor: false, notebook: false } as const;
		expect(resolveProfile({ ...empty, features: off, text: without("subagentModels", "handback", "notebook", "worktree", "subagents", "workflow", "doctor") }, {}, "/p").text.notebook).toBeUndefined();
	});

	it("refuses a field it does not know and a text without a required group, by name", () => {
		expect(() => resolveProfile({ ...empty, secretFileRefusal: "Ask the user." } as Profile, {}, "/p")).toThrow(/unknown profile field "secretFileRefusal"/);
		const without = (group: string): Profile["text"] => (env) => Object.fromEntries(Object.entries(shippedProfile.text(env)).filter(([name]) => name !== group)) as ReturnType<Profile["text"]>;
		expect(() => resolveProfile({ ...empty, text: without("permissions") }, {}, "/p")).toThrow(/Invalid profile: it has no text for "permissions", which every profile supplies/);
	});

	it("refuses an empty secret-file refusal", () => {
		const refusing = (secretFileRefusal: string): Profile["text"] => (env) => {
			const text = shippedProfile.text(env);
			return { ...text, permissions: { ...text.permissions, secretFileRefusal } };
		};
		expect(() => resolveProfile({ ...empty, text: refusing(" ") }, {}, "/p")).toThrow(/"permissions.secretFileRefusal" must not be empty/);
		expect(resolveProfile({ ...empty, text: refusing("Ask the user.") }, {}, "/p").text.permissions.secretFileRefusal).toBe("Ask the user.");
	});

	it("takes an effort slider note that is a function, lets it be left out, and names one that is not", () => {
		const noting = (sliderNote: unknown): Profile["text"] => (env) => {
			const text = shippedProfile.text(env);
			const { ultracodeOn, ultracodeOff } = text.effort!;
			return { ...text, effort: { ultracodeOn, ultracodeOff, ...(sliderNote === undefined ? {} : { sliderNote }) } } as ReturnType<Profile["text"]>;
		};
		const resolved = resolveProfile({ ...empty, text: noting((choice: string) => `note ${choice}`) }, {}, "/p");
		expect(resolved.text.effort?.sliderNote?.("high")).toBe("note high");
		expect(resolveProfile({ ...empty, text: noting(undefined) }, {}, "/p").text.effort?.sliderNote).toBeUndefined();
		expect(() => resolveProfile({ ...empty, text: noting("a string") }, {}, "/p")).toThrow(/Invalid profile: its text "effort.sliderNote" must be a function .* not string/);
		expect(() => resolveProfile({ ...empty, text: noting(null) }, {}, "/p")).toThrow(/"effort.sliderNote" must be a function .* not object/);
	});

	it("names a reader for every optional text group, and only features", () => {
		for (const [group, readers] of Object.entries(TEXT_GROUP_READERS)) {
			expect(readers.length, group).toBeGreaterThan(0);
			for (const id of readers) expect(isFeatureId(id), `${group}: ${id}`).toBe(true);
		}
	});

	// A reader the table misses passes the load check and then stops the process in the middle of a session (requireText, or wordsInForce over it).
	it("lists every feature that reads an optional text group as one of its readers", () => {
		// `lib/` belongs to no one feature, so its reads of an optional group are frozen here: each one's
		// callers are the table's hand-written readers. A new one needs a row here and its callers in the table.
		const LIB_READS = ["lib/agents/subagent-handback.ts: handback", "lib/agents/subagent-text.ts: subagents", "lib/models/subagent-model.ts: subagentModels", "lib/notify/peer-message.ts: peers"];
		const root = join(import.meta.dirname, "..", "..", "extensions");
		const sites: string[] = [];
		const libReads: string[] = [];
		for (const entry of sourceFiles(root, root)) {
			const [area, folder] = entry.split("/");
			for (const [, group] of readFileSync(join(root, entry), "utf8").matchAll(/(?:requireText|wordsInForce|\.text)\("(\w+)"/g)) {
				const readers: readonly string[] | undefined = (TEXT_GROUP_READERS as Record<string, readonly string[]>)[group];
				if (readers === undefined) continue; // a required group
				if (area === "lib") {
					libReads.push(`${entry}: ${group}`);
					continue;
				}
				if (!isFeatureId(folder)) continue;
				sites.push(entry);
				expect(readers, `${entry} reads "${group}"`).toContain(folder);
			}
		}
		expect(sites.length).toBeGreaterThan(20);
		expect([...new Set(libReads)]).toEqual(LIB_READS);
	});

	it("refuses a tool turned off without what rests on it, naming the fix", () => {
		const off = (...names: string[]): Profile => ({ ...empty, tools: Object.fromEntries(names.map((name) => [name, { enabled: false }])) });
		expect(() => resolveProfile(off("exit_plan_mode"), {}, "/p")).toThrow(/"exit_plan_mode" cannot be turned off while the "plan-mode" feature is on: turn the feature off instead/);
		expect(() => resolveProfile(off("task_update"), {}, "/p")).toThrow(/"task_update" cannot be turned off while the "tasks" feature is on/);
		expect(() => resolveProfile(off("cron_create"), {}, "/p")).toThrow(/"cron_list" needs "cron_create", which is off: turn "cron_list" off too; "cron_delete" needs "cron_create"/);
		expect(() => resolveProfile(off("task_stop"), {}, "/p")).toThrow(/"monitor" needs "task_stop"/);
		// The whole set off, or the feature off, is a product's choice.
		expect(resolveProfile(off("cron_create", "cron_list", "cron_delete", "monitor", "schedule_wakeup"), {}, "/p").live.has("task_output")).toBe(true);
		expect(resolveProfile({ ...off("exit_plan_mode"), features: { "plan-mode": false } }, {}, "/p").live.has("exit_plan_mode")).toBe(false);
		// The user's own list is refused the same way.
		expect(() => resolveProfile(empty, { [envName("TOOLS_OFF")]: "Agent" }, "/p")).toThrow(/"Agent" cannot be turned off while the "subagents" feature is on/);
	});

	it("keeps each tool's needs inside its own feature, so a feature switched off never strands one", () => {
		for (const [tool, needs] of Object.entries(TOOL_NEEDS)) for (const need of needs) expect(TOOL_FEATURES[need], `${tool} needs ${need}`).toBe(TOOL_FEATURES[tool]);
		for (const [feature, tools] of Object.entries(FEATURE_CORE_TOOLS)) for (const tool of tools ?? []) expect(TOOL_FEATURES[tool], tool).toBe(feature);
		for (const tools of Object.values(BUNDLED_SKILL_TOOLS)) for (const tool of tools) expect(TOOL_FEATURES[tool], tool).toBeDefined();
	});

	it("refuses turning off or deferring tool_search", () => {
		expect(() => resolveProfile({ ...empty, tools: { tool_search: { enabled: false } } }, {}, "/p")).toThrow(/"tool_search" cannot be turned off/);
		expect(() => resolveProfile({ ...empty, tools: { tool_search: { deferred: true } } }, {}, "/p")).toThrow(/"tool_search" cannot be deferred/);
		expect(() => resolveProfile(empty, { [envName("TOOLS_OFF")]: "tool_search" }, "/p")).toThrow(/cannot be turned off/);
	});

	it("merges ONECODE_FEATURES_OFF and reports every problem at once", () => {
		expect(resolveProfile(empty, { [envName("FEATURES_OFF")]: "mcp" }, "/p").features.has("mcp")).toBe(false);
		expect(() => resolveProfile({ ...empty, tools: { tool_search: { enabled: false } } }, { [envName("FEATURES_OFF")]: "ledger,nope" }, "/p")).toThrow(
			/unknown feature "nope".*"ledger" is part of the required core.*"tool_search" cannot be turned off/,
		);
	});

	it("turns features off from the user's settings file, records why each is off, and skips what it cannot turn off", () => {
		const resolved = resolveProfile({ ...empty, features: { ...empty.features, btw: false } }, { [envName("FEATURES_OFF")]: "footer" }, "/p", undefined, undefined, undefined, undefined, ["recap", "footer"]);
		expect(resolved.features.has("recap")).toBe(false);
		expect(resolved.settingsOff).toEqual(["recap", "footer"]);
		// The first source that turned a feature off names it: the product, then the environment, then the settings file.
		expect(resolved.featuresOffBy.get("btw")).toBe("product");
		expect(resolved.featuresOffBy.get("footer")).toBe("environment");
		expect(resolved.featuresOffBy.get("recap")).toBe("settings");
		// A lasting file never stops the launch: a guard, a required feature or an unknown id is skipped and reported.
		const skipped = resolveProfile(empty, {}, "/p", undefined, undefined, undefined, undefined, ["hooks", "ledger", "renamed-feature", "recap"]);
		expect(skipped.features.has("hooks")).toBe(true);
		expect(skipped.features.has("ledger")).toBe(true);
		expect(skipped.features.has("recap")).toBe(false);
		expect(skipped.settingsOff).toEqual(["recap"]);
		expect(skipped.settingsOffIgnored).toEqual(['"hooks" guards tool calls', '"ledger" is part of the required core', 'unknown feature "renamed-feature"']);
	});

	it("resolves child extensions against the profile folder, after the base's", () => {
		const dir = mkdtempSync(join(tmpdir(), "profile-child-"));
		try {
			mkdirSync(join(dir, "extensions", "sample"), { recursive: true });
			// A child entry sits in a product extension folder, one with an index.ts.
			writeFileSync(join(dir, "extensions", "sample", "index.ts"), "");
			writeFileSync(join(dir, "extensions", "sample", "child.ts"), "");
			setActiveProfileForTest(resolveProfile({ ...empty, childExtensions: ["extensions/sample/child.ts"] }, {}, dir, dir));
			const paths = childExtensionPaths();
			// Before the secret redaction, which loads last of all (secrets.test.ts).
			expect(paths.at(-2)).toBe(join(dir, "extensions", "sample", "child.ts"));
			expect(endsWith(paths, "tools/notebook/index.ts")).toBe(true);
			mkdirSync(join(dir, "extensions", "sample", "empty-child"));
			for (const entry of ["extensions/sample/chlid.ts", "extensions/sample/empty-child"]) {
				expect(() => resolveProfile({ ...empty, childExtensions: [entry] }, {}, dir, dir)).toThrow(`child extension "${entry}" must name an existing entry file`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a child extension outside the profile's extensions folder", () => {
		for (const entry of ["sample/index.ts", "extensions/../index.ts", "../extensions/x/index.ts", "extensions"]) {
			expect(() => resolveProfile({ ...empty, childExtensions: [entry] }, {}, "/p", "/p"), entry).toThrow(/must be a file under extensions\/ in the profile folder/);
		}
	});

	it("leaves a turned-off feature's entries out of the child list", () => {
		use({ features: { notebook: false } });
		expect(endsWith(childExtensionPaths(), "tools/notebook/index.ts")).toBe(false);
	});
});

describe("feature()", () => {
	it("skips the factory of a feature the profile turns off", () => {
		use({ features: { notebook: false } });
		let ran = false;
		feature("notebook", () => {
			ran = true;
		})(createFakePi().pi as never);
		expect(ran).toBe(false);
	});

	it("passes pi through untouched when no tool switch is set", () => {
		use({});
		const fake = createFakePi();
		expect(profiledPi(fake.pi as never)).toBe(fake.pi);
	});

	it("never registers a disabled tool and drops it from setActiveTools", () => {
		use({ tools: { notebook_edit: { enabled: false } } });
		const fake = createFakePi();
		const pi = profiledPi(fake.pi as never);
		pi.registerTool(tool("notebook_edit") as never);
		pi.registerTool(tool("web_fetch") as never);
		pi.setActiveTools(["read", "notebook_edit", "web_fetch"]);
		expect([...fake.tools.keys()]).toEqual(["web_fetch"]);
		expect(fake.getActiveTools()).toEqual(["read", "web_fetch"]);
	});

});

describe("tool-search and the tool switches", () => {
	it("keeps a disabled built-in out of the active set and ignores overridden deferral requests", () => {
		use({ tools: { edit: { enabled: false }, notebook_edit: { deferred: false } } });
		const fake = makeToolSearchFakePi(["read", "edit"]);
		toolSearchExtension(fake.pi as never);
		fake.addDeferred("notebook_edit");
		fake.addDeferred("web_fetch");
		fake.pi.fire("session_start", {});
		expect(fake.activeTools()).not.toContain("edit");
		expect(fake.activeTools()).toContain("notebook_edit");
		const listing = fake.reminders.filter((r) => r.key === "deferred-tools").at(-1)?.text ?? "";
		expect(listing).toContain("web_fetch");
		expect(listing).not.toContain("notebook_edit");
	});

	it("defers a tool the profile defers however it was registered, a built-in included", () => {
		use({ tools: { grep: { deferred: true } } });
		const fake = makeToolSearchFakePi(["read", "grep"]);
		toolSearchExtension(fake.pi as never);
		fake.allTools.push({ name: "read", description: "read tool" }, { name: "grep", description: "grep tool" });
		fake.addDeferred("web_fetch");
		fake.pi.fire("session_start", {});
		const listing = fake.reminders.filter((r) => r.key === "deferred-tools").at(-1)?.text ?? "";
		expect(listing).toContain("grep");
		expect(fake.activeTools()).not.toContain("grep");
	});

	it("still withholds a tool the profile keeps up front", () => {
		use({ tools: { task_create: { deferred: false } } });
		const fake = makeToolSearchFakePi(["read"]);
		toolSearchExtension(fake.pi as never);
		fake.addDeferred("task_create");
		fake.pi.fire("session_start", {});
		expect(fake.activeTools()).toContain("task_create");
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		expect(fake.activeTools()).not.toContain("task_create");
		fake.pi.events.emit(DEFER_CHANNEL, { name: "task_create" });
		expect(fake.activeTools()).toContain("task_create");
	});
});

describe("child sessions and the tool switches", () => {
	it("adds the disabled tools to pi's excludeTools", () => {
		use({ tools: { web_fetch: { enabled: false } } });
		expect(agentToolOptions({ excludeTools: ["edit"] } as never).excludeTools).toEqual(["edit", "web_fetch"]);
		setActiveProfileForTest(undefined);
		// The shipped profile's own switches, whatever the product turns off.
		expect(agentToolOptions({ excludeTools: ["edit"] } as never).excludeTools).toEqual([...new Set(["edit", ...activeProfile().disabledTools])]);
	});
});

describe("permission gate and tool switches", () => {
	const base = { subject: "", cwd: process.cwd(), deny: [], ask: [], allow: [] };

	it("denies a disabled tool in every mode, bypass included", () => {
		use({ tools: { notebook_edit: { enabled: false } } });
		for (const mode of ["default", "auto", "bypassPermissions", "acceptEdits"] as const) {
			expect(decide({ ...base, mode, toolName: "notebook_edit" })).toEqual({ decision: "deny", cause: "profile-disabled" });
		}
	});

	it("matches a switch by the tool's registered name, whatever its case", () => {
		use({ tools: { SampleReference: { autoAllow: true }, NotebookTool: { enabled: false } } });
		expect(decide({ ...base, mode: "default", toolName: "SampleReference" }).decision).toBe("allow");
		expect(decide({ ...base, mode: "default", toolName: "NotebookTool" })).toEqual({ decision: "deny", cause: "profile-disabled" });
	});

	it("keeps plan mode's rules for a profile's auto-allowed tool", () => {
		use({ tools: { sample_build: { autoAllow: true } } });
		expect(decide({ ...base, mode: "plan", toolName: "sample_build" }).decision).not.toBe("allow");
		expect(decide({ ...base, mode: "plan", toolName: "tool_search" }).decision).toBe("allow");
	});

	it("lets plan mode run a tool the profile marks readOnly, and nothing more", () => {
		use({ tools: { ConfigStatus: { readOnly: true } } });
		expect(decide({ ...base, mode: "plan", toolName: "ConfigStatus" })).toEqual({ decision: "allow", cause: "plan-readonly" });
		// The switch is keyed by the registered name: another tool's name does not borrow it.
		expect(decide({ ...base, mode: "plan", toolName: "config_status" })).toEqual({ decision: "deny", cause: "plan-mode" });
		// An ask rule still asks, as for the base's own read-only tools.
		expect(decide({ ...base, mode: "plan", toolName: "ConfigStatus", ask: parseRules(["ConfigStatus"]) }).decision).not.toBe("allow");
		// Read-only is not a waiver of the prompt outside plan mode.
		expect(decide({ ...base, mode: "default", toolName: "ConfigStatus" }).decision).toBe("ask");
		expect(decide({ ...base, mode: "plan", toolName: "config_write" })).toEqual({ decision: "deny", cause: "plan-mode" });
	});

	it("refuses readOnly on a base tool, which would let plan mode write", () => {
		expect(() => resolveProfile({ ...empty, tools: { bash: { readOnly: true } } }, {}, "/p")).toThrow(/"bash" is a base tool and cannot be marked readOnly/);
		expect(() => resolveProfile({ ...empty, tools: { write: { readOnly: true } } }, {}, "/p")).toThrow(/"write" is a base tool/);
	});

	it("allows a tool the profile marks autoAllow without a prompt", () => {
		use({ tools: { sample_reference: { autoAllow: true } } });
		expect(decide({ ...base, mode: "default", toolName: "sample_reference" }).decision).toBe("allow");
		setActiveProfileForTest(undefined);
		expect(decide({ ...base, mode: "default", toolName: "sample_reference" }).decision).not.toBe("allow");
	});
});

describe("the plugins feature switch", () => {
	it("hides every plugin from discovery, so no plugin resource reaches another feature", () => {
		use({ features: { plugins: false } });
		invalidatePluginsCache();
		const found = discoverPlugins({ claudePluginsDir: "/nonexistent/claude", productRoot: "/nonexistent/onecode", cwd: "/", home: "/nonexistent" } as never);
		expect(found.plugins).toEqual([]);
		expect(found.agentDirs).toEqual([]);
		expect(found.skills).toEqual([]);
		expect(found.mcpConfigs).toEqual([]);
	});
});

describe("resources a feature owns, read by other features", () => {
	it("reports no auto-memory, no shared MCP tools and no skills when those features are off", async () => {
		use({ features: { memory: false, mcp: false, skill: false } });
		resetAutoMemoryForTest();
		expect(autoMemoryEnabled("/")).toBe(false);
		const started = Date.now();
		expect(await watchMcpTools(createFakePi().events, 10_000)()).toEqual([]);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(scanSkills("/", "/nonexistent", "/nonexistent", [])).toEqual([]);
		resetAutoMemoryForTest();
	});
});
