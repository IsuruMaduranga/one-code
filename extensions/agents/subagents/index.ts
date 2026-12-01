/**
 * subagents extension — Claude Code's Agent/Task tool, plus send_message.
 *
 * Delegates a task to a specialist agent running in-process (its own
 * AgentSession, see runner.ts) with its own context window. Agent definitions
 * come from `.claude/agents/*.md`
 * (project), `~/.claude/agents/*.md` (user), and the catalog bundled with this
 * package — the same markdown + frontmatter format Claude Code uses.
 *
 * Claude Code features covered: parallel tasks, per-call `model`/`thinking`
 * overrides, `fork` (a child inheriting this conversation), `isolation:
 * "worktree"`, background execution (every run returns immediately — CC parity
 * — stays addressable via task_output/task_stop, and steers its completion
 * into the conversation as a system notification), and SendMessage (reach a
 * running agent live, or resume a finished one with its context intact —
 * children persist their sessions per run to make that possible).
 *
 * This file is the wiring: the state every part shares, the runtime, the
 * lifecycle handlers and the tool registrations. Each part is a module that
 * exports one function taking what it needs: the catalog (catalog.ts), the
 * blocks on message 1 (capability-blocks.ts), hand-backs (hand-back.ts),
 * stops (stop-agents.ts), the agent view and the strip's keys (view-host.ts),
 * a fork's inputs (fork-inputs.ts), running a child (run-launch.ts), the
 * nested Agent tool (nested-agent-tool.ts), the Agent call (agent-tool.ts),
 * SendMessage (send-message.ts) and the commands (agents-commands.ts,
 * tasks-command.ts, model-command.ts). Where two parts call each other, the
 * earlier one is handed a one-line function that calls the later one.
 */

import { feature } from "../../lib/profile/feature.ts";
import { CHILD_WROTE_CHANNEL, type ChildWrote } from "../../lib/agents/child-writes.ts";
import { existsSync } from "node:fs";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MODEL_UNUSABLE_CHANNEL, type ModelUnusableEvent, withoutUnusable } from "../../lib/models/model-unusable.ts";

import { deferBaseTool, queryDeferred } from "../../lib/request/deferred.ts";
import { watchMcpTools } from "../../lib/plugins/mcp-share.ts";
import { sessionModelTier } from "../../lib/models/session-model-tier.ts";
import { levelOwnership } from "../../lib/models/tier-thinking.ts";
import { type DescriptionForm, followDescriptionForm, registerVariantTool } from "../../lib/profile/tool-variants.ts";
import { prepareAgentArguments } from "./agent-args.ts";
import { projectConfigDirName } from "../../lib/profile/sources.ts";
import { runningAfterCompactionReminder } from "./running-after-compaction.ts";
import { watchPermissionBridge } from "../../lib/agents/subagent-gate.ts";
import { watchHookBridge } from "../../lib/agents/hook-bridge.ts";
import { REMINDER_CHANNEL } from "../../lib/request/reminders.ts";
import { type BackgroundTask, TASK_REGISTER_CHANNEL } from "../../lib/agents/task-registry.ts";
import { SESSION_WORK_CHANNEL, sessionBackgroundTask, type SessionWorkQuery } from "../../lib/notify/session-work.ts";
import { type AgentRunRecord, RunRegistry } from "./runs.ts";
import { SubagentRuntime } from "./runner.ts";
import { agentReportDisplay, agentResultDisplay, sendMessageResultDisplay } from "./result-display.ts";
import { subagentWords, withPeerPassages } from "./words.ts";
import { textForModel } from "../../lib/agents/child-extensions.ts";
import { findProjectRoot } from "../../lib/context/git.ts";
import { followEnteredWorktree, registerWorktreeIsolation } from "../../lib/agents/worktree-isolation.ts";
import { sessionWorkCwd } from "../../lib/agents/worktree-channel.ts";
import { sanitizeDisplayText } from "../../lib/ui/terminal-text.ts";
import { ClickToggles, clickToExpand, elbowIndent, rowRenderers, toolRenderers, withResultDisplay, customMessageText, expandHintFor, liveUiCtx, notificationComponent } from "../../lib/ui/tui-render.ts";
import { LiveRunRegistry } from "./live-runs.ts";
import { SubagentWidget } from "./panel-widget.ts";
import { PERMISSION_STATUS_CHANNEL, type PermissionStatus } from "../../lib/rules/modes.ts";
import { trackShellTasks } from "../../lib/shell-run/shell-tasks.ts";
import { readStringsState, recordState } from "../../lib/request/ledger/state.ts";
import { dockRowsReporter, trackDockRows } from "../../lib/ui/dock-rows.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import { type Resident, residentPending, type SharedFlags, type StopKind, type LiveHandle } from "./run-shapes.ts";
import { subagentParams, type SubagentParams } from "./tool-params.ts";
import { createForkInputs } from "./fork-inputs.ts";
import { createAgentCatalog } from "./catalog.ts";
import { createCapabilityBlocks } from "./capability-blocks.ts";
import { registerSubagentModelCommand } from "./model-command.ts";
import { createHandBack } from "./hand-back.ts";
import { createStops } from "./stop-agents.ts";
import { createViewHost } from "./view-host.ts";
import { createTasksCommand } from "./tasks-command.ts";
import { createRunLaunch } from "./run-launch.ts";
import { createNestedAgentTool } from "./nested-agent-tool.ts";
import { createAgentCall } from "./agent-tool.ts";
import { createSendMessage } from "./send-message.ts";
import { createAgentsCommands } from "./agents-commands.ts";
import { featureEnabled, profileText, toolLive } from "../../lib/profile/profile.ts";
import { WEB_FETCH_AGENT_QUERY_CHANNEL, type WebFetchAgentQuery, webFetchAgentDenied, webFetchAgentOffered } from "../../lib/agents/web-fetch-agent.ts";
import { webFetchAgentDefinition } from "./web-fetch-agent.ts";

/** The `one-code:state` key of the models this account refused (lib/models/model-unusable.ts). */
const REFUSED_MODELS_STATE = "subagents:refused-models";

function subagentsExtension(pi: ExtensionAPI) {
	/**
	 * The profile's subagent words (fails closed: every Agent call reads them),
	 * with the peer passages while the `peers` feature is on. The feature is
	 * fixed for the process, so the text is too. A profile that runs the
	 * feature supplies the group (lib/profile/profile.ts TEXT_GROUP_READERS).
	 */
	const words = withPeerPassages(subagentWords(), featureEnabled("peers") ? profileText().peers?.tools : undefined);
	const requestTier = sessionModelTier(pi);
	const registry = new RunRegistry();
	const shared: SharedFlags = { permissionMode: "auto", lastCtx: undefined, shuttingDown: false, parentBusy: false };
	pi.events.on(PERMISSION_STATUS_CHANNEL, (data) => {
		const mode = (data as Partial<PermissionStatus> | undefined)?.mode;
		if (typeof mode === "string") shared.permissionMode = mode;
	});
	/**
	 * Task ids with a blocking child (nested spawn or SendMessage resume) currently
	 * running (SendMessage must wait for these). Keyed by task id, like `residents`:
	 * run NAMES repeat across a session (the model reuses "reviewer"), and a name key
	 * routed a message addressed to the older task id to the newer agent (M1).
	 */
	const runningIds = new Set<string>();
	/** Every task this extension registered, by task id: the latest for an agent resumed under the same id. */
	const tasks = new Map<string, BackgroundTask>();
	const registerTask = (task: BackgroundTask) => {
		tasks.set(task.id, task);
		pi.events.emit(TASK_REGISTER_CHANNEL, task);
	};
	/** Task id → live resident. */
	const residents = new Map<string, Resident>();
	// A resident busy on a later turn (a steer that ran on its own, its own cron
	// fire) has no running task, yet it is still session work: yield waits for it
	// and the turn-end line counts it (lib/notify/session-work.ts). One whose task
	// still runs, its first one or a SendMessage turn's (under a new task id), is
	// reported by the background extension's registry.
	pi.events.on(SESSION_WORK_CHANNEL, (data) => {
		const query = data as SessionWorkQuery;
		for (const [taskId, resident] of residents) {
			if (!residentPending(resident) || tasks.get(taskId)?.status === "running" || resident.turnTask?.status === "running") continue;
			query.tasks.push(sessionBackgroundTask({ id: taskId, kind: "subagent", status: "running", description: tasks.get(taskId)?.description ?? taskId }));
		}
	});
	/**
	 * Task id → the main session's tool call that started the run's current
	 * turn (its Agent call, or the latest SendMessage to it); a nested run
	 * answers with its parent's (`parentTaskOf`). The permission gate reads the
	 * main session only as far as that call (safety/permissions/auto-mode/history.ts
	 * childHistoryCursor). Ids only, a few per run.
	 */
	const mainCallFor = new Map<string, string>();
	const parentTaskOf = new Map<string, string>();
	const mainCallOf = (taskId: string): string | undefined => {
		// Bounded: nesting is capped far below this, and a cycle must not hang the gate.
		for (let id: string | undefined = taskId, depth = 0; id !== undefined && depth < 8; id = parentTaskOf.get(id), depth++) {
			const call = mainCallFor.get(id);
			if (call) return call;
		}
		return undefined;
	};

	// The live subagent panel (Claude Code's below-editor agent tree): a registry
	// of every in-process child fed by the runner's live sink, a below-editor
	// strip, and taskId→kill handles for the viewer's stop/stop-all. The same
	// widget carries the background-shell manager (chip → list → details), fed
	// by the bash tasks that cross TASK_REGISTER_CHANNEL.
	const liveRuns = new LiveRunRegistry();
	/** taskId → kill handle: a resident's kill resolves when it has exited; a blocking run exposes `result`. */
	const liveHandles = new Map<string, LiveHandle>();
	/**
	 * Task ids the user asked to stop (task_stop / x / ctrl+x ctrl+k / session teardown). A
	 * kill still surfaces as an exit, but it neither completed nor failed — so the
	 * strip and the notification read this to say "Stopped" instead of the
	 * misleading "Completed"/"failed" (TUI-REVIEW L1). Cleared when a run (re)starts.
	 * "all" marks a stop of every agent at once, whose one notification names
	 * them all, so the agent's own is dropped (stop-all.ts).
	 */
	const stoppedTaskIds = new Map<string, StopKind>();
	const shellTasks = trackShellTasks(pi);
	const panel = new SubagentWidget(liveRuns, () => shared.lastCtx, shellTasks, dockRowsReporter(pi.events, "subagents"));
	// The other strips below the editor (workflow status rows), so the agent view leaves their rows free.
	const dock = trackDockRows(pi.events);

	// Live MCP tool definitions published by the mcp extension; injected into
	// child sessions so subagents share the parent's open connections (no reconnect).
	const awaitMcpTools = watchMcpTools(pi.events);

	// The parent permissions extension's decision closure, used to gate a child's
	// tool calls through the real pipeline (mode inheritance, classifier, prompts
	// bubbled to the user). Undefined until permissions emits it at session start;
	// a child built before then falls back to the fail-closed local gate.
	const getPermissionBridge = watchPermissionBridge(pi);
	// Likewise the hooks extension's bridge: the user's PreToolUse/PostToolUse
	// hooks run for a child's tool calls too (lib/agents/hook-bridge.ts).
	const getHookBridge = watchHookBridge(pi);

	/**
	 * Models this account cannot run, learned during the session: the auto-mode
	 * classifier's rejections arrive on the shared channel, a child's own
	 * provider refusal is reported by the runtime. Both roles pick from one
	 * floor, so both would otherwise keep landing on the same refused model
	 * (lib/models/model-unusable.ts). `usableModels` is the catalog every resolution
	 * and menu here reads.
	 */
	const unusableModels = new Set<string>();
	const usableModels = (ctx: ExtensionContext) => withoutUnusable(ctx.modelRegistry.getAvailable(), unusableModels);
	const rememberUnusable = (model: string) => {
		if (unusableModels.has(model)) return false;
		unusableModels.add(model);
		// A refusal is a durable fact of the account, not UI prose: a resumed
		// session must not pick the same model and announce it again.
		recordState(pi, REFUSED_MODELS_STATE, [...unusableModels]);
		return true;
	};
	pi.events.on(MODEL_UNUSABLE_CHANNEL, (data) => {
		// The default may have been that model: recompute and republish the
		// reminder/banner so the next request already names the replacement.
		const event = data as ModelUnusableEvent;
		if (rememberUnusable(event.model) && shared.lastCtx) emitModelStatus(shared.lastCtx, shared.lastCtx.model, event.model);
	});

	// After `enter_worktree` the session works in the worktree, but pi keeps
	// ctx.cwd at the original checkout: spawns start where the session works.
	const enteredWorktree = followEnteredWorktree(pi.events);
	const workCwd = (ctx: ExtensionContext) => sessionWorkCwd(enteredWorktree(), ctx.cwd);

	/**
	 * The in-process runner, built lazily on first run and shared across all runs.
	 * A failed build (a malformed models.json or auth.json) is forgotten, so the
	 * next spawn tries again instead of every later spawn failing on the same
	 * rejected promise; callers await it before they mark a run as running
	 * (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 L8).
	 */
	let runtimePromise: Promise<SubagentRuntime> | undefined;
	const getRuntime = (ctx: ExtensionContext) =>
		(runtimePromise ??= SubagentRuntime.create(
			ctx.cwd,
			awaitMcpTools,
			getPermissionBridge,
			getHookBridge,
			// A child extension handler threw. pi's wrapper swallows it inside the
			// child, so this is the only trace; shown in the parent's UI (stderr
			// when headless), through the live ctx so a late one cannot throw.
			(runName, error) => {
				const text = `Subagent ${runName ?? "(unnamed)"}: extension error in ${error.event} (${error.extensionPath}): ${error.error}`;
				const live = liveUiCtx(shared.lastCtx);
				if (live) live.ui.notify(text, "warning");
				else process.stderr.write(`${text}\n`);
			},
			(model, reason) => {
				if (!rememberUnusable(model)) return;
				pi.events.emit(MODEL_UNUSABLE_CHANNEL, { model, reason } satisfies ModelUnusableEvent);
				const live = liveUiCtx(shared.lastCtx);
				live?.ui.notify(`Subagent model ${model} is not usable on this account (${reason}); automatic selection skips it from now on.`, "warning");
				if (shared.lastCtx) emitModelStatus(shared.lastCtx, shared.lastCtx.model, model);
			},
			(path, agent) => pi.events.emit(CHILD_WROTE_CHANNEL, { path, ...(agent ? { agent } : {}) } satisfies ChildWrote),
			() => queryDeferred(pi.events),
			// The mode a fork's calls are checked in, read live at each of its requests (parent-mode.ts).
			() => shared.permissionMode,
			// Whether a named agent may take its tier's thinking level: not when the user picked the session's level.
			() => (shared.lastCtx ? levelOwnership(shared.lastCtx.sessionManager.getBranch()) : { source: "user", launchReleased: false }),
		).catch((error: unknown) => {
			runtimePromise = undefined;
			throw error;
		}));
	/** The runtime, or the startup error as a message a failed run can report. */
	const runtimeOrError = (ctx: ExtensionContext): Promise<SubagentRuntime | string> =>
		getRuntime(ctx)
			.then((runtime) => (shared.shuttingDown ? subagentResultText().runtimeProblem({ kind: "sessionEnded" }) : runtime))
			.catch((error: unknown) => subagentResultText().runtimeProblem({ kind: "failed", osMessage: error instanceof Error ? error.message : String(error) }));

	/**
	 * Whether the built-in web-fetch agent stands in for web_fetch now
	 * (lib/agents/web-fetch-agent.ts): the session model's tier decides, so it
	 * follows a model switch. The web-fetch tool asks it to withdraw itself.
	 * Nothing is offered before the session's tier is known. The deny rules are
	 * read at session start and at a model switch (`followWebFetchDeny`),
	 * before the web-fetch tool asks: this extension loads first.
	 */
	let webFetchDenied = false;
	const followWebFetchDeny = (ctx: ExtensionContext) => {
		webFetchDenied = webFetchAgentDenied(ctx.cwd);
	};
	const webFetchEligible = (): boolean => {
		let tier: ReturnType<typeof requestTier>;
		try {
			tier = requestTier();
		} catch {
			return false;
		}
		return webFetchAgentOffered({ featureOn: featureEnabled("web-fetch-agent"), defined: words.webFetchAgent !== undefined, agentTool: toolLive("Agent"), webFetchTool: toolLive("web_fetch"), denied: webFetchDenied, tier });
	};
	// Resolve on the first eligible offer or reader resume. Remember a missing or invalid file for this session too.
	let reader: ReturnType<typeof webFetchAgentDefinition> | null;
	const webFetchAgent = (resuming = false) => {
		if (!resuming && !webFetchEligible()) return undefined;
		if (reader === undefined) reader = webFetchAgentDefinition(words) ?? null;
		return reader ?? undefined;
	};
	const webFetchOffered = () => webFetchAgent() !== undefined;
	pi.events.on(WEB_FETCH_AGENT_QUERY_CHANNEL, (data) => {
		(data as WebFetchAgentQuery).offered = webFetchOffered();
	});

	// The agents a session can run, and their rows for the model (catalog.ts).
	const { agentSources, loadAgents, catalogLines, describeAgents, childCatalog } = createAgentCatalog(pi, webFetchAgent);

	const reconstructRuns = (ctx: ExtensionContext) => {
		/** Loop-invariant; computed lazily so worktree-free histories pay nothing. */
		let sharedRoot: string | undefined;
		/** A resident messaged N times embeds its record N times; stat and register each worktree once. */
		const worktreesSeen = new Set<string>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			const msg = entry.message;
			// Both the current names and the pre-rename ones, so runs recorded before the
			// Agent/SendMessage rename still reconstruct on resume.
			if (msg.role !== "toolResult" || !["Agent", "SendMessage", "subagent", "send_message"].includes(msg.toolName ?? "")) continue;
			const records = (msg.details as { agentRuns?: AgentRunRecord[] } | undefined)?.agentRuns;
			for (const record of records ?? []) {
				registry.add(record);
				// A kept worktree can host a resumed run in a NEW process, where
				// createWorktree's registration no longer exists — re-register so the
				// git-isolation guard survives the restart. A removed worktree's entry
				// is inert (no session runs there any more). findProjectRoot instead of
				// `git rev-parse` because session_start handlers must stay fast
				// (findings §15); a slightly-off sharedRoot only softens one message —
				// the worktree containment check itself uses the exact record.cwd.
				if (record.worktree && !worktreesSeen.has(record.cwd)) {
					worktreesSeen.add(record.cwd);
					if (!existsSync(record.cwd)) continue;
					sharedRoot ??= findProjectRoot(ctx.cwd) ?? ctx.cwd;
					registerWorktreeIsolation(record.cwd, sharedRoot);
				}
			}
		}
	};

	// The three blocks message 1 carries (the model menu, the agent catalog, the tiny tier's steer) and the banner's status (capability-blocks.ts).
	const { noticedModels, notifyModelOnce, resolveAutoDefault, emitModelStatus, emitAgentCatalog, emitDelegationSteer } = createCapabilityBlocks({ pi, shared, words, requestTier, usableModels, unusableModels, agentSources, describeAgents, webFetchOffered });

	/** A run that is still working: a live child, or a resident with a turn pending. */
	const stillRunning = (taskId: string): boolean => {
		const resident = residents.get(taskId);
		return (resident !== undefined && residentPending(resident)) || runningIds.has(taskId);
	};
	pi.on("agent_start", () => {
		shared.parentBusy = true;
		return undefined;
	});
	pi.on("agent_settled", () => {
		shared.parentBusy = false;
	});

	pi.on("session_start", (_event, ctx) => {
		// The account's refusals follow the branch: restore the selection floor
		// before building the menu, or this process picks the refused model again.
		for (const model of readStringsState(ctx, REFUSED_MODELS_STATE)) unusableModels.add(model);
		shared.lastCtx = ctx;
		followWebFetchDeny(ctx);
		// A replaced session (/clear, /new, /resume) never reaches this instance
		// with the old one's agents: pi emits `session_shutdown` (reason "new" /
		// "resume") to the OLD extension instance, which stops every agent below,
		// then re-runs this factory for the new session (verified live on pi
		// 0.84.1, SUBAGENT-REVIEW-2026-09-04 appendix B). So the state here is
		// always fresh; only a resumed session's persisted run records are rebuilt.
		reconstructRuns(ctx);
		emitModelStatus(ctx);
		emitAgentCatalog(ctx);
		emitDelegationSteer();
		registerPanelInputHook(ctx);
	});
	pi.on("model_select", (event, ctx) => {
		followWebFetchDeny(ctx);
		emitModelStatus(ctx, event.model);
		// The web-fetch agent's row follows the new model's tier.
		emitAgentCatalog(ctx);
		emitDelegationSteer();
	});
	/**
	 * The main conversation's runs still going at the last compaction, and the
	 * compaction entry they belong to: named on the next request, as far as
	 * they are still going then.
	 */
	let runningAtCompaction: { entryId: string | undefined; taskIds: string[] } | undefined;
	// A compaction opens an epoch, which renders the three blocks from live state:
	// refresh them, so a catalog that changed on disk since is current. The calls
	// that started the background runs went into the summary, so the runs still
	// going are named once on the new epoch's first request. Only the main
	// conversation's own runs: a nested run reports to the agent that spawned it.
	pi.on("session_compact", (event, ctx) => {
		emitModelStatus(ctx);
		emitAgentCatalog(ctx);
		emitDelegationSteer();
		const taskIds = [...registry.list()].filter((record) => (record.depth ?? 0) === 0 && stillRunning(record.taskId)).map((record) => record.taskId);
		runningAtCompaction = taskIds.length > 0 ? { entryId: event?.compactionEntry?.id, taskIds } : undefined;
	});
	// Named when the request is built, not at the compaction: the next request can
	// come much later (a manual /compact waits for the next prompt), and a run that
	// finished meanwhile is not running. The run's own notification says it ended.
	// A /tree to a branch without that compaction still shows the calls.
	pi.on("turn_start", (_event, ctx) => {
		const owed = runningAtCompaction;
		if (!owed) return;
		runningAtCompaction = undefined;
		if (owed.entryId !== undefined && !ctx.sessionManager.getBranch().some((entry) => entry.id === owed.entryId)) return;
		const going = owed.taskIds
			.filter(stillRunning)
			.map((taskId) => registry.resolve(taskId))
			.filter((record): record is AgentRunRecord => record !== undefined)
			.map((record) => ({ name: record.name, taskId: record.taskId }));
		const text = runningAfterCompactionReminder(going);
		if (text) pi.events.emit(REMINDER_CHANNEL, { text, key: "subagents-running-after-compaction", untilCompaction: true });
	});
	// The catalog is read from disk at each run's start, so an agent file added
	// or deleted mid-session reaches the model: the render step announces a
	// changed catalog, live minus what the epoch told (R3-M28).
	pi.on("before_agent_start", (_event, ctx) => {
		emitAgentCatalog(ctx);
	});
	// The selected branch's runs: the abandoned branch's finished ones are not
	// addressable from it (SendMessage, list_agents), as on a resume. A run still
	// going, a resident between turns and a nested run (recorded only in memory)
	// stay reachable, and so do names held for spawns in flight.
	pi.on("session_tree", (_event, ctx) => {
		registry.retain((record) => liveRuns.get(record.taskId)?.status === "running" || residents.get(record.taskId)?.handle.exited() === false || parentTaskOf.has(record.taskId));
		reconstructRuns(ctx);
	});
	pi.on("session_shutdown", async () => {
		// Teardown — at process exit AND on /clear, /new, /resume (pi replaces the
		// session and re-runs this factory; afterwards every use of this
		// instance's ctx or pi throws). Kills must not surface as "terminated"
		// notifications; the panel and the transcript view must stop painting
		// before the ctx goes stale (a timer painting on the dead ctx took the
		// whole process down — SUBAGENT-REVIEW H1); and the exits — including the
		// worktree cleanups they trigger — get a bounded moment to finish (S14).
		shared.shuttingDown = true;
		closeView();
		const exits = stopAllAgents();
		panel.dispose();
		shared.lastCtx = undefined;
		if (exits.length === 0) return;
		let timer: NodeJS.Timeout | undefined;
		try {
			const deadline = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 1_500);
			});
			await Promise.race([Promise.allSettled(exits), deadline]);
		} finally {
			clearTimeout(timer);
		}
	});

	// What reaches the main conversation from an agent: its messages, its reports and its output file (hand-back.ts).
	const { notify, bounded, relayToParent, notifyAgentMessage, outputLogPath, updateOutputFile, notifyHandBack } = createHandBack({ pi, shared, registry, residents });
	// Stopping one agent, or every running one with ctrl+x ctrl+k (stop-agents.ts).
	const { stopThatEnded, stopAgent, stopAllAgents } = createStops({ pi, registry, liveRuns, liveHandles, stoppedTaskIds, panel, notify });

	// The agent view over the transcript and the keys of the strip below the editor (view-host.ts).
	const { openView, closeView, viewOpen, registerPanelInputHook } = createViewHost({
		pi, shared, liveRuns, panel, dock, stopAgent,
		// Assembled below: the view opens the tasks dialog, and the dialog opens a view.
		openTasksDialog: (ctx) => openTasksDialog(ctx),
	});

	// Compact transcript rendering for the notifications this extension injects
	// (full body on ctrl+o); the verbose framing stays model-only.
	// A message is addressed from the agent's task id; its headline names the
	// agent, from the live registry or the message's own details (a resumed
	// session has no live runs).
	const clicked = new ClickToggles();
	for (const customType of ["subagent-message", "subagent-result"]) {
		pi.registerMessageRenderer(customType, (message, options, theme) => {
			const details = (message as { details?: { taskId?: unknown; name?: unknown } }).details;
			const agentName = (from: string): string | undefined =>
				liveRuns.get(from)?.name ?? (details?.taskId === from && typeof details.name === "string" ? details.name : undefined);
			return clickToExpand(clicked, message, options.expanded, (expanded) =>
				notificationComponent(theme, customMessageText(message.content), expanded, { agentName, hint: expandHintFor(options) }),
			);
		});
	}

	// What a fork takes from this conversation, and the files that let it resume (fork-inputs.ts).
	const { forkInputs, readForkPrompt, readForkRequest, forkResumeTools } = createForkInputs(pi);
	// What a child may spawn itself: the nested Agent tool and its cron tools (nested-agent-tool.ts).
	const { spawnToolsFor } = createNestedAgentTool({
		pi, shared, words, registry, residents, parentTaskOf, mainCallOf, usableModels, getPermissionBridge,
		loadAgents, catalogLines, childCatalog, notifyModelOnce, bounded,
		// Assembled below: a nested Agent call runs a child, and a child is handed this tool.
		executeRun: (...args) => executeRun(...args),
	});
	// Starting a child and seeing it through: a blocking run, a background resident, a `/btw` fork (run-launch.ts).
	const { trackLiveRun, executeRun, forgetRuns, launchResident } = createRunLaunch({
		pi, shared, registry, residents, runningIds, liveRuns, liveHandles, stoppedTaskIds, mainCallFor, mainCallOf, registerTask, workCwd, runtimeOrError, spawnToolsFor,
		forkInputs, bounded, relayToParent, notifyAgentMessage, outputLogPath, updateOutputFile, notifyHandBack, stopThatEnded, stopAgent,
	});

	// Claude Code's Agent text, short or long by the model's tier
	// (agent-description.ts, lib/profile/tool-variants.ts); registered again when the
	// form changes.
	const agentParams = subagentParams(words);
	// What an Agent call does: check it, resolve its model, then run it blocking or launch a resident (agent-tool.ts).
	const runAgentCall = createAgentCall({
		pi, shared, registry, mainCallFor, workCwd, usableModels, runtimeOrError,
		loadAgents, describeAgents, resolveAutoDefault, notifyModelOnce, bounded, executeRun, forgetRuns, launchResident,
	});
	const agentTool = defineTool({
		name: "Agent",
		label: "Agent",
		...withResultDisplay(
			toolRenderers<{ subagent_type?: string; task?: string; prompt?: string; description?: string; action?: string }>("Agent", {
				title: (a) => (a ? [a.subagent_type, a.description ?? a.task ?? a.prompt ?? a.action].filter(Boolean).join(": ") || undefined : undefined),
				result: agentReportDisplay,
			}),
			(result, expanded, context) => agentResultDisplay(result.details, { expanded, prompt: context.args?.task ?? context.args?.prompt, expandHint: expandHintFor(context) }),
		),
		description: words.agentDescription({ form: "short", configDir: projectConfigDirName() }),
		promptSnippet: words.agentPromptSnippet,
		parameters: agentParams,
		prepareArguments: prepareAgentArguments as (args: unknown) => SubagentParams,
		execute: runAgentCall,
	});
	const describeAgent = (form: DescriptionForm, withheld: readonly string[]) => textForModel("subagents", withheld).agentDescription({ form, configDir: projectConfigDirName() });
	const setAgentDescription = registerVariantTool<string>(pi, describeAgent("short", []), (description) => ({ ...agentTool, description }));
	followDescriptionForm(pi, (form, _tier, withheld) => setAgentDescription(describeAgent(form, withheld)));

	// SendMessage: reach a live agent or resume a finished one; what the user types while viewing an agent goes the same way (send-message.ts).
	const { SendMessageParams, sendMessage } = createSendMessage({
		pi, words, registry, residents, runningIds, liveRuns, liveHandles, mainCallFor, mainCallOf, registerTask, workCwd, runtimeOrError, panel,
		loadAgents, catalogLines, readForkPrompt, readForkRequest, forkResumeTools, bounded, notifyAgentMessage, outputLogPath, notifyHandBack, stopThatEnded, stopAgent, viewOpen, trackLiveRun, spawnToolsFor,
	});

	const sendMessageTool = defineTool({
		name: "SendMessage",
		label: "Send Message",
		// Claude Code draws no call line, only the dim result row (findings §103); a one-shot reply is a report and shows as text.
		...rowRenderers<{ to?: string; summary?: string }>(
			"Send Message",
			(result, view) => {
				const line = view.isError ? undefined : sendMessageResultDisplay(result.details);
				// The agent's name can be the model's words, so its escapes are removed.
				return line === undefined ? undefined : elbowIndent([view.theme.fg("dim", sanitizeDisplayText(line))]);
			},
			{ title: (a) => (a?.to ? `to ${a.to}${a.summary ? `: ${a.summary}` : ""}` : undefined), result: agentReportDisplay },
		),
		description: words.sendMessageDescription,
		parameters: SendMessageParams,
		execute: (toolCallId, params, signal, _onUpdate, ctx) => sendMessage(toolCallId, params, signal, ctx),
	});
	pi.registerTool(sendMessageTool);
	deferBaseTool(pi.events, "SendMessage", ["message", "agent", "resume", "continue", "teammate"]);

	// `/tasks`: the dialog of running shells and agents (tasks-command.ts).
	const { openTasksDialog } = createTasksCommand({ pi, shellTasks, liveRuns, stopAgent, openView });
	// `list_agents`' answer and `/agents` (agents-commands.ts).
	const { listAgents } = createAgentsCommands({ pi, registry, residents, runningIds, panel, openView, describeAgents });

	pi.registerTool({
		name: "list_agents",
		label: "List Agents",
		...toolRenderers("List Agents"),
		description: words.listAgentsDescription,
		parameters: Type.Object({}),
		execute: listAgents,
	});
	// Eager, as Claude Code's ListAgents is: not emitted on the deferral channel.

	// `/subagent`: the default model for subagent and workflow runs (model-command.ts).
	registerSubagentModelCommand({ pi, usableModels, emitModelStatus, noticedModels });
}

export default feature("subagents", subagentsExtension);
