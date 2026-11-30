/**
 * The entries shown in the `/memory` panel and checked by the startup size
 * warning — mirroring Claude Code's picker, extended to the files One Code also
 * loads. Pure (fs reads only), so ordering and labelling are unit-testable.
 *
 * The instruction files come straight from `openInstructions().paths`
 * (lib/context/instructions.ts and the profile's provider: the single source of truth
 * for "what's loaded into context"), so this never
 * re-derives discovery or drifts from it. Layered on top, for the picker only:
 * the two always-offered primaries (the instruction targets: global + project
 * `CLAUDE.md`, or `ONECODE.md` and `AGENTS.md` without a provider, created on
 * save), AGENTS.md **when a loaded file `@`-imports it** (a standalone AGENTS.md
 * is not in our context, so trimming it changes nothing — CC has no AGENTS.md
 * concept at all), then every other loaded file by its path (a provider's
 * rules files, a file in the project's config folder, the managed file), and
 * the auto-memory folder as the last entry.
 */

import { brand } from "../../lib/profile/brand.mjs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { readExternalIncludesApproval } from "../../lib/context/external-includes.ts";
import {
	AGENTS_DESCRIPTOR,
	AGENTS_GLOBAL_DESCRIPTOR,
	ancestorDirs,
	collectImportedPaths,
	GLOBAL_SOURCES,
	importReaders,
	instructionTargets,
	LOCAL_DESCRIPTOR,
	MEMORY_DESCRIPTOR,
	PRODUCT_DESCRIPTOR,
	PRODUCT_GLOBAL_DESCRIPTOR,
	openInstructions,
	PROJECT_DESCRIPTOR,
} from "../../lib/context/instructions.ts";
import { forwardSlashes, isRelativeInside, tildify, tryRealpath } from "../../lib/profile/paths.ts";
import { allowedPath, projectConfigDirName } from "../../lib/profile/sources.ts";

export interface MemoryEntry {
	/** Left-hand label: a friendly role name for known files, else the path. */
	title: string;
	/** Right-hand description, for the CC-known roles. */
	description?: string;
	/** Absolute path the entry opens. */
	path: string;
	kind: "file" | "folder";
	/** File already on disk. The two create-on-open primaries may be false; folders are always true. */
	exists: boolean;
}

/**
 * Display form of a path: a file under the cwd as `./name`, under home as
 * `~/…`, else as given — always with forward slashes (Claude Code's spelling
 * in this picker), whatever the platform's separator.
 */
function displayPath(path: string, cwd: string, home: string): string {
	const rel = relative(resolve(cwd), resolve(path));
	return isRelativeInside(rel) ? `./${forwardSlashes(rel)}` : tildify(path, home);
}

export function buildMemoryEntries(opts: {
	cwd: string;
	home: string;
	homeProductDir: string;
	/** pi's agent dir (`getAgentDir()`), for its global AGENTS.md. */
	agentDir: string | undefined;
	/** The auto-memory folder; undefined while auto-memory is off (no folder row, as in Claude Code). */
	memoryDir: string | undefined;
}): MemoryEntry[] {
	const { cwd, home, homeProductDir, agentDir, memoryDir } = opts;
	// The always-offered rows are the files a user writes: CLAUDE.md with One
	// Code's provider on, the global ONECODE.md and the project's AGENTS.md
	// without it (lib/context/instructions.ts instructionTargets).
	const targets = instructionTargets(home, homeProductDir);
	// The same files the # claudeMd block takes, so the list matches what it sends.
	const instructions = openInstructions(home, agentDir);
	const discovered = instructions.paths({ cwd, homeProductDir });
	const discoveredPaths = new Set(discovered.map(({ path }) => path));
	let imports: Set<string> | undefined;
	const isImported = (path: string): boolean => {
		const key = tryRealpath(path);
		if (!key) return false;
		if (!imports) {
			// Only read the sections when an existing AGENTS.md might be an import.
			// A provider can inline an import or load it as an additional section.
			const { approved } = readExternalIncludesApproval(cwd, home);
			const { contextFiles, productFiles } = instructions.sections({ cwd, homeProductDir, includeExternal: approved });
			const readers = importReaders(cwd, allowedPath(home));
			const paths = [...contextFiles, ...productFiles].flatMap((file) => {
				const read = approved || GLOBAL_SOURCES.has(file.descriptor) ? readers.anywhere : readers.inProject;
				const imported = file.imported ?? [...collectImportedPaths(readers.anywhere(file.path) ?? "", dirname(file.path), { home, read })];
				return discoveredPaths.has(file.path) ? imported : [file.path, ...imported];
			});
			imports = new Set(paths.map((path) => tryRealpath(path) ?? path));
		}
		return imports.has(key);
	};
	// (descriptor, dir) → the discovered path, so per-dir lookups reuse the real
	// on-disk casing discovery already resolved (no second stat/readdir here).
	const found = new Map<string, string>();
	for (const { path, descriptor } of discovered) found.set(`${descriptor}\0${dirname(path)}`, path);

	const entries: MemoryEntry[] = [];
	const seen = new Set<string>();
	const add = (entry: MemoryEntry) => {
		if (seen.has(entry.path)) return;
		entries.push(entry);
		seen.add(entry.path);
	};
	const disp = (path: string) => displayPath(path, cwd, home);

	// Global user instructions — always offered, matching CC (created on save).
	const globalProduct = found.get(`${PRODUCT_GLOBAL_DESCRIPTOR}\0${homeProductDir}`);
	add({
		title: "User instructions",
		description: `Saved in ${disp(targets.user)}`,
		path: targets.user,
		kind: "file",
		exists: discoveredPaths.has(targets.user),
	});
	if (globalProduct) {
		add({
			title: `${brand.name} user instructions`,
			description: `${disp(globalProduct)} (${brand.name} only)`,
			path: globalProduct,
			kind: "file",
			exists: true,
		});
	}
	// The user's global AGENTS.md files the agent reads (pi's and ~/.agents/AGENTS.md), when it reads them.
	for (const { path, descriptor } of discovered) {
		if (descriptor === AGENTS_GLOBAL_DESCRIPTOR) add({ title: "Global AGENTS.md", description: `${disp(path)} (cross-tool)`, path, kind: "file", exists: true });
	}

	const configDir = projectConfigDirName();
	for (const d of ancestorDirs(cwd)) {
		const isCwd = d === cwd;
		if (isCwd) {
			// Project instructions, always offered (created on save).
			const project = join(d, targets.project);
			add({
				title: "Project instructions",
				description: `Checked in at ${disp(project)}`,
				path: project,
				kind: "file",
				exists: discoveredPaths.has(project),
			});
		} else {
			// A provider's project file in an ancestor directory, as discovery found it.
			const project = found.get(`${PROJECT_DESCRIPTOR}\0${d}`);
			if (project) add({ title: disp(project), path: project, kind: "file", exists: true });
		}

		const local = found.get(`${LOCAL_DESCRIPTOR}\0${d}`);
		if (local) add({ title: disp(local), path: local, kind: "file", exists: true });

		// AGENTS.md is editable when it's in context: the CLAUDE.md fallback for this
		// directory (in `found`), or `@`-imported into a CLAUDE.md/ONECODE.md.
		const agents = join(d, "AGENTS.md");
		if (found.has(`${AGENTS_DESCRIPTOR}\0${d}`) || isImported(agents)) {
			add({
				title: isCwd ? "Agent instructions" : disp(agents),
				description: isCwd ? `Checked in at ${disp(agents)}` : undefined,
				path: agents,
				kind: "file",
				exists: true,
			});
		}
		// An AGENTS.md in the project's config folder (`.claude/AGENTS.md`), which a provider may load too.
		const configAgents = found.get(`${AGENTS_DESCRIPTOR}\0${join(d, configDir)}`);
		if (configAgents) add({ title: disp(configAgents), path: configAgents, kind: "file", exists: true });

		const product = found.get(`${PRODUCT_DESCRIPTOR}\0${d}`);
		if (product) {
			add({
				title: isCwd ? `${brand.name} instructions` : disp(product),
				description: `${disp(product)} (${brand.name} only)`,
				path: product,
				kind: "file",
				exists: true,
			});
		}
	}

	// Every other file the context loads, wherever its provider keeps it (a rules file, a file in the
	// project's config folder, organisation policy): in the context and so in the list, by its path.
	// The auto-memory index is the folder row's.
	for (const { path, descriptor } of discovered) {
		if (descriptor !== MEMORY_DESCRIPTOR) add({ title: disp(path), path, kind: "file", exists: true });
	}

	if (memoryDir) add({ title: "Open auto-memory folder", path: memoryDir, kind: "folder", exists: true });
	return entries;
}

/** The basename used in the startup size warning (e.g. `CLAUDE.md`). */
export function entryName(entry: MemoryEntry): string {
	return basename(entry.path);
}
