import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonFile, writeJsonAtomic } from "../../extensions/lib/core/atomic-write.ts";
import { brand } from "../../extensions/lib/profile/brand.mjs";
import { readFavorites, toggleFavorite } from "../../extensions/tools/plugins/favorites.ts";
import { readOverrides, setOverride } from "../../extensions/lib/plugins/plugin-overrides.ts";
import { pluginRoot } from "../../extensions/lib/plugins/plugin-root.ts";
import { isSkillEnabled, readSkillStates, setSkillOverride, skillOverrideKey } from "../../extensions/lib/plugins/skill-overrides.ts";
import { estimateSkillTokens, scanSkills } from "../../extensions/lib/plugins/skill-scan.ts";
import { formatRecency, readUsage, recordUsage } from "../../extensions/lib/plugins/usage-tracker.ts";
import { skillScanDirs, writeSkill } from "./helpers/skill-dirs.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cc-stores-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("plugin root", () => {
	it("derives from the agent dir", () => {
		const agentDir = `/home/u/${brand.stateDir}/agent`;
		expect(pluginRoot(agentDir)).toBe(join(agentDir, "plugins"));
	});
});

describe("atomic-write", () => {
	it("writes via temp+rename leaving no temp files, and reads back", () => {
		const path = join(root, "nested", "file.json");
		writeJsonAtomic(path, { a: 1 });
		expect(readJsonFile(path)).toEqual({ a: 1 });
		expect(readdirSync(join(root, "nested")).filter((f) => f.includes(".tmp-"))).toEqual([]);
	});

	it("removes its temporary file after a failed rename, including on retry", () => {
		const path = join(root, "settings.json");
		mkdirSync(path);
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(() => writeJsonAtomic(path, { attempt })).toThrow();
			expect(readdirSync(root)).toEqual(["settings.json"]);
			expect(statSync(path).isDirectory()).toBe(true);
		}
	});

	it("readJsonFile returns undefined for missing or malformed files", () => {
		expect(readJsonFile(join(root, "missing.json"))).toBeUndefined();
		writeFileSync(join(root, "bad.json"), "{ nope");
		expect(readJsonFile(join(root, "bad.json"))).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")("keeps an existing private file private when no mode is supplied", () => {
		const path = join(root, "settings.json");
		writeFileSync(path, "{}");
		chmodSync(path, 0o600);
		writeJsonAtomic(path, { enabled: true });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readJsonFile(path)).toEqual({ enabled: true });
	});
});

describe("override stores", () => {
	it("keeps a linked plugin override file when its target is unavailable", ({ skip }) => {
		const path = join(root, "overrides.json");
		const target = join(root, "shared.json");
		try {
			symlinkSync(target, path, "file");
		} catch (error) {
			if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return skip();
			throw error;
		}
		expect(() => setOverride(root, "two@test", true)).toThrow(path);
		writeFileSync(target, '{"one@test":false}');
		expect(readOverrides(root)).toEqual({ "one@test": false });
	});

	it.each(['{"one@test":false,}', '["one@test"]'])("preserves invalid plugin overrides until the file is repaired", (original) => {
		const path = join(root, "overrides.json");
		writeFileSync(path, original);
		expect(() => setOverride(root, "two@test", true)).toThrow(path);
		expect(readFileSync(path, "utf8")).toBe(original);
		writeFileSync(path, JSON.stringify({ "one@test": false, version: 2 }));
		setOverride(root, "two@test", true);
		expect(readJsonFile(path)).toEqual({ "one@test": false, "two@test": true, version: 2 });
	});

	it("plugin overrides round-trip and drop non-boolean values", () => {
		setOverride(root, "a@m", false);
		setOverride(root, "b@m", true);
		expect(readOverrides(root)).toEqual({ "a@m": false, "b@m": true });
		const path = join(root, "overrides.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), junk: "x" }));
		expect(readOverrides(root)).toEqual({ "a@m": false, "b@m": true });
	});

	it("skill overrides key by scope and default to enabled", () => {
		const key = skillOverrideKey("plugin", "demo:helper");
		expect(key).toBe("plugin:demo:helper");
		expect(isSkillEnabled(readSkillStates(root), key)).toBe(true);
		setSkillOverride(root, key, false);
		expect(isSkillEnabled(readSkillStates(root), key)).toBe(false);
	});

	it.each(['{"project:existing":"off",}', '["off"]'])("preserves invalid skill overrides until the file is repaired", (original) => {
		const path = join(root, "skill-overrides.json");
		writeFileSync(path, original);
		expect(() => setSkillOverride(root, "plugin:demo", false)).toThrow(path);
		expect(readFileSync(path, "utf8")).toBe(original);
		writeFileSync(path, '{"project:existing":false,"version":2}');
		setSkillOverride(root, "plugin:demo", false);
		expect(readJsonFile(path)).toEqual({ "project:existing": false, "plugin:demo": "off", version: 2 });
	});
});

describe("usage tracker", () => {
	it("counts invocations and formats recency", () => {
		const day1 = new Date("2026-08-01T10:00:00Z");
		recordUsage(root, "skill", "checkpoint", day1);
		recordUsage(root, "skill", "checkpoint", new Date("2026-08-16T10:00:00Z"));
		recordUsage(root, "command", "demo:commit", day1);
		const usage = readUsage(root);
		expect(usage["skill:checkpoint"]).toMatchObject({ count: 2 });
		expect(formatRecency(usage["skill:checkpoint"], new Date("2026-08-19T10:00:00Z"))).toBe("2× 3d");
		expect(formatRecency(usage["command:demo:commit"], new Date("2026-08-01T12:00:00Z"))).toBe("1× today");
		expect(formatRecency(undefined)).toBe("never used");
	});
});

describe("favorites", () => {
	it("toggles per kind and reports the new state", () => {
		expect(toggleFavorite(root, "plugin", "a@m")).toBe(true);
		expect(toggleFavorite(root, "skill", "user:helper")).toBe(true);
		expect(readFavorites(root)).toEqual({ plugins: ["a@m"], skills: ["user:helper"] });
		expect(toggleFavorite(root, "plugin", "a@m")).toBe(false);
		expect(readFavorites(root).plugins).toEqual([]);
	});
});

describe("skill scan", () => {
	it("loads a name once and a linked file once, as pi does", () => {
		const { cwd, home, agentDir, bundled } = skillScanDirs(root);
		writeSkill(join(home, ".agents", "skills"), "simplify");
		writeSkill(bundled, "simplify");
		writeSkill(bundled, "loop");
		// No declared name: the folder names it, so only the real path ties the link to it.
		writeSkill(join(agentDir, "skills"), "shared", "description: d");
		mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
		symlinkSync(join(agentDir, "skills", "shared"), join(cwd, ".agents", "skills", "linked"), "junction");
		const skills = scanSkills(cwd, home, agentDir, [], bundled);
		expect(skills.map((s) => s.name)).toEqual(["loop", "shared", "simplify"]);
		// The user's simplify wins over the bundled one, as pi's first-wins load does.
		expect(skills.find((s) => s.name === "simplify")?.path).toBe(join(home, ".agents", "skills", "simplify", "SKILL.md"));
	});

	it("scans project/user/agent dirs and merges plugin skills", () => {
		const { cwd, home, agentDir, bundled } = skillScanDirs(root);
		for (const [base, name] of [
			[join(cwd, ".agents", "skills"), "proj-agents-skill"],
			[join(home, ".agents", "skills"), "user-agents-skill"],
			[join(agentDir, "skills"), "agent-skill"],
			[bundled, "bundled-skill"],
		] as const) {
			writeSkill(base, name, `name: ${name}`, "body text here");
		}
		const skills = scanSkills(cwd, home, agentDir, [{ name: "demo:helper", plugin: "demo", path: "/p/SKILL.md" }], bundled);
		expect(skills.map((s) => `${s.scope}:${s.name}`).sort()).toEqual([
			"plugin:demo:helper",
			"project:bundled-skill",
			"project:proj-agents-skill",
			"user:agent-skill",
			"user:user-agents-skill",
		]);
		// Without the bundled root (the /plugins tab's call) the catalog is not scanned.
		expect(scanSkills(cwd, home, agentDir, []).some((s) => s.name === "bundled-skill")).toBe(false);
		expect(estimateSkillTokens(skills.find((s) => s.name === "proj-agents-skill")!.path)).toBeGreaterThan(0);
		expect(estimateSkillTokens("/nope/SKILL.md")).toBe(0);
	});
});

describe("write-boundary invariant", () => {
	it("no plugin-feature module writes under a .claude path", () => {
		// The isolation contract: ~/.claude is read-only. Statically scan every
		// module of this feature that performs writes for a ".claude" literal.
		const writeModules = [
			"extensions/lib/core/atomic-write.ts",
			"extensions/lib/plugins/plugin-overrides.ts",
			"extensions/lib/plugins/skill-overrides.ts",
			"extensions/lib/plugins/usage-tracker.ts",
			"extensions/tools/plugins/favorites.ts",
			"extensions/tools/plugins/marketplace/registry.ts",
			"extensions/tools/plugins/marketplace/git.ts",
			"extensions/tools/plugins/marketplace/sync.ts",
			"extensions/tools/plugins/install/paths.ts",
			"extensions/tools/plugins/install/registry.ts",
			"extensions/tools/plugins/install/install.ts",
			"extensions/tools/plugins/counts.ts",
		];
		const stripComments = (source: string) =>
			source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
		for (const module of writeModules) {
			const source = stripComments(readFileSync(join(__dirname, "..", "..", module), "utf-8"));
			// `.claude-plugin/` is a directory inside marketplace clones (fine);
			// the forbidden reference is the user's ~/.claude state dir.
			expect(/\.claude(?!-plugin)/.test(source), `${module} must not reference .claude in code`).toBe(false);
		}
		// And the one module that DOES read .claude settings must not write at all.
		const settings = readFileSync(join(__dirname, "..", "..", "extensions/lib/profile/settings-files.ts"), "utf-8");
		for (const writer of ["writeFileSync", "writeJsonAtomic", "renameSync", "appendFileSync"]) {
			expect(settings.includes(writer), `settings-files.ts must stay read-only (${writer})`).toBe(false);
		}
	});
});
