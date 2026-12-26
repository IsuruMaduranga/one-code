import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide, matchesPathPattern, type PermissionMode, parseRules, writeTargetMeetsPathPattern } from "../../extensions/lib/rules/matcher.ts";
import { withoutDeniedRows } from "../../extensions/tools/search-tools/denied-rows.ts";

let cwd: string;
const put = (...parts: string[]) => {
	mkdirSync(dirname(join(cwd, ...parts)), { recursive: true });
	writeFileSync(join(cwd, ...parts), "x");
};
beforeAll(() => {
	cwd = realpathSync(mkdtempSync(join(tmpdir(), "read-rules-")));
	put(".env");
	put("packages", "api", ".env");
	put("secrets", "key.txt");
	put("src", "main.ts");
	put("node_modules", "pkg", ".env");
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("a deny or ask rule's path, read as gitignore reads it", () => {
	const meets = (pattern: string, ...path: string[]) => matchesPathPattern(pattern, join(cwd, ...path), cwd, true);

	it("covers a single name at any depth under the working directory, and nowhere else", () => {
		for (const pattern of [".env", "./.env"]) {
			expect(meets(pattern, ".env"), pattern).toBe(true);
			expect(meets(pattern, "packages", "api", ".env"), pattern).toBe(true);
			expect(meets(pattern, "packages", "api", "x.env"), pattern).toBe(false);
			expect(matchesPathPattern(pattern, join(dirname(cwd), ".env"), cwd, true), pattern).toBe(false);
		}
		expect(meets("*.pem", "a", "b", "server.pem")).toBe(true);
	});

	it("covers everything beneath a folder it names", () => {
		for (const pattern of ["secrets", "secrets/", "/secrets"]) expect(meets(pattern, "secrets", "deep", "key.txt"), pattern).toBe(true);
		expect(meets("secrets", "packages", "api", "secrets", "key.txt")).toBe(true);
		expect(meets("packages/api", "packages", "api", ".env")).toBe(true);
		// A path with a slash stays where it says.
		expect(meets("packages/api", "x", "packages", "api", ".env")).toBe(false);
		expect(meets("secrets", "secretsX", "key.txt")).toBe(false);
		// A bare slash names no folder: it must not cover the whole disk.
		expect(meets("/", "src", "main.ts")).toBe(false);
	});

	it("leaves an allow rule exact", () => {
		expect(matchesPathPattern(".env", join(cwd, "packages", "api", ".env"), cwd)).toBe(false);
		expect(matchesPathPattern("secrets", join(cwd, "secrets", "key.txt"), cwd)).toBe(false);
	});

	it("counts an existing folder as one that may hold the name, and no new path", () => {
		expect(writeTargetMeetsPathPattern(".env", join(cwd, "packages"), cwd)).toBe(true);
		expect(writeTargetMeetsPathPattern(".env", join(cwd, "new.txt"), cwd)).toBe(false);
	});
});

describe("a shell search of a folder that holds a file a Read rule names", () => {
	const verdict = (command: string, rule = "Read(.env)", mode: PermissionMode = "auto", list: "deny" | "ask" = "deny") =>
		decide({ mode, toolName: "bash", subject: command, cwd, allow: parseRules(["Bash(grep:*)", "Bash(rg:*)"]), deny: [], ask: [], [list]: parseRules([rule]) } as Parameters<typeof decide>[0]).decision;

	it.each(["grep -r KEY .", "grep -rn KEY", "grep -R KEY packages", "cd packages && grep -r KEY .", "rg --hidden KEY", "rg -uu KEY .", "rg -g '.e*' KEY", "grep -r --include='.*' KEY ."])("is not approved by itself: %s", (command) => {
		expect(verdict(command)).toBe("classify");
		expect(verdict(command, "Read(.env)", "default")).toBe("ask");
		expect(verdict(command, "Read(.env)", "dontAsk")).toBe("deny");
	});

	it.each(["grep -r KEY src", "grep KEY src/main.ts", "rg KEY", "rg KEY .", "grep -r --include='*.ts' KEY .", "grep -r --exclude=.env KEY .", "rg --hidden -g '!.env' KEY", "rg --hidden -g '*.{ts,js}' KEY", "cat src/main.ts | rg --hidden KEY"])(
		"runs when it cannot read one: %s",
		(command) => {
			expect(verdict(command)).toBe("allow");
		},
	);

	it("sees a file in a denied folder, and an ask rule asks", () => {
		expect(verdict("rg KEY", "Read(secrets/**)")).toBe("classify");
		expect(verdict("rg KEY src", "Read(secrets/**)")).toBe("allow");
		expect(verdict("rg KEY", "Read(secrets)", "auto", "ask")).toBe("ask");
	});
});

describe("withoutDeniedRows", () => {
	const denied = (path: string) => path === ".env" || path === "a-1- b/.env";

	it("leaves out a denied file's matches and context, and says how many", () => {
		const text = "src/a.ts:3: KEY\n.env-1- # keys\n.env:2: KEY=1\nsrc/b.ts:1: see .env:2: x";
		expect(withoutDeniedRows("grep", text, denied)).toEqual({ text: "src/a.ts:3: KEY\nsrc/b.ts:1: see .env:2: x\n\n[2 lines left out: a permission rule denies reading the file.]", hidden: 2 });
		expect(withoutDeniedRows("grep", "a-1- b/.env:2: KEY", denied).hidden).toBe(1);
		expect(withoutDeniedRows("find", "src/a.ts\n.env", denied)).toEqual({ text: "src/a.ts\n\n[1 line left out: a permission rule denies reading the file.]", hidden: 1 });
	});

	it("returns a result with none unchanged", () => {
		expect(withoutDeniedRows("grep", "src/a.ts:3: KEY\n\n[notice]", denied)).toEqual({ text: "src/a.ts:3: KEY\n\n[notice]", hidden: 0 });
	});
});
