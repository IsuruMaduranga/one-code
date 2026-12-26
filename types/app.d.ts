/**
 * Types for the plain-JS update-check module (extensions/lib/app/update-check.mjs),
 * shared by the bundled app and the doctor; tsc has no allowJs, so the
 * extension code and the unit tests see it through this declaration.
 */
declare module "*/update-check.mjs" {
	export const APP_PACKAGE: string;
	export const EXTENSION_PACKAGE: string;
	export const HOMEBREW_FORMULA: string | undefined;
	export const NO_UPDATE_CHECK_VAR: string;
	export const UPGRADE_COMMANDS: { npm: string; brew: string; "pi-package": string };
	export function upgradeCommandFor(install: "app" | "pi-package", env?: Record<string, string | undefined>): string;
	export function registryPackumentUrl(name: string): string;
	export const CHECK_INTERVAL_MS: number;
	export const HOMEBREW_MIN_RELEASE_AGE_MS: number;
	export function minReleaseAgeFor(env?: Record<string, string | undefined>): number;
	export function isNewerVersion(candidate: string, current: string): boolean;
	export function pickAvailableVersion(
		packument: unknown,
		options?: { minReleaseAgeMs?: number; now?: number },
	): string | undefined;
	export function isOffline(env?: Record<string, string | undefined>): boolean;
	export function checkedRecently(stampPath: string | undefined, now?: number): boolean;
	export function createUpdateCheck(options: {
		currentVersion: string;
		upgradeHint: string;
		stampPath?: string;
		minReleaseAgeMs?: number;
	}): (pi: unknown) => void;
}

/** Types for the plain-JS launcher-environment module (extensions/lib/app/app-launch.mjs). */
declare module "*/app-launch.mjs" {
	export const APP_AGENT_DIR_VAR: string;
	export const LAUNCHER_ENV_VAR: string;
	export const INSTALL_METHOD_VAR: string;
	export const VERSION_VAR: string;
	export const LAUNCHER_VARS: readonly string[];
	/** pi's variable for where session transcripts are kept. */
	export const SESSION_DIR_VAR: string;
	/** Whether the profile in force keeps its own transcripts (a product profile with its own state folder). */
	export const OWN_SESSIONS: boolean;
	export function profileSessionDir(env?: Record<string, string | undefined>, home?: string): string;
	export function appAgentDir(env?: Record<string, string | undefined>, home?: string): string;
	export function installMethodFor(binRealPath: string | undefined): "brew" | "npm";
	export function applyLauncherEnv(
		env: Record<string, string | undefined>,
		options: { home?: string; appVersion: string; installMethod: "brew" | "npm" },
	): string;
	/** `args` without `--agent-dir <dir>`, as pi takes the pair out (the next argument whatever it is, nothing after `--`). */
	export function withoutAgentDir(args: readonly string[]): string[];
	/** pi's settings for an agent directory that has none yet. */
	export function firstRunSettings(theme: string, env?: Record<string, string | undefined>): Record<string, unknown>;
	/** pi's `packages` setting with the extension package at `corePath`, keeping the user's packages and the filters on ours. */
	export function withExtensionRegistered(packages: unknown, corePath: string): { packages: unknown[]; changed: boolean };
	export function childProcessEnv(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): NodeJS.ProcessEnv;
}

/** Types for the plain-JS replaced-built-ins module (extensions/lib/app/replaced-builtins.mjs). */
declare module "*/create-app.mjs" {
	/** pi's exit hint with the app's command name in place of `pi`. */
	export function rebrandResumeHint(chunk: string, bin: string): string;
}

declare module "*/replaced-builtins.mjs" {
	export interface ReplacedBuiltin {
		name: string;
		ours: string;
	}
	export interface BuiltinLeftOn extends ReplacedBuiltin {
		/** Which setting keeps it on: the project's `+builtin:<name>`, else the user's (no `-` entry). */
		scope: "user" | "project";
	}
	export const REPLACED_BUILTINS: readonly ReplacedBuiltin[];
	export const BUILTIN_EXTENSIONS_PI: string;
	/** How a `!` override entry's glob is matched: pi's minimatch, or the module's port. */
	export type GlobMatcher = (pattern: string, path: string) => boolean;
	export const globMatches: GlobMatcher;
	export function builtinEnabled(name: string, userExtensions: unknown, projectExtensions: unknown, matches?: GlobMatcher): boolean;
	export function builtinsLeftOn(userExtensions: unknown, projectExtensions: unknown, matches?: GlobMatcher): BuiltinLeftOn[];
	export function withReplacedBuiltinsOff(userExtensions: unknown): { extensions: unknown[]; changed: boolean };
	export function replacedBuiltinsNotice(left: readonly BuiltinLeftOn[], configCommand?: string, doctor?: boolean): string | undefined;
	export function replacedBuiltinsFix(left: readonly BuiltinLeftOn[], paths: { user: string; project: string }, configCommand?: string): string;
	export function withBuiltinsTurnedOff(userExtensions: unknown, names: readonly string[]): unknown[];
	export const TURN_OFF_YES: string;
	export const TURN_OFF_NO: string;
	export function turnOffPrompt(left: readonly BuiltinLeftOn[], settingsPath: string, configCommand?: string): string;
}

/** Types for the plain-JS compaction keep-window module (extensions/lib/app/compaction-keep.mjs). */
declare module "*/compaction-keep.mjs" {
	export interface CompactionKeepView {
		value: number;
		source: "project" | "user" | "default";
		/** The `provider/id` whose `compaction.modelOverrides` entry supplied the value. */
		model?: string;
	}
	export const ONE_CODE_KEEP_RECENT_TOKENS: number;
	export function withCompactionKeepBackfilled<S extends Record<string, unknown>>(settings: S): { settings: S; changed: boolean };
	export function compactionKeepView(userSettings: unknown, projectSettings: unknown, modelKey?: string): CompactionKeepView;
	export const KEEP_YES: string;
	export const KEEP_NO: string;
	export function keepWindowPrompt(settingsPath: string): string;
	export function keepWindowFix(settingsPath: string, model?: string): string;
}

/** Types for the plain-JS brand module (extensions/lib/profile/brand.mjs); `profile/brand.json` must satisfy `Brand` (brand.test.ts). */
declare module "*/brand.mjs" {
	export interface Brand {
		/** Display name, in UI text: "One Code". */
		readonly name: string;
		/** Prefix of internal event and session-entry ids (`<idPrefix>:<name>`); fixed once, old sessions record it. */
		readonly idPrefix: string;
		/** The CLI command, settings labels and the app's own names: "onecode". */
		readonly bin: string;
		/** Prefix of the product's environment variables (`<envPrefix>_<suffix>`). */
		readonly envPrefix: string;
		/** The state directory's name under the home directory, and the project config folder's name: ".onecode". One lower-case folder name: path checks compare case-folded paths against it. */
		readonly stateDir: string;
		/** The product's own instruction file: "ONECODE.md". */
		readonly productFile: string;
		/** The theme seeded on first run. */
		readonly theme: string;
		/** The product's repository web URL (`https://github.com/<owner>/<repo>`): user agents, doc links under `/blob/master/`, and package.json's repository, homepage and bugs fields. */
		readonly homepage: string;
		/** The product's user guide, a folder inside the package, when it is not `profile/guide`: "docs/guide". Listed in package.json `files` (scripts/apply-brand.mjs). */
		readonly guideDir?: string;
		/** Spinner verbs the product adds to the base's list. */
		readonly spinnerVerbs?: readonly string[];
		/** The banner's tagline. */
		readonly subtitle: string;
		/** The banner's wordmark rows. */
		readonly wordmark: readonly string[];
		readonly packages: {
			/** The bundled app's npm package. */
			readonly app: string;
			/** The extension package the app depends on. */
			readonly extension: string;
			/** The Homebrew formula, when the product ships one. */
			readonly homebrewFormula?: string;
		};
		/** Each package's npm listing, stamped into its package.json (scripts/apply-brand.mjs). */
		readonly packageInfo: {
			readonly app: PackageInfo;
			readonly extension: PackageInfo;
		};
		/** The ids of the product's profiles, each a folder `profile/profiles/<id>/`; `--<id>` in any case launches one. */
		readonly profiles?: readonly string[];
		/** The profile a launch with no choice runs, one of `profiles` as spelled there; left out, `profile/` itself is the default profile. */
		readonly defaultProfile?: string;
	}
	/** What the launch chose (`--profile <name>`, `--<id>`, `<envPrefix>_PROFILE`). */
	export interface ProfileSelection {
		/** A product profile's id, as the brand's `profiles` list spells it: the default one's (`defaultProfile`) when the launch chose none. */
		readonly productProfile?: string;
		/** A user's own profile's name (lib/profile/user-profile.ts). */
		readonly userProfile?: string;
	}
	export interface ResolvedBrand {
		brand: Brand;
		product: Brand;
		selection: ProfileSelection;
		profileDir: string;
	}
	export const PROFILE_NAME: RegExp;
	export const PROFILE_BRAND_FIELDS: readonly string[];
	export function selectedProfileName(product: Pick<Brand, "envPrefix" | "profiles">, argv?: readonly string[], env?: Record<string, string | undefined>): string | undefined;
	/** The product profile `name` means, as the brand's list spells it; ids compare without case. */
	export function productProfileId(ids: readonly string[], name: string): string | undefined;
	/** A user's profile's switches file, in the folder that holds the users' profiles. */
	export function userProfileFile(profilesDir: string, name: string): string;
	/** `args` without the launch's choice of profile (`--profile <name>`, `--<id>`). */
	export function withoutProfileFlags(args: readonly string[], product: Pick<Brand, "profiles">): string[];
	export function resolveBrand(data: unknown, options: { name: string | undefined; profileRoot: string; sharedStateDir: string; read?: (path: string) => unknown }): ResolvedBrand;
	/** The product's own brand, before the chosen profile's names. */
	export const productBrand: Brand;
	export const profileSelection: ProfileSelection;
	/** The chosen profile's folder, relative to the package root. */
	export const profileDirName: string;
	/** The folder every profile of the product shares: the app's pi agent directory and the users' profiles. */
	export function sharedStateDir(env?: Record<string, string | undefined>, home?: string): string;
	export function userProfilesDir(env?: Record<string, string | undefined>, home?: string): string;
	export interface PackageInfo {
		readonly description: string;
		readonly keywords: readonly string[];
	}
	export function checkBrand(value: unknown): Brand;
	export const brand: Brand;
	/** The product's user guide, relative to the package root: the brand's `guideDir`, else `profile/guide`. */
	export const guideDir: string;
	export function brandedId(name: string): string;
	export function envName(suffix: string): string;
	/** A folder variable's value with a leading `~` as the home folder, as pi reads its own. */
	export function expandHomeDir(path: string, home: string, platform?: NodeJS.Platform): string;
	export function productStateDir(env?: Record<string, string | undefined>, home?: string): string;
	export const stateDirPattern: string;
}

/** Types for the brand stamp (scripts/apply-brand.mjs). */
declare module "*/apply-brand.mjs" {
	/** The npm listing fields the stamp writes into both packages. */
	export interface Listing {
		name: string;
		description: string;
		keywords: string[];
		repository: { type: "git"; url: string; directory?: string };
		homepage: string;
		bugs: { url: string };
	}
	export function stampExtension<T extends Record<string, unknown>>(pkg: T): Omit<T, keyof Listing> & Listing;
	export function stampApp(pkg: Record<string, unknown>): Record<string, unknown> & Listing;
}

/** Types for the base sync (scripts/sync-base.mjs). */
declare module "*/sync-base.mjs" {
	export const SYNC_FILE: string;
	/** The paths of the repository that belong to the product; a folder ends with a slash. */
	export const PRODUCT_PATHS: readonly string[];
	export function isProductPath(file: string, paths: readonly string[]): boolean;
	/** The base at `ref` of `source` (a path or a URL), exported into a new folder. */
	export function fetchBase(source: string, ref: string): { dir: string; commit: string };
	/** Makes `product` hold the exported base in `base`, and records `record` in the sync file. */
	export function applyBase(product: string, base: string, record: { source?: string; ref?: string; commit?: string }): { written: string[]; deleted: string[]; stamped: boolean };
	/** The base paths where `product` differs from a fresh sync of its recorded commit. */
	export function checkBase(product: string, base: string): string[];
	/** The source and ref a run syncs from: the arguments, else the recorded ones; a local source absolute. */
	export function syncTarget(args: readonly string[], recorded: { source?: string; ref?: string } | undefined): { source: string; ref: string };
}
