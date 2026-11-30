/** The doctor's installation advice follows the files the editor would serve. */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDependencies, dependenciesSection } from "../../extensions/commands/doctor/dependencies.ts";
import { setActiveProfileForTest } from "../../extensions/lib/profile/profile.ts";
import { lspResultText } from "../../extensions/tools/lsp/text.ts";
import { installTypeScript } from "./helpers/lsp-diagnostics.ts";
import { useProfile } from "./helpers/profile.ts";
import { tempHome } from "./helpers/temp-home.ts";

describe("checkDependencies and the lsp feature", () => {
	let cwd: string;
	let home: string;
	const command = "typescript-language-server";
	beforeEach(() => {
		({ cwd, home } = tempHome("doctor-lsp-"));
	});
	afterEach(() => setActiveProfileForTest(undefined));

	const report = () => checkDependencies({ cwd, env: { PATH: home }, platform: "darwin", mcpServers: [], webSearchSettings: {} });
	const tsRow = (result: ReturnType<typeof report>) => dependenciesSection(result).lines.find((line) => line.text.startsWith(command + ":"))!;

	it("lists the project's language server and warns when it is missing", () => {
		writeFileSync(join(cwd, "go.mod"), "module x");
		const { checks, findings } = report();
		expect(checks.find((check) => check.name === "gopls")).toMatchObject({ found: false, need: "project" });
		expect(findings.some((finding) => finding.text.includes("gopls is not installed"))).toBe(true);
	});

	it.each([
		["main.js", "javascript"],
		["View.jsx", "javascriptreact"],
		["View.tsx", "typescriptreact"],
		["main.ts", "typescript"],
	])("reports a missing server for a project containing only %s", (file, language) => {
		writeFileSync(join(cwd, file), "");
		const result = report();
		expect(tsRow(result)).toMatchObject({ level: "warn", text: expect.stringContaining("needed for this project") });
		expect(result.findings).toContainEqual({
			level: "warn",
			text: `${command} is not installed, so the model gets no language-server diagnostics after editing ${language} files here.`,
			fix: expect.stringContaining("npm install -g typescript-language-server"),
		});
	});

	it("names the observed source language in a package with a shared server marker", () => {
		writeFileSync(join(cwd, "package.json"), "{}");
		writeFileSync(join(cwd, "main.js"), "");
		expect(report().findings.find((issue) => issue.text.includes(command))?.text).toContain("after editing javascript files here");
	});

	it.each([false, true])("uses the profile server for JavaScript with a package manifest present: %s", (manifest) => {
		useProfile({ languageServers: { custom: { command: process.execPath, extensions: { ".js": "javascript" } } } });
		if (manifest) writeFileSync(join(cwd, "package.json"), "{}");
		writeFileSync(join(cwd, "main.js"), "");
		const result = report();
		expect(tsRow(result)).toMatchObject({ level: "dim", text: expect.stringContaining("not needed here") });
		expect(result.findings.some((finding) => finding.text.includes(command))).toBe(false);
		writeFileSync(join(cwd, "other.ts"), "");
		const mixed = report();
		expect(tsRow(mixed).level).toBe("warn");
		expect(mixed.findings.find((issue) => issue.text.includes(command))?.text).toContain("after editing typescript files here");
	});

	it("keeps marker-only advice when an extension still routes to the built-in server", () => {
		useProfile({ languageServers: { custom: { command: process.execPath, extensions: { ".js": "javascript", ".go": "go" } } } });
		writeFileSync(join(cwd, "tsconfig.json"), "{}");
		writeFileSync(join(cwd, "go.mod"), "");
		const { checks } = report();
		expect(checks.find((check) => check.name === command)?.need).toBe("project");
		expect(checks.find((check) => check.name === "gopls")?.need).toBe("unused");
	});

	it("scopes the JavaScript warning to the suffix that still needs the built-in", () => {
		useProfile({ languageServers: { custom: { command: process.execPath, extensions: { ".js": "javascript" } } } });
		writeFileSync(join(cwd, "main.js"), "");
		writeFileSync(join(cwd, "main.mjs"), "");
		expect(report().findings.find((issue) => issue.text.includes(command))?.text).toContain("after editing .mjs files here");
	});

	it.each([".js", ".vue", ".py"])("checks the executable and compiler the profile selects for %s", (suffix) => {
		const bin = join(home, "profile-bin");
		mkdirSync(bin);
		useProfile({ languageServers: { custom: { command, extensions: { [suffix]: "javascript" }, rootMarkers: ["package.json"], env: { PATH: bin } } } });
		const pkg = join(cwd, "nested");
		mkdirSync(pkg);
		writeFileSync(join(pkg, "package.json"), "{}");
		writeFileSync(join(pkg, "main" + suffix), "");
		const issues = () => report().findings.filter((finding) => finding.text.includes(command) || finding.text.includes("typescript@5"));
		expect(issues()).toHaveLength(1);
		expect(issues()[0].text).toContain("is not installed");
		writeFileSync(join(bin, command), "", { mode: 0o755 });
		expect(issues()).toHaveLength(1);
		expect(issues()[0].text).toContain('No TypeScript installation is reachable from "nested"');
		installTypeScript(pkg);
		expect(issues()).toEqual([]);
	});

	it("names only the packages whose compiler the editor cannot use", () => {
		writeFileSync(join(home, command), "", { mode: 0o755 });
		for (const pkg of ["a", "z"]) {
			const src = join(cwd, pkg, "src");
			mkdirSync(src, { recursive: true });
			writeFileSync(join(cwd, pkg, "package.json"), "{}");
			writeFileSync(join(src, "main.ts"), "");
			writeFileSync(join(src, "view.jsx"), "");
		}
		installTypeScript(join(cwd, "a"));
		const warning = 'No TypeScript installation is reachable from "z". Run `npm install -D typescript@5` there.';
		for (const workspaceManifest of [false, true]) {
			if (workspaceManifest) writeFileSync(join(cwd, "package.json"), "{}");
			const result = report();
			expect(result.findings.filter((finding) => finding.text.includes("typescript@5"))).toEqual([{ level: "warn", text: warning }]);
			expect(tsRow(result)).toMatchObject({ level: "warn", text: expect.stringContaining(warning) });
		}
		const old = join(cwd, "old");
		mkdirSync(join(old, "node_modules", "typescript"), { recursive: true });
		writeFileSync(join(old, "package.json"), "{}");
		writeFileSync(join(old, "main.ts"), "");
		expect(tsRow(report()).text).toContain('No TypeScript installation is reachable from "z". TypeScript has no lib/tsserver.js for "old". Run `npm install -D typescript@5` in each affected package.');
		installTypeScript(cwd);
		expect(tsRow(report()).text).toContain('TypeScript has no lib/tsserver.js for "old". Run `npm install -D typescript@5` there.');
		installTypeScript(old);
		expect(tsRow(report()).level).toBe("ok");
	});

	it("keeps the existing compiler advice for a single project at the working directory", () => {
		writeFileSync(join(home, command), "", { mode: 0o755 });
		writeFileSync(join(cwd, "tsconfig.json"), "{}");
		expect(report().findings).toContainEqual({
			level: "warn", text: lspResultText.failure({ kind: "noTypescript", install: "npm install -D typescript@5" }),
		});
	});

	it("recommends installing only the missing executable when the compiler is already available", () => {
		writeFileSync(join(cwd, "main.ts"), "");
		installTypeScript(cwd);
		const result = report();
		expect(result.findings.find((issue) => issue.text.includes(command))?.fix).toBe("Install it with: npm install -g typescript-language-server");
		expect(tsRow(result).text).not.toContain("npm install -D");
	});

	it("marks the scan partial at its depth limit without inspecting excluded directories", () => {
		for (const excluded of ["node_modules", ".git"]) {
			mkdirSync(join(cwd, excluded));
			writeFileSync(join(cwd, excluded, "hidden.ts"), "");
		}
		expect(tsRow(report()).text).toContain("not needed here");
		expect(tsRow(report()).text).not.toContain("partial");
		const deep = join(cwd, "a", "b", "c", "d");
		mkdirSync(join(deep, "e"), { recursive: true });
		writeFileSync(join(deep, "e", "unseen.ts"), "");
		const unknown = tsRow(report());
		expect(unknown.text).toContain("partial");
		expect(unknown.text).not.toMatch(/not needed here|install:/);
		writeFileSync(join(deep, "seen.ts"), "");
		const needed = tsRow(report());
		expect(needed.level).toBe("warn");
		expect(needed.text).toContain("partial");
	});

	it("keeps an unseen configured route unknown when it could use the shipped executable", () => {
		const deep = join(cwd, "a", "b", "c", "d", "package");
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(deep, "main.go"), "");
		const go = () => dependenciesSection(report()).lines.find((line) => line.text.startsWith("gopls:"))!.text;
		useProfile({ languageServers: { custom: { command: "gopls", extensions: { ".go": "go" } } } });
		expect(go()).toContain("need unknown");
		expect(go()).toContain("doctor's PATH");
		useProfile({ languageServers: { custom: { command: process.execPath, extensions: { ".go": "go" } } } });
		expect(go()).toContain("not needed here");
	});

	it("marks the scan partial only when the 5,000-entry budget leaves more to check", () => {
		for (let n = 0; n < 5000; n++) writeFileSync(join(cwd, String(n)), "");
		expect(tsRow(report()).text).not.toContain("partial");
		writeFileSync(join(cwd, "one-more"), "");
		expect(tsRow(report()).text).toContain("partial");
	});

	it("leaves a linked package unchecked while skipping a linked dependency directory", () => {
		const target = join(home, "shared package");
		mkdirSync(target);
		writeFileSync(join(target, "main.ts"), "");
		symlinkSync(target, join(cwd, "node_modules"), "junction");
		expect(tsRow(report()).text).toContain("not needed here");
		symlinkSync(target, join(cwd, "linked package"), "junction");
		expect(tsRow(report()).text).toContain("need unknown");
	});

	it("says nothing about language servers when the feature is off", () => {
		useProfile({ features: { lsp: false } });
		writeFileSync(join(cwd, "go.mod"), "module x");
		const { checks, findings } = report();
		expect(checks.some((check) => check.name === "gopls")).toBe(false);
		expect(findings.some((finding) => finding.text.includes("language-server"))).toBe(false);
	});
});
