import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_AGENT_DIR_VAR } from "../../extensions/lib/app/app-launch.mjs";
import { brand } from "../../extensions/lib/profile/brand.mjs";
import { piRoot, repoRoot } from "./helpers/pi-install.ts";

/** Run the worktree launcher against its pinned pi with stdin closed and stdout piped. */
function runApp(dir: string, args: string[]) {
	const start = `
		import { createApp } from "./extensions/lib/app/create-app.mjs";
		const corePath = process.cwd();
		process.chdir(process.argv[1]);
		await createApp({ appVersion: "0.0.0", corePath, argv: process.argv, resolve: (s) => import.meta.resolve(s) });
	`;
	return spawnSync(process.execPath, ["--input-type=module", "-e", start, "--", dir, ...args], {
		cwd: repoRoot,
		env: { ...process.env, HOME: dir, USERPROFILE: dir, [APP_AGENT_DIR_VAR]: join(dir, "agent"), PI_OFFLINE: "1", FORCE_COLOR: "0" },
		encoding: "utf8",
		timeout: 30_000,
	});
}

describe("the launcher's stdout", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "onecode-output-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("preserves the exported filename when help or version flags are argument values or positional text", () => {
		const session = { type: "session", version: 3, id: "sample", timestamp: "2026-01-01T00:00:00Z", cwd: dir };
		writeFileSync(join(dir, "session.jsonl"), JSON.stringify(session) + "\n");
		for (const args of [
			["--name", "--help", "--export", "session.jsonl", "pi sample.html"],
			["--export", "session.jsonl", "--", "pi sample.html", "-h", "--version"],
			["--name", "-v", "--export", "session.jsonl", "pi sample.html"],
		]) {
			const result = runApp(dir, args);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe("Exported to: pi sample.html\n");
		}
	});

	it("brands pi's package command help when piped", () => {
		const result = runApp(dir, ["install", "--help"]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(`${brand.bin} install <source>`);
	});

	it("keeps the resources the user turned off in the extension package when a pi update rewrites the settings", () => {
		const settingsPath = join(dir, "agent", "settings.json");
		mkdirSync(join(dir, "agent"));
		const entry = { source: resolve(repoRoot), themes: ["-profile/themes/a.json"] };
		writeFileSync(settingsPath, JSON.stringify({ packages: [entry], lastChangelogVersion: "0.0.1" }));
		const result = runApp(dir, ["install", "--help"]);
		expect(result.status, result.stderr).toBe(0);
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		expect(settings.lastChangelogVersion).not.toBe("0.0.1");
		expect(settings.packages).toEqual([entry]);
	});

	it("reports the app version wherever pi accepts the version flag", () => {
		const piVersion = JSON.parse(readFileSync(join(piRoot, "package.json"), "utf8")).version;
		const first = runApp(dir, ["--version"]);
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toBe(`0.0.0 (pi ${piVersion})\n`);
		expect(existsSync(join(dir, "agent"))).toBe(false);
		for (const args of [["--offline", "--version"], ["--help", "-v"]]) {
			const result = runApp(dir, args);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(first.stdout);
		}
		const warning = runApp(dir, ["--thinking", "invalid", "-v"]);
		expect(warning.status, warning.stderr).toBe(0);
		expect(warning.stdout).toBe(first.stdout);
		expect(warning.stderr.match(/Invalid thinking level/g)).toHaveLength(1);
	});

	it("leaves a subcommand's version flag to pi", () => {
		const result = runApp(dir, ["list", "--version"]);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("Unknown option --version");
	});
});
