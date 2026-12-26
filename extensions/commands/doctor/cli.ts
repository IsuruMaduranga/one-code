/**
 * `onecode doctor` — the report without a session, Claude Code's `claude doctor`.
 *
 * The bundled app (app/bin.mjs) loads this file through pi's own TypeScript
 * loader (jiti) and calls `runDoctorCli` before pi's `main()` would ever run,
 * so it works on the machine the doctor exists for: one with no provider yet,
 * where pi's session bootstrap has nothing to start. Reads pi's auth and model
 * files through pi's own `ModelRuntime`/`ModelRegistry` (no network) and pi's
 * saved default model through `SettingsManager`; everything else is the same
 * `buildDoctorReport` the `/doctor` command uses.
 */

import { brand } from "../../lib/profile/brand.mjs";
import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, ModelRegistry, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { keepView, replacedBuiltinsView } from "./builtins.ts";
import { modelSpec } from "../../lib/models/model-policy.ts";
import { productStateDir } from "../../lib/profile/paths.ts";
import { featureEnabled, profileSummary } from "../../lib/profile/profile.ts";
import { loadPermissionSettings } from "../../lib/rules/settings.ts";
import { buildDoctorReport } from "./build.ts";
import { type DoctorReport, renderDoctorText, type SessionView } from "./report.ts";
import { lookupLatestVersion } from "./update-lookup.ts";
import { sourceSwitchStatus } from "../../lib/profile/sources.ts";

export interface DoctorCliOptions {
	agentDir: string;
	cwd: string;
	home: string;
	env: NodeJS.ProcessEnv;
	version: string;
	install: "app" | "pi-package";
	piVersion?: string;
	/** Report width; defaults to the terminal's columns, else 100. */
	columns?: number;
	/** Skip the registry version lookup (tests). */
	network?: boolean;
}

/** Build the report headlessly. Exported separately so tests can inspect the structure. */
export async function collectDoctorCliReport(options: DoctorCliOptions): Promise<DoctorReport> {
	const { agentDir, cwd, home, env } = options;
	// The registry lookup (network, up to 3s) overlaps the local runtime load.
	const latestPending = options.network === false ? undefined : lookupLatestVersion({ install: options.install, current: options.version, env });
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
	const registry = new ModelRegistry(runtime);
	const settings = SettingsManager.create(cwd, agentDir);

	const available = registry.getAvailable();
	const defaultProvider = settings.getDefaultProvider();
	const defaultModel = settings.getDefaultModel();
	const saved = defaultProvider && defaultModel ? registry.find(defaultProvider, defaultModel) : undefined;
	// pi starts on the saved default only while its provider has credentials (its findInitialModel).
	const session: SessionView =
		saved && registry.hasConfiguredAuth(saved)
			? { model: saved, modelSource: "default-setting" }
			: available[0]
				? { model: available[0], modelSource: "first-available", ...(saved ? { unusableDefault: modelSpec(saved) } : {}) }
				: { modelSource: "none" };
	const level = (session.model && settings.getModelThinkingLevel(session.model.provider, session.model.id)) ?? settings.getDefaultThinkingLevel();
	// pi moves a level the model does not have to the nearest one it has.
	session.thinkingLevel = session.model && level ? clampThinkingLevel(session.model, level) : level;
	const permissions = loadPermissionSettings(cwd, home);
	session.permission = {
		mode: permissions.defaultMode ?? "auto",
		source: permissions.defaultMode ? "permissions.defaultMode in settings" : `${brand.name}'s default`,
	};

	const latest = await latestPending;
	return buildDoctorReport({
		env: {
			cwd,
			home,
			agentDir,
			stateDir: productStateDir(env, home),
			profile: profileSummary(home),
			sources: sourceSwitchStatus(home, env),
			env,
			platform: process.platform,
			arch: process.arch,
			nodeVersion: process.versions.node,
			productVersion: options.version,
			install: options.install,
			piVersion: options.piVersion,
			replacedBuiltins: replacedBuiltinsView(options.piVersion, () => settings, { agentDir, cwd }),
			compactionKeep: keepView(() => settings, { agentDir, cwd }),
			piConfigDirName: CONFIG_DIR_NAME,
			latest,
		},
		registry: {
			all: registry.getAll(),
			available,
			authStatus: (provider) => registry.getProviderAuthStatus(provider),
			displayName: (provider) => registry.getProviderDisplayName(provider),
		},
		session,
	});
}

/** Print the report; exit code 1 when an error-level finding means a session cannot work yet. */
export async function runDoctorCli(options: DoctorCliOptions, write: (text: string) => void = (text) => process.stdout.write(text)): Promise<number> {
	const report = await collectDoctorCliReport(options);
	const width = options.columns ?? process.stdout.columns ?? 100;
	write(`${renderDoctorText(report, Math.max(60, Math.min(width, 120)))}\n\n`);
	// A product that turns the doctor feature off has no /doctor to point at.
	if (featureEnabled("doctor")) {
		const where = options.install === "app" ? brand.bin : "a pi session";
		write(`For a full setup checkup that can also fix issues, run /doctor inside ${where}.\n`);
		write("Inside a session, /doctor report shows this report alone.\n");
	}
	return report.findings.some((finding) => finding.level === "error") ? 1 : 0;
}
