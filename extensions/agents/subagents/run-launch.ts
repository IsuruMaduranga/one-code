/**
 * Starting a child and seeing it through. A run either blocks until the child
 * finishes (a nested spawn, and every run in a one-shot mode) or launches a
 * background resident that reports by notification and stays reachable for
 * SendMessage. Both register the run in the live panel, create its worktree
 * when asked and clean it up at the end. `/btw`'s fork launches a resident
 * that inherits the conversation and the side question.
 */

import { agentOwnsCronJobs } from "../../lib/agents/agent-cron.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { modelSpec } from "../../lib/models/model-policy.ts";
import { BTW_FORK_CHANNEL, btwForkDescription, btwForkName, btwForkRecord, btwForkTaskId, type BtwForkRequest, type BtwForkResult } from "../../lib/side-calls/btw-fork.ts";
import { REMINDER_CHANNEL, type ReminderPayload } from "../../lib/request/reminders.ts";
import type { BackgroundTask } from "../../lib/agents/task-registry.ts";
import { type ChildOutcome, forkTaskMessage, OUTPUT_CAP } from "./outcome.ts";
import { type AgentRunRecord, FORK_AGENT, freeRunName, type RunRegistry } from "./runs.ts";
import type { SubagentRuntime } from "./runner.ts";
import { emptyUsage, type UsageTotals } from "../../lib/agents/usage.ts";
import { cleanupWorktree, createWorktree, type Worktree } from "../../lib/agents/agent-worktree.ts";
import { handBackWarning } from "../../lib/notify/notifications.ts";
import { isOutputLink } from "./output-link.ts";
import { deriveActivity, type FinishOutcome, type LiveRunRegistry } from "./live-runs.ts";
import { awaitHandBackReview } from "./hand-back-review.ts";
import type { LiveSink } from "./runner.ts";
import { recordUsage } from "../../lib/notify/usage-bus.ts";
import { type LaunchLine, subagentResultText } from "../../lib/agents/subagent-text.ts";
import { LOG_WRITE_INTERVAL_MS, type PreparedRun, type Resident, RESIDENT_IDLE_MS, type RunOutcome, type RunRequest, type SharedFlags, type StopKind, type TaskResult, type LiveHandle, type SubagentHost } from "./run-shapes.ts";
import { runFiles } from "./run-files.ts";
import type { createForkInputs } from "./fork-inputs.ts";
import type { createHandBack } from "./hand-back.ts";
import type { createStops } from "./stop-agents.ts";

export function createRunLaunch(
	deps: {
		pi: ExtensionAPI;
		shared: Readonly<SharedFlags>;
		registry: RunRegistry;
		residents: Map<string, Resident>;
		runningIds: Set<string>;
		liveRuns: LiveRunRegistry;
		liveHandles: Map<string, LiveHandle>;
		stoppedTaskIds: Map<string, StopKind>;
		mainCallFor: Map<string, string>;
		spawnToolsFor: (record: AgentRunRecord, options?: { resident?: boolean }) => ToolDefinition[];
	} & Pick<SubagentHost, "workCwd" | "runtimeOrError" | "mainCallOf" | "registerTask"> &
		Pick<ReturnType<typeof createForkInputs>, "forkInputs"> &
		Pick<ReturnType<typeof createHandBack>, "bounded" | "relayToParent" | "notifyAgentMessage" | "outputLogPath" | "updateOutputFile" | "notifyHandBack"> &
		Pick<ReturnType<typeof createStops>, "stopThatEnded" | "stopAgent">,
) {
	const { pi, shared, registry, residents, runningIds, liveRuns, liveHandles, stoppedTaskIds, mainCallFor, mainCallOf, registerTask, workCwd, runtimeOrError, spawnToolsFor, forkInputs, bounded, relayToParent, notifyAgentMessage, outputLogPath, updateOutputFile, notifyHandBack, stopThatEnded, stopAgent } = deps;
	/**
	 * Register a child in the live panel and return the wiring the spawn sites
	 * need: a runner `sink` (activity + transcript blocks), a `progress` hook to
	 * fold into the existing onProgress, and settle/finish terminal marks.
	 */
	const trackLiveRun = (record: AgentRunRecord, request: RunRequest, parent?: { taskId: string; depth: number }) => {
		// A (re)starting run is no longer stopped — a resumed agent that was killed
		// earlier must not inherit the "Stopped" mark.
		stoppedTaskIds.delete(record.taskId);
		// A resumed run (SendMessage to a finished agent) re-enters its existing
		// panel entry; only a never-seen taskId registers fresh.
		if (!liveRuns.reactivate(record.taskId, request.task, Date.now())) {
			liveRuns.register({
				taskId: record.taskId,
				name: record.name,
				description: record.description,
				agentType: request.agent,
				model: request.model,
				thinking: request.thinking,
				task: request.task,
				startedAt: Date.now(),
				parentTaskId: parent?.taskId,
				depth: record.depth ?? 0,
			});
		}
		const sink: LiveSink = {
			onActivity: (tool, args, text) => liveRuns.setActivity(record.taskId, deriveActivity(tool, args, text)),
			onBlock: (block) => liveRuns.block(record.taskId, block),
			onStreaming: (message) => liveRuns.setStreaming(record.taskId, message),
			onUsage: (usage) => recordUsage(pi, "subagent", usage),
		};
		return {
			sink,
			progress: (toolCalls: number, usage: UsageTotals) => liveRuns.stats(record.taskId, toolCalls, usage),
			wake: () => liveRuns.wake(record.taskId),
			settle: () => liveRuns.settle(record.taskId),
			finish: (outcome: FinishOutcome) => {
				liveRuns.finish(record.taskId, outcome);
				liveHandles.delete(record.taskId);
			},
		};
	};

	/** A background launch's line, in the profile's words. */
	const launchLine = (line: LaunchLine): string => subagentResultText().launchLine(line);

	/**
	 * The text a child's first turn is prompted with: a fork gets the inherited-
	 * context framing (plus, in a worktree, where its paths moved to); a named
	 * agent gets the task as written. Shared by both spawn paths.
	 */
	const frameTask = (request: RunRequest, worktree: Worktree | undefined, parentCwd: string): string =>
		request.fork ? forkTaskMessage(request.task, worktree ? { worktreePath: worktree.path, parentCwd } : undefined) : request.task;

	/** Create a run's isolation worktree and point its record at it (both spawn paths). */
	const isolateInWorktree = async (base: string, record: AgentRunRecord, name: string): Promise<Worktree> => {
		const worktree = await createWorktree(base, name);
		record.cwd = worktree.path;
		record.worktree = true;
		return worktree;
	};

	/**
	 * Run one child to completion, blocking until it finishes — the shape a
	 * NESTED spawn needs (a child's own Agent call has no notification surface,
	 * so it waits for the result) and the one-shot modes need (a `-p` process
	 * exits when the turn settles, so a background run would be orphaned).
	 * Main-conversation runs in TUI/RPC sessions are background residents
	 * instead. Creates a worktree first if asked and finalizes the record when
	 * done. `parent` links the run under its parent in the panel tree.
	 */
	const executeRun = async (
		prepared: PreparedRun,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		forkFrom?: string,
		parent?: { taskId: string; depth: number },
		onProgress?: (toolCalls: number, text: string, usage: UsageTotals) => void,
	): Promise<RunOutcome> => {
		const { request, record, agentDef } = prepared;
		// The session's working directory: the entered worktree, if any.
		const base = workCwd(ctx);
		const ids = { agent: request.agent, name: request.name, taskId: record.taskId, task: request.task };
		/** A run that failed before the child did anything (`extra`: a worktree it left behind). */
		const failedRun = (kind: "failed" | "worktree", osMessage: string, extra: Partial<TaskResult> = {}): RunOutcome => ({
			result: { ...ids, output: subagentResultText().failure({ kind, osMessage }), toolCalls: 0, usage: emptyUsage(), failed: true, ...extra },
			actions: [],
		});

		// Before anything marks the run as running: a failed build must not leave
		// the task id in runningIds, where SendMessage would call it "still running".
		const runtime = await runtimeOrError(ctx);
		if (typeof runtime === "string") return failedRun("failed", runtime);

		let worktree: Worktree | undefined;
		if (request.worktree) {
			try {
				worktree = await isolateInWorktree(base, record, request.name);
			} catch (error) {
				return failedRun("worktree", (error as Error).message);
			}
			// As in launchResident: shutdown can begin while git creates the
			// worktree, and no child starts after its sweep.
			if (shared.shuttingDown) {
				await cleanupWorktree(base, worktree);
				return failedRun("failed", subagentResultText().runtimeProblem({ kind: "sessionEnded" }));
			}
		}

		runningIds.add(record.taskId);
		const live = trackLiveRun(record, request, parent);
		const { parentSystemPrompt: forkPrompt, parentRequest, parentTools: forkTools } = forkInputs(request, record, ctx);
		const handle = runtime.run({
			name: request.name,
			agent: agentDef,
			task: frameTask(request, worktree, base),
			cwd: record.cwd,
			forkFrom: request.fork ? forkFrom : undefined,
			parentSystemPrompt: forkPrompt,
			parentRequest,
			parentTools: forkTools,
			sessionDir: record.sessionSearchDir || undefined,
			model: request.model,
			fallbackModel: request.fallbackModel,
			thinking: request.thinking,
			signal,
			onProgress: (toolCalls, text, usage) => {
				live.progress(toolCalls, usage);
				onProgress?.(toolCalls, text, usage);
			},
			sink: live.sink,
			onMessageToMain: (message, summary) =>
				parent ? relayToParent(parent.taskId, record.taskId, request.name, message, summary) : notifyAgentMessage(record.taskId, request.name, message),
			extraTools: spawnToolsFor(record),
			mainToolCallId: () => mainCallOf(record.taskId),
		});
		liveHandles.set(record.taskId, handle);

		try {
			// `aborted` steers the stop bookkeeping only; the reported result never carries it.
			const { actions, aborted: _aborted, ...outcome }: ChildOutcome = await handle.result;
			registry.sessionFileFor(record); // resolve now that the child has written it
			live.finish(Boolean(outcome.failed));
			let worktreeKept: boolean | undefined;
			if (worktree) {
				worktreeKept = !(await cleanupWorktree(base, worktree));
			}
			return {
				result: {
					...ids,
					...outcome,
					worktreePath: worktreeKept ? worktree?.path : undefined,
					worktreeBranch: worktreeKept ? worktree?.branch : undefined,
					worktreeKept,
				},
				actions,
			};
		} catch (error) {
			live.finish(true);
			// A failed run can still have committed or edited in its worktree:
			// a kept one is reported like a finished run's.
			const worktreeKept = worktree ? !(await cleanupWorktree(base, worktree)) : undefined;
			return failedRun("failed", (error as Error).message, {
				worktreePath: worktreeKept ? worktree?.path : undefined,
				worktreeBranch: worktreeKept ? worktree?.branch : undefined,
				worktreeKept,
			});
		} finally {
			runningIds.delete(record.taskId);
		}
	};

	/** Forget prepared runs that will not launch, so list_agents and SendMessage never offer them. */
	const forgetRuns = (runs: PreparedRun[]) => {
		for (const p of runs) registry.remove(p.record.taskId);
	};

	/**
	 * Launch one prepared run as a background resident (Claude Code parity):
	 * it returns as soon as the child starts, the report arrives as a steered
	 * task notification, and the child stays resident so SendMessage can reach
	 * it live (steer mid-turn, prompt when idle). `sessionFile` is the parent
	 * transcript a fork clones; `toolCallId` links the notifications to the
	 * spawning Agent call (none for a `/btw` fork); `forkMessages` are appended
	 * to a fork's transcript. Returns the line reported for the run.
	 */
	const launchResident = async (
		p: PreparedRun,
		ctx: ExtensionContext,
		runtime: SubagentRuntime,
		{ sessionFile, toolCallId, forkMessages }: { sessionFile?: string; toolCallId?: string; forkMessages?: Message[] },
	): Promise<{ launched: boolean; line: string; logPath?: string }> => {
		// A run that did not launch is forgotten here, on every failure path, so
		// neither list_agents nor SendMessage ever offers it, and no call stays
		// mapped to it.
		const failed = (line: string) => {
			registry.remove(p.record.taskId);
			mainCallFor.delete(p.record.taskId);
			return { launched: false, line };
		};
		const ended = () => failed(launchLine({ kind: "sessionEnded", name: p.record.name }));
		if (shared.shuttingDown) return ended();
		if (toolCallId) mainCallFor.set(p.record.taskId, toolCallId);
		// Captured as a string: onExit runs from a `.finally` long after this
		// turn's ctx may be stale (review S5). The entered worktree, if any.
		const parentCwd = workCwd(ctx);
		let worktree: Worktree | undefined;
		if (p.request.worktree) {
			try {
				worktree = await isolateInWorktree(parentCwd, p.record, p.request.name);
			} catch (error) {
				return failed(launchLine({ kind: "worktreeFailed", name: p.record.name, osMessage: (error as Error).message }));
			}
			// Shutdown can begin while git creates the worktree: build no child
			// after its sweep, and remove the worktree within its grace.
			if (shared.shuttingDown) {
				await cleanupWorktree(parentCwd, worktree);
				return ended();
			}
		}

		const logPath = outputLogPath(p.record);
		let lastLogWrite = 0;
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});

		// The child's final output. task.output() falls back to this
		// because handle.snapshot().text can be blank at a turn boundary —
		// the same reason the log write below uses `|| outcome.output`.
		// Keeps task_output consistent with the log and the completion
		// notification rather than showing an empty body in that case.
		let lastOutput = "";
		// The initial task's own report. task_output for THIS task must return the
		// first turn's reply — not the resident's growing multi-turn transcript —
		// the same way a SendMessage task returns one reply (review S12).
		let firstTurnOutput: string | undefined;
		const live = trackLiveRun(p.record, p.request);
		const resident: Resident = { handle: undefined as never, startedAt: Date.now(), turnHandlers: [], reviewing: 0 };
		const worktreeNote = worktree
			? `\n\n${subagentResultText().worktreeRunning({ path: worktree.path, branch: worktree.branch })}`
			: "";
		resident.turnHandlers.push((outcome, review, stopped) => {
			task.status = stopped ? "stopped" : outcome.failed ? "failed" : "completed";
			task.finishedAt = Date.now();
			task.reviewWarning = review ? handBackWarning(review) : undefined;
			firstTurnOutput = outcome.output;
			finish();
			notifyHandBack({
				from: p.record.taskId,
				taskId: p.record.taskId,
				name: p.record.name,
				toolUseId: toolCallId,
				outputFile: logPath,
				outcome,
				stopped,
				startedAt: task.startedAt,
				report: `${bounded(outcome.output, `${p.record.taskId}-report`, OUTPUT_CAP)}${worktreeNote}`,
				review,
			});
		});

		// Idle reaper: every run is a resident now, so without this a long
		// session accumulates one live AgentSession (extension instances,
		// message array, MCP tool refs) per delegation for its whole life.
		// After RESIDENT_IDLE_MS idle the session is released quietly; the
		// agent stays reachable — SendMessage resumes it from its session
		// file. Worktree residents are exempt: release would remove the
		// worktree a resume still needs. So is one that owns a cron job, which
		// fires only to a live agent (lib/agents/agent-cron.ts). Armed from every turn end.
		let reaper: ReturnType<typeof setTimeout> | undefined;
		const armReaper = () => {
			if (worktree) return;
			if (reaper) clearTimeout(reaper);
			reaper = setTimeout(() => {
				reaper = undefined;
				if (handle.exited()) return;
				if (handle.busy() || agentOwnsCronJobs(pi.events, p.record.taskId)) {
					armReaper();
					return;
				}
				handle.release();
			}, RESIDENT_IDLE_MS);
			reaper.unref?.();
		};
		const { parentSystemPrompt: forkPrompt, parentRequest, parentTools: forkTools } = forkInputs(p.request, p.record, ctx);
		// No `signal` here on purpose: a resident outlives the spawning turn and
		// is stopped through task_stop / the panel, not by the turn ending (S15).
		const started = await runtime.runResident({
			name: p.record.name,
			agent: p.agentDef,
			cwd: p.record.cwd,
			forkFrom: p.request.fork ? sessionFile : undefined,
			forkMessages: p.request.fork ? forkMessages : undefined,
			parentSystemPrompt: forkPrompt,
			parentRequest,
			parentTools: forkTools,
			sessionDir: p.record.sessionSearchDir || undefined,
			model: p.request.model,
			fallbackModel: p.request.fallbackModel,
			thinking: p.request.thinking,
			onProgress: (toolCalls, text, usage) => {
				live.progress(toolCalls, usage);
				// Throttled: onProgress fires per tool call/message with the whole
				// turn text so far, and this path now carries EVERY run — an
				// unthrottled sync rewrite would be O(n²) bytes on the hot path.
				// onTurnEnd below flushes the final state, so the tail is never lost.
				// A link is only checked here (one readlink), and made again if the temp folder was cleared.
				if (logPath && text && Date.now() - lastLogWrite > LOG_WRITE_INTERVAL_MS) {
					lastLogWrite = Date.now();
					updateOutputFile(p.record, text);
				}
			},
			sink: live.sink,
			onMessageToMain: (message) => notifyAgentMessage(p.record.taskId, p.record.name, message),
			extraTools: spawnToolsFor(p.record, { resident: true }),
			mainToolCallId: () => mainCallOf(p.record.taskId),
			onTurnStart: () => live.wake(),
			onTurnEnd: (outcome) => {
				live.settle();
				lastOutput = resident.handle.snapshot().text || outcome.output;
				// Makes the link again when the temp folder was cleared while the agent worked.
				updateOutputFile(p.record, lastOutput);
				// For a run with no output file: resolve its session file now that the child has written it.
				registry.sessionFileFor(p.record);
				// The handler is claimed now (so a message arriving mid-review pairs
				// with the NEXT turn), but runs only once auto mode's hand-back
				// review of this turn's action sequence has answered, so the
				// verdict rides in the same notification as the report instead of
				// trailing it. The wait is bounded (hand-back-review.ts) and
				// answered synchronously when auto mode is off.
				const handler = resident.turnHandlers.shift();
				// A stop or resume during review must not change this turn's outcome.
				const stopped = stopThatEnded(p.record.taskId, outcome);
				// A stop that landed as the turn finished on its own cut nothing short: the report says completed, so the
				// exit it causes must not mark the panel stopped either. A stop of the idle resident later marks it again.
				if (!outcome.aborted) stoppedTaskIds.delete(p.record.taskId);
				armReaper();
				resident.reviewing++;
				void awaitHandBackReview(pi.events, p.record, outcome, { startedBy: mainCallOf(p.record.taskId) }).then((review) => {
					resident.reviewing--;
					if (handler) {
						handler(outcome, review, stopped);
					} else {
						// A turn nobody is waiting on (e.g. a steer that raced past its
						// target turn and ran on its own) must still surface.
						// Only the launch's notification names its tool call; a later
						// turn's notifies without one, as Claude Code's do (findings §40).
						notifyHandBack({
							from: p.record.taskId,
							taskId: p.record.taskId,
							name: p.record.name,
							outputFile: logPath,
							outcome,
							stopped,
							startedAt: resident.startedAt,
							report: bounded(outcome.output, `${p.record.taskId}-update-${Date.now()}`, OUTPUT_CAP),
							review,
							details: { update: true },
						});
					}
				});
			},
			onExit: () => {
				if (reaper) clearTimeout(reaper);
				live.finish(stoppedTaskIds.has(p.record.taskId) ? "stopped" : false);
				if (residents.get(p.record.taskId) === resident) residents.delete(p.record.taskId);
				liveHandles.delete(p.record.taskId);
				// Returned, not voided: kill() settles after the cleanup, so the
				// session_shutdown grace covers it.
				if (worktree) return cleanupWorktree(parentCwd, worktree);
				return undefined;
			},
		}).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
		if (started instanceof Error) {
			// The child never started: settle its panel row and forget the run.
			live.finish(true);
			if (worktree) void cleanupWorktree(parentCwd, worktree);
			return failed(launchLine({ kind: "startFailed", name: p.record.name, osMessage: started.message }));
		}
		const handle = started;
		resident.handle = handle;
		// Construction can finish after shutdown's stop-all sweep. The handle
		// was not registered then, so dispose it before sending any task now.
		if (shared.shuttingDown) {
			await handle.kill();
			return ended();
		}
		residents.set(p.record.taskId, resident);
		liveHandles.set(p.record.taskId, handle);

		const task: BackgroundTask = {
			id: p.record.taskId,
			kind: "subagent",
			ownUI: true, // rendered live by the subagents panel's agent strip
			description: `${p.record.name}: ${p.request.task.slice(0, 80)}`,
			status: "running",
			startedAt: Date.now(),
			// Only while it is the text spool: `task_output` names this file as the report's full text, and a link holds the transcript.
			get logPath() {
				return logPath && !isOutputLink(logPath) ? logPath : undefined;
			},
			output: () => firstTurnOutput ?? (handle.snapshot().text || lastOutput),
			stop: () => stopAgent(p.record.taskId, handle),
			resident: () => !handle.exited(),
			finished,
		};
		registerTask(task);
		void handle.send(frameTask(p.request, worktree, parentCwd));

		return {
			launched: true,
			line: launchLine({ kind: "running", name: p.record.name, taskId: p.record.taskId, ...(logPath ? { logPath } : {}) }),
			...(logPath ? { logPath } : {}),
		};
	};

	/**
	 * `/btw`'s `f to fork` (lib/side-calls/btw-fork.ts): a background fork that inherits
	 * the conversation (if the session has one yet), then the side question and
	 * its answer, and takes the question as its task. It reports back like any
	 * spawned fork.
	 */
	const forkFromBtw = async (request: BtwForkRequest): Promise<BtwForkResult> => {
		const ctx = request.ctx as ExtensionContext;
		// Before the first turn the file is not written yet and the fork starts from
		// the side exchange alone, as Claude Code's does (newChildSessionManager).
		// Without a session file at all the conversation cannot be cloned, and a
		// fork framed as inheriting it would confabulate (the Agent tool refuses too).
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile) return { error: "Cannot fork: this session is not persisted (started with --no-session), so there is no conversation to clone." };
		// Named from the question, as Claude Code names a /btw fork.
		const name = freeRunName(registry.names(), btwForkName(request.question));
		const taskId = btwForkTaskId(name);
		// The session's current model and thinking, explicitly: before the first
		// turn there is no transcript for the fork to restore them from.
		const prepared: PreparedRun = {
			request: {
				agent: FORK_AGENT,
				task: request.question,
				name,
				description: btwForkDescription(request.question),
				fork: true,
				model: ctx.model ? modelSpec(ctx.model) : undefined,
				thinking: pi.getThinkingLevel(),
			},
			agentDef: undefined,
			record: {
				name,
				agent: FORK_AGENT,
				taskId,
				...runFiles(ctx, taskId),
				cwd: workCwd(ctx),
				depth: 0,
				description: btwForkDescription(request.question),
			},
		};
		registry.add(prepared.record);
		// The session can be torn down while the runtime or the child starts; a
		// fork launched after shutdown's stop-all sweep would outlive it.
		const runtime = await runtimeOrError(ctx);
		if (typeof runtime === "string") {
			forgetRuns([prepared]);
			return { error: `Cannot fork: ${runtime}` };
		}
		if (shared.shuttingDown) {
			forgetRuns([prepared]);
			return { error: "The session ended before the fork started." };
		}
		const { launched, line } = await launchResident(prepared, ctx, runtime, { sessionFile, forkMessages: request.messages });
		if (shared.shuttingDown) {
			void stopAgent(taskId);
			return { error: "The session ended before the fork started." };
		}
		if (!launched) return { error: line };
		for (const text of btwForkRecord(name, taskId, request.question)) {
			pi.events.emit(REMINDER_CHANNEL, { text, placement: "user-prepend", raw: true } satisfies ReminderPayload);
		}
		return { name, taskId };
	};
	pi.events.on(BTW_FORK_CHANNEL, (data) => {
		const request = data as BtwForkRequest;
		request.handled = true;
		void forkFromBtw(request).then(request.respond, (error: unknown) =>
			request.respond({ error: `Failed to fork: ${error instanceof Error ? error.message : String(error)}` }),
		);
	});

	return { trackLiveRun, executeRun, forgetRuns, launchResident };
}
