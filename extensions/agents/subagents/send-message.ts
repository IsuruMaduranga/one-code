/**
 * SendMessage: reach an agent by name or task id. A live resident takes the
 * message in its running turn or starts a new one; a finished agent is
 * resumed from its session file, blocking in a one-shot mode and in the
 * background elsewhere. Each turn it starts is a task of its own whose reply
 * comes back as a hand-back. What the user submits while viewing an agent is
 * delivered the same way.
 */

import { existsSync } from "node:fs";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { SUBAGENT_ACTIONS_CHANNEL, type SubagentActionsPayload } from "../../lib/rules/auto-mode-actions.ts";
import { modelSpec } from "../../lib/models/model-policy.ts";
import { type BackgroundTask, generateTaskId } from "../../lib/agents/task-registry.ts";
import { OUTPUT_CAP } from "./outcome.ts";
import { FORK_AGENT, type RunRegistry } from "./runs.ts";
import { formatStats } from "../../lib/agents/usage.ts";
import type { SubagentsText } from "./text.ts";
import { handBackWarning, oneShotNote, sessionOutlivesTurn, withReview } from "../../lib/notify/notifications.ts";
import type { LiveRunRegistry } from "./live-runs.ts";
import { awaitHandBackReview } from "./hand-back-review.ts";
import type { SubagentWidget } from "./panel-widget.ts";
import { userMessageForAgent } from "../../lib/agents/agent-view.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import { WEB_FETCH_AGENT } from "../../lib/agents/web-fetch-agent.ts";
import { type Resident, type LiveHandle, type SubagentHost, refuseCall } from "./run-shapes.ts";
import type { createForkInputs } from "./fork-inputs.ts";
import type { createAgentCatalog } from "./catalog.ts";
import type { createHandBack } from "./hand-back.ts";
import type { createStops } from "./stop-agents.ts";
import type { createViewHost } from "./view-host.ts";
import type { createRunLaunch } from "./run-launch.ts";
import type { createNestedAgentTool } from "./nested-agent-tool.ts";
import { isPeerAddress, isPeerName, peerNameOf } from "../../lib/peers/address.ts";
import { requestPeerSend } from "../../lib/peers/channel.ts";
import { peerResultText, type PeerSendRefusal } from "../../lib/peers/text.ts";

export function createSendMessage(
	deps: {
		pi: ExtensionAPI;
		words: SubagentsText;
		registry: RunRegistry;
		residents: Map<string, Resident>;
		runningIds: Set<string>;
		liveRuns: LiveRunRegistry;
		liveHandles: Map<string, LiveHandle>;
		mainCallFor: Map<string, string>;
		panel: SubagentWidget;
	} & Pick<SubagentHost, "workCwd" | "runtimeOrError" | "mainCallOf" | "registerTask"> &
		Pick<ReturnType<typeof createAgentCatalog>, "loadAgents" | "catalogLines"> &
		Pick<ReturnType<typeof createForkInputs>, "readForkPrompt" | "readForkRequest" | "forkResumeTools"> &
		Pick<ReturnType<typeof createHandBack>, "bounded" | "notifyAgentMessage" | "outputLogPath" | "notifyHandBack"> &
		Pick<ReturnType<typeof createStops>, "stopThatEnded" | "stopAgent"> &
		Pick<ReturnType<typeof createViewHost>, "viewOpen"> &
		Pick<ReturnType<typeof createRunLaunch>, "trackLiveRun"> &
		Pick<ReturnType<typeof createNestedAgentTool>, "spawnToolsFor">,
) {
	const { pi, words, registry, residents, runningIds, liveRuns, liveHandles, mainCallFor, mainCallOf, registerTask, workCwd, runtimeOrError, panel, loadAgents, readForkPrompt, readForkRequest, forkResumeTools, bounded, notifyAgentMessage, outputLogPath, notifyHandBack, stopThatEnded, stopAgent, viewOpen, trackLiveRun, spawnToolsFor } = deps;
	const SendMessageParams = Type.Object({
		to: Type.String({ description: words.sendMessageParams.to }),
		message: Type.String({ description: words.sendMessageParams.message }),
		summary: Type.Optional(Type.String({ description: words.sendMessageParams.summary })),
	});

	/**
	 * A message to another session (`to: "peer:<name>"`): into that peer's inbox,
	 * through the peers extension, which owns this session's registration. The
	 * prefix alone picks this route, the same bytes the permission gate reads
	 * (lib/peers/address.ts isPeerSend), so a call the gate judged as a peer
	 * send is never delivered to an agent of this session, nor the reverse.
	 */
	const sendToPeer = (to: string, text: string): AgentToolResult<unknown> => {
		const refuse = (refusal: PeerSendRefusal) => ({ content: [{ type: "text" as const, text: peerResultText().refused(refusal) }], details: {}, isError: true });
		const name = peerNameOf(to);
		if (!isPeerName(name)) return refuse({ kind: "badName", to });
		const outcome = requestPeerSend(pi.events, name, text);
		if (!outcome) return refuse({ kind: "unavailable", to });
		if (!outcome.ok) return refuse(outcome.failure);
		return { content: [{ type: "text", text: peerResultText().sent(outcome) }], details: { peer: outcome.name, pending: true } };
	};

	/**
	 * SendMessage's body, typed on the plain extension context: the agent view
	 * also sends from an input handler, which has no tool context (pi 0.99's
	 * `ExtensionToolContext` adds nested tool calls this never makes).
	 */
	const sendMessage = async (toolCallId: string, params: Static<typeof SendMessageParams>, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<AgentToolResult<unknown>> => {
		if (isPeerAddress(params.to)) return sendToPeer(params.to, params.message);
		if (params.to === "main") {
			// The main conversation's SendMessage only addresses spawned agents; the
			// "main" recipient exists only on a subagent's own injected SendMessage.
			return {
				content: [{ type: "text", text: subagentResultText().refused({ kind: "mainIsNotRecipient" }) }],
				details: {},
				isError: true,
			};
		}

		const record = registry.resolve(params.to);
		if (!record) {
			// Recorded runs only: a name reserved by a spawn that then failed validation is not addressable.
			const known = registry.list().map((run) => run.name);
			return {
				content: [
					{
						type: "text",
						text: subagentResultText().refused({ kind: "noRun", to: params.to, known }),
					},
				],
				details: {},
				isError: true,
			};
		}
		// Resident background agent: reach its in-process session live.
		const resident = residents.get(record.taskId);
		if (resident && !resident.handle.exited()) {
			// This call now starts (or joins) the agent's turn.
			mainCallFor.set(record.taskId, toolCallId);
			if (resident.handle.busy()) {
				let delivery: "started" | "steered";
				try {
					delivery = await resident.handle.send(params.message);
				} catch (error) {
					return {
						content: [{ type: "text", text: subagentResultText().refused({ kind: "deliveryFailed", name: record.name, osMessage: (error as Error).message }) }],
						details: {},
						isError: true,
					};
				}
				if (delivery === "steered") {
					return {
						content: [
							{
								type: "text",
								text: subagentResultText().steered({ name: record.name }),
							},
						],
						details: { agentRuns: [record], steered: true, pending: true },
					};
				}
				// The turn had just ended (settle window): the message rides the next
				// turn, whose reply nobody has claimed yet — announce it as an update.
				return {
					content: [
						{
							type: "text",
							text: subagentResultText().nextTurn({ name: record.name }),
						},
					],
					details: { agentRuns: [record], pending: true },
				};
			}

			const taskId = generateTaskId();
			let finish!: () => void;
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			// This task is ONE turn of the resident agent. Its output must be that
			// turn's reply — the same text the reply notification carries — not the
			// resident's whole multi-turn transcript, or task_output and the
			// notification disagree (superset), which weak models conflate.
			let replyOutput = "";
			const task: BackgroundTask = {
				id: taskId,
				kind: "subagent",
				ownUI: true, // rendered live by the subagents panel's agent strip
				description: `message to ${record.name}${params.summary ? `: ${params.summary}` : ""}`,
				status: "running",
				startedAt: Date.now(),
				output: () => replyOutput || resident.handle.snapshot().text,
				stop: () => stopAgent(record.taskId, resident.handle),
				resident: () => !resident.handle.exited(),
				finished,
			};
			resident.turnHandlers.push((outcome, review, stopped) => {
				task.status = stopped ? "stopped" : outcome.failed ? "failed" : "completed";
				task.finishedAt = Date.now();
				task.reviewWarning = review ? handBackWarning(review) : undefined;
				replyOutput = outcome.output;
				finish();
				// `<task-id>` is this message's task (what task_output resolves); `from=`
				// stays the agent's id, the address a further SendMessage uses. The
				// tracker's tokens and tool uses span the resident's life, so the
				// duration does too.
				notifyHandBack({
					from: record.taskId,
					taskId,
					name: record.name,
					toolUseId: toolCallId,
					outputFile: outputLogPath(record),
					outcome,
					stopped,
					startedAt: resident.startedAt,
					report: bounded(outcome.output, `${taskId}-reply`, OUTPUT_CAP),
					review,
				});
			});
			resident.turnTask = task;
			registerTask(task);
			void resident.handle.send(params.message);
			return {
				content: [
					{
						type: "text",
						text: subagentResultText().sentToResident({ name: record.name, taskId }),
					},
				],
				details: { agentRuns: [record], taskId, pending: true },
			};
		}

		// A stopped resident reports exited as soon as abort starts. Its teardown
		// must finish before a replacement reopens its transcript or worktree.
		if (resident) await resident.handle.kill();
		if (runningIds.has(record.taskId)) {
			return {
				content: [
					{ type: "text", text: subagentResultText().refused({ kind: "stillRunning", name: record.name }) },
				],
				details: {},
				isError: true,
			};
		}
		const sessionFile = registry.sessionFileFor(record);
		// A fork has no agent definition: its identity is the parent's prompt at
		// spawn time, persisted beside its session. Without it a resume would run
		// on pi's stock prompt and default tools — refuse instead (review S6).
		const forkPrompt = record.agent === FORK_AGENT ? readForkPrompt(record) : undefined;
		if (record.agent === FORK_AGENT && forkPrompt === undefined) {
			return {
				content: [
					{
						type: "text",
						text: subagentResultText().refused({ kind: "forkNotResumable", name: record.name }),
					},
				],
				details: {},
				isError: true,
			};
		}
		if (!sessionFile) {
			return {
				content: [
					{ type: "text", text: subagentResultText().refused({ kind: "noSession", name: record.name }) },
				],
				details: {},
				isError: true,
			};
		}

		// A finished reader can resume after a tier switch. Without a valid definition the child would get default tools.
		const agents = loadAgents(ctx.cwd, undefined, record.agent);
		const agent = agents.find((a) => a.name === record.agent);
		if (record.agent === WEB_FETCH_AGENT && !agent) {
			return refuseCall({ kind: "unknownAgents", names: [record.agent], catalog: deps.catalogLines(agents) });
		}

		// A worktree run whose agent left no changes had its worktree removed at
		// exit, but the record (persisted in the tool result) still points there.
		// Resume in the parent cwd instead of a deleted directory, say so in the
		// reply, and fix the record so later messages don't repeat the note (M2).
		let relocationNote = "";
		if (!existsSync(record.cwd)) {
			const cwd = workCwd(ctx);
			relocationNote = `${subagentResultText().relocated({ name: record.name, cwd: record.cwd, worktreeRemoved: Boolean(record.worktree), ranIn: cwd })}\n\n`;
			record.cwd = cwd;
			record.worktree = undefined;
		}

		// Reserve the transcript before yielding so two follow-ups cannot both reopen it.
		runningIds.add(record.taskId);
		const runtime = await runtimeOrError(ctx);
		if (typeof runtime === "string") {
			runningIds.delete(record.taskId);
			return { content: [{ type: "text", text: subagentResultText().refused({ kind: "couldNotResume", name: record.name, problem: runtime }) }], details: {}, isError: true };
		}

		const taskId = generateTaskId();
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});

		// Re-enter the panel: the finished run's entry flips back to running (or
		// registers fresh after a session resume) and streams this turn live.
		const live = trackLiveRun(record, {
			agent: record.agent,
			name: record.name,
			task: params.message,
			model: record.model,
			thinking: record.thinking,
		});
		// One-shot modes (`-p`, `--mode json`) exit when the turn settles, so the
		// resumed turn runs blocking there and the reply is the tool result, as a
		// spawn's report is (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M3).
		const oneShot = !sessionOutlivesTurn(ctx.mode);
		mainCallFor.set(record.taskId, toolCallId);
		const handle = runtime.run({
			name: record.name,
			agent,
			task: params.message,
			cwd: record.cwd,
			sessionFile,
			parentSystemPrompt: forkPrompt,
			parentRequest: record.agent === FORK_AGENT ? readForkRequest(record) : undefined,
			parentTools: record.agent === FORK_AGENT ? forkResumeTools(record) : undefined,
			// Blocking, so the call's own abort stops it; a background turn is stopped by task_stop.
			signal: oneShot ? signal : undefined,
			// A background turn fails on a stall, as a resident's does.
			background: !oneShot,
			model: record.model,
			// Resume degrades to the session model if the recorded model has become
			// unavailable since the original run, rather than failing the resume
			// outright (the note surfaces the swap). Undefined for a fork (record.model
			// unset — it inherits) or when the record already is the session model.
			fallbackModel:
				record.model && ctx.model && record.model !== modelSpec(ctx.model) ? modelSpec(ctx.model) : undefined,
			thinking: record.thinking,
			onProgress: (toolCalls, _text, usage) => live.progress(toolCalls, usage),
			sink: live.sink,
			onMessageToMain: (message) => notifyAgentMessage(record.taskId, record.name, message),
			extraTools: spawnToolsFor(record),
			mainToolCallId: () => mainCallOf(record.taskId),
		});
		liveHandles.set(record.taskId, handle);

		if (oneShot) {
			const outcome = await handle.result;
			runningIds.delete(record.taskId);
			live.finish(stopThatEnded(record.taskId, outcome) ? "stopped" : Boolean(outcome.failed));
			// Auto mode reviews the turn's actions; the gate attaches the verdict to this tool result.
			pi.events.emit(SUBAGENT_ACTIONS_CHANNEL, { toolCallId, actions: outcome.actions, report: outcome.output } satisfies SubagentActionsPayload);
			return {
				content: [
					{
						type: "text",
						text:
							`${subagentResultText().inlineReply({ name: record.name, note: oneShotNote("agentTurn") })}\n\n` +
							`${relocationNote}${withReview(bounded(outcome.output, `${taskId}-reply`, OUTPUT_CAP), outcome.harnessNote)}\n\n(${formatStats(outcome.toolCalls, outcome.usage)})`,
					},
				],
				details: { agentRuns: [record] },
				isError: outcome.failed ?? false,
			};
		}

		let settledOutput: string | undefined;
		const task: BackgroundTask = {
			id: taskId,
			kind: "subagent",
			ownUI: true, // rendered live by the subagents panel's agent strip
			description: `message to ${record.name}${params.summary ? `: ${params.summary}` : ""}`,
			status: "running",
			startedAt: Date.now(),
			output: () => settledOutput ?? handle.snapshot().text,
			stop: () => stopAgent(record.taskId, handle),
			finished,
		};
		registerTask(task);

		void handle.result.then(async (outcome) => {
			runningIds.delete(record.taskId);
			// Read before the review: a stop or resume during it must not change this turn's outcome.
			const stopped = stopThatEnded(record.taskId, outcome);
			live.finish(stopped ? "stopped" : Boolean(outcome.failed));
			// Auto mode reviews this turn's actions before the reply goes out, as it
			// does for a resident's turn; a resumed turn once skipped it
			// (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M2). The task settles after the
			// review, so task_output never returns the reply ahead of its verdict.
			const review = await awaitHandBackReview(pi.events, record, outcome, { startedBy: mainCallOf(record.taskId) });
			// The outcome includes SubagentHandback and startup/abort errors;
			// the live snapshot only contains assistant text, not the final report.
			settledOutput = `${relocationNote}${outcome.output}`;
			task.status = stopped ? "stopped" : outcome.failed ? "failed" : "completed";
			task.finishedAt = Date.now();
			task.reviewWarning = review ? handBackWarning(review) : undefined;
			finish();
			notifyHandBack({
				from: record.taskId,
				taskId,
				name: record.name,
				toolUseId: toolCallId,
				outcome,
				stopped,
				startedAt: task.startedAt,
				report: `${relocationNote}${bounded(outcome.output, `${taskId}-reply`, OUTPUT_CAP)}`,
				review,
			});
		});

		return {
			content: [
				{
					type: "text",
					text: subagentResultText().sent({ name: record.name, taskId }),
				},
			],
			details: { agentRuns: [record], taskId, pending: true },
		};
	};

	/**
	 * What the user submits while viewing an agent goes to that agent, as in
	 * Claude Code (findings §40): Claude Code's mid-turn wrapper, steered into a
	 * running turn or starting one on an idle resident, whose reply notifies
	 * under the agent's own task id. A released or finished agent resumes
	 * through SendMessage's path. Slash commands, skills and `!` shell lines
	 * keep their main-conversation meaning.
	 */
	const deliverFromView = async (ctx: ExtensionContext, taskId: string, text: string) => {
		const record = registry.resolve(taskId);
		const fail = (reason: string) => ctx.ui.notify(`Could not send the message to ${record?.name ?? "the agent"}: ${reason}`, "error");
		if (!record) return fail("the agent is gone.");
		const wrapped = userMessageForAgent(text);
		const resident = residents.get(record.taskId);
		if (resident && !resident.handle.exited()) {
			liveRuns.block(record.taskId, { kind: "user", text });
			try {
				await resident.handle.send(wrapped);
			} catch (error) {
				fail((error as Error).message);
			}
			return;
		}
		const result = await sendMessage(`view-${Date.now()}`, { to: record.taskId, message: wrapped }, undefined, ctx);
		if (result.isError) fail(result.content.map((block) => (block.type === "text" ? block.text : "")).join(" "));
	};
	pi.on("input", (event, ctx) => {
		const taskId = viewOpen() ? panel.viewedTaskId() : undefined;
		if (!taskId || event.source !== "interactive") return undefined;
		const text = event.text.trim();
		if (!text || text.startsWith("/") || text.startsWith("!")) return undefined;
		void deliverFromView(ctx, taskId, event.text).catch((error: unknown) => {
			ctx.ui.notify(`Could not send the message: ${error instanceof Error ? error.message : String(error)}`, "error");
		});
		return { action: "handled" as const };
	});

	return { SendMessageParams, sendMessage };
}
