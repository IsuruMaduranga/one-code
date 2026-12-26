/**
 * Resolve a file tool's `path` argument exactly as pi's own file tools do
 * (pi-coding-agent's `core/tools/path-utils.js` over `utils/paths.js`),
 * vendored because the package does not export it. Anything that reasons
 * about the file a pi tool will touch (the permission rules, the file
 * tracker's read-before-write and stale-edit guards, our notebook tool, the
 * worktree rewrite of relative paths) must land on the same file, or a
 * spelling pi accepts (`~/x`, `file:///…`, a non-breaking space, Git Bash's
 * `/c/…` on Windows) slips past the guard (TOOLS-REVIEW-2026-09-26 M1).
 * Pure: no pi imports.
 *
 * On every pi: on Windows a Git Bash/MSYS/Cygwin/WSL drive path becomes
 * `C:\…`, `~` and `~/` expand to the home directory (and `~\` on Windows), a
 * `file://` URL becomes its path, and a relative result resolves against
 * `cwd`. Before that, pi reads the spelling itself in one of two ways:
 *
 * - **Through pi 1.10**, Unicode spaces fold to a plain space and one leading
 *   `@` is dropped.
 * - **Since pi 1.11** (findings §123), the path is taken as written. A tool
 *   that needs an existing entry (every one but `write`) then tries other
 *   spellings, in pi's order, and takes the first that names one: the macOS
 *   forms (a narrow no-break space before AM/PM, decomposed accents, a curly
 *   apostrophe), then the same with Unicode spaces as plain ones.
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, TESTED_PI_MIN } from "../app/pi-version.ts";
import { expandHomeDir } from "../profile/brand.mjs";
import { processState } from "../profile/process-state.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Which of the two readings the process's pi uses. A process slot: every extension file evaluates its own copy of this module. */
const reading = () => processState("tool-path:reading", () => ({ asWritten: true }));

/**
 * Set the reading from the running pi's version. The permissions extension
 * does it as it loads: no session runs without it, and child sessions share
 * the process. Unset, the reading is the tested pi's, and so it is for a
 * version that cannot be parsed or is below the supported minimum: pi says
 * `0.0.0` when it cannot read its own package.json.
 */
export function readToolPathsAsPi(piVersion: string): void {
	const atLeast = (version: string) => (compareVersions(piVersion, version) ?? 0) >= 0;
	reading().asWritten = atLeast("1.11.0") || !atLeast(TESTED_PI_MIN);
}

/** pi's `normalizeWindowsShellPath`: `/c/x`, `/mnt/c/x`, `/cygdrive/c/x` to `C:\x`. */
function windowsShellPath(path: string): string {
	if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path;
	const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return path;
	return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

/** pi's `variants`: a path and the spellings macOS gives names a model types otherwise. */
function macSpellings(path: string): string[] {
	const decomposed = path.normalize("NFD");
	return [path, path.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, path.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
}

/** pi's `forms`: as many for every path, in the same order, so a URL's names vary together. */
const spellingsOf = (path: string): string[] => [...macSpellings(path), ...macSpellings(path.replace(UNICODE_SPACES, " "))];

/** pi's `urlForms`: the spellings of a `file://` URL's decoded names, each written back as a URL. */
function urlSpellings(href: string): string[] {
	try {
		const url = new URL(href);
		const names = url.pathname.split("/").map((name) => spellingsOf(decodeURIComponent(name)));
		return names[0].map((_, form) => {
			if (names.every((name) => name[form] === name[0])) return href;
			const varied = new URL(url);
			varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
			return varied.href;
		});
	} catch {
		return [href];
	}
}

/**
 * pi's `resolvePath`: an absolute path takes nothing from `cwd`. On Windows
 * that shows: `/etc/hosts` has no drive, and pi reads it on the process's
 * drive, which can differ from the drive of `cwd`.
 */
const place = (path: string, cwd: string): string => (isAbsolute(path) ? resolve(path) : resolve(cwd, path));

/**
 * The spelling of `raw` a tool of pi 1.11 or later opens (its `findFile`):
 * the first one that names an entry, or fails for another reason than
 * absence, else `raw`. A path with one spelling asks the disk nothing.
 */
function spellingOpened(raw: string, cwd: string, options: ToolPathOptions): string {
	const places = new Map<string, string>();
	for (const spelling of raw.startsWith("file://") ? [raw, ...urlSpellings(raw)] : spellingsOf(raw)) {
		const at = place(normalizeToolPath(spelling, options), cwd);
		if (!places.has(at)) places.set(at, spelling);
	}
	if (places.size === 1) return raw;
	for (const [at, spelling] of places) {
		try {
			lstatSync(at);
			return spelling;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return spelling;
		}
	}
	return raw;
}

export interface ToolPathOptions {
	home?: string;
	platform?: NodeJS.Platform;
	/** The tool of the call: `write` creates the path as written, any other looks for the entry. */
	tool?: string;
}

/**
 * `raw` as pi's file tools read it before resolving it against a cwd and
 * before looking for another spelling. Callers that must tell a relative path
 * from an absolute one the way pi will (the worktree rewrite) judge this, not
 * `raw`.
 */
export function normalizeToolPath(raw: string, options: ToolPathOptions = {}): string {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? homedir();
	let path = raw;
	if (!reading().asWritten) {
		path = path.replace(UNICODE_SPACES, " ");
		if (path.startsWith("@")) path = path.slice(1);
	}
	if (platform === "win32") path = windowsShellPath(path);
	const expanded = expandHomeDir(path, home, platform);
	if (expanded !== path) return expanded;
	if (/^file:\/\//.test(path)) {
		// A URL this platform cannot map (`file:///x` on Windows has no drive)
		// stays as written: pi's tool then fails on it, and a guard must not throw.
		try {
			return fileURLToPath(path);
		} catch {
			return path;
		}
	}
	return path;
}

/** {@link normalizeToolPath} of the spelling the tool will open from `cwd`: what a rule on the call's path judges. */
export function openedToolPath(raw: string, cwd: string, options: ToolPathOptions = {}): string {
	const spelling = reading().asWritten && options.tool !== "write" ? spellingOpened(raw, cwd, options) : raw;
	return normalizeToolPath(spelling, options);
}

/** The absolute path a pi file tool resolves `raw` to from `cwd`. */
export function resolveToolPath(raw: string, cwd: string, options: ToolPathOptions = {}): string {
	return place(openedToolPath(raw, cwd, options), cwd);
}
