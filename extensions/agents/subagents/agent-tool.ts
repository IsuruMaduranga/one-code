/**
 * What an Agent call from the main conversation does. It lists the catalog,
 * or checks the call (a task, a known agent, a fork's limits, a worktree's
 * git repository), reserves the run's name, resolves its model in the parent
 * against the real registry, and then runs it: blocking in a one-shot mode,
 * where the report is the tool result, and as a background resident
 * everywhere else. The tool's registration and renderers stay in index.ts.
 */

import os from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_ACTIONS_CHANNEL, type SubagentActionsPayload } from "../../lib/rules/auto-mode-actions.ts";
import { modelSpec, supportsImageInput } from "../../lib/models/model-policy.ts";
import { applicableSubagentDefault, loadSubagentDefault } from "../../lib/models/subagent-default.ts";
import {
	expensiveModelGate,
	resolveSubagentModel,
	subagentModelNotes,
	userNotices,
	subagentModelsReminder,
} from "../../lib/models/subagent-model.ts";
import { generateTaskId } from "../../lib/agents/task-registry.ts";
import { OUTPUT_CAP } from "./outcome.ts";
import { type AgentRunRecord, FORK_AGENT, resolveRunName, type RunRegistry } from "./runs.ts";
import type { SubagentRuntime } from "./runner.ts";
import { emptyUsage, formatStats } from "../../lib/agents/usage.ts";
import { isGitRepo, keptWorktreeNote } from "../../lib/agents/agent-worktree.ts";
import { oneShotNote, sessionOutlivesTurn } from "../../lib/notify/notifications.ts";
import { type SubagentRefusal, subagentResultText } from "../../lib/agents/subagent-text.ts";
import { type PreparedRun, type RunRequest, spawnFallbackModel } from "./run-shapes.ts";
import type { SubagentParams } from "./tool-params.ts";
import { runFiles } from "./run-files.ts";
import type { createAgentCatalog } from "./catalog.ts";
import type { createCapabilityBlocks } from "./capability-blocks.ts";
import type { createHandBack } from "./hand-back.ts";
import type { createRunLaunch } from "./run-launch.ts";

export function createAgentCall(
	deps: {
		pi: ExtensionAPI;
		registry: RunRegistry;
		mainCallFor: Map<string, string>;
		refuseCall: (refusal: SubagentRefusal) => AgentToolResult<unknown>;
		refuseLaunch: (lines: string[], refusal: SubagentRefusal) => AgentToolResult<unknown>;
		workCwd: (ctx: ExtensionContext) => string;
		usableModels: (ctx: ExtensionContext) => Model<Api>[];
		runtimeOrError: (ctx: ExtensionContext) => Promise<SubagentRuntime | string>;
	} & Pick<ReturnType<typeof createAgentCatalog>, "loadAgents" | "describeAgents"> &
		Pick<ReturnType<typeof createCapabilityBlocks>, "resolveAutoDefault" | "notifyModelOnce"> &
		Pick<ReturnType<typeof createHandBack>, "bounded"> &
		Pick<ReturnType<typeof createRunLaunch>, "executeRun" | "forgetRuns" | "launchResident">,
) {
	const { pi, registry, mainCallFor, refuseCall, refuseLaunch, workCwd, usableModels, runtimeOrError, loadAgents, describeAgents, resolveAutoDefault, notifyModelOnce, bounded, executeRun, forgetRuns, launchResident } = deps;
	return async (toolCallId: string, params: SubagentParams, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback<unknown> | undefined, ctx: ExtensionContext): Promise<AgentToolResult<unknown>> => {
		const agents = loadAgents(ctx.cwd);

		// `task` is our name, `prompt` Claude Code's; a CC-trained model sends
		// the latter (H1). Resolve to one value here so the rest of execute is
		// unaffected.
		const taskText = params.task ?? params.prompt;

		// A call carrying run options (a task, a name, a model/thinking/isolation
		// override, or action:"run") is a run; prepareAgentArguments gave one that
		// named no agent general-purpose, as Claude Code does (a tiny model
		// repeated such a call 30 times against an error naming the fix, battery
		// round 7). A call with neither lists the catalog.
		const wantsRun =
			params.action === "run" ||
			taskText != null ||
			params.name != null ||
			params.model != null ||
			params.isolation != null ||
			params.thinking != null;

		if (params.action === "list" || (!params.subagent_type && !wantsRun)) {
			return {
				content: [{ type: "text", text: subagentResultText().catalogList({ rows: describeAgents(ctx.cwd) }) }],
				details: { agents: agents.map((a) => a.name) },
			};
		}

		// A run needs a task. A CC-shaped call that put its instruction in an
		// unrecognized key, or none at all, must fail loud rather than start a
		// child prompted with "" (H1). Fork included — cloning to do nothing is
		// never intended.
		if (!taskText || !taskText.trim()) {
			return refuseCall({ kind: "taskRequired" });
		}

		// Match `subagent_type` against the catalog case-insensitively and run
		// the agent under its canonical name: a CC-trained model writes
		// `Explore`/`Plan` where our bundled agents are `explore`/`plan` (H1).
		// "Fork" is canonicalized the same way so downstream fork detection
		// (entry.agent === FORK_AGENT) is case-insensitive too.
		const requestedType = params.subagent_type!;
		const canonicalType =
			requestedType.toLowerCase() === FORK_AGENT
				? FORK_AGENT
				: (agents.find((a) => a.name.toLowerCase() === requestedType.toLowerCase())?.name ?? requestedType);

		/** A requested name already used this session → the run gets a fresh one, and the result says so (M1). */
		const renamed: string[] = [];
		const requested: RunRequest[] = [{ agent: canonicalType, task: taskText, name: params.name }].map((entry) => {
			const { name, note } = resolveRunName(registry, entry.agent, entry.name);
			if (note) renamed.push(note);
			return {
				agent: entry.agent,
				task: entry.task,
				name,
				description: params.description?.trim() || undefined,
				fork: entry.agent === FORK_AGENT,
				model: params.model,
				thinking: params.thinking,
				worktree: params.isolation === "worktree",
			};
		});

		const sessionFile = ctx.sessionManager.getSessionFile();
		let prepared: PreparedRun[] = [];
		/**
		 * What the model is told about its own model choice: the same sentences
		 * the user gets, plus the model each child actually runs on. Deduped —
		 * a batch of spawns that all requested one unavailable alias says it
		 * once. See `subagentModelNotes` for why the model needs this.
		 */
		const modelNotes = new Set<string>();
		// Every check before the records land: a rejection, or a throw on the way,
		// frees the spawn's names for the retry.
		let landed = false;
		try {
			// A fork continues this conversation; running it on a different model or
			// reasoning effort is how the fork-confabulation incident happened (a
			// minimal-thinking fork resumed the inherited topic instead of its task).
			// Claude Code silently ignores `model` for forks; we fail loud instead.
			if (requested.some((r) => r.fork) && (params.model || params.thinking)) return refuseCall({ kind: "forkOverrides" });

			if (requested.some((r) => r.fork) && !sessionFile) return refuseCall({ kind: "forkNotPersisted" });

			const unknown = requested.filter((r) => !r.fork && !agents.some((a) => a.name === r.agent));
			if (unknown.length > 0) return refuseCall({ kind: "unknownAgents", names: unknown.map((u) => u.agent), catalog: describeAgents(ctx.cwd) });

			if (requested.some((r) => r.worktree) && !(await isGitRepo(workCwd(ctx)))) return refuseCall({ kind: "worktreeNeedsGit" });

			prepared = requested.map((request) => {
				const taskId = generateTaskId();
				return {
					request,
					agentDef: request.fork ? undefined : agents.find((a) => a.name === request.agent),
					record: {
						name: request.name,
						agent: request.agent,
						taskId,
						...runFiles(ctx, taskId),
						cwd: workCwd(ctx),
						model: request.model,
						thinking: request.thinking,
						depth: 0,
						...(request.description ? { description: request.description } : {}),
					},
				};
			});

			/**
			 * Model resolution happens here, in the parent, against the real
			 * registry — never in the child, whose `--model` fuzzy-matches across
			 * every configured provider. The child is spawned with a concrete
			 * `provider/id`; anything surprising (a fallback, a provider crossing)
			 * is said out loud rather than happening silently.
			 */
			const available = usableModels(ctx);
			const configuredDefault = applicableSubagentDefault(loadSubagentDefault(os.homedir()), ctx.model);
			for (const p of prepared) {
				// A fork inherits the parent transcript, so it must continue on THIS
				// conversation's exact model — never a configured default or the
				// automatic same-provider pick, which would move the inherited context
				// onto a different (often weaker) model. Leaving model undefined makes
				// the forked session restore its own model. (Per-call `model` on a fork
				// is already rejected above.)
				if (p.request.fork) continue;
				// No per-call or agent-frontmatter override → the automatic default,
				// which is stable for the session, so reuse the cached resolution
				// instead of re-ranking the catalog per spawn. An override varies per
				// call and always resolves fresh.
				const resolution =
					p.request.model || p.agentDef?.model
						? resolveSubagentModel({
								requested: p.request.model,
								agentModel: p.agentDef?.model,
								configuredDefault: configuredDefault,
								sessionModel: ctx.model,
								available,
								requireImageInput: supportsImageInput(ctx.model),
							})
						: resolveAutoDefault(ctx.model, available, configuredDefault);
				if (resolution.unresolved) {
					// The main model chose this string; the menu lets it retry.
					const fallback = resolveSubagentModel({
						configuredDefault: configuredDefault,
						sessionModel: ctx.model,
						available,
						requireImageInput: supportsImageInput(ctx.model),
					});
					return refuseCall({
						kind: "unknownModel",
						model: resolution.unresolved,
						...(resolution.unresolvedReason ? { reason: resolution.unresolvedReason } : {}),
						menu: subagentModelsReminder({
							available,
							sessionModel: ctx.model,
							defaultModel: fallback.model,
							defaultSource: fallback.source,
							requireImageInput: supportsImageInput(ctx.model),
						}),
					});
				}
				const gate = expensiveModelGate(resolution, ctx.model, params.allow_expensive);
				if (gate) {
					const fallback = resolveSubagentModel({
						configuredDefault: configuredDefault,
						sessionModel: ctx.model,
						available,
						requireImageInput: supportsImageInput(ctx.model),
					});
					return refuseCall({
						kind: "expensiveModel",
						gate,
						menu: subagentModelsReminder({
							available,
							sessionModel: ctx.model,
							defaultModel: fallback.model,
							defaultSource: fallback.source,
							requireImageInput: supportsImageInput(ctx.model),
						}),
					});
				}
				for (const notice of userNotices(resolution)) notifyModelOnce(ctx, notice);
				for (const note of subagentModelNotes(resolution)) modelNotes.add(note);
				const resolved = resolution.model ? modelSpec(resolution.model) : undefined;
				p.request.model = resolved;
				p.request.fallbackModel = spawnFallbackModel(resolved, resolution.source, ctx.model);
				p.record.model = resolved;
			}

			for (const p of prepared) registry.add(p.record);
			landed = true;
		} finally {
			if (!landed) for (const request of requested) registry.release(request.name);
		}
		const records = prepared.map((p) => p.record);

		// One-shot modes (`-p` / `--mode json`) exit when the turn settles, so
		// a background run would be orphaned with its report undelivered — run
		// blocking there and return the report in the tool result instead.
		if (!sessionOutlivesTurn(ctx.mode)) {
			// Stream progress through onUpdate (tool_execution_update) like the
			// old foreground path — a headless JSON/RPC consumer has no panel,
			// so this is its only signal between dispatch and result.
			let progress = { toolCalls: 0, text: "", usage: emptyUsage() };
			const report = () => {
				const stats = formatStats(progress.toolCalls, progress.usage);
				const line = `${progress.text ? "✓" : "⏳"} ${prepared[0].request.name} (${stats})${progress.text ? "" : " running…"}`;
				onUpdate?.({ content: [{ type: "text", text: line }], details: {} });
			};
			report();
			mainCallFor.set(prepared[0].record.taskId, toolCallId);
			const { result, actions } = await executeRun(prepared[0], ctx, signal, sessionFile ?? undefined, undefined, (toolCalls, text, usage) => {
				progress = { toolCalls, text, usage };
				report();
			});
			// Auto mode reviews what the child actually did once it returns; the
			// permission gate attaches the review to this tool_result.
			pi.events.emit(SUBAGENT_ACTIONS_CHANNEL, {
				toolCallId,
				actions,
				report: result.output,
			} satisfies SubagentActionsPayload);
			const stats = formatStats(result.toolCalls, result.usage);
			const worktreeNote = result.worktreePath ? `\n\n${keptWorktreeNote(result.worktreePath, result.worktreeBranch)}` : "";
			// The report arrives inline with no frame, no task id and no note, so a
			// model told to "retrieve the result with task_output" chased an id that
			// was never registered (WEAK-MODEL-REVIEW-2026-09-06 M3). Say it up
			// front, in bash's and monitor's shared wording.
			prepared[0].record.inline = true;
			const inlineNote = subagentResultText().inlineReport({ name: prepared[0].record.name, taskId: prepared[0].record.taskId, note: oneShotNote("agent") });
			// The background path reports renames and model fallbacks in its own
			// result; a one-shot run must say the same things or the model reads
			// the report believing it named the run and the model.
			const notes = [...renamed, ...modelNotes];
			return {
				content: [
					{
						type: "text",
						text: `${notes.length ? `${notes.join("\n")}\n\n` : ""}${inlineNote}\n\n${bounded(result.output, `${prepared[0].record.taskId}-report`, OUTPUT_CAP)}${worktreeNote}\n\n(${stats})`,
					},
				],
				details: { results: [result], agentRuns: records },
				isError: result.failed ?? false,
			};
		}

		// Every run is a background resident (Claude Code parity): the call
		// returns as soon as the child is launched, the report arrives as a
		// steered system notification, and the child stays resident so
		// SendMessage can reach it live (steer mid-turn, prompt when idle).
		const lines: string[] = [...renamed, ...modelNotes];
		const runtime = await runtimeOrError(ctx);
		if (typeof runtime === "string") {
			// Nothing launched.
			forgetRuns(prepared);
			return refuseLaunch([...lines, runtime], { kind: "couldNotStart", problem: runtime });
		}
		let outputFile = false;
		const launchedRecords: AgentRunRecord[] = [];
		for (const p of prepared) {
			const { launched, line, logPath } = await launchResident(p, ctx, runtime, { sessionFile: sessionFile ?? undefined, toolCallId });
			lines.push(line);
			if (launched) launchedRecords.push(p.record);
			if (logPath) outputFile = true;
		}
		// Nothing runs, so no notification will come: fail the call rather
		// than tell the model to wait (launchResident already forgot the runs).
		if (launchedRecords.length === 0) return refuseLaunch(lines, { kind: "noneLaunched", lines });
		return {
			content: [
				{
					type: "text",
					text: subagentResultText().launched({ lines, running: launchedRecords.length, outputFile }),
				},
			],
			details: { agentRuns: launchedRecords, background: true, lines },
		};
	};
}
