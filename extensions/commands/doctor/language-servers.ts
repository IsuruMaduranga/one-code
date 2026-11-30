/** Check the built-in language servers that the editor would use in this project. */
import { type Dirent, existsSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { relativeDisplayPath } from "../../lib/profile/paths.ts";
import { activeProfile } from "../../lib/profile/profile.ts";
import { whichOnPath } from "../../lib/shell-run/which.ts";
import { serverInstallHint } from "../../tools/lsp/install-hints.ts";
import { loadPluginRouting, type PluginServerSource } from "../../tools/lsp/plugin-servers.ts";
import { findProjectRoot, LANGUAGE_BY_EXTENSION, routeForExtension, SERVERS, TYPESCRIPT_PROJECT_INSTALL, typescriptPreflight } from "../../tools/lsp/servers.ts";
import { lspResultText } from "../../tools/lsp/text.ts";
import type { DependencyCheck, DependencyInput, DependencyReport } from "./dependencies.ts";
import type { Finding } from "./report.ts";

const SCAN_SKIP = new Set(["node_modules", "vendor", "dist", "build", "out", "target", "venv", "env", "__pycache__", "coverage"]);
const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_ENTRIES = 5000;

function scanProjects(cwd: string, enabledPlugins: readonly PluginServerSource[], env: NodeJS.ProcessEnv) {
	const plugins = loadPluginRouting(enabledPlugins, env).byExtension;
	const profiles = activeProfile().languageServers;
	const builtinLanguages = new Map<string, string>();
	const overriddenCommands = new Set<string>();
	for (const [extension, languageId] of Object.entries(LANGUAGE_BY_EXTENSION)) {
		const route = routeForExtension(extension, plugins, profiles);
		if (route?.kind === "builtin") builtinLanguages.set(extension, route.languageId);
		else overriddenCommands.add(SERVERS[languageId].command);
	}

	const markerLanguages = new Map<string, string>();
	for (const languageId of new Set(builtinLanguages.values())) {
		const { command, rootMarkers } = SERVERS[languageId];
		if (!markerLanguages.has(command) && rootMarkers.some((marker) => existsSync(join(cwd, marker)))) markerLanguages.set(command, languageId);
	}
	const languages = new Map<string, string>();
	const typescriptSources = new Map<string, string>(); // One root lookup per directory containing a built-in TypeScript source.
	let remaining = SCAN_MAX_ENTRIES;
	let partial = false;
	function walk(dir: string, depth: number) {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			partial = true;
			return;
		}
		for (const entry of entries) {
			if (!remaining) {
				partial = true;
				break;
			}
			remaining--;
			if (entry.name.startsWith(".")) continue;
			if (entry.isDirectory()) {
				if (SCAN_SKIP.has(entry.name)) continue;
				if (depth < SCAN_MAX_DEPTH && remaining) walk(join(dir, entry.name), depth + 1);
				else partial = true;
				continue;
			}
			const extension = extname(entry.name).toLowerCase();
			const languageId = builtinLanguages.get(extension);
			if (!languageId) {
				// A marker must not turn a source served by an override into a built-in requirement.
				const builtin = SERVERS[LANGUAGE_BY_EXTENSION[extension]];
				if (builtin) markerLanguages.delete(builtin.command);
				continue;
			}
			const command = SERVERS[languageId].command;
			if (!languages.has(command)) languages.set(command, languageId);
			if (command === SERVERS.typescript.command && !typescriptSources.has(dir)) typescriptSources.set(dir, join(dir, entry.name));
		}
	}
	walk(cwd, 0);
	for (const [command, languageId] of markerLanguages) {
		// Where a family has an override, prefer its observed sources. An incomplete scan cannot settle an ambiguous marker.
		if (overriddenCommands.has(command) && (languages.has(command) || partial)) continue;
		languages.set(command, languageId);
	}
	return { languages, typescriptSources, partial };
}

export function projectLanguages(cwd: string): string[] {
	return [...scanProjects(cwd, [], process.env).languages.values()];
}

function checkCompilers(cwd: string, sources: Iterable<string>, partial: boolean, check: DependencyCheck, findings: Finding[]) {
	const roots = new Set(Array.from(sources, (file) => findProjectRoot(file, SERVERS.typescript.rootMarkers, cwd)));
	if (!roots.size) roots.add(cwd); // A root marker with no detected source.
	const missing: string[] = [];
	const incomplete: string[] = [];
	for (const root of roots) {
		const failure = typescriptPreflight(root);
		if (!failure) continue;
		if (root === cwd && roots.size === 1 && !partial) {
			findings.push({ level: "warn", text: lspResultText.failure(failure) });
			continue;
		}
		const packages = failure.kind === "noTypescript" ? missing : incomplete;
		packages.push(JSON.stringify(relativeDisplayPath(cwd, root) || "."));
	}
	const problems: string[] = [];
	if (missing.length) problems.push(`No TypeScript installation is reachable from ${missing.sort().join(", ")}.`);
	if (incomplete.length) problems.push(`TypeScript has no lib/tsserver.js for ${incomplete.sort().join(", ")}.`);
	if (!problems.length) return;
	const where = missing.length + incomplete.length === 1 ? "there" : "in each affected package";
	check.warning = `${problems.join(" ")} Run \`${TYPESCRIPT_PROJECT_INSTALL}\` ${where}.`;
	findings.push({ level: "warn", text: check.warning });
}

export function checkLanguageServers({ cwd, env, platform = process.platform, enabledPlugins = [] }: DependencyInput): Pick<DependencyReport, "checks" | "findings"> {
	const { languages, typescriptSources, partial } = scanProjects(cwd, enabledPlugins, env);
	const checks: DependencyCheck[] = [];
	const findings: Finding[] = [];
	const servers = Object.entries(SERVERS);
	for (const command of new Set(servers.map(([, config]) => config.command))) {
		const path = whichOnPath(command, env, platform);
		const language = languages.get(command);
		const family = servers.filter(([, config]) => config.command === command).map(([id]) => id);
		let scope = language ? " (this project)" : "";
		if (partial) scope = " (partial project scan)" + (language ? "" : ". Run the doctor in unchecked packages.");
		const hint = serverInstallHint(command, platform);
		const check: DependencyCheck = {
			name: command,
			found: !!path,
			path,
			need: language ? "project" : partial ? "unknown" : "unused",
			reason: `lsp_diagnostics for ${family.join("/")}${scope}`,
			hint,
		};
		checks.push(check);
		if (!language) continue;
		if (!path) {
			findings.push({
				level: "warn",
				text: `${command} is not installed, so the model gets no language-server diagnostics after editing ${language} files here.`,
				fix: hint ? `Install it with: ${hint}` : "Install it and make sure it is on your PATH.",
			});
		} else if (command === SERVERS.typescript.command) {
			checkCompilers(cwd, typescriptSources.values(), partial, check, findings);
		}
	}
	return { checks, findings };
}
