/**
 * `/tasks`: the dialog that lists running shells, running agents and the
 * finished agents the user viewed. Enter views an agent or shows a shell's
 * details, x stops the selected task. Outside the TUI it prints a snapshot.
 * The rows and keys are in tasks-dialog.ts; this wires them to the session.
 */

import { canShowCustomUi } from "../../lib/notify/headless-output.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findConfigured } from "../../lib/models/model-policy.ts";
import { querySessionWork } from "../../lib/notify/session-work.ts";
import { safeThemeBold, safeThemePaint, truncateLine } from "../../lib/ui/tui-render.ts";
import type { LiveRunRegistry } from "./live-runs.ts";
import { isKeyRelease, keyId, keyText } from "../../lib/ui/key-input.ts";
import { moveTasksSelection, quitNote, renderShellDetail, renderTasksDialog, settleTasksView, shellDetailKey, tasksItems, type TasksView } from "./tasks-dialog.ts";
import { shellRows } from "./shell-panel.ts";
import type { trackShellTasks } from "../../lib/shell-run/shell-tasks.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import type { createStops } from "./stop-agents.ts";
import { type createViewHost, taskToolsHint } from "./view-host.ts";

export function createTasksCommand(
	deps: {
		pi: ExtensionAPI;
		shellTasks: ReturnType<typeof trackShellTasks>;
		liveRuns: LiveRunRegistry;
	} & Pick<ReturnType<typeof createStops>, "stopAgent"> &
		Pick<ReturnType<typeof createViewHost>, "openView">,
) {
	const { pi, shellTasks, liveRuns, stopAgent, openView } = deps;
	/** A run's model as Claude Code names it in `/tasks` (`Sonnet 5`), else its spec. */
	const modelLabel = (ctx: ExtensionContext, spec: string | undefined): string | undefined => {
		if (!spec) return undefined;
		try {
			return findConfigured(ctx.modelRegistry.getAvailable(), spec)?.name ?? spec;
		} catch {
			return spec; // no registry (a torn-down session)
		}
	};

	/**
	 * `/tasks`: Claude Code's Background dialog (findings §40): running shells,
	 * running agents, and the finished agents the user viewed. Enter views an
	 * agent or shows a shell's details in the dialog, x stops the selected
	 * running task, Esc closes. Enter on the shells chip below the editor opens
	 * it too.
	 */
	const openTasksDialog = async (ctx: ExtensionContext) => {
		if (!canShowCustomUi(ctx)) {
			if (ctx.mode !== "rpc") return;
			const lines = [
				...shellRows(shellTasks.list(), Date.now()).map((task) => `- ${task.id} [shell, ${task.status}] ${task.command ?? task.description}`),
				...liveRuns.list().filter((run) => run.depth === 0).map((run) => `- ${run.taskId} [${run.name}, ${run.status}] ${run.label}`),
			];
			ctx.ui.notify([
				"The interactive task viewer requires TUI mode; showing a task snapshot instead.",
				...(lines.length ? lines : ["No background tasks in this session."]),
				taskToolsHint(),
			].join("\n"), "info");
			return;
		}
		const build = () => {
			const runs = liveRuns.list().filter((run) => run.depth === 0);
			// The shells the chip counts, so Enter on a chip whose shell just finished finds it.
			const shells = shellRows(shellTasks.list(), Date.now()).map((task) => ({
				kind: "shell" as const,
				id: task.id,
				text: task.command ?? task.description,
				running: task.status === "running",
				status: task.status,
			}));
			const agents = [
				...runs.filter((run) => run.status === "running"),
				...runs.filter((run) => run.status !== "running" && run.viewed),
			].map((run) => ({ kind: "agent" as const, taskId: run.taskId, text: run.label, model: modelLabel(ctx, run.model), running: run.status === "running" }));
			return { shells, agents };
		};
		/**
		 * What quitting would stop, read when the dialog paints and on its ticker:
		 * it counts monitors, workflows and scheduled jobs, whose changes do not
		 * rebuild the snapshot.
		 */
		const currentQuitNote = () => {
			const work = querySessionWork(pi.events);
			return quitNote(work.tasks.filter((task) => task.status === "running").length, work.crons.length);
		};
		let shownQuitNote = currentQuitNote();
		let selected = 0;
		// Rebuilt when a run or shell changes, not per frame or keystroke.
		let snapshot = build();
		// The rows on screen: keys act on what the user sees, even when a change
		// has rebuilt the snapshot and its render is still pending.
		let shown = tasksItems(snapshot);
		// The list, or one shell's details inside the same dialog.
		let dialogView: TasksView = { mode: "list" };
		const shellById = (id: string) => shellTasks.list().find((task) => task.id === id);
		const stopShell = (task: { stop(): void } | undefined) => {
			try {
				task?.stop();
			} catch {
				// A dead process's stop() throwing must not break the dialog.
			}
		};
		const chosen = await panelUi(pi.events, ctx.ui).custom<string | null>((tui, theme, _keybindings, done) => {
			const paint = { fg: safeThemePaint(theme), bold: safeThemeBold(theme) };
			const refresh = () => {
				snapshot = build();
				tui.requestRender();
			};
			const unsubscribe = liveRuns.subscribe(refresh);
			const unsubscribeShells = shellTasks.subscribe(refresh);
			// A running shell's details follow its runtime and output once a second,
			// and the list drops a finished shell once its linger window ends, as
			// the chip does (a rebuild only when that row set changes).
			const ticker = setInterval(() => {
				if (dialogView.mode === "shell") {
					if (shellById(dialogView.id)?.status === "running") tui.requestRender();
				} else if (snapshot.shells.some((shell) => !shell.running) && shellRows(shellTasks.list(), Date.now()).length !== snapshot.shells.length) {
					refresh();
				} else if (currentQuitNote() !== shownQuitNote) {
					tui.requestRender();
				}
			}, 1000);
			ticker.unref?.();
			const finish = (value: string | null) => {
				clearInterval(ticker);
				unsubscribe();
				unsubscribeShells();
				done(value);
			};
			return {
				render: (width: number) => {
					const task = dialogView.mode === "shell" ? shellById(dialogView.id) : undefined;
					dialogView = settleTasksView(dialogView, task !== undefined);
					if (dialogView.mode === "shell" && task) {
						return ["", ...renderShellDetail(task, width - 2, Date.now(), paint).map((line) => `  ${line}`), ""].map((line) => truncateLine(line, width));
					}
					shown = tasksItems(snapshot);
					selected = Math.max(0, Math.min(selected, shown.length - 1));
					shownQuitNote = currentQuitNote();
					return ["", ...renderTasksDialog({ ...snapshot, selected, width, quitNote: shownQuitNote }, paint), ""].map((line) => truncateLine(line, width));
				},
				handleInput: (data: string) => {
					if (isKeyRelease(data)) return;
					const id = keyId(data);
					if (dialogView.mode === "shell") {
						const task = shellById(dialogView.id);
						const action = shellDetailKey(id, keyText(data), task?.status === "running");
						if (action === "close") return finish(null);
						if (action === "back") dialogView = { mode: "list" };
						else if (action === "stop") stopShell(task);
						tui.requestRender();
						return;
					}
					const items = shown;
					if (id === "escape") return finish(null);
					if (id === "up" || id === "down") {
						selected = moveTasksSelection(selected, id, items.length);
						tui.requestRender();
						return;
					}
					const item = items[selected];
					if (id === "enter" && item?.kind === "agent") return finish(item.taskId);
					if (id === "enter" && item?.kind === "shell") {
						dialogView = { mode: "shell", id: item.id };
						tui.requestRender();
						return;
					}
					if (keyText(data)?.toLowerCase() === "x" && item?.running) {
						if (item.kind === "agent") void stopAgent(item.taskId);
						else stopShell(shellById(item.id));
						tui.requestRender();
					}
				},
				invalidate: () => {},
			};
		});
		if (chosen) openView(ctx, chosen);
	};
	registerLocalCommand(pi, "tasks", {
		description: "List background tasks: shells, running agents, and the agents you viewed",
		handler: async (_args, ctx) => openTasksDialog(ctx as ExtensionContext),
	});

	return { openTasksDialog };
}
