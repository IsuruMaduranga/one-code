/**
 * Minimal `which` (pure apart from the access check): the first PATH entry
 * holding an executable of that name, with Windows `PATHEXT` honoured. Shared
 * by the doctor's dependency checks and the shell resolvers
 * (lib/shell-run/shell-spawn.ts) so "is this on PATH" has one answer.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";

export function whichOnPath(command: string, env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined {
	if (!command) return undefined;
	// Windows resolves `foo` to `foo.exe`/`foo.cmd` whether or not a directory is
	// spelled (`node_modules/.bin/tsserver` is `…\tsserver.cmd` on disk), so the
	// extension list applies to both forms; elsewhere only the literal name counts.
	// Prefer an explicitly named PATHEXT file. Keep other explicit extensions
	// as a last resort, e.g. a .cmd named on a machine with a custom PATHEXT.
	// An extensionless npm shim is a POSIX script that Windows cannot start.
	const extensions = platform === "win32" ? (envVar(env, "PATHEXT") ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [];
	if (platform !== "win32" || extensions.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()))) {
		extensions.unshift("");
	} else if (win32.extname(command)) {
		extensions.push("");
	}
	if (command.includes("/") || command.includes("\\")) {
		return extensions.map((ext) => command + ext).find(isExecutable);
	}
	for (const dir of (envVar(env, "PATH") ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const ext of extensions) {
			const candidate = join(dir, command + ext);
			if (isExecutable(candidate)) return candidate;
		}
	}
	return undefined;
}

/**
 * Read an environment variable by name regardless of the key's case. Windows
 * spells it `Path`; `process.env` itself answers `env.PATH` there because it
 * is a case-insensitive proxy, but a spread copy (`{ ...process.env, ...extra }`,
 * the shape every spawn with its own variables builds) is a plain object and
 * `copy.PATH` is undefined — so the lookup silently found nothing.
 */
export function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const direct = env[name];
	if (direct !== undefined) return direct;
	const upper = name.toUpperCase();
	for (const key of Object.keys(env)) {
		if (key.toUpperCase() === upper) return env[key];
	}
	return undefined;
}

export function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}
