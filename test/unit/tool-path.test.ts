/**
 * lib/rules/tool-path.ts is a vendored copy of how pi's file tools read a
 * path (not exported by the package); this checks it against pi's own
 * functions, so a pi upgrade that changes the reading fails here instead of
 * letting a guard judge another file than the tool opens
 * (TOOLS-REVIEW-2026-09-26 M1).
 */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { VERSION } from "@earendil-works/pi-coding-agent";
// pi's internal module (not in the package exports), imported only to compare.
import { resolveReadPath, resolveToCwd } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";
import { worktreeWriteGuardReason } from "../../extensions/lib/agents/worktree-isolation.ts";
import { resetProcessStateForTest } from "../../extensions/lib/profile/process-state.ts";
import { extractSubject, parseRules, ruleMatches } from "../../extensions/lib/rules/matcher.ts";
import { normalizeToolPath, readToolPathsAsPi, resolveToolPath } from "../../extensions/lib/rules/tool-path.ts";
import { safetyControlWrite } from "../../extensions/safety/permissions/auto-mode/safety-floor.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tool-path-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => readToolPathsAsPi(VERSION));
afterEach(() => resetProcessStateForTest());

const NARROW = "\u202F";
const url = (path: string) => pathToFileURL(path).href;

describe("resolveToolPath", () => {
	const cwd = join(homedir(), "proj");
	const inputs = [
		"config.json",
		"./src/../config.json",
		"/etc/hosts",
		"~",
		"~/proj/config.json",
		"@config.json",
		"@~/x",
		url(join(cwd, "a b.ts")),
		"notes\u00a0draft.md",
		"dir\u202Fname/x",
		"~user/x",
		// Git Bash's drive form: mapped to C:\… on Windows, left alone elsewhere, as pi does.
		"/c/Users/u/x.ts",
	];

	it("matches pi's resolveToCwd for every spelling a write creates", () => {
		for (const input of inputs) expect(resolveToolPath(input, cwd, { tool: "write" }), input).toBe(resolveToCwd(input, cwd));
	});

	it("matches pi's lookup for every spelling of an existing name", () => {
		const names = [`Screenshot 10.15.02${NARROW}AM.png`, "Capture d\u2019écran.png", "wide\u3000space.md", "plain space.md", "@scope", "100%25 done.md"];
		for (const name of names) writeFileSync(join(root, name), "x");
		mkdirSync(join(root, "file.d"));
		if (process.platform !== "win32") symlinkSync(join(root, "nowhere"), join(root, "dangling\u00a0link"));
		const asked = [
			"Screenshot 10.15.02 AM.png",
			"Capture d'écran.png",
			"Capture d'e\u0301cran.png",
			"wide\u3000space.md",
			"wide space.md",
			"plain\u00a0space.md",
			"@scope",
			"@plain space.md",
			"dangling\u00a0link",
			"plain space.md/under\u00a0it",
			"file.d/no\u00a0such",
			"no such.md",
		];
		for (const input of [...asked, ...asked.map((name) => join(root, name)), ...asked.map((name) => url(join(root, name)))]) {
			expect(resolveToolPath(input, root, { tool: "read" }), input).toBe(resolveReadPath(input, root));
		}
		// The lookup found names the call did not spell, so the comparison above is not of misses alone.
		expect(readdirSync(root).map((name) => join(root, name))).toContain(resolveToolPath("Screenshot 10.15.02 AM.png", root));
	});

	it("expands `~` the way pi does", () => {
		const home = resolve("/home/u");
		expect(resolveToolPath("~/proj/config.json", resolve("/elsewhere"), { home })).toBe(join(home, "proj", "config.json"));
	});

	it("reads a path as pi 1.10 did on a pi before 1.11", () => {
		readToolPathsAsPi("1.10.0");
		for (const tool of ["read", "write"]) {
			expect(resolveToolPath("@config.json", root, { tool })).toBe(join(root, "config.json"));
			expect(resolveToolPath("wide\u3000space.md", root, { tool })).toBe(join(root, "wide space.md"));
		}
		readToolPathsAsPi("1.11.0");
		expect(resolveToolPath("@config.json", root, { tool: "write" })).toBe(join(root, "@config.json"));
	});

	it("reads a path as the tested pi does when the running pi cannot say its version", () => {
		for (const version of ["0.0.0", "0.4.0", "unknown"]) {
			readToolPathsAsPi("1.10.0");
			readToolPathsAsPi(version);
			expect(resolveToolPath("@config.json", root, { tool: "write" }), version).toBe(join(root, "@config.json"));
		}
	});
});

describe("the guards judge the file the tool opens", () => {
	const cwd = join(root, "guarded");
	const secret = `key${NARROW}PM.txt`;
	mkdirSync(join(cwd, "@etc"), { recursive: true });
	writeFileSync(join(cwd, secret), "x");

	it("matches a deny rule on the name another spelling finds", () => {
		const rule = parseRules([`Read(${secret})`])[0];
		expect(ruleMatches(rule, "read", extractSubject("read", { path: "key PM.txt" }, cwd), cwd)).toBe(true);
		// A write creates the name as written, which is another file.
		const write = parseRules([`Write(${secret})`])[0];
		expect(ruleMatches(write, "write", extractSubject("write", { path: "key PM.txt" }, cwd), cwd)).toBe(false);
		expect(ruleMatches(write, "write", extractSubject("write", { path: secret }, cwd), cwd)).toBe(true);
	});

	it("keeps a leading @, which names a folder", () => {
		expect(extractSubject("write", { path: "@etc/a.ts" }, cwd)).toBe("@etc/a.ts");
	});

	it("stops a write to a gate-control file spelled as a URL", () => {
		// Outside the well-known tails, which match any path that ends in one.
		const control = join(cwd, "ladder.json");
		for (const path of [control, url(control)]) {
			expect(safetyControlWrite({ toolName: "write", input: { path }, cwd, home: join(root, "home"), settingsFiles: [control] }), path).toBeDefined();
		}
	});

	it("refuses an isolated run's write to the shared checkout spelled as a URL", () => {
		const worktreePath = join(root, "tree");
		const isolation = { worktreePath, sharedRoot: cwd, resolvedWorktreePath: worktreePath, resolvedSharedRoot: cwd };
		for (const target of [join(cwd, "a.ts"), url(join(cwd, "a.ts"))]) {
			expect(worktreeWriteGuardReason({ toolName: "write", target, cwd: worktreePath, isolation }), target).toBeDefined();
		}
	});
});

describe("normalizeToolPath", () => {
	it("normalizes like pi's resolveToCwd without resolving", () => {
		const linux = { home: "/home/u", platform: "linux" as const };
		expect(normalizeToolPath("~", linux)).toBe("/home/u");
		// pi joins with the host's path module, so the separator is the host's.
		expect(normalizeToolPath("~/a", linux)).toBe(join("/home/u", "a"));
		expect(normalizeToolPath("@src/a", linux)).toBe("@src/a");
		expect(normalizeToolPath("a\u00A0b.ts", linux)).toBe("a\u00A0b.ts");
		// fileURLToPath maps a URL for the host platform.
		expect(normalizeToolPath(pathToFileURL(resolve("/x/y.ts")).href, linux)).toBe(resolve("/x/y.ts"));
		// A URL the host cannot map stays as written instead of throwing.
		if (process.platform === "win32") expect(normalizeToolPath("file:///x/y.ts")).toBe("file:///x/y.ts");
		expect(normalizeToolPath("/c/proj/a.ts", { home: "C:\\Users\\u", platform: "win32" })).toBe("C:\\proj\\a.ts");
		expect(normalizeToolPath("/c/proj/a.ts", linux)).toBe("/c/proj/a.ts");
	});
});
