/**
 * Assemble the doctor report from gathered inputs (pure).
 *
 * Section order is the order a first-session user needs answers in: is the
 * install sound, is any provider ready, which model does each role get, what
 * would the presets change, what of my Claude Code setup was picked up, are my
 * MCP servers reachable, what external programs are missing — then the issues.
 */

import { VERSION_VAR } from "../../lib/app/app-launch.mjs";
import { brand } from "../../lib/profile/brand.mjs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { extensionVersion } from "../../lib/app/package-version.ts";
import { piVersionWarning, TESTED_PI_MAX_EXCLUSIVE, TESTED_PI_MIN } from "../../lib/app/pi-version.ts";
import { modelSpec } from "../../lib/models/model-policy.ts";
import { readJsonFile } from "../../lib/core/atomic-write.ts";
import { productSettingsPath } from "../../lib/profile/product-settings.ts";
import { webSearchSettingsFrom } from "../../tools/web/backends.ts";
import { collectCompat, importedConfigSection, mcpSection } from "./compat.ts";
import { checkDependencies, dependenciesSection, type ShellsInput } from "./dependencies.ts";
import { readSettingsEnv } from "../../lib/profile/settings-files.ts";
import { resolveBashSpawn, resolvePowerShellSpawn } from "../../lib/shell-run/shell-spawn.ts";
import { loadSandboxSettings } from "../../lib/shell-run/sandbox-settings.ts";
import { usernsRestricted } from "../../lib/shell-run/sandbox-probe.ts";
import { upgradeCommandFor } from "../../lib/app/update-check.mjs";
import { replacedBuiltinsFix } from "../../lib/app/replaced-builtins.mjs";
import { keepWindowFix } from "../../lib/app/compaction-keep.mjs";
import { configCommand } from "./builtins.ts";
import { shellToolPolicy } from "../../tools/powershell/policy.ts";
import { collectModelFacts, modelsSection } from "./models.ts";
import { computePresets, presetsSection } from "./presets.ts";
import {
	countNoun,
	doctorAgain,
	type DoctorEnvironment,
	type DoctorReport,
	type Finding,
	type RegistryView,
	REPORT_TITLE,
	type ReportLine,
	type ReportSection,
	type SessionView,
	shortenHome,
} from "./report.ts";
import { BUNDLED_AGENTS_DIR } from "../../lib/agents/agent-catalog.ts";
import type { PluginRoutes } from "../../tools/lsp/plugin-servers.ts";

/** The environment variables a first-time user is most likely to already have; hinted when nothing is configured. */
export const COMMON_KEY_ENV_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"];

const AUTH_SOURCE_LABEL: Record<string, string> = {
	stored: "key saved by /login",
	environment: "environment variable",
	runtime: "provided by an extension",
	fallback: "default credentials",
	models_json_key: "key in models.json",
	models_json_command: "key command in models.json",
};

export function installationSection(env: DoctorEnvironment, findings: Finding[]): ReportSection {
	const lines: ReportLine[] = [];
	const pi = env.piVersion ? ` · pi ${env.piVersion}` : "";
	lines.push({
		text: env.install === "app" ? `Running: the bundled ${brand.bin} app ${env.productVersion}${pi}` : `Running: ${brand.packages.extension} ${env.productVersion} on your own pi${pi}`,
		level: "ok",
	});
	lines.push({ text: `Node ${env.nodeVersion} · ${env.platform}-${env.arch}`, level: "dim" });
	lines.push({ text: `pi agent dir: ${shortenHome(env.agentDir, env.home)} (auth, models, sessions, pi settings)`, level: "dim" });
	lines.push({ text: `${brand.name} state: ${shortenHome(env.stateDir, env.home)} (own settings, plans)`, level: "dim" });
	if (env.profile) lines.push({ text: `Profile: ${env.profile}`, level: "dim" });
	if (env.sources) {
		lines.push({ text: `${env.sources.title}: ${env.sources.label} (switch in /memory)`, level: "dim" });
		lines.push({ text: env.sources.detail, level: "dim" });
	}

	const versionWarning = piVersionWarning(env.piVersion);
	if (versionWarning) {
		lines.push({ text: `pi ${env.piVersion} is outside the tested range ${TESTED_PI_MIN} – <${TESTED_PI_MAX_EXCLUSIVE}`, level: "warn" });
		findings.push({ level: "warn", text: versionWarning, fix: env.install === "app" ? `Upgrade ${brand.name} (it pins a tested pi).` : `Update ${brand.packages.extension}, or pin pi inside the tested range.` });
	}
	replacedBuiltinsLines(env, lines, findings);
	compactionKeepLines(env, lines, findings);

	if (env.latest) {
		switch (env.latest.status) {
			case "current":
				lines.push({ text: `Updates: up to date (${env.productVersion} is the latest release)`, level: "ok" });
				break;
			case "behind":
				lines.push({
					text: `Updates: ${env.latest.version} is available (you have ${env.productVersion}) — ${upgradeCommandFor(env.install, env.env)}`,
					level: "warn",
				});
				break;
			case "skipped":
				lines.push({ text: `Updates: check skipped (${env.latest.reason ?? "offline"})`, level: "dim" });
				break;
			default:
				lines.push({ text: `Updates: could not check the registry${env.latest.reason ? ` (${env.latest.reason})` : ""}`, level: "dim" });
		}
	}
	return { title: "Installation", lines };
}

/** pi 0.99's built-in tool search and MCP, which ours replace: off, or still loaded with the fix. */
function replacedBuiltinsLines(env: DoctorEnvironment, lines: ReportLine[], findings: Finding[]): void {
	const view = env.replacedBuiltins;
	if (!view) return;
	if (view.left.length === 0) {
		lines.push({ text: `pi's built-in tool-search and mcp: off (${brand.name} provides its own)`, level: "dim" });
		return;
	}
	const names = view.left.map((builtin) => builtin.name).join(" and ");
	lines.push({ text: `pi's built-in ${names}: still on, so pi warns at every start`, level: "warn" });
	findings.push({
		level: "warn",
		text: `pi skips its built-in ${names} because ${brand.name} provides its own, and warns about it at every start, advising you to remove ${brand.name}. Keep ${brand.name}; turning the built-in off silences the warning.`,
		fix: replacedBuiltinsFix(view.left, view.paths, configCommand(env.install)),
	});
}

/** pi's compaction keep window: 0, or above 0 with the fix (lib/app/compaction-keep.mjs). */
function compactionKeepLines(env: DoctorEnvironment, lines: ReportLine[], findings: Finding[]): void {
	const view = env.compactionKeep;
	if (!view) return;
	if (view.value === 0) {
		lines.push({ text: `pi's compaction keep window: 0 (${brand.name} keeps the last reply)`, level: "dim" });
		return;
	}
	const where = view.source === "default" ? "pi's default" : `set in the ${view.source} settings${view.model ? ` for ${view.model}` : ""}`;
	lines.push({ text: `pi's compaction keep window: ${view.value} tokens (${where}), so /compact refuses shorter sessions`, level: "warn" });
	findings.push({
		level: "warn",
		text: `${brand.name} keeps only the last reply after a compaction, so pi's keep window of ${view.value} tokens only stops /compact on a session shorter than that.`,
		fix: keepWindowFix(shortenHome(view.source === "project" ? view.paths.project : view.paths.user, env.home), view.model),
	});
}

export interface ProviderSummary {
	provider: string;
	name: string;
	ready: boolean;
	source?: string;
	models: number;
	available: number;
}

export function summarizeProviders(registry: RegistryView): ProviderSummary[] {
	const byProvider = new Map<string, { models: number; available: number }>();
	for (const model of registry.all) {
		const entry = byProvider.get(model.provider) ?? { models: 0, available: 0 };
		entry.models++;
		byProvider.set(model.provider, entry);
	}
	for (const model of registry.available) {
		const entry = byProvider.get(model.provider) ?? { models: 0, available: 0 };
		entry.available++;
		byProvider.set(model.provider, entry);
	}
	const out: ProviderSummary[] = [];
	for (const [provider, counts] of byProvider) {
		let status: { configured: boolean; source?: string; label?: string } = { configured: false };
		try {
			status = registry.authStatus(provider);
		} catch {
			// a provider the registry cannot answer for counts as not configured
		}
		const ready = status.configured || counts.available > 0;
		const source = status.source ? AUTH_SOURCE_LABEL[status.source] ?? status.source : undefined;
		out.push({
			provider,
			name: registry.displayName?.(provider) ?? provider,
			ready,
			source: source && status.label && status.source === "environment" ? `${source} ${status.label}` : source,
			models: counts.models,
			available: counts.available,
		});
	}
	return out.sort((a, b) => Number(b.ready) - Number(a.ready) || a.provider.localeCompare(b.provider));
}

export function providersSection(registry: RegistryView, findings: Finding[]): { section: ReportSection; readyCount: number } {
	const providers = summarizeProviders(registry);
	const ready = providers.filter((p) => p.ready);
	const lines: ReportLine[] = [];
	for (const provider of ready) {
		const models = provider.available || provider.models;
		lines.push({
			text: `${provider.name} (${provider.provider}): ready — ${provider.source ?? "credentials configured"} · ${countNoun(models, "model")}`,
			level: "ok",
		});
	}
	const rest = providers.length - ready.length;
	if (ready.length === 0) {
		lines.push({ text: `No provider has credentials (${rest} known providers)`, level: "error" });
		findings.push({
			level: "error",
			text: "No model provider is configured, so no session can send a request yet.",
			fix: `Run /login inside ${brand.name}, or export a key such as ${COMMON_KEY_ENV_VARS.slice(0, 2).join(" or ")} before launching. Free options: OpenCode Zen (deepseek-v4-flash-free) and OpenRouter's :free models.`,
		});
	} else if (rest > 0) {
		lines.push({ text: `${countNoun(rest, "more provider")} without credentials — /login to add one, or set its API-key environment variable`, level: "dim" });
	}
	return { section: { title: "Providers", lines }, readyCount: ready.length };
}

export interface BuildInput {
	env: DoctorEnvironment;
	registry: RegistryView;
	session: SessionView;
	lspRoutes?: PluginRoutes;
}

export function buildDoctorReport({ env, registry, session, lspRoutes }: BuildInput): DoctorReport {
	const findings: Finding[] = [];
	const sections: ReportSection[] = [];

	sections.push(installationSection(env, findings));
	const providers = providersSection(registry, findings);
	sections.push(providers.section);

	const facts = collectModelFacts(registry.available, session, env.home, env.env);
	sections.push(modelsSection(facts, session, findings));

	const presets = computePresets(registry.available, session.model);
	sections.push(presetsSection(presets, session.model));

	const compat = collectCompat({
		cwd: env.cwd,
		home: env.home,
		agentDir: env.agentDir,
		env: env.env,
		bundledAgentsDir: BUNDLED_AGENTS_DIR,
		piConfigDirName: env.piConfigDirName,
		registeredMcpServers: env.registeredMcpServers,
		contextWindow: session.model?.contextWindow,
	});
	findings.push(...compat.findings);
	sections.push(importedConfigSection(compat, env.home));
	sections.push(mcpSection(compat, session, env.home));

	const webSearchSettings = webSearchSettingsFrom(readJsonFile<{ webSearch?: unknown }>(productSettingsPath(env.home, env.env))?.webSearch);
	const deps = checkDependencies({ cwd: env.cwd, env: env.env, platform: env.platform, agentDir: env.agentDir, enabledPlugins: compat.enabledPlugins, lspRoutes, mcpServers: compat.mcp.servers, sessionModel: session.model, webSearchSettings, shells: resolveShells(env.env, env.home, env.platform), sandbox: sandboxAsked(env.cwd, env.home) });
	findings.push(...deps.findings);
	sections.push(dependenciesSection(deps));

	// Errors first, then warnings, in discovery order within each.
	findings.sort((a, b) => Number(b.level === "error") - Number(a.level === "error"));
	const ready = providers.readyCount > 0 && session.model !== undefined && !findings.some((f) => f.level === "error");

	return {
		title: REPORT_TITLE,
		summary: summaryText({ ready, providersReady: providers.readyCount, main: session.model, subagent: facts.subagent.model, classifier: facts.classifier.model, files: compat.files.filter((f) => f.exists).length, contextFiles: compat.contextFiles.length, findings }),
		sections,
		findings,
		ready,
	};
}

function summaryText(input: {
	ready: boolean;
	providersReady: number;
	main?: Model<Api>;
	subagent?: Model<Api>;
	classifier?: Model<Api>;
	files: number;
	contextFiles: number;
	findings: Finding[];
}): string {
	const errors = input.findings.filter((f) => f.level === "error").length;
	const warnings = input.findings.length - errors;
	const config = `${countNoun(input.files, "settings file")} and ${countNoun(input.contextFiles, "instruction file")} are in use.`;
	if (input.providersReady === 0 || !input.main) {
		return `Not ready: no model provider has credentials, so nothing can run yet. Connect one with /login (or an API-key environment variable), then rerun ${doctorAgain()}. ${config}`;
	}
	const roles = `Main model ${modelSpec(input.main)}${input.subagent ? `, subagents on ${modelSpec(input.subagent)}` : ""}${input.classifier ? `, auto-mode classifier ${modelSpec(input.classifier)}` : ""}.`;
	if (!input.ready) return `${countNoun(errors, "problem")} need${errors === 1 ? "s" : ""} attention (listed at the bottom). ${roles} ${config}`;
	const tail = warnings ? `${countNoun(warnings, "warning")} below; none blocks a session.` : "No issues found.";
	return `Ready. ${roles} ${config} ${tail}`;
}

/** The extension's own version — the app overrides it with *_VERSION (lockstep releases). */
export function productVersion(env: NodeJS.ProcessEnv = process.env): string {
	return env[VERSION_VAR] ?? extensionVersion();
}

/** What the settings ask of the command sandbox, for the dependency check. */
function sandboxAsked(cwd: string, home: string): { enabled: boolean; required: boolean; usernsRestricted: boolean } {
	const settings = loadSandboxSettings(cwd, home);
	// The dependency check reads the kernel switch on Linux only, and it exists nowhere else.
	return { enabled: settings.enabled, required: settings.failIfUnavailable, usernsRestricted: usernsRestricted() };
}

/** The shell tools exactly as a session resolves them (tools/bash/index.ts, tools/powershell/index.ts). */
export function resolveShells(procEnv: NodeJS.ProcessEnv, home: string, platform: string): ShellsInput {
	const plat = platform as NodeJS.Platform;
	const bash = resolveBashSpawn({ env: procEnv, settingsEnv: readSettingsEnv(home) });
	const powershell = resolvePowerShellSpawn({ platform: plat, env: procEnv });
	const policy = shellToolPolicy({ platform: plat, env: procEnv, bash: !!bash.spawn, powershell: !!powershell });
	return {
		bash: bash.spawn?.shell,
		bashWarning: bash.warning,
		powershell: powershell?.shell,
		powershellWanted: policy.powershellWanted,
		bashExpected: policy.bashExpected,
		primary: policy.primary,
		notices: policy.notices,
		switchVar: policy.switchVar,
	};
}
