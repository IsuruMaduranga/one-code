/**
 * The base's instruction files without a provider (lib/context/instructions.ts): what
 * a product that reads no Claude Code file gets. Each directory's AGENTS.md
 * and the product file, imports confined to the project, the same files on a
 * nested read and for the classifier; One Code's provider is covered by the
 * instructions and claude-rules tests.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openInstructions } from "../../extensions/lib/context/instructions.ts";
import { persistExternalIncludesApproval } from "../../extensions/lib/context/external-includes.ts";
import { resolveProfile, setActiveProfileForTest } from "../../extensions/lib/profile/profile.ts";
import { profile } from "./helpers/default-profile.ts";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";

let root: string;
let home: string;
let cwd: string;
let state: string;
const write = (path: string, content: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	return path;
};

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "instructions-base-")));
	home = join(root, "home");
	cwd = join(root, "repo", "app");
	state = join(home, ".product");
	mkdirSync(cwd, { recursive: true });
	setActiveProfileForTest(resolveProfile({ ...profile, sources: undefined }, {}, "/profile"));
});
afterEach(() => {
	setActiveProfileForTest(undefined);
	rmSync(root, { recursive: true, force: true });
});

describe("the base's instruction files without a provider", () => {
	it("reads each directory's AGENTS.md farthest first and no CLAUDE.md, with the product files in their own list", () => {
		const outer = write(join(root, "repo", "AGENTS.md"), "outer\n");
		const inner = write(join(cwd, "AGENTS.md"), "inner\n");
		write(join(cwd, "CLAUDE.md"), "claude\n");
		write(join(home, ".claude", "CLAUDE.md"), "global claude\n");
		const product = write(join(cwd, brand.productFile), "product\n");
		const { contextFiles, productFiles } = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false });
		expect(contextFiles.map((file) => [file.path, file.descriptor, file.content])).toEqual([
			[outer, "agents", "outer\n"],
			[inner, "agents", "inner\n"],
		]);
		expect(productFiles.map((file) => file.path)).toEqual([product]);
		expect(openInstructions(home, undefined).paths({ cwd, homeProductDir: state }).map((entry) => entry.path)).toEqual([outer, inner, product]);
	});

	it("leaves an import of a binary file as text", () => {
		writeFileSync(join(cwd, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
		write(join(cwd, "inside.md"), "INSIDE\n");
		write(join(cwd, "AGENTS.md"), "The logo is @logo.png.\n@inside.md\n");
		const { contextFiles } = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false });
		expect(contextFiles[0]?.content).toBe("The logo is @logo.png.\nINSIDE\n\n");
		expect(contextFiles[0]?.imported).toEqual([join(cwd, "inside.md")]);
	});

	it("inlines a file once when imported documents link to each other", () => {
		const names = ["a.md", "b.md", "c.md", "d.md"];
		for (const name of names) write(join(cwd, name), `BODY-${name}\nSee ${names.filter((other) => other !== name).map((other) => `@${other}`).join(" ")}\n`);
		write(join(cwd, "AGENTS.md"), names.map((name) => `@${name}\n`).join(""));
		const { contextFiles } = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false });
		for (const name of names) expect(contextFiles[0]?.content.split(`BODY-${name}`)).toHaveLength(2);
		// A later reference stays as written, so the model still sees the link.
		expect(contextFiles[0]?.content.endsWith("@b.md\n@c.md\n@d.md\n")).toBe(true);
		expect([...(contextFiles[0]?.imported ?? [])].sort()).toEqual(names.map((name) => join(cwd, name)));
	});

	it("keeps the imports of a file first reached at the last hop", () => {
		const chain = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
		chain.forEach((name, i) => write(join(cwd, name), `BODY-${name}\n${chain[i + 1] ? `@${chain[i + 1]}\n` : ""}`));
		write(join(cwd, "AGENTS.md"), "@a.md\n@e.md\n");
		const content = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles[0]?.content ?? "";
		expect(content.split("BODY-f.md")).toHaveLength(2);
	});

	it("leaves a second reference as written when a file with a shorter name exists", () => {
		write(join(cwd, "notes!"), "FIRST\n");
		write(join(cwd, "notes"), "OTHER\n");
		write(join(cwd, "AGENTS.md"), "@notes! then @notes!\n");
		const content = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles[0]?.content;
		expect(content).toContain("FIRST");
		expect(content).toContain("then @notes!");
		expect(content).not.toContain("OTHER");
	});

	it("confines an AGENTS.md import to the project", () => {
		write(join(root, "outside.md"), "OUTSIDE\n");
		write(join(cwd, "inside.md"), "INSIDE\n");
		write(join(cwd, "AGENTS.md"), "@inside.md\n@../../outside.md\n");
		const [file] = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles;
		expect(file.content).toContain("INSIDE");
		expect(file.content).not.toContain("OUTSIDE");
		expect(file.content).toContain("@../../outside.md");
	});

	it.each([["````", "~~~~"], ["~~~~", "````"]])("leaves imports inside a %s Markdown fence literal", (fence, otherFence) => {
		write(join(cwd, "example.md"), "Example content");
		const rule = write(join(cwd, "rule.md"), "Use integer cents.");
		const sample = [
			`${fence}markdown`,
			fence.slice(0, -1),
			"@example.md",
			`${fence} with trailing text`,
			"@example.md",
			otherFence,
			"@example.md",
			`${fence}${fence[0]} \t`,
		].join("\n");
		write(join(cwd, "AGENTS.md"), `${sample}\n@rule.md`);
		const [file] = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles;
		expect(file.content).toBe(`${sample}\nUse integer cents.`);
		expect(file.imported).toEqual([rule]);
	});

	it("expands imports after inline code spans that start with three backticks", () => {
		const rule = write(join(cwd, "rule.md"), "Use integer cents.");
		const spans = "``` use `git status` here ```\n``` use `git diff` here ```";
		write(join(cwd, "AGENTS.md"), `${spans}\n\n@rule.md`);
		const [file] = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles;
		expect(file.content).toBe(`${spans}\n\nUse integer cents.`);
		expect(file.imported).toEqual([rule]);
	});

	it("shields imports only between complete backtick runs of equal length", () => {
		write(join(cwd, "example.md"), "Example content");
		const rule = write(join(cwd, "rule.md"), "Use integer cents.");
		const examples = [
			"``` ```` ` @example.md ``` @rule.md",
			"Show \\``` @example.md `` then @rule.md",
			"Show \\\\`` @example.md \\`` then @rule.md",
			"Unmatched ` @rule.md ``",
			"Unmatched `` @rule.md `",
		];
		// One example per file: a document inlines each import once.
		for (const example of examples) {
			write(join(cwd, "AGENTS.md"), example);
			const [file] = openInstructions(home, undefined).sections({ cwd, homeProductDir: state, includeExternal: false }).contextFiles;
			expect(file.content).toBe(example.replace("@rule.md", "Use integer cents."));
			expect(file.imported).toEqual([rule]);
		}
	});

	it("attaches the AGENTS.md and product file between cwd and a read file, never cwd's own", () => {
		write(join(cwd, "AGENTS.md"), "top\n");
		const sub = write(join(cwd, "src", "AGENTS.md"), "sub\n");
		const subProduct = write(join(cwd, "src", brand.productFile), "sub product\n");
		write(join(cwd, "src", "CLAUDE.md"), "claude\n");
		const nested = openInstructions(home, undefined).nested({ filePath: join(cwd, "src", "main.ts"), cwd, includeExternal: false });
		expect(nested.map((file) => file.path)).toEqual([sub, subProduct]);
		expect(openInstructions(home, undefined).nested({ filePath: join(cwd, "main.ts"), cwd, includeExternal: false })).toEqual([]);
	});

	it("shows the classifier the same files, the product files last, and asks only about product imports", () => {
		const agents = write(join(cwd, "AGENTS.md"), "agents\n");
		const product = write(join(cwd, brand.productFile), "@../../outside.md\n");
		const outside = write(join(root, "outside.md"), "OUTSIDE\n");
		write(join(cwd, "CLAUDE.md"), "@../../outside.md\n");
		expect(openInstructions(home, undefined).classifier({ cwd, homeProductDir: state }).map((file) => file.path)).toEqual([agents, product]);
		expect(openInstructions(home, undefined).externalIncludes({ cwd, homeProductDir: state })).toEqual([{ path: realpathSync.native(outside), importer: brand.productFile }]);
	});

	it("gives every reader nothing while the agent's instruction files are off", () => {
		write(join(cwd, "AGENTS.md"), "agents\n");
		write(join(cwd, brand.productFile), "product\n");
		setActiveProfileForTest(resolveProfile(profile, { [envName("FEATURES_OFF")]: "instructions" }, "/profile"));
		const instructions = openInstructions(home, undefined);
		expect(instructions.sections({ cwd, homeProductDir: state })).toEqual({ contextFiles: [], productFiles: [] });
		expect(instructions.paths({ cwd, homeProductDir: state })).toEqual([]);
		expect(instructions.classifier({ cwd, homeProductDir: state })).toEqual([]);
	});

	it("shows the classifier a product file's approved external imports, as the agent gets them", () => {
		write(join(root, "rules.md"), "NEVER DEPLOY\n");
		write(join(cwd, brand.productFile), "@../../rules.md\n");
		const classifierText = () => openInstructions(home, undefined).classifier({ cwd, homeProductDir: state }).map((file) => file.content).join("\n");
		expect(classifierText()).not.toContain("NEVER DEPLOY");
		persistExternalIncludesApproval(cwd, home, true);
		expect(classifierText()).toContain("NEVER DEPLOY");
	});
});

