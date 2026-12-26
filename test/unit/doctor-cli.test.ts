import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectDoctorCliReport, runDoctorCli } from "../../extensions/commands/doctor/cli.ts";
import { brand } from "../../extensions/lib/profile/brand.mjs";
import { activeProfile, setActiveProfileForTest } from "../../extensions/lib/profile/profile.ts";
import { piRoot, repoRoot } from "./helpers/pi-install.ts";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "doctor-cli-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const options = () => ({
	agentDir: join(home, "agent"),
	cwd: join(home, "project"),
	home,
	env: { HOME: home, PATH: "" } as NodeJS.ProcessEnv,
	version: "0.2.1",
	install: "app" as const,
	piVersion: "0.85.1",
	network: false,
	columns: 100,
});

describe("onecode doctor (headless)", () => {
	it("builds the report from pi's own auth/model files with no session and no network", async () => {
		mkdirSync(join(home, "project"), { recursive: true });
		mkdirSync(join(home, "agent"), { recursive: true });
		writeFileSync(join(home, "agent", "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-5", defaultThinkingLevel: "high" }));
		const report = await collectDoctorCliReport(options());
		// No credentials anywhere: the saved default cannot be used, so nothing is ready.
		expect(report.ready).toBe(false);
		expect(report.findings.some((f) => f.level === "error" && f.text.includes("No model provider is configured"))).toBe(true);
		const text = report.sections.flatMap((s) => s.lines.map((l) => l.text));
		expect(text.some((t) => t.startsWith(`Running: the bundled ${brand.bin} app 0.2.1 · pi 0.85.1`))).toBe(true);
		expect(text.some((t) => t.includes("known providers"))).toBe(true);
	});

	it("names the model pi starts on, not a saved default whose provider has no credentials", async () => {
		for (const dir of ["project", "agent"]) mkdirSync(join(home, dir), { recursive: true });
		const saved = { defaultProvider: "anthropic", defaultModel: "claude-sonnet-5", defaultThinkingLevel: "high", modelThinkingLevels: { "anthropic/claude-sonnet-5": "low" } };
		writeFileSync(join(home, "agent", "settings.json"), JSON.stringify(saved));
		const lines = async (provider: string) => {
			writeFileSync(join(home, "agent", "auth.json"), JSON.stringify({ [provider]: { type: "api_key", key: "test" } }));
			return (await collectDoctorCliReport(options())).sections.flatMap((s) => s.lines.map((l) => l.text));
		};
		const passedOver = (await lines("openai")).find((t) => t.startsWith("Main:"));
		expect(passedOver).toMatch(/^Main: openai\//);
		expect(passedOver).toContain("the saved default anthropic/claude-sonnet-5 has no credentials — pi picks the first available model at startup");
		const used = await lines("anthropic");
		expect(used.find((t) => t.startsWith("Main:"))).toMatch(/^Main: anthropic\/claude-sonnet-5 .*saved default; the next start uses it/);
		// The effort saved for that model wins over the general one, as at startup.
		expect(used.some((t) => t.startsWith("Effort: low"))).toBe(true);
		// A level the model does not have is shown as the one pi moves to.
		const plain = "claude-haiku-4-5";
		writeFileSync(join(home, "agent", "settings.json"), JSON.stringify({ ...saved, defaultModel: plain, modelThinkingLevels: { [`anthropic/${plain}`]: "max" } }));
		expect((await lines("anthropic")).find((t) => t.startsWith("Effort:"))).toMatch(/^Effort: high/);
	});

	it("prints the report with the in-session hint and exits 1 when nothing is ready", async () => {
		mkdirSync(join(home, "project"), { recursive: true });
		const chunks: string[] = [];
		const code = await runDoctorCli(options(), (text) => chunks.push(text));
		const out = chunks.join("");
		expect(code).toBe(1);
		expect(out.startsWith(`${brand.name} doctor\n`)).toBe(true);
		expect(out).toContain(`For a full setup checkup that can also fix issues, run /doctor inside ${brand.bin}.`);
		expect(out).toContain("/doctor report shows this report alone");
		expect(out.split("\n").every((line) => line.length <= 100)).toBe(true);
	});

	it("names no /doctor when the profile turns the doctor feature off", async () => {
		mkdirSync(join(home, "project"), { recursive: true });
		const before = activeProfile();
		setActiveProfileForTest({ ...before, features: new Set([...before.features].filter((id) => id !== "doctor")) });
		try {
			const chunks: string[] = [];
			await runDoctorCli(options(), (text) => chunks.push(text));
			const out = chunks.join("");
			expect(out).not.toContain("/doctor");
			expect(out).toContain(`then rerun ${brand.bin} doctor.`);
		} finally {
			setActiveProfileForTest(before);
		}
	});
});

describe("the app launcher (lib/app/create-app.mjs) doctor routing (pin against the installed pi)", () => {
	it("can reach jiti from pi's own dependency tree, the way bin.mjs resolves it", () => {
		const piRequire = createRequire(join(piRoot, "dist", "index.js"));
		expect(piRequire.resolve("jiti")).toMatch(/jiti[\\/]lib[\\/]jiti\.cjs$/);
	});

	it("routes `onecode doctor` before pi is imported", () => {
		const source = readFileSync(join(repoRoot, "extensions", "lib", "app", "create-app.mjs"), "utf8");
		const doctorAt = source.indexOf('argv[0] === "doctor"');
		const piImportAt = source.indexOf('await import(resolve("@earendil-works/pi-coding-agent"))');
		expect(doctorAt).toBeGreaterThan(0);
		expect(piImportAt).toBeGreaterThan(doctorAt);
		expect(source).toContain('loadCli(join("extensions", "commands", "doctor", "cli.ts"))');
	});

	it("routes `onecode peers` before pi is imported and before the settings are written", () => {
		const source = readFileSync(join(repoRoot, "extensions", "lib", "app", "create-app.mjs"), "utf8");
		const peersAt = source.indexOf('argv[0] === "peers"');
		expect(peersAt).toBeGreaterThan(0);
		expect(source.indexOf('await import(resolve("@earendil-works/pi-coding-agent"))')).toBeGreaterThan(peersAt);
		expect(source.indexOf("const settingsPath")).toBeGreaterThan(peersAt);
		expect(source).toContain('loadCli(join("extensions", "agents", "peers", "cli.ts"))');
	});

	// process.exit() drops what a pipe has not taken yet: on macOS an answer over 64 KB was cut there.
	it("lets `onecode peers` end by itself, so output a pipe has not read yet is not cut", () => {
		const source = readFileSync(join(repoRoot, "extensions", "lib", "app", "create-app.mjs"), "utf8");
		const from = source.indexOf('argv[0] === "peers"');
		const block = source.slice(from, source.indexOf("// --- 2. Register the extension package", from));
		expect(block).toContain("process.exitCode = ");
		// A launcher that cannot load the command exits with the command's own failure code, never 2 ("no answer").
		expect(block).toContain("process.exitCode = 70;");
		expect(block).not.toContain("process.exitCode = 2;");
		expect(block).not.toMatch(/process\.exit\(/);
		expect(block).toMatch(/\n\t\treturn;\n\t}\n/);
	});

	it("publishes the install method before the doctor fast path exits", () => {
		// The doctor's update lookup reads ONECODE_INSTALL_METHOD (Homebrew waits a
		// day for a release); set after `process.exit()` in the doctor branch it
		// would never be seen by `onecode doctor`.
		const source = readFileSync(join(repoRoot, "extensions", "lib", "app", "create-app.mjs"), "utf8");
		const methodAt = source.indexOf("applyLauncherEnv(process.env, { home: homedir(), appVersion, installMethod })");
		const doctorRunAt = source.indexOf("if (runDoctor) {");
		expect(methodAt).toBeGreaterThan(0);
		expect(doctorRunAt).toBeGreaterThan(methodAt);
	});
});
