/**
 * One Code's own update notice and the release facts behind it — shared by
 * the bundled app (app/bin.mjs registers createUpdateCheck as an inline
 * extension) and the doctor (commands/doctor/update-lookup.ts reports the same
 * "newest installable version"). Plain JS with no pi imports: the app loads
 * it from the extension package it depends on, so it must run on bare Node.
 *
 * The notice replaces pi's (suppressed via PI_SKIP_VERSION_CHECK — its
 * endpoint is hardcoded to pi's registry and cannot be pointed at one-code).
 * It mirrors pi's behaviour: entirely non-blocking, and silent on any failure —
 * an update hint must never cost startup time or surface a network error.
 * Honours pi's offline switch (`--offline` sets PI_OFFLINE=1 before extensions
 * load) and runs at most once a day per agent dir, stamped in
 * `<agentDir>/last-update-check` (pi's own check is per session start; a
 * daily cadence spares the registry on every TUI launch). pi's semver helpers
 * are not exported from the package root, so the dotted-numeric compare lives
 * here.
 */

import { promises as fs, readFileSync } from "node:fs";
import { INSTALL_METHOD_VAR } from "./app-launch.mjs";
import { brand, envName } from "../profile/brand.mjs";

export const APP_PACKAGE = brand.packages.app;
export const EXTENSION_PACKAGE = brand.packages.extension;
/** The Homebrew formula, when the product ships one (One Code: IsuruMaduranga/homebrew-one-ai's `onecode`). */
export const HOMEBREW_FORMULA = brand.packages.homebrewFormula;
/** Set to `1`, it turns off the session's update check and the doctor's lookup. */
export const NO_UPDATE_CHECK_VAR = envName("NO_UPDATE_CHECK");
/**
 * How each install method upgrades One Code; the doctor and the update notice
 * quote these. On the user's own pi a bare `pi update` updates pi itself and
 * skips packages, so the package is named.
 */
export const UPGRADE_COMMANDS = {
	npm: `npm install -g ${APP_PACKAGE}`,
	// Without a formula the launcher never reports a brew install (app-launch.mjs installMethodFor).
	brew: HOMEBREW_FORMULA ? `brew upgrade ${HOMEBREW_FORMULA}` : `npm install -g ${APP_PACKAGE}`,
	"pi-package": `pi update npm:${EXTENSION_PACKAGE}`,
};

/**
 * The upgrade command for a running install: the pi package's, or the app's by
 * the install method the launcher published (`ONECODE_INSTALL_METHOD`).
 */
export function upgradeCommandFor(install, env = process.env) {
	if (install !== "app") return UPGRADE_COMMANDS["pi-package"];
	return env[INSTALL_METHOD_VAR] === "brew" ? UPGRADE_COMMANDS.brew : UPGRADE_COMMANDS.npm;
}

/**
 * The registry packument for a package (scoped slash percent-encoded). The
 * full document, not `/latest`: its `time` map dates every version, which
 * the Homebrew rule needs (pickAvailableVersion). ~14 KB for this package.
 */
export function registryPackumentUrl(name) {
	return `https://registry.npmjs.org/${name.replace("/", "%2F")}`;
}

const TIMEOUT_MS = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const CHECK_INTERVAL_MS = DAY_MS;
/**
 * Homebrew's `std_npm_args` passes npm `--min-release-age=1`, so a version
 * becomes brew-installable only a day after its npm publish. A Homebrew user
 * told about a fresher version would run `brew upgrade onecode` and get
 * nothing, so every hint for that install method waits the same day.
 */
export const HOMEBREW_MIN_RELEASE_AGE_MS = DAY_MS;

/**
 * The minimum release age for an install method: a day for Homebrew, none
 * otherwise. `ONECODE_INSTALL_METHOD` is set by the app launcher (app/bin.mjs)
 * from where the binary lives; a plain pi package never sets it.
 */
export function minReleaseAgeFor(env = process.env) {
	return env[INSTALL_METHOD_VAR] === "brew" ? HOMEBREW_MIN_RELEASE_AGE_MS : 0;
}

/** pi's truthy-flag reading for PI_OFFLINE (1/true/yes). */
export function isOffline(env = process.env) {
	return /^(1|true|yes)$/i.test(String(env.PI_OFFLINE ?? "").trim());
}

function parseStamp(contents, now) {
	try {
		const stamp = JSON.parse(contents);
		const last = typeof stamp === "number" ? stamp : stamp.checkedAt; // Older releases wrote only the timestamp.
		const recent = Number.isFinite(last) && now - last >= 0 && now - last < CHECK_INTERVAL_MS;
		return { recent, versions: stamp.versions ?? {} };
	} catch {
		return { recent: false, versions: {} };
	}
}

/** True when the stamp file records a check within the interval; unreadable/missing stamps count as due. */
export function checkedRecently(stampPath, now = Date.now()) {
	try {
		return parseStamp(readFileSync(stampPath, "utf8"), now).recent;
	} catch {
		return false;
	}
}

/** True when `candidate` is a strictly newer x.y.z than `current`. */
export function isNewerVersion(candidate, current) {
	const parse = (v) => {
		const parts = String(v).trim().split(".");
		if (parts.length === 0 || parts.length > 3) return undefined;
		const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
		return nums.some(Number.isNaN) ? undefined : nums;
	};
	const a = parse(candidate);
	const b = parse(current);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return false;
}

/** Stable npm releases have three canonical, safely representable numeric components. */
function releaseVersion(value) {
	if (typeof value !== "string") return undefined;
	const version = value.trim();
	const parts = version.split(".");
	return parts.length === 3 && parts.every((p) => /^(0|[1-9]\d*)$/.test(p) && Number.isSafeInteger(Number(p))) ? version : undefined;
}

/**
 * The newest version in a registry packument worth announcing, or undefined.
 * With no minimum age this is `dist-tags.latest` (what `npm install -g`
 * fetches). With one, it is the newest plain x.y.z version whose `time` entry
 * is at least that old — the newest one a `--min-release-age` install can see.
 * Prerelease tags never qualify.
 */
export function pickAvailableVersion(packument, { minReleaseAgeMs = 0, now = Date.now() } = {}) {
	if (!packument || typeof packument !== "object") return undefined;
	const latest = packument["dist-tags"]?.latest;
	if (minReleaseAgeMs <= 0) return typeof latest === "string" ? latest : undefined;
	const time = packument.time;
	if (!time || typeof time !== "object") return undefined;
	let best;
	for (const [version, published] of Object.entries(time)) {
		if (version === "created" || version === "modified") continue;
		const publishedAt = Date.parse(published);
		if (!Number.isFinite(publishedAt) || now - publishedAt < minReleaseAgeMs) continue;
		if (releaseVersion(version) !== version) continue;
		if (best === undefined || isNewerVersion(version, best)) best = version;
	}
	return best;
}

async function availableVersion(stampPath, minReleaseAgeMs) {
	const checkedAt = Date.now();
	const contents = stampPath && await fs.readFile(stampPath, "utf8").catch(() => undefined);
	let { recent, versions } = parseStamp(contents, checkedAt);
	if (recent) return versions[minReleaseAgeMs];
	// An unwritable agent directory still gets the result of this check.
	const save = () => stampPath && fs.writeFile(stampPath, JSON.stringify({ checkedAt, versions })).catch(() => {});
	await save(); // A slow or failed fetch also counts toward the daily interval.
	try {
		const response = await fetch(registryPackumentUrl(APP_PACKAGE), { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (response.ok) {
			const packument = await response.json();
			// Both install methods share the agent directory and the daily fetch.
			const brewAge = minReleaseAgeMs || HOMEBREW_MIN_RELEASE_AGE_MS;
			versions = { 0: releaseVersion(pickAvailableVersion(packument)), [brewAge]: pickAvailableVersion(packument, { minReleaseAgeMs: brewAge }) };
			await save();
		}
	} catch {
		// Keep the last known versions when the registry is unavailable.
	}
	return versions[minReleaseAgeMs];
}

export function createUpdateCheck({ currentVersion, upgradeHint, stampPath, minReleaseAgeMs = 0 }) {
	let pending;
	return function updateCheckExtension(pi) {
		pi.on("session_start", (_event, ctx) => {
			if (process.env[NO_UPDATE_CHECK_VAR] === "1") return;
			if (isOffline()) return;
			if (!ctx.hasUI || ctx.mode !== "tui") return; // RPC also provides a UI.
			// Fire-and-forget: session_start handlers run serially before the
			// prompt opens, so this must never be awaited.
			void (async () => {
				try {
					pending ??= availableVersion(stampPath, minReleaseAgeMs).finally(() => { pending = undefined; });
					const latest = releaseVersion(await pending);
					if (latest && ctx.mode === "tui" && isNewerVersion(latest, currentVersion)) {
						ctx.ui.notify(
							`${brand.name} ${latest} is available (you have ${currentVersion}). Upgrade: ${upgradeHint}`,
							"info",
						);
					}
				} catch {
					// Offline, slow registry, unexpected payload: stay silent.
				}
			})();
		});
	};
}
