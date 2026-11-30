import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildDoctorReport, summarizeProviders } from "../../extensions/commands/doctor/build.ts";
import { collectModelFacts, modelsSection } from "../../extensions/commands/doctor/models.ts";
import { type DoctorEnvironment, type Finding, type RegistryView, renderDoctorReport, renderDoctorText } from "../../extensions/commands/doctor/report.ts";
import { TESTED_PI_MAX_EXCLUSIVE } from "../../extensions/lib/app/pi-version.ts";
import { resetConfigModeForTest } from "../claude-code/mode.ts";
import { sourceSwitchStatus } from "../../extensions/lib/profile/sources.ts";
import { pinCatalog, pinReleaseDates } from "../../test/unit/catalog-fixture.ts";
import { tempHome } from "../../test/unit/helpers/temp-home.ts";
import { installTypeScript } from "../../test/unit/helpers/lsp-diagnostics.ts";

/** Minimal structural stand-in; the checks read provider/id/api/cost/contextWindow only. */
const model = (provider: string, id: string, input?: number, api = "anthropic-messages") =>
	({ provider, id, name: id, api, cost: input === undefined ? undefined : { input, output: input * 5 }, contextWindow: 200_000 }) as any;

const anthropic = [model("anthropic", "claude-opus-5", 5), model("anthropic", "claude-sonnet-5-5", 3), model("anthropic", "claude-haiku-4-5", 1)];

/** Opus 5 and Sonnet 5.5 frontier by the parity gate, Haiku cheap; GPT-5.1 workhorse, mini cheap. */
const CATALOG = [
	{ id: "anthropic/claude-opus-5", released: "2026-07-24", price: [5, 25] as [number, number] },
	{ id: "anthropic/claude-sonnet-5-5", released: "2026-09-28", price: [2, 10] as [number, number] },
	{ id: "anthropic/claude-fable-5", released: "2026-06-07", price: [10, 50] as [number, number] },
	{ id: "anthropic/claude-haiku-4-5", released: "2025-10-15", price: [1, 5] as [number, number] },
	{ id: "openai/gpt-5.1", released: "2026-09-01", price: [1.25, 10] as [number, number] },
	{ id: "openai/gpt-5.2", released: "2026-09-01", price: [1.75, 14] as [number, number] },
	{ id: "openai/gpt-5-mini", released: "2026-09-01", price: [0.25, 2] as [number, number] },
];
const openai = [model("openai", "gpt-5.1", 1.25, "openai-responses"), model("openai", "gpt-5-mini", 0.25, "openai-responses")];

function registry(available: any[], all = [...anthropic, ...openai, model("groq", "llama-3.3-70b", 0.5, "openai-completions")]): RegistryView {
	const ready = new Set(available.map((m) => m.provider));
	return {
		all,
		available,
		authStatus: (provider) => (ready.has(provider) ? { configured: true, source: "stored" } : { configured: false }),
		displayName: (provider) => provider.toUpperCase(),
	};
}

let home: string;
let cwd: string;

beforeEach(() => {
	pinCatalog(CATALOG);
	({ home, cwd } = tempHome("onecode-doctor-"));
});

function environment(overrides: Partial<DoctorEnvironment> = {}): DoctorEnvironment {
	return {
		cwd,
		home,
		agentDir: join(home, ".onecode", "agent"),
		stateDir: join(home, ".onecode"),
		sources: sourceSwitchStatus(home, {}),
		// A clean env: no provider keys, no CLAUDE_CONFIG_DIR, a PATH with nothing on it.
		env: { PATH: join(home, "empty-bin"), HOME: home },
		platform: "darwin",
		arch: "arm64",
		nodeVersion: "26.3.1",
		productVersion: "0.2.1",
		install: "app",
		piVersion: "0.85.1",
		...overrides,
	};
}

describe("summarizeProviders", () => {
	it("marks providers with credentials ready, sorted ready-first", () => {
		const summary = summarizeProviders(registry(anthropic));
		expect(summary[0]).toMatchObject({ provider: "anthropic", ready: true, source: "key saved by /login", models: 3, available: 3 });
		expect(summary.filter((p) => p.ready)).toHaveLength(1);
		expect(summary.map((p) => p.provider)).toEqual(["anthropic", "groq", "openai"]);
	});
});

describe("buildDoctorReport", () => {
	it("uses the installed plugin's language server when checking the project", () => {
		const env = environment();
		const plugins = join(env.agentDir, "plugins");
		const installPath = join(plugins, "fixture");
		mkdirSync(installPath, { recursive: true });
		writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { fixture: [{ installPath }] } }));
		writeFileSync(join(installPath, ".lsp.json"), JSON.stringify({
			custom: { command: process.execPath, extensionToLanguage: { ".js": "javascript" } },
		}));
		writeFileSync(join(cwd, "package.json"), "{}");
		writeFileSync(join(cwd, "main.js"), "");
		const report = buildDoctorReport({ env, registry: registry([]), session: { modelSource: "none" } });
		const row = report.sections.find((section) => section.title === "Dependencies")!.lines
			.find((line) => line.text.startsWith("typescript-language-server:"));
		expect(row).toMatchObject({ level: "dim", text: expect.stringContaining("not needed here") });
		expect(report.findings.some((finding) => finding.text.includes("typescript-language-server"))).toBe(false);
	});

	it.each([[".js", "javascript"], [".vue", "vue"]])("checks a plugin's own PATH and workspace for %s before inferring a global server", (suffix, language) => {
		const env = environment();
		const command = "typescript-language-server";
		const plugins = join(env.agentDir, "plugins");
		const installPath = join(plugins, "fixture");
		const workspaceFolder = join(cwd, "server-root");
		const bin = join(workspaceFolder, "bin");
		mkdirSync(installPath, { recursive: true });
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { fixture: [{ installPath }] } }));
		writeFileSync(join(installPath, ".lsp.json"), JSON.stringify({
			custom: { command, workspaceFolder, env: { PATH: bin }, extensionToLanguage: { [suffix]: language } },
		}));
		writeFileSync(join(cwd, "package.json"), "{}");
		writeFileSync(join(cwd, "main" + suffix), "");
		writeFileSync(join(bin, command), "", { mode: 0o755 });
		const check = () => buildDoctorReport({ env, registry: registry([]), session: { modelSource: "none" } }).findings
			.filter((issue) => issue.text.includes(command) || issue.text.includes("typescript@5"));
		expect(check()).toEqual([{ level: "warn", text: 'No TypeScript installation is reachable from "server-root". Run `npm install -D typescript@5` there.' }]);
		installTypeScript(workspaceFolder);
		expect(check()).toEqual([]);
		writeFileSync(join(cwd, "main.ts"), "");
		expect(check()).toEqual([expect.objectContaining({ text: expect.stringContaining("after editing typescript files here") })]);
	});

	it("is not ready when no provider has credentials, and says how to fix it", () => {
		const report = buildDoctorReport({ env: environment(), registry: registry([]), session: { modelSource: "none" } });
		expect(report.ready).toBe(false);
		expect(report.summary).toMatch(/^Not ready: no model provider has credentials/);
		const problem = report.findings.find((f) => f.level === "error");
		expect(problem?.text).toContain("No model provider is configured");
		expect(problem?.fix).toContain("/login");
		expect(renderDoctorText(report)).toContain("Main: none");
	});

	it("reports every role's model with its source on a ready setup", () => {
		const report = buildDoctorReport({
			env: environment({ latest: { status: "current", version: "0.2.1" } }),
			registry: registry(anthropic),
			session: { model: anthropic[0], modelSource: "session", thinkingLevel: "high", permission: { mode: "auto", classifier: "anthropic/claude-sonnet-5-5", pinned: true } },
		});
		expect(report.ready).toBe(true);
		const text = renderDoctorText(report, 200);
		expect(text).toContain("Main: anthropic/claude-opus-5 — $5/M in · $25/M out · 200k context · this session");
		expect(text).toContain("frontier tier");
		expect(text).toContain("Effort: high");
		// Automatic subagent pick: the cheapest strictly cheaper model in the session's tier.
		expect(text).toContain("Subagents and workflow agents: anthropic/claude-sonnet-5-5 — automatic");
		// Classifier: the same tier on a frontier session → Sonnet 5.5, and the live pin is shown.
		expect(text).toContain("Auto-mode classifier: anthropic/claude-sonnet-5-5");
		expect(text).toContain("otherwise the cheapest model on this provider in this session's tier or above");
		expect(text).toMatch(/screening this session on\s+anthropic\/claude-sonnet-5-5/);
		expect(text).toContain("Permission mode: auto");
		expect(text).toContain("Updates: up to date (0.2.1 is the latest release)");
		expect(text).toContain("ANTHROPIC (anthropic): ready — key saved by /login · 3 models");
		expect(text).toContain("2 more providers without credentials");
		expect(report.summary).toMatch(/^Ready\. Main model anthropic\/claude-opus-5, subagents on anthropic\/claude-sonnet-5-5, auto-mode classifier anthropic\/claude-sonnet-5-5\./);
	});

	it("reports an available newer same-line model with the model-switch fix", () => {
		const main = model("openrouter", "qwen/qwen3.6-27b", 0.32, "openai-completions");
		main.cost.output = 3.2;
		const newer = model("openrouter", "qwen/qwen3.8-27b", 0.42, "openai-completions");
		newer.cost.output = 3;
		pinReleaseDates({
			"openrouter/qwen/qwen3.6-27b": { releaseDate: "2026-04-01" },
			"openrouter/qwen/qwen3.8-27b": { releaseDate: "2026-08-01" },
		});
		const session = { model: main, modelSource: "session" as const };
		const report = () => buildDoctorReport({ env: environment(), registry: registry([main, newer]), session });
		expect(report().findings).toContainEqual({
			level: "warn",
			text: "qwen/qwen3.8-27b is newer than qwen/qwen3.6-27b and costs about the same ($0.42/$3.00 vs $0.32/$3.20 per M tokens).",
			fix: "Switch with /model openrouter/qwen/qwen3.8-27b.",
		});
		expect(buildDoctorReport({ env: environment(), registry: registry([main], [main, newer]), session }).findings.some((f) => f.text.includes("is newer than"))).toBe(false);
		mkdirSync(join(home, ".onecode"), { recursive: true });
		writeFileSync(join(home, ".onecode", "settings.json"), JSON.stringify({ suggestNewerModels: false }));
		expect(report().findings.some((f) => f.text.includes("is newer than"))).toBe(false);
	});

	it("names a below-frontier session's classifier: the cheaper model in its tier", () => {
		pinCatalog([
			{ id: "openai/gpt-5.6-sol", released: "2026-07-09", price: [5, 20] },
			{ id: "openai/gpt-5.6-terra", released: "2026-07-09", price: [2, 8] },
			{ id: "openai/gpt-5.6-max", released: "2026-07-09", price: [10, 40] },
		]);
		const main = model("openai", "gpt-5.6-sol", 5, "openai-responses");
		const cheaper = model("openai", "gpt-5.6-terra", 2, "openai-responses");
		const facts = collectModelFacts([main, cheaper], { model: main, modelSource: "session" }, home, {});
		expect(facts.classifier.model).toBe(cheaper);
		const text = modelsSection(facts, { model: main, modelSource: "session" }, []).lines.map((line) => line.text).join("\n");
		expect(text).toContain("Auto-mode classifier: openai/gpt-5.6-terra (cheapest model within openai in the session's tier or above");
		expect(text).toContain(
			"Classifier policy: for the models One Code's pairing table names, the table's pick on this provider (or this session's model), unless it costs more than this session's model or its window is smaller; otherwise the cheapest model on this provider in this session's tier or above, strictly cheaper than it, with a context window at least as large, not an experimental build and not a moving -latest alias, else this session's model; /auto-mode model chooses one by hand.",
		);
		expect(text).toContain("Tier: workhorse — catalog openai/gpt-5.6-sol: $8.75/M blended");
		expect(text).toContain(
			"Web-fetch and recap reader: openai/gpt-5.6-terra — the cheapest cheap-tier model on this provider that costs no more than the main model (a workhorse or frontier one when there is none)",
		);
	});

	it("previews an image-capable session's subagent as the live resolver picks it: image-capable too", () => {
		pinCatalog(CATALOG);
		const images = (m: any) => ({ ...m, input: ["text", "image"] });
		const main = images(anthropic[0]);
		const textOnly = { ...anthropic[1], input: ["text"] };
		const facts = collectModelFacts([main, textOnly], { model: main, modelSource: "session" }, home, {});
		expect(facts.subagent.model?.id).toBe("claude-opus-5");
		const withImages = collectModelFacts([main, images(anthropic[1])], { model: main, modelSource: "session" }, home, {});
		expect(withImages.subagent.model?.id).toBe("claude-sonnet-5-5");
	});

	it("names the config sources mode, and says ~/.claude is not read in independent mode", () => {
		const compatible = renderDoctorText(buildDoctorReport({ env: environment(), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } }), 200);
		expect(compatible).toContain("Config sources: Claude-compatible (switch in /memory)");
		expect(compatible).toContain("Claude Code config read from:");
		resetConfigModeForTest("independent");
		const independent = renderDoctorText(buildDoctorReport({ env: environment(), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } }), 200);
		expect(independent).toContain("Config sources: Independent (switch in /memory)");
		expect(independent).toContain("Claude Code config: not read");
		expect(independent).not.toContain("Claude Code config read from:");
	});

	it("warns when the hosting pi is outside the tested range", () => {
		const report = buildDoctorReport({ env: environment({ install: "pi-package", piVersion: TESTED_PI_MAX_EXCLUSIVE }), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } });
		expect(report.findings.some((f) => f.text.includes("tested against pi"))).toBe(true);
		expect(renderDoctorText(report, 200)).toContain(`Running: one-code-extension 0.2.1 on your own pi · pi ${TESTED_PI_MAX_EXCLUSIVE}`);
	});

	it("reports pi's built-in tool search and MCP still on, with the settings fix", () => {
		const left = [
			{ name: "tool-search", ours: "tool search", scope: "user" as const },
			{ name: "mcp", ours: "MCP", scope: "user" as const },
		];
		const paths = { user: join(home, ".pi", "agent", "settings.json"), project: join(cwd, ".pi", "settings.json") };
		const report = buildDoctorReport({
			env: environment({ install: "pi-package", piVersion: "0.99.2", replacedBuiltins: { left, paths } }),
			registry: registry(anthropic),
			session: { model: anthropic[1], modelSource: "session" },
		});
		expect(renderDoctorText(report, 200)).toContain("pi's built-in tool-search and mcp: still on, so pi warns at every start");
		const finding = report.findings.find((f) => f.text.includes("built-in tool-search and mcp"));
		expect(finding?.fix).toContain(`"-builtin:tool-search" and "-builtin:mcp" to the "extensions" array in ${paths.user}`);
		expect(finding?.fix).toContain("run `pi config`");
	});

	it("says the built-ins are off when the settings turn them off, and nothing before pi 0.99", () => {
		const off = buildDoctorReport({
			env: environment({ piVersion: "0.99.2", replacedBuiltins: { left: [], paths: { user: "u", project: "p" } } }),
			registry: registry(anthropic),
			session: { model: anthropic[1], modelSource: "session" },
		});
		expect(renderDoctorText(off, 200)).toContain("pi's built-in tool-search and mcp: off (One Code provides its own)");
		expect(off.findings.some((f) => f.text.includes("built-in"))).toBe(false);
		const old = buildDoctorReport({ env: environment(), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } });
		expect(renderDoctorText(old, 200)).not.toContain("pi's built-in");
	});

	it("shows the newer version and the upgrade command when behind", () => {
		const report = buildDoctorReport({ env: environment({ latest: { status: "behind", version: "0.3.0" } }), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } });
		expect(renderDoctorText(report, 200)).toContain("Updates: 0.3.0 is available (you have 0.2.1) — npm install -g @one-ai/one-code");
	});

	it("names each install's own upgrade command", () => {
		const behind = { status: "behind", version: "0.3.0" } as const;
		const text = (overrides: Partial<DoctorEnvironment>) =>
			renderDoctorText(buildDoctorReport({ env: environment({ latest: behind, ...overrides }), registry: registry(anthropic), session: { model: anthropic[1], modelSource: "session" } }), 200);
		expect(text({ env: { PATH: join(home, "empty-bin"), HOME: home, ONECODE_INSTALL_METHOD: "brew" } })).toContain("— brew upgrade onecode");
		// A bare `pi update` updates pi and skips packages; the package is named.
		expect(text({ install: "pi-package" })).toContain("— pi update npm:one-code-extension");
	});

	it("flags a tiny-tier main model and an unpriced one", () => {
		const tiny = model("groq", "llama-3.3-8b", 0.05, "openai-completions");
		const report = buildDoctorReport({ env: environment(), registry: registry([tiny]), session: { model: tiny, modelSource: "session" } });
		expect(report.findings.some((f) => f.text.includes("tiny-tier"))).toBe(true);
		const unpriced = model("ollama", "local-model", undefined, "openai-completions");
		const facts = collectModelFacts([unpriced], { model: unpriced, modelSource: "session" }, home, {});
		const section = modelsSection(facts, { model: unpriced, modelSource: "session" }, []);
		expect(section.lines.some((l) => l.text.includes("carries no price"))).toBe(true);
	});

	it("reports the frozen request tier while intrinsic diagnostics use the refreshed catalog", () => {
		const main = model("openai", "gpt-5.1", 2, "openai-responses");
		// A refresh has since learned gpt-5.1 is a 20B model.
		pinCatalog([{ id: "openai/gpt-5.1", released: "2026-08-01", price: [2, 8], params: 2e10 }]);
		const session = { model: main, modelSource: "session" as const, promptTier: "workhorse" as const };
		const facts = collectModelFacts([main], session, home, {});
		expect(facts.promptTier).toBe("workhorse");
		expect(facts.sessionTier).toBe("tiny");
		expect(modelsSection(facts, session, []).lines.some((line) => line.text.startsWith("Prompt register: workhorse"))).toBe(true);
		// The standalone CLI has no running session and resolves from the latest catalog.
		expect(collectModelFacts([main], { model: main, modelSource: "default-setting" }, home, {}).promptTier).toBe("tiny");
	});

	it("explains where the tier came from and how fresh the catalogs are", () => {
		const findings: Finding[] = [];
		const facts = collectModelFacts(openai, { model: openai[0], modelSource: "session" }, home, {});
		expect(facts.catalog).toMatchObject({ refreshed: false, refreshEnabled: true });
		const text = modelsSection(facts, { model: openai[0], modelSource: "session" }, findings).lines.map((l) => l.text);
		expect(text).toContain("Tier: workhorse — catalog openai/gpt-5.1: $3.44/M blended, 1.00 of openai's median current price ($3.44)");
		expect(text).toContain("Model catalogs: models.dev, OpenRouter and Hugging Face, fetched today (bundled with this release); refreshed daily from interactive sessions");
		expect(findings).toEqual([]);

		// The daily refresh turned off in One Code's settings.
		mkdirSync(join(home, ".onecode"), { recursive: true });
		writeFileSync(join(home, ".onecode", "settings.json"), JSON.stringify({ refreshModelCatalog: false }));
		const off = collectModelFacts(openai, { model: openai[0], modelSource: "session" }, home, {});
		expect(modelsSection(off, { model: openai[0], modelSource: "session" }, []).lines.some((l) => l.text.endsWith("daily refresh off (refreshModelCatalog: false, or PI_OFFLINE)"))).toBe(true);
	});

	it("says when automatic picks skip the main model, and how to tier a model no catalog knows", () => {
		pinCatalog([...CATALOG, { id: "openai/gpt-5.3", released: "2026-09-20", price: [1.25, 10] }]);
		const withSuccessor = [...openai, model("openai", "gpt-5.3", 1.25, "openai-responses")];
		const superseded = collectModelFacts(withSuccessor, { model: openai[0], modelSource: "session" }, home, {});
		expect(modelsSection(superseded, { model: openai[0], modelSource: "session" }, []).lines.map((l) => l.text)).toContain(
			"Automatic picks skip this model: superseded by openai/gpt-5.3, which this provider serves",
		);
		// A successor this provider does not serve skips nothing.
		const alone = collectModelFacts(openai, { model: openai[0], modelSource: "session" }, home, {});
		expect(alone.skipReason).toBeUndefined();
		const unknown = model("openai", "gpt-5-mystery", 1, "openai-responses");
		const findings: Finding[] = [];
		modelsSection(collectModelFacts([unknown], { model: unknown, modelSource: "session" }, home, {}), { model: unknown, modelSource: "session" }, findings);
		expect(findings).toContainEqual({
			level: "warn",
			text: "openai/gpt-5-mystery is not in the public model catalogs (models.dev, OpenRouter), so its tier is a guess (cheap) and automatic picks never choose it.",
			fix: 'Set its tier in ~/.onecode/settings.json: { "modelTiers": { "openai/gpt-5-mystery": "workhorse" } } (frontier, workhorse, cheap or tiny).',
		});
	});

	it("reports the classifier setting next to the subagent setting", () => {
		mkdirSync(join(home, ".onecode"), { recursive: true });
		writeFileSync(
			join(home, ".onecode", "settings.json"),
			JSON.stringify({ subagentModel: "inherit", autoMode: { classifierModel: "anthropic/claude-opus-5", classifierModelSetFor: "anthropic" } }),
		);
		const facts = collectModelFacts(anthropic, { model: anthropic[0], modelSource: "session" }, home, {});
		expect(facts.subagent.source).toBe("session");
		expect(facts.subagentConfigured?.spec).toBe("inherit");
		expect(facts.classifier.model?.id).toBe("claude-opus-5");
		expect(facts.classifier.description).toContain("autoMode.classifierModel");
		expect(facts.classifier.configured).toBe("anthropic/claude-opus-5");
		const text = modelsSection(facts, { model: anthropic[0], modelSource: "session" }, []).lines.map((line) => line.text).join("\n");
		expect(text).toContain('Setting: "anthropic/claude-opus-5" via autoMode.classifierModel');
	});

	it("makes an unapplied CLAUDE_CODE_SUBAGENT_MODEL a finding, not only a warning line", () => {
		const session = { model: openai[0], modelSource: "session" as const };
		const facts = collectModelFacts(openai, session, home, { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" });
		expect(facts.subagentConfiguredInapplicable).toBe(true);
		const findings: Finding[] = [];
		const section = modelsSection(facts, session, findings);
		expect(section.lines.some((line) => line.level === "warn" && line.text.includes("not applied"))).toBe(true);
		expect(findings.some((finding) => finding.text.startsWith('CLAUDE_CODE_SUBAGENT_MODEL sets "sonnet"'))).toBe(true);
	});
});

describe("renderDoctorReport", () => {
	it("wraps long values under their bullet and never exceeds the width", () => {
		const lines = renderDoctorReport(
			{
				title: "One Code doctor",
				summary: "s",
				sections: [{ title: "T", lines: [{ text: "x".repeat(150), level: "ok" }, { text: "sub", indent: 1, level: "dim" }] }],
				findings: [{ level: "warn", text: "w".repeat(90), fix: "run the install command and then start One Code again from the same shell" }],
				ready: true,
			},
			{ width: 60 },
		);
		expect(lines.every((line) => line.length <= 60)).toBe(true);
		expect(lines).toContain("└ ✔ " + "x".repeat(56));
		expect(lines).toContain("    " + "x".repeat(56));
		expect(lines).toContain("  └ sub");
		expect(lines.some((line) => line.startsWith("Issues (1 warning)"))).toBe(true);
		expect(lines.some((line) => line.startsWith("  Fix: "))).toBe(true);
	});

	it("closes with the all-clear line when there are no findings", () => {
		const lines = renderDoctorReport({ title: "t", summary: "s", sections: [], findings: [], ready: true });
		expect(lines.at(-1)).toBe("No setup issues found.");
	});
});

describe("shortenHome", () => {
	it("folds only paths under home, never a sibling directory sharing the prefix", async () => {
		const { shortenHome } = await import("../../extensions/commands/doctor/report.ts");
		expect(shortenHome("/Users/bob/.claude/settings.json", "/Users/bob")).toBe("~/.claude/settings.json");
		expect(shortenHome("/Users/bobby/.claude/settings.json", "/Users/bob")).toBe("/Users/bobby/.claude/settings.json");
		expect(shortenHome("/Users/bob", "/Users/bob")).toBe("~");
	});
});
