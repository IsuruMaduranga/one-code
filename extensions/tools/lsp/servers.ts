/**
 * Language and server detection (pure).
 *
 * The server command table follows the one in the MIT-licensed
 * `pi-lsp-extension` package, which is a good curated starting point.
 */

import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { LspFailure } from "./text.ts";
import { ancestorDirs } from "../../lib/context/instructions.ts";
import type { ResolvedLanguageServer } from "../../lib/profile/language-servers.ts";
import type { ResolvedPluginServer } from "./plugin-servers.ts";

export interface ServerConfig {
	command: string;
	args: string[];
	/** Client identity shared by several document languages. Defaults to the language ID. */
	sharedId?: string;
	/** Files that mark the project root for this language. */
	rootMarkers: string[];
}

export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
	".ts": "typescript",
	".tsx": "typescriptreact",
	".mts": "typescript",
	".cts": "typescript",
	".js": "javascript",
	".jsx": "javascriptreact",
	".mjs": "javascript",
	".cjs": "javascript",
	".py": "python",
	".pyi": "python",
	".go": "go",
	".rs": "rust",
	".java": "java",
};

const TYPESCRIPT_SERVER: ServerConfig = {
	command: "typescript-language-server",
	args: ["--stdio"],
	rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
	sharedId: "typescript",
};

export const SERVERS: Record<string, ServerConfig> = {
	typescript: TYPESCRIPT_SERVER,
	typescriptreact: TYPESCRIPT_SERVER,
	javascript: TYPESCRIPT_SERVER,
	javascriptreact: TYPESCRIPT_SERVER,
	python: { command: "pyright-langserver", args: ["--stdio"], rootMarkers: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"] },
	go: { command: "gopls", args: ["serve"], rootMarkers: ["go.mod", "go.work"] },
	rust: { command: "rust-analyzer", args: [], rootMarkers: ["Cargo.toml"] },
	java: { command: "jdtls", args: [], rootMarkers: ["pom.xml", "build.gradle", "build.gradle.kts"] },
};

export function languageIdForPath(path: string): string | undefined {
	return LANGUAGE_BY_EXTENSION[extname(path).toLowerCase()];
}

function builtinForExtension(extension: string): { languageId: string; config: ServerConfig } | undefined {
	const languageId = LANGUAGE_BY_EXTENSION[extension];
	if (!languageId) return undefined;
	const config = SERVERS[languageId];
	return config ? { languageId, config } : undefined;
}

export function serverForPath(path: string) {
	return builtinForExtension(extname(path).toLowerCase());
}

/** Select the editor's server for a lowercase file extension, including the leading dot. */
export function routeForExtension(
	extension: string,
	plugins: ReadonlyMap<string, ResolvedPluginServer>,
	profileServers: readonly ResolvedLanguageServer[],
) {
	const plugin = plugins.get(extension);
	if (plugin) return { kind: "plugin" as const, server: plugin };
	const profile = profileServers.find((server) => server.languageByExtension[extension] !== undefined);
	if (profile) return { kind: "profile" as const, server: profile };
	const builtin = builtinForExtension(extension);
	if (builtin) return { kind: "builtin" as const, ...builtin };
}

export type ServerRoute = NonNullable<ReturnType<typeof routeForExtension>>;

/** The directory the selected server uses to launch and resolve project dependencies. */
export function rootForRoute(route: ServerRoute, file: string, cwd: string): string {
	if (route.kind === "plugin") return route.server.workspaceFolder ?? cwd;
	const markers = route.kind === "profile" ? route.server.rootMarkers : route.config.rootMarkers;
	return markers.length ? findProjectRoot(file, markers, cwd) : cwd;
}

/** Nearest ancestor directory containing one of the language's root markers. */
export function findProjectRoot(startPath: string, markers: string[], fallback: string): string {
	let dir = dirname(startPath);
	while (true) {
		if (markers.some((marker) => existsSync(join(dir, marker)))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return fallback;
		dir = parent;
	}
}

/**
 * The TypeScript install typescript-language-server will use for `root`: the
 * nearest `node_modules/typescript` from the project root upward (the server
 * resolves `typescript` the way Node does, so a monorepo's root install
 * counts), or undefined when there is none. A global `npm i -g typescript`
 * is never found — npm does not put global siblings on each other's
 * resolution path (verified 2026-09-19 on macOS and Ubuntu, findings §23).
 */
export function findTypescript(root: string): string | undefined {
	return ancestorDirs(root)
		.reverse()
		.map((dir) => join(dir, "node_modules", "typescript"))
		.find((candidate) => existsSync(candidate));
}

/** The one way to give typescript-language-server a TypeScript it will use: 5.x in the project (findings §23). */
export const TYPESCRIPT_PROJECT_INSTALL = "npm install -D typescript@5";

/**
 * Say up front why typescript-language-server cannot analyse `root`, instead
 * of surfacing the server's own initialize failure: no TypeScript reachable
 * from the project (the server does not use a global one), or a TypeScript 7
 * whose native compiler dropped the `lib/tsserver.js` the server requires.
 */
export function typescriptPreflight(root: string): LspFailure | undefined {
	const typescript = findTypescript(root);
	if (!typescript) return { kind: "noTypescript", install: TYPESCRIPT_PROJECT_INSTALL };
	if (existsSync(join(typescript, "lib", "tsserver.js"))) return undefined;
	return { kind: "noTsserver", install: TYPESCRIPT_PROJECT_INSTALL };
}
