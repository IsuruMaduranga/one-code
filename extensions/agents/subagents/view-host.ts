/**
 * The agent view and the strip's keys. Enter on a row of the strip below the
 * editor swaps the transcript region for that agent's live transcript (an
 * overlay the editor keeps focus over); the input hook reads every key first,
 * to move the strip's selection, scroll the open view, stop an agent or open
 * the tasks dialog from the shells chip.
 */

import { toolLive } from "../../lib/profile/profile.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FORK_AGENT } from "./runs.ts";
import { safeThemeBold, safeThemePaint, truncateLine } from "../../lib/ui/tui-render.ts";
import type { LiveRunRegistry } from "./live-runs.ts";
import type { SubagentWidget } from "./panel-widget.ts";
import { type ProseRenderer, renderTranscript } from "./panel-render.ts";
import { decodeStripKey, editorYieldsDown, isStripEntryKey, type StripKey } from "./panel-keys.ts";
import { CtrlXPrefix } from "../../lib/ui/ctrl-x-chord.ts";
import { AGENT_VIEW_CHANNEL, AGENT_VIEW_SCROLL_CHANNEL, type AgentViewAnnouncement, type AgentViewScroll, agentViewTarget, scrolledView, viewportScrollFor } from "../../lib/agents/agent-view.ts";
import { isKeyRelease, keyId } from "../../lib/ui/key-input.ts";
import { reduceShellKey } from "./shell-panel.ts";
import { createMarkdownProse } from "../../lib/ui/prose.ts";
import { asScrollableViewport, ViewportMirror } from "./viewport-mirror.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import type { trackDockRows } from "../../lib/ui/dock-rows.ts";
import type { SharedFlags } from "./run-shapes.ts";
import type { createStops } from "./stop-agents.ts";

/** How the non-TUI notices name the task tools: task_output only while it is live (the profile may switch it off). */
export function taskToolsHint(): string {
	return toolLive("task_output") ? "task_output and task_stop inspect or stop a task." : "task_stop stops a task.";
}

export function createViewHost(
	deps: {
		pi: ExtensionAPI;
		shared: Readonly<SharedFlags>;
		liveRuns: LiveRunRegistry;
		panel: SubagentWidget;
		dock: ReturnType<typeof trackDockRows>;
		openTasksDialog: (ctx: ExtensionContext) => Promise<void>;
	} & Pick<ReturnType<typeof createStops>, "stopAgent">,
) {
	const { pi, shared, liveRuns, panel, dock, stopAgent, openTasksDialog } = deps;
	/**
	 * Markdown prose for the transcript views — pi-tui's real renderer, loaded
	 * lazily on first view; falls back to plain wrapped text with one warning.
	 */
	let prosePromise: Promise<ProseRenderer | undefined> | undefined;
	const getProse = (ctx: ExtensionContext): Promise<ProseRenderer | undefined> =>
		(prosePromise ??= createMarkdownProse().catch((error) => {
			try {
				ctx.ui.notify(`Subagent viewer: markdown rendering unavailable (${(error as Error).message}) — using plain text.`, "warning");
			} catch {
				// no UI — plain text is fine
			}
			return undefined;
		}));

	/**
	 * Liveness for the transcript view: change-driven repaints (one registry
	 * event per provider delta, coalesced to ~80ms) plus a 1s ticker for elapsed
	 * time. `relevant` filters by the event's taskId so unrelated concurrent
	 * children's deltas don't invalidate the view's cache.
	 */
	const liveRepaint = (tui: { requestRender(): void }, invalidate: () => void, relevant: (taskId?: string) => boolean = () => true) => {
		let coalesce: ReturnType<typeof setTimeout> | undefined;
		const repaint = () => {
			invalidate();
			tui.requestRender();
		};
		const unsubscribe = liveRuns.subscribe((taskId) => {
			if (!relevant(taskId) || coalesce) return;
			coalesce = setTimeout(() => {
				coalesce = undefined;
				repaint();
			}, 80);
			coalesce.unref?.();
		});
		const ticker = setInterval(repaint, 1000);
		ticker.unref?.();
		return {
			repaint,
			cleanup: () => {
				clearInterval(ticker);
				if (coalesce) clearTimeout(coalesce);
				unsubscribe();
			},
		};
	};

	/**
	 * Claude Code's agent view: with no view open, arrows move the strip
	 * selection and Enter swaps the transcript region to the selected child (a
	 * non-capturing full-width overlay composited over the main transcript; the
	 * editor keeps focus, strip keys keep working). Once a view IS open the panel
	 * switches to read mode (see the input hook): arrows/page keys scroll it, Tab
	 * retargets to the next agent, Enter/esc close it and the main transcript is
	 * back.
	 */
	let view: { retarget(taskId: string): void; scrollWith(move: AgentViewScroll): void; close(): void } | undefined;
	/** pi's keybindings, from the view's factory: the viewport keys are read under the user's own bindings. */
	let viewKeys: { matches(data: string, binding: string): boolean } | undefined;
	// The wheel over the prompt editor while a view is open (branding's PromptEditor).
	pi.events.on(AGENT_VIEW_SCROLL_CHANNEL, (data) => {
		const move = data as AgentViewScroll | undefined;
		if (move && typeof move.action === "string") view?.scrollWith(move);
	});
	/** Rows kept clear at the bottom: token counter + editor(3) + mode line + strip hint + strip rows + shell section + other strips + cwd/status(2) + one spare. */
	const viewReserve = () => {
		const shellLines = panel.shellLineCount();
		return panel.rowCount() + (shellLines ? shellLines + 1 : 0) + dock.others("subagents") + 9;
	};

	/**
	 * Tell the editor which agent it now addresses (lib/agents/agent-view.ts), or that
	 * it is back on main. Viewing a run also puts it on `/tasks`' Completed list
	 * once it settles, as Claude Code keeps a viewed agent (findings §40).
	 */
	const announceView = (taskId: string | undefined) => {
		const run = taskId === undefined ? undefined : liveRuns.get(taskId);
		if (run) liveRuns.markViewed(run.taskId);
		const announcement: AgentViewAnnouncement = run ? { target: agentViewTarget(run, run.agentType === FORK_AGENT) } : {};
		pi.events.emit(AGENT_VIEW_CHANNEL, announcement);
	};

	const openView = (ctx: ExtensionContext, taskId: string) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(`The live subagent panel requires TUI mode. Use /tasks for task status; ${taskToolsHint()}`, "warning");
			return;
		}
		if (view) return view.retarget(taskId);
		let currentId = taskId;
		let scroll = 0;
		let maxScroll = 0;
		let closed = false;
		let repaintFn: (() => void) | undefined;
		let doneFn: ((result: null) => void) | undefined;
		/** The view's height at its last render, for page-sized scrolls. */
		let shownHeight = 8;
		/** Fullscreen only: folds any move pi-tui makes to main under the view into the view (viewport-mirror.ts). */
		let mirror: ViewportMirror | undefined;
		const entry = {
			retarget(id: string) {
				if (currentId === id) return;
				currentId = id;
				scroll = 0;
				mirror?.park(0);
				panel.setView(id);
				announceView(id);
				repaintFn?.();
			},
			/** A page, half page, line, end or wheel move (lib/agents/agent-view.ts). */
			scrollWith(move: AgentViewScroll) {
				const next = scrolledView(scroll, maxScroll, shownHeight, move);
				if (next === scroll) return;
				scroll = next;
				// Park main to match, so a move pi-tui makes to it next (a PageDown it
				// consumed, a wheel over the strip) has room to register either way.
				mirror?.park(next);
				repaintFn?.();
			},
			close() {
				if (closed) return;
				closed = true;
				if (view === entry) {
					view = undefined;
					viewKeys = undefined;
				}
				mirror?.restore();
				mirror = undefined;
				panel.setView(undefined);
				announceView(undefined);
				doneFn?.(null);
			},
		};
		view = entry;
		panel.setView(currentId);
		announceView(currentId);
		void (async () => {
			const prose = await getProse(ctx);
			if (closed) return;
			await panelUi(pi.events, ctx.ui).custom<null>(
				(tui, theme, keybindings, done) => {
					doneFn = done;
					viewKeys = keybindings as typeof viewKeys;
					// close() raced ahead of the factory — dissolve as soon as we exist.
					if (closed) queueMicrotask(() => done(null));
					const paint = { fg: safeThemePaint(theme), bold: safeThemeBold(theme) };
					let cache: { width: number; height: number; lines: string[] } | undefined;
					const live = liveRepaint(
						tui,
						() => {
							cache = undefined;
						},
						(taskId) => taskId === undefined || taskId === currentId,
					);
					repaintFn = live.repaint;
					const height = () => Math.max(8, tui.terminal.rows - viewReserve());
					const viewport = asScrollableViewport(tui);
					if (viewport && !closed) mirror = new ViewportMirror(viewport);
					return {
						render: (width: number) => {
							// A move pi-tui made to main under this overlay is the view's.
							if (mirror) {
								const next = mirror.absorb(scroll, maxScroll);
								if (next !== scroll) {
									scroll = next;
									cache = undefined;
								}
							}
							// Keyed by height too: a resize or another strip changing size moves the room.
							const viewHeight = height();
							shownHeight = viewHeight;
							if (cache?.width === width && cache.height === viewHeight) return cache.lines;
							const run = liveRuns.get(currentId);
							let lines: string[];
							if (run) {
								const transcript = renderTranscript({ run, width, height: viewHeight, scroll, now: Date.now(), prose }, paint);
								maxScroll = transcript.maxScroll;
								lines = transcript.lines;
							} else {
								lines = [paint.fg("dim", "agent gone")];
							}
							cache = { width, height: viewHeight, lines: lines.map((line) => truncateLine(line, width)) };
							return cache.lines;
						},
						invalidate: () => {
							cache = undefined;
						},
						// The wheel over the view scrolls it; reported handled, so pi-tui
						// does not scroll the main transcript under the overlay instead.
						handleMouse: (event: { type: string; wheelDelta?: number }) => {
							if (event.type !== "wheel" || !event.wheelDelta) return undefined;
							entry.scrollWith({ action: "wheel", lines: event.wheelDelta });
							return { handled: true };
						},
						dispose: () => live.cleanup(),
					};
				},
				{ overlay: true, overlayOptions: { row: 0, col: 0, width: "100%", nonCapturing: true } },
			);
		})().catch(() => entry.close()); // full teardown (clears view + panel.setView) so state can't desync
	};
	const closeView = () => view?.close();
	/** Whether an agent's view is open: what the user submits then goes to that agent. */
	const viewOpen = () => view !== undefined;

	let panelHookRegistered = false;
	const registerPanelInputHook = (registerCtx: ExtensionContext) => {
		if (panelHookRegistered || !registerCtx.hasUI) return;
		panelHookRegistered = true;
		// Leaving the strip hands focus back to the editor and keeps any open view,
		// as Claude Code's Esc does: the editor then addresses the viewed agent.
		const leave = () => {
			panel.setFocus(undefined);
		};
		const editorEmpty = () => (panel.editorBaseline as { getText?(): string } | undefined)?.getText?.() === "";
		const editorMenuOpen = () => (panel.editorBaseline as { isShowingAutocomplete?(): boolean } | undefined)?.isShowingAutocomplete?.() === true;
		type KeyResult = { consume: boolean } | undefined;
		// Actions shared by both key modes (browse and read), declared once so the
		// two switches below never drift. esc consumes only when idle — a streaming
		// turn must stay interruptible.
		const doLeave = (ctx: ExtensionContext): KeyResult => {
			leave();
			return ctx.isIdle() ? { consume: true } : undefined;
		};
		// `taskId` targets a specific run (read mode stops the VIEWED agent, which
		// can differ from the windowed strip selection); default is the selection.
		const doStop = (taskId?: string): KeyResult => {
			const id = taskId ?? panel.selectedRun()?.taskId;
			if (id) stopAgent(id);
			return { consume: true };
		};
		// ctrl+x chords (lib/ui/ctrl-x-chord.ts), read ahead of every strip key so a
		// focused strip or chip never holds the prefix for itself.
		const prefix = new CtrlXPrefix(pi.events);
		/** Unrecognized key: drop focus (any open view stays) and let the byte resume in the editor. */
		const closeAndPassthrough = (): KeyResult => {
			leave();
			return undefined;
		};
		/** Keys the agents branch owns; any other decode (typing) drops focus and
		 * passes through — stated positively so a future StripKey addition is
		 * foreign here by default. */
		const AGENT_KEYS = new Set<StripKey>(["up", "down", "open", "leave", "stop", "pageUp", "pageDown"]);
		/** Row 0 exists only past the synthetic `main` row. */
		const focusFirstAgentRow = (): boolean => {
			if (panel.rowCount() <= 1) return false;
			panel.setFocus(0);
			return true;
		};
		/** The focused shells chip; agents keys untouched. */
		const handleShellKey = (data: string, ctx: ExtensionContext): KeyResult => {
			// Focus moved to a dialog/overlay, or the chip cleared under us: drop
			// soft focus and let the key through.
			if (!panel.editorFocused() || !panel.shellChipAvailable()) {
				panel.setShellChipFocus(false);
				return undefined;
			}
			const decoded = decodeStripKey(data);
			const effect = reduceShellKey(decoded.key);
			panel.setShellChipFocus(false);
			if (effect === "passthrough") return undefined; // typing resumes in the editor, byte included
			if (effect === "toAgents") {
				if (focusFirstAgentRow()) return { consume: true };
				// No agent rows below the chip: stay on it. Dropping focus here handed
				// the NEXT key to the editor, where ↑ recalls the last prompt — the
				// "sometimes ↓ recalls history" seen on the Windows VM (2026-09-19):
				// ↓ chip, ↓ (nothing below, focus silently gone), ↑ → history.
				panel.setShellChipFocus(true);
				return { consume: true };
			}
			if (effect === "openTasks") {
				void openTasksDialog(ctx).catch((error: unknown) => {
					ctx.ui.notify(`Could not open the tasks dialog: ${error instanceof Error ? error.message : String(error)}`, "error");
				});
				return { consume: true };
			}
			// While the model streams, esc must still interrupt it — consume only when idle.
			if (decoded.key === "leave") return ctx.isIdle() ? { consume: true } : undefined;
			return { consume: true };
		};
		try {
			registerCtx.ui.onTerminalInput((data) => {
				// pi-tui calls input listeners before it filters key releases, and a
				// kitty terminal sends one after every press: a release is never a
				// key here (it used to read as typing and drop focus).
				if (isKeyRelease(data)) return undefined;
				const chord = prefix.feed(data);
				if (chord) return chord;
				const ctx = shared.lastCtx ?? registerCtx;
				// Enter focus: down-arrow while the editor holds real focus. Unlike the
				// workflow strip we do NOT require the editor to be idle — the whole
				// point is inspecting agents (and shells) that run while the main turn
				// is in flight. This branch is the per-keystroke hot path — the
				// O(rows) checks run only once a Down actually asks to focus, never on
				// plain typing. Claude Code's order: the FIRST ↓ lands on the shells
				// chip when shells are running; the next ↓ moves into the agent rows.
				if (panel.focusIndex === undefined && !panel.shellChipFocused) {
					// Viewing an agent with the editor focused: the viewport keys scroll
					// the view under the user's own bindings (an open autocomplete menu
					// keeps them), and Esc in an empty editor goes back to main. In
					// fullscreen the keys get here only when the editor captures them
					// (pi-tui 1.5, branding's PromptEditor); otherwise pi-tui moves
					// main and the view's mirror takes the move.
					if (view && panel.editorFocused()) {
						const scroll = viewKeys && !editorMenuOpen() ? viewportScrollFor((binding) => viewKeys!.matches(data, binding)) : undefined;
						if (scroll) {
							view.scrollWith(scroll);
							return { consume: true };
						}
						const id = keyId(data);
						if (id === "escape" && editorEmpty()) {
							closeView();
							return { consume: true };
						}
					}
					if (!isStripEntryKey(data) || !panel.editorFocused()) return undefined;
					// In a draft, ↓ first moves the cursor, walks recalled history or the
					// autocomplete list; the strip takes it only past the draft's last line.
					if (!editorYieldsDown(panel.editorBaseline)) return undefined;
					if (panel.shellChipAvailable()) {
						panel.setShellChipFocus(true);
						return { consume: true };
					}
					return focusFirstAgentRow() ? { consume: true } : undefined;
				}
				if (panel.shellChipFocused) return handleShellKey(data, ctx);
				const focusIndex = panel.focusIndex;
				if (focusIndex === undefined) return undefined; // unreachable: one of the two focuses was set
				// The strip emptied under us (finished rows lingered out) — let go.
				if (panel.rowCount() <= 1) {
					leave();
					return undefined;
				}
				// Focus moved to a dialog/overlay — drop soft focus, let it have the key.
				if (!panel.editorFocused()) {
					leave();
					return undefined;
				}
				const decoded = decodeStripKey(data);
				if (!decoded.key || !AGENT_KEYS.has(decoded.key)) return closeAndPassthrough();
				switch (decoded.key) {
					case "up":
						if (focusIndex === 0) {
							// Back up out of the agent rows: onto the shells chip when
							// shells are running, otherwise out of the panel entirely.
							leave();
							if (panel.shellChipAvailable()) panel.setShellChipFocus(true);
						} else panel.setFocus(focusIndex - 1);
						return { consume: true };
					case "down":
						panel.setFocus(Math.min(panel.rowCount() - 1, focusIndex + 1));
						return { consume: true };
					case "leave":
						return doLeave(ctx);
					case "open": {
						// Claude Code's model: Enter swaps the view to the selection (and
						// switches an open view); Enter on `main` restores the main
						// transcript. Focus stays in the strip for the next switch.
						const run = panel.selectedRun();
						if (run) openView(ctx, run.taskId);
						else closeView();
						return { consume: true };
					}
					case "stop":
						return doStop();
					case "pageUp":
					case "pageDown":
						// Scroll an open view; with none open, swallow so the page keys
						// never leak into the editor while the strip holds focus.
						view?.scrollWith({ action: decoded.key });
						return { consume: true };
				}
			});
		} catch {
			// Mode without raw terminal input (print/RPC) — the strip is view-only.
		}
	};

	return { openView, closeView, viewOpen, registerPanelInputHook };
}
