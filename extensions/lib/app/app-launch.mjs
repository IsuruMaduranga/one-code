/**
 * The bundled app's process environment: where its pi state lives, how it was
 * installed, and what a child process may inherit. Shared by the launcher
 * (app/bin.mjs, which applies it before pi loads) and by every extension spawn
 * site (childProcessEnv). Plain JS with no pi imports, like update-check.mjs:
 * the launcher loads it from the extension package on bare Node.
 *
 * The app owns its pi directory unconditionally. A user-exported
 * `PI_CODING_AGENT_DIR` belongs to the user's own pi, so adopting it would
 * register One Code into that pi's settings and turn every plain `pi` run into
 * One Code. `ONECODE_AGENT_DIR` is the app's own knob.
 *
 * The variables the launcher sets describe the app process only. A `pi` a user
 * or the model starts from inside a session must see the user's own values, so
 * the launcher records what each variable held before (`ONECODE_LAUNCHER_ENV`)
 * and childProcessEnv restores that for every spawned command. A nested
 * `onecode` then re-derives its own values from a clean slate.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { brand, envName, expandHomeDir, productBrand, productStateDir } from "../profile/brand.mjs";

/** The app-only override for the app's pi agent directory. */
export const APP_AGENT_DIR_VAR = envName("AGENT_DIR");
/** JSON of each launcher variable's value before the launcher set it (null: unset). */
export const LAUNCHER_ENV_VAR = envName("LAUNCHER_ENV");
/** Where the launcher publishes how the app was installed (lib/app/update-check.mjs reads it). */
export const INSTALL_METHOD_VAR = envName("INSTALL_METHOD");
/** The variable the launcher passes the app's version in: its presence is how the base tells the bundled app from a plain pi package. */
export const VERSION_VAR = envName("VERSION");
/** pi's variable for where session transcripts are kept and looked up. */
export const SESSION_DIR_VAR = "PI_CODING_AGENT_SESSION_DIR";
/**
 * Whether the profile in force keeps its own transcripts: a product profile
 * with a state folder of its own (`.qa` beside the product's). Sign-in and
 * the model list stay in the product's agent directory; the transcripts go
 * to the profile's folder, so one profile's sessions are never listed or
 * resumed under another.
 */
export const OWN_SESSIONS = brand.stateDir !== productBrand.stateDir;
/** The variables the launcher sets for its own process. */
export const LAUNCHER_VARS = ["PI_CODING_AGENT_DIR", "PI_SKIP_VERSION_CHECK", VERSION_VAR, INSTALL_METHOD_VAR, ...(OWN_SESSIONS ? [SESSION_DIR_VAR] : [])];

/** Where the profile in force keeps its transcripts when it keeps its own: `<its state folder>/sessions`. pi files every project's sessions there and lists them by working directory. */
export function profileSessionDir(env = process.env, home = homedir()) {
	return join(productStateDir(env, home), "sessions");
}

/**
 * The app's pi agent directory: `ONECODE_AGENT_DIR`, else `~/.onecode/agent`. Never `PI_CODING_AGENT_DIR`.
 * It sits in the product's own folder whichever profile runs, so every
 * profile of a product shares one sign-in and model list. A product profile
 * with its own state folder keeps its transcripts there (`OWN_SESSIONS`).
 */
export function appAgentDir(env = process.env, home = homedir()) {
	const moved = env[APP_AGENT_DIR_VAR];
	return moved ? expandHomeDir(moved, home) : join(home, productBrand.stateDir, "agent");
}

/**
 * How the app was installed, from the real path of its bin. Only a Homebrew
 * formula install lives in the formula's keg (`<prefix>/Cellar/onecode/<v>/…`);
 * `npm install -g` under Homebrew's own Node lands in `<prefix>/lib/node_modules`,
 * which is an npm install and upgrades with npm.
 */
export function installMethodFor(binRealPath) {
	const formula = brand.packages.homebrewFormula;
	if (!formula) return "npm";
	return String(binRealPath ?? "").replaceAll("\\", "/").includes(`/Cellar/${formula}/`) ? "brew" : "npm";
}

/**
 * Set the launcher variables on `env` (process.env in the launcher), after
 * recording what each held, and return the app's agent directory. A record
 * already present is kept, so a second application in one process cannot
 * overwrite the user's values with the app's.
 */
export function applyLauncherEnv(env, { home = homedir(), appVersion, installMethod }) {
	if (env[LAUNCHER_ENV_VAR] === undefined) {
		const before = {};
		for (const name of LAUNCHER_VARS) before[name] = env[name] ?? null;
		env[LAUNCHER_ENV_VAR] = JSON.stringify(before);
	}
	const agentDir = appAgentDir(env, home);
	env.PI_CODING_AGENT_DIR = agentDir;
	if (OWN_SESSIONS) env[SESSION_DIR_VAR] = profileSessionDir(env, home);
	env.PI_SKIP_VERSION_CHECK = "1"; // the app ships its own update check
	// pi 1.7.0 reports a resume command to a terminal that sets this token, and it
	// names plain `pi` on the app's state, not the app: no report until the app has one.
	delete env.OSC7577_TOKEN;
	env[VERSION_VAR] = appVersion; // the banner shows the app version
	env[INSTALL_METHOD_VAR] = installMethod;
	return agentDir;
}

/**
 * `args` without `--agent-dir <dir>`. pi takes the pair out before its parser
 * runs (pi 1.7.0, cli/agent-dir-arg.ts), whatever the next argument is, and
 * leaves everything after `--` alone; this does the same. The app drops the
 * pair before pi sees it: pi would set the agent directory again after the
 * app did (`applyLauncherEnv`), to one whose settings do not load the app's
 * extensions. The extension's own flag readers use it too
 * (lib/profile/pi-tool-flags.ts).
 */
export function withoutAgentDir(args) {
	const rest = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") return [...rest, ...args.slice(i)];
		if (args[i] === "--agent-dir") i++;
		else rest.push(args[i]);
	}
	return rest;
}

/**
 * pi's settings for an agent directory that has none yet. Thinking collapsed
 * and prose flush with the tool rows are One Code's look, and pi reads its
 * settings before any extension loads, so the branding extension's own
 * defaults reach only the second session: seeding them makes the first one
 * match. The pad travels with the assistant marker, as it does there.
 */
export function firstRunSettings(theme, env = process.env) {
	const flushProse = env[envName("NO_ASSISTANT_MARKER")] === "1" ? {} : { outputPad: 0 };
	return { theme, quietStartup: true, tuiMode: "fullscreen", hideThinkingBlock: true, ...flushProse };
}

/**
 * pi's `packages` setting with the extension package registered at `corePath`,
 * and whether that changed it. An entry of ours is any path ending in
 * `/node_modules/<the extension package>`: a stale one, from another npm root,
 * is replaced, not accumulated. The user's own packages stay as they are, and
 * so do the resources the user turned off in ours with `<bin> config`: pi
 * keeps those as filters on the entry (`{ source, themes: ["-…"] }`).
 */
export function withExtensionRegistered(packages, corePath) {
	const current = Array.isArray(packages) ? packages : [];
	const sourceOf = (entry) => (typeof entry === "string" ? entry : entry?.source);
	const isOurs = (entry) => {
		const source = sourceOf(entry);
		return typeof source === "string" && (source === corePath || source.replaceAll("\\", "/").endsWith(`/node_modules/${brand.packages.extension}`));
	};
	const filtered = current.findLast((entry) => typeof entry === "object" && isOurs(entry));
	const next = [...current.filter((entry) => !isOurs(entry)), filtered ? { ...filtered, source: corePath } : corePath];
	return { packages: next, changed: current.length !== next.length || current.some((entry, i) => sourceOf(entry) !== sourceOf(next[i])) };
}

/**
 * The environment for a spawned command: `env` with the launcher variables put
 * back to the user's own values and the record removed. Outside the app (no
 * record) it is `env` itself, untouched. A record that does not parse drops the
 * launcher variables: a child of the app must never inherit the app's state.
 * Names match case-insensitively on Windows, where the environment does.
 */
export function childProcessEnv(env = process.env, platform = process.platform) {
	const record = env[LAUNCHER_ENV_VAR];
	if (record === undefined) return env;
	let before = {};
	try {
		const parsed = JSON.parse(record);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) before = parsed;
	} catch {
		// Unparseable: every launcher variable is dropped below.
	}
	const names = [LAUNCHER_ENV_VAR, ...LAUNCHER_VARS];
	const fold = platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
	const drop = new Set(names.map(fold));
	const out = {};
	for (const [key, value] of Object.entries(env)) {
		if (!drop.has(fold(key))) out[key] = value;
	}
	for (const name of LAUNCHER_VARS) {
		const value = before[name];
		if (typeof value === "string") out[name] = value;
	}
	return out;
}
