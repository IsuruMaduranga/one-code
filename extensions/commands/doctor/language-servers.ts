/** Check the built-in language servers that the editor would use in this project. */
import { type Dirent, existsSync, readdirSync, type Stats, statSync } from "node:fs";
import { delimiter, extname, join, resolve } from "node:path";
import { childProcessEnv } from "../../lib/app/app-launch.mjs";
import { relativeDisplayPath } from "../../lib/profile/paths.ts";
import { activeProfile } from "../../lib/profile/profile.ts";
import { whichOnPath } from "../../lib/shell-run/which.ts";
import { serverInstallHint } from "../../tools/lsp/install-hints.ts";
import { loadPluginRouting, type ResolvedPluginServer } from "../../tools/lsp/plugin-servers.ts";
import { LANGUAGE_BY_EXTENSION, rootForRoute, routeForExtension, SERVERS, TYPESCRIPT_PROJECT_INSTALL, typescriptPreflight } from "../../tools/lsp/servers.ts";
import { lspResultText } from "../../tools/lsp/text.ts";
import type { DependencyCheck, DependencyInput, DependencyReport } from "./dependencies.ts";
import type { Finding } from "./report.ts";

const SCAN_SKIP = new Set(["node_modules", "vendor", "dist", "build", "out", "target", "venv", "env", "__pycache__", "coverage"]);
const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_ENTRIES = 5000;

/** Keep one source per directory and suffix. Files with the same route in a directory have the same root. */
function scanSources(cwd: string, extensions: ReadonlySet<string>) {
	const sources = new Map<string, Map<string, string>>();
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
			if (entry.name.startsWith(".") || SCAN_SKIP.has(entry.name)) continue;
			let target: Dirent | Stats = entry;
			if (entry.isSymbolicLink()) {
				try {
					target = statSync(join(dir, entry.name));
				} catch {
					partial = true;
					continue;
				}
			}
			if (target.isDirectory()) {
				// A linked package can contain sources outside this walk, including a link back here.
				if (entry.isDirectory() && depth < SCAN_MAX_DEPTH && remaining) walk(join(dir, entry.name), depth + 1);
				else partial = true;
				continue;
			}
			if (!target.isFile()) continue;
			const extension = extname(entry.name).toLowerCase();
			if (!extensions.has(extension)) continue;
			let files = sources.get(extension);
			if (!files) {
				files = new Map();
				sources.set(extension, files);
			}
			if (!files.has(dir)) files.set(dir, join(dir, entry.name));
		}
	}
	walk(cwd, 0);
	return { sources, partial };
}

interface ServerUse {
	command: string;
	family: string;
	language?: string;
	/** File suffixes when a language ID alone would include a different server's files. */
	extensions: string[];
	roots: Set<string>;
	canServe: boolean;
	configured?: { name: string; root: string; env: NodeJS.ProcessEnv };
}

function serverUses(cwd: string, plugins: ReadonlyMap<string, ResolvedPluginServer>) {
	const profiles = activeProfile().languageServers;
	const extensions = new Set([...Object.keys(LANGUAGE_BY_EXTENSION), ...plugins.keys(), ...profiles.flatMap((server) => Object.keys(server.languageByExtension))]);
	const { sources, partial } = scanSources(cwd, extensions);
	const routes = Array.from(extensions, (ext) => ({ ext, route: routeForExtension(ext, plugins, profiles)! }));
	const uses: ServerUse[] = [];
	for (const command of new Set(Object.values(SERVERS).map((server) => server.command))) {
		const family = Object.keys(SERVERS).filter((id) => SERVERS[id].command === command).join("/");
		const builtin: ServerUse = { command, family, roots: new Set(), extensions: [], canServe: false };
		const configured = new Map<string, ServerUse>();
		const directories = new Set<string>();
		let marker: string | undefined;
		const overriddenLanguages = new Set<string>();
		const builtinExtensions: string[] = [];
		let overriddenSource = false;
		for (const { ext, route } of routes) {
			const language = LANGUAGE_BY_EXTENSION[ext];
			const files = sources.get(ext);
			if (route.kind === "builtin") {
				if (route.config.command !== command) continue;
				builtin.canServe = true;
				builtinExtensions.push(ext);
				if (!marker && route.config.rootMarkers.some((name) => existsSync(join(cwd, name)))) marker = language;
				if (!files) continue;
				builtin.language ??= language;
				builtin.extensions.push(ext);
				if (command === SERVERS.typescript.command) {
					for (const [dir, file] of files) {
						if (directories.has(dir)) continue;
						directories.add(dir);
						builtin.roots.add(rootForRoute(route, file, cwd));
					}
				}
				continue;
			}
			if (SERVERS[language]?.command === command) {
				overriddenLanguages.add(language);
				if (files) overriddenSource = true;
			}
			// A configured server can use a shipped executable for any suffix, with its own PATH and root.
			if (!files || route.server.command !== command) continue;
			const name = route.kind === "plugin" ? route.server.key : `profile:${route.server.name}`;
			for (const file of files.values()) {
				const root = rootForRoute(route, file, cwd);
				const key = JSON.stringify([name, root]);
				let use = configured.get(key);
				if (!use) {
					use = { command, family, language: route.server.languageByExtension[ext], extensions: [], roots: new Set([root]), canServe: true, configured: { name, root, env: route.server.env } };
					configured.set(key, use);
				}
				if (!use.extensions.includes(ext)) use.extensions.push(ext);
			}
		}
		// Keep marker-only projects. When a family has overrides, actual source routes take precedence.
		if (marker && (!overriddenLanguages.size || (!builtin.language && !overriddenSource && !partial))) builtin.language = marker;
		if (!builtin.language || !overriddenLanguages.has(builtin.language)) builtin.extensions = [];
		else if (!builtin.extensions.length) builtin.extensions = builtinExtensions.filter((ext) => LANGUAGE_BY_EXTENSION[ext] === builtin.language);
		if (partial && !configured.size) {
			builtin.canServe ||= routes.some(({ route }) => route.kind !== "builtin" && route.server.command === command);
		}
		if (builtin.language || !configured.size || (partial && builtin.canServe)) uses.push(builtin);
		uses.push(...configured.values());
	}
	return { uses, partial };
}

export function projectLanguages(cwd: string): string[] {
	return serverUses(cwd, new Map()).uses.flatMap((use) => use.language ? [use.language] : []);
}

function checkCompilers(cwd: string, roots: Set<string>, named: boolean, check: DependencyCheck, findings: Finding[]) {
	if (!roots.size) roots.add(cwd); // A root marker with no detected source.
	const missing: string[] = [];
	const incomplete: string[] = [];
	for (const root of roots) {
		const failure = typescriptPreflight(root);
		if (!failure) continue;
		if (root === cwd && roots.size === 1 && !named) {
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

export function checkLanguageServers({ cwd, env, platform = process.platform, enabledPlugins = [], lspRoutes }: DependencyInput): Pick<DependencyReport, "checks" | "findings"> {
	const plugins = lspRoutes ?? loadPluginRouting(enabledPlugins, env).byExtension;
	const { uses, partial } = serverUses(cwd, plugins);
	const checks: DependencyCheck[] = [];
	const findings: Finding[] = [];
	for (const { command, family, language, extensions, roots, canServe, configured } of uses) {
		const path = configured ? configuredExecutable(command, configured, env, platform) : whichOnPath(command, env, platform);
		const need = language ? "project" : partial && canServe ? "unknown" : "unused";
		const files = extensions.length ? extensions.join(" or ") : language;
		let scope = language ? " (this project)" : "";
		if (partial) scope = need === "unknown"
			? " (partial project scan, executable checked on the doctor's PATH). Run the doctor in unchecked packages."
			: " (partial project scan)";
		const owner = configured ? `${configured.name} in ${JSON.stringify(relativeDisplayPath(cwd, configured.root) || ".")}` : undefined;
		const hint = serverInstallHint(command, platform);
		const check: DependencyCheck = {
			name: command, found: !!path, path, need,
			reason: `lsp_diagnostics for ${owner ? `${files} files using ${owner}` : family}${scope}`,
			hint: owner ? undefined : hint,
		};
		checks.push(check);
		if (!language) continue;
		if (!path) {
			if (owner) {
				check.warning = `${command} is not installed for ${owner}. Make it available on that server's PATH.`;
				findings.push({ level: "warn", text: check.warning });
			} else {
				findings.push({
					level: "warn",
					text: `${command} is not installed, so the model gets no language-server diagnostics after editing ${files} files here.`,
					fix: hint ? `Install it with: ${hint}` : "Install it and make sure it is on your PATH.",
				});
			}
		} else if (command === SERVERS.typescript.command) {
			checkCompilers(cwd, roots, partial || !!owner, check, findings);
		}
	}
	return { checks, findings };
}

/** A configured server launches with its own environment and working directory. */
function configuredExecutable(command: string, configured: NonNullable<ServerUse["configured"]>, env: NodeJS.ProcessEnv, platform: string) {
	const searchEnv = { ...childProcessEnv(env), ...configured.env };
	if (platform !== "win32" && searchEnv.PATH !== undefined) {
		searchEnv.PATH = searchEnv.PATH.split(delimiter).map((dir) => resolve(configured.root, dir)).join(delimiter);
	}
	return whichOnPath(command, searchEnv, platform);
}
