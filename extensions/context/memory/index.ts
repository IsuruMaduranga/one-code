/**
 * memory extension — filesystem side of the auto-memory system (see
 * extensions/lib/context/memory.ts for the design and the prompt side).
 *
 * - session start: create the per-project memory directory (the system prompt
 *   promises the model "this directory already exists") and inject the
 *   MEMORY.md index — capped like Claude Code caps it — via the reminder queue.
 *   Also raise Claude Code's startup over-limit warning for any loaded context
 *   file (CLAUDE.md family, AGENTS.md, ONECODE.md) past the char limit.
 * - write into the memory dir: stamp bookkeeping frontmatter (node_type,
 *   originSessionId, modified) into the tool input *before* execution, so the
 *   file lands stamped and file-tracker observes the same bytes that are on
 *   disk. Edits are not stamped: Claude Code ties the stamp to writes, and an
 *   edit's input carries diffs, not the file.
 * - write/edit of MEMORY.md: check the load limits afterwards; near-limit
 *   nudges over the reminder queue, over-limit turns the result into an error
 *   (the write itself succeeded — the message says so), matching Claude Code.
 * - /memory: Claude Code's Memory picker — a panel of the CLAUDE.md-family /
 *   AGENTS.md / ONECODE.md files plus "Open auto-memory folder"; the selection
 *   opens in the external $EDITOR/$VISUAL (or the OS opener), as CC does.
 */

import { feature } from "../../lib/profile/feature.ts";
import { mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { claudeMdLimitWarning, combinedLimitWarning, projectMemoryDir } from "../../lib/context/memory.ts";
import { INDEX_MAX_CHARS, INDEX_MAX_LINES, indexLimitStatus, stampFrontmatter } from "../../lib/context/memory-content.ts";
import { allowedPath, sourceSwitch } from "../../lib/profile/sources.ts";
import { instructionTargets } from "../../lib/context/instructions.ts";
import { agentSkippedInstructions } from "../../lib/context/instruction-budget.ts";
import { productSettingsPath, readSettingsForWrite, writeSettings } from "../../lib/profile/product-settings.ts";
import { comparablePath, isPathAtOrUnder, productStateDir, tildify, tryRealpath } from "../../lib/profile/paths.ts";
import { resolveThroughLinks } from "../../lib/shell/paths.ts";
import { resolveToolPath } from "../../lib/rules/tool-path.ts";
import { tryReadFile } from "../../lib/plugins/plugins.ts";
import { REMINDER_CHANNEL } from "../../lib/request/reminders.ts";
import { boundedDockHeight, safeThemeBold, safeThemePaint, shownLine, truncateLine } from "../../lib/ui/tui-render.ts";
import { buildMemoryEntries, entryName, type MemoryEntry } from "./entries.ts";
import { editorHint, memoryDisplayPath, openPath } from "./open-external.ts";
import { applyMemoryKey, type AutoMemoryView, decodeMemoryKey, initialMemoryState, type ModeView, renderMemoryPanel, settingChanges } from "./panel.ts";
import { AUTO_MEMORY_KEY, autoMemoryEnabled, autoMemoryEnvVar, autoMemoryFromEnv, savedAutoMemory, savedAutoMemorySource } from "../../lib/context/auto-memory.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { canShowCustomUi } from "../../lib/notify/headless-output.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import { memoryText } from "./text.ts";

const MEMORY_PANEL_MAX_HEIGHT = 20;

/** `root` is the memory directory's real path, resolved once per session. */
function inputPath(tool: string, input: unknown, cwd: string, root: string): string | undefined {
	const raw = (input as { path?: unknown })?.path;
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	// Match the file pi touches, including aliases and not-yet-created leaves.
	const path = resolveThroughLinks(resolveToolPath(raw, cwd, { tool }));
	return path && isPathAtOrUnder(path, root) && comparablePath(path) !== comparablePath(root) ? path : undefined;
}

/** All the panel/warning entries for `cwd`, from One Code's real state dirs. */
function memoryEntriesFor(cwd: string): MemoryEntry[] {
	return buildMemoryEntries({
		cwd,
		home: os.homedir(),
		homeProductDir: productStateDir(),
		agentDir: getAgentDir(),
		memoryDir: autoMemoryEnabled(cwd) ? projectMemoryDir(cwd) : undefined,
	});
}

function memoryExtension(pi: ExtensionAPI) {
	const limits = { maxLines: INDEX_MAX_LINES, maxChars: INDEX_MAX_CHARS };
	let dir: string | undefined;
	let dirReal = "";

	pi.on("session_start", (_event, ctx) => {
		dir = undefined;
		const candidate = projectMemoryDir(ctx.cwd);
		// A state directory can contain links into a location the source view
		// keeps out (Claude Code's tree, in independent mode). Resolve missing
		// leaves through their parents before creating anything.
		if (!allowedPath(os.homedir())(resolveThroughLinks(candidate) ?? candidate)) return;

		// Claude Code's startup warning: an instruction file over the char limit
		// bloats every turn's context. Warn once, pointing at /memory to trim it.
		// Also warn when several files each fit but together blow the budget —
		// suppressed if a single file already fired, so a lone big file isn't
		// reported twice.
		if (ctx.hasUI) {
			// A file the agent's window budget skips gets the instructions extension's warning
			// instead; asked only once a file is over the char limit.
			let skipped: Set<string> | undefined;
			const isSkipped = (path: string) =>
				(skipped ??= new Set(agentSkippedInstructions({ cwd: ctx.cwd, home: os.homedir(), agentDir: getAgentDir(), contextWindow: ctx.model?.contextWindow }).map((file) => file.path))).has(path);
			let total = 0;
			let anyPerFile = false;
			for (const entry of memoryEntriesFor(ctx.cwd)) {
				if (entry.kind !== "file" || !entry.exists) continue;
				const content = tryReadFile(entry.path);
				if (content == null) continue;
				total += content.length;
				const warning = claudeMdLimitWarning(entryName(entry), content.length);
				if (warning) {
					anyPerFile = true;
					if (!isSkipped(entry.path)) ctx.ui.notify(warning, "warning");
				}
			}
			if (!anyPerFile) {
				const combined = combinedLimitWarning(total);
				if (combined) ctx.ui.notify(combined, "warning");
			}
		}

		// Auto-memory off (lib/context/auto-memory.ts): no folder, no stamping.
		if (!autoMemoryEnabled(ctx.cwd)) return;

		// Like Claude Code: one memory dir per git repo (shared by worktrees and
		// subdirectories); outside a repo, per cwd.
		try {
			mkdirSync(candidate, { recursive: true });
		} catch {
			// Unwritable home (sandboxes, CI): the prompt section still renders,
			// and writes will surface their own errors to the model.
			return;
		}
		dir = candidate;
		dirReal = tryRealpath(candidate) ?? candidate;

		// The MEMORY.md index is injected by the instructions extension, folded
		// into the `# claudeMd` block exactly as Claude Code does — not as a
		// separate reminder here. This extension owns the directory and the
		// write-time stamping / limit checks below.
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "write" || !dir) return undefined;
		const path = inputPath(event.toolName, event.input, ctx.cwd, dirReal);
		if (!path) return undefined;
		const input = event.input as { content?: unknown };
		if (typeof input.content !== "string") return undefined;
		input.content = stampFrontmatter(input.content, ctx.sessionManager.getSessionId(), new Date().toISOString());
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || !dir) return undefined;
		if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
		const path = inputPath(event.toolName, event.input, ctx.cwd, dirReal);
		const indexPath = join(dir, "MEMORY.md");
		if (!path || comparablePath(path) !== comparablePath(tryRealpath(indexPath) ?? indexPath)) return undefined;

		let index: string;
		try {
			index = readFileSync(join(dir, "MEMORY.md"), "utf8");
		} catch {
			return undefined;
		}
		const status = indexLimitStatus(index);
		if (status === "near") {
			pi.events.emit(REMINDER_CHANNEL, { text: memoryText.indexNearLimit(limits) });
		} else if (status === "over") {
			return {
				content: [...(event.content ?? []), { type: "text", text: memoryText.indexOverLimit(limits) }],
				// The write succeeded; the model also reads how to shorten the index.
				details: { ...(event.details as object | undefined), ...shownLine("Saved, but MEMORY.md is over its size limit", "error") },
				isError: true,
			};
		}
		return undefined;
	});

	// ---- /memory: Claude Code's Memory picker --------------------------------
	// Pick a memory-related file (or the auto-memory folder) and open it in the
	// external editor, matching CC. Pure panel logic lives in ./panel.ts. The
	// returned text is the model's `<local-command-stdout>`, worded as CC's.
	registerLocalCommand(pi, "memory", {
		description: `View or edit ${instructionTargets().project} and memory files`,
		reportsResult: true,
		handler: async (_args, ctx): Promise<string | undefined> => {
			const entries = memoryEntriesFor(ctx.cwd);
			if (!canShowCustomUi(ctx)) {
				const limitation = ctx.mode === "rpc" ? "/memory editing is unavailable in RPC; use the TUI or open a listed path in your editor.\n\n" : "";
				const lines = entries.map(
					(e, i) => `${i + 1}. ${e.title}${e.description ? ` — ${e.description}` : ""}  [${e.path}]`,
				);
				const stdout = `${limitation}Memory / ${instructionTargets().project} files:\n${lines.join("\n")}`;
				ctx.ui.notify(stdout, "info");
				return ctx.mode === "rpc" ? limitation.trim() : undefined;
			}
			const sw = sourceSwitch();
			const mode: ModeView | undefined = sw && { running: sw.running(), saved: sw.saved(), fromEnv: sw.fromEnv(), switch: sw };
			const autoMemory: AutoMemoryView = {
				running: autoMemoryEnabled(ctx.cwd),
				saved: savedAutoMemory(ctx.cwd),
				fromEnv: autoMemoryFromEnv() !== undefined,
				envVar: autoMemoryEnvVar(),
			};
			const before = { mode: mode?.saved, autoMemory: autoMemory.saved };
			const chosen = await openMemoryPanel(pi.events, ctx, entries, mode, autoMemory);
			// A toggle's line leads CC's result when it changed something.
			const changes = settingChanges(before, mode, autoMemory);
			const modeLine = changes ? `${changes}\n\n` : "";
			if (!chosen) {
				// Closing after a change reports the change, not a cancel.
				ctx.ui.notify(changes || CANCELLED, "info");
				return changes || CANCELLED;
			}
			const shown = memoryDisplayPath(chosen.path, ctx.cwd, os.homedir());
			const result = await openPath(chosen.path, "file");
			const stdout = result.ok ? `Opened ${shown}\n${editorHint()}` : `Couldn't open ${shown}: ${result.error}`;
			ctx.ui.notify(stdout, result.ok ? "info" : "error");
			return `${modeLine}${stdout}`;
		},
	});
}

/** Claude Code's `/memory` result when the panel closes without a pick. */
const CANCELLED = "Cancelled memory editing";

/** Save one key to One Code's user settings; the running process keeps its value. */
function saveUserSetting(key: string, value: unknown): void {
	const path = productSettingsPath(os.homedir());
	writeSettings(path, { ...readSettingsForWrite(path), [key]: value });
}

/**
 * Show the Memory panel as a focused overlay; resolve to the chosen entry or
 * null. The toggle rows save into `autoMemory.saved` and `mode.saved` (the
 * switch's row after a confirming second Enter) and keep the panel up.
 */
function openMemoryPanel(
	events: ExtensionAPI["events"],
	ctx: ExtensionContext,
	entries: MemoryEntry[],
	mode: ModeView | undefined,
	autoMemory: AutoMemoryView,
): Promise<MemoryEntry | null> {
	return panelUi(events, ctx.ui).custom<MemoryEntry | null>((tui, theme, _keybindings, done) => {
		const paint = { fg: safeThemePaint(theme), bold: safeThemeBold(theme) };
		const state = initialMemoryState();
		let cache: { width: number; lines: string[] } | undefined;
		const repaint = () => {
			cache = undefined;
			tui.requestRender();
		};
		return {
			render: (width: number) => {
				if (cache?.width === width) return cache.lines;
				const termRows = (tui as { terminal: { rows: number } }).terminal.rows;
				const height = boundedDockHeight(termRows, MEMORY_PANEL_MAX_HEIGHT);
				const lines = renderMemoryPanel({ state, entries, width, height, mode, autoMemory }, paint).map((line) =>
					truncateLine(line, width),
				);
				cache = { width, lines };
				return lines;
			},
			handleInput: (data: string) => {
				const key = decodeMemoryKey(data);
				if (!key) return;
				const effect = applyMemoryKey(state, key, entries, mode !== undefined);
				if (effect?.kind === "confirm-mode" && mode?.fromEnv) {
					// The variable outranks the saved setting, so a write here would never apply.
					state.confirmingMode = false;
					ctx.ui.notify(`${mode.switch.title} are set by ${mode.switch.envVar}. Unset it to switch here.`, "info");
					repaint();
					return;
				}
				if (effect?.kind === "toggle-auto-memory") {
					if (autoMemory.fromEnv) {
						ctx.ui.notify(`Auto-memory is set by ${autoMemory.envVar}. Unset it to switch here.`, "info");
						repaint();
						return;
					}
					try {
						const wanted = !autoMemory.saved;
						saveUserSetting(AUTO_MEMORY_KEY, wanted);
						// Re-read the ladder: a project or managed file can still outrank the user file.
						const decided = savedAutoMemorySource(ctx.cwd);
						autoMemory.saved = decided.enabled;
						if (decided.enabled !== wanted && decided.path) {
							ctx.ui.notify(`${tildify(decided.path, os.homedir())} sets ${AUTO_MEMORY_KEY}: ${decided.enabled}, which outranks your user setting. Change it there.`, "info");
						}
					} catch (error) {
						ctx.ui.notify(`Couldn't save the auto-memory setting: ${error instanceof Error ? error.message : error}`, "error");
					}
					repaint();
					return;
				}
				if (effect?.kind === "toggle-mode" && mode) {
					const next = !mode.saved;
					try {
						mode.switch.save(next);
						mode.saved = next;
					} catch (error) {
						ctx.ui.notify(`Couldn't save the ${mode.switch.title.toLowerCase()} setting: ${error instanceof Error ? error.message : error}`, "error");
					}
					repaint();
					return;
				}
				if (effect?.kind === "close") {
					done(null);
					return;
				}
				if (effect?.kind === "open" && effect.entry.kind === "folder") {
					// CC opens the folder and keeps the picker up; only a file or Esc ends it.
					const { path } = effect.entry;
					void openPath(path, "folder").then((result) => {
						if (!result.ok) ctx.ui.notify(`Couldn't open ${memoryDisplayPath(path, ctx.cwd, os.homedir())}: ${result.error}`, "error");
					});
					return;
				}
				if (effect?.kind === "open") {
					done(effect.entry);
					return;
				}
				repaint();
			},
			invalidate: () => {
				cache = undefined;
			},
		};
	});
}

export default feature("memory", memoryExtension);
