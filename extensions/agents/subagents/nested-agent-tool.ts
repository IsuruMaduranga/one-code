/**
 * What a child may spawn itself. The Agent tool injected into a child session
 * runs a nested agent in this extension's runtime and registries: it shows in
 * the same panel under its parent, is addressable by SendMessage, and its
 * call is judged by the parent's permission gate (it fails closed without the
 * bridge). `spawnToolsFor` is the one depth gate; it also hands a child its
 * cron tools, whose fired jobs are delivered here.
 */

import { AGENT_CRON_CHANNEL, AGENT_CRON_FIRE_CHANNEL, type AgentCronFire, type AgentCronRequest, agentCronTools } from "../../lib/agents/agent-cron.ts";
import { profileText, toolLive } from "../../lib/profile/profile.ts";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { modelSpec, supportsImageInput } from "../../lib/models/model-policy.ts";
import { configuredSubagentDefault } from "../../lib/models/subagent-default.ts";
import { resolveSubagentModel, subagentModelNotes, userNotices } from "../../lib/models/subagent-model.ts";
import { prepareAgentArguments } from "./agent-args.ts";
import type { watchPermissionBridge } from "../../lib/agents/subagent-gate.ts";
import { generateTaskId } from "../../lib/agents/task-registry.ts";
import { OUTPUT_CAP } from "./outcome.ts";
import { type AgentRunRecord, FORK_AGENT, peerRunNameRefusal, resolveRunName, type RunRegistry } from "./runs.ts";
import { formatStats } from "../../lib/agents/usage.ts";
import type { SubagentsText } from "./text.ts";
import { cronWords } from "../../lib/agents/cron-text.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import { withReview } from "../../lib/notify/notifications.ts";
import { MAX_SPAWN_DEPTH, type Resident, type SharedFlags, spawnFallbackModel, type SubagentHost, refuseCall } from "./run-shapes.ts";
import { nestedAgentParams } from "./tool-params.ts";
import { runFiles } from "./run-files.ts";
import type { createAgentCatalog } from "./catalog.ts";
import type { createCapabilityBlocks } from "./capability-blocks.ts";
import type { createHandBack } from "./hand-back.ts";
import type { createRunLaunch } from "./run-launch.ts";

export function createNestedAgentTool(
	deps: {
		pi: ExtensionAPI;
		shared: Readonly<SharedFlags>;
		words: SubagentsText;
		registry: RunRegistry;
		residents: Map<string, Resident>;
		parentTaskOf: Map<string, string>;
		getPermissionBridge: ReturnType<typeof watchPermissionBridge>;
	} & Pick<SubagentHost, "usableModels" | "mainCallOf"> &
		Pick<ReturnType<typeof createAgentCatalog>, "loadAgents" | "catalogLines" | "childCatalog"> &
		Pick<ReturnType<typeof createCapabilityBlocks>, "notifyModelOnce"> &
		Pick<ReturnType<typeof createHandBack>, "bounded"> &
		Pick<ReturnType<typeof createRunLaunch>, "executeRun">,
) {
	const { pi, shared, words, registry, residents, parentTaskOf, mainCallOf, usableModels, getPermissionBridge, loadAgents, catalogLines, childCatalog, notifyModelOnce, bounded, executeRun } = deps;
	/**
	 * The Agent tool injected into a child session (CC parity: subagents can
	 * spawn subagents). It delegates to THIS extension's runtime and registries,
	 * so a nested run streams into the same panel (as a `└` row under its
	 * parent), is gated through the parent's real permission pipeline, and is
	 * addressable by SendMessage like any other run. Foreground-only: the call
	 * returns when the nested agent finishes — no fork, worktree, or background
	 * from inside a child.
	 */
	const childAgentTool = (parentRecord: AgentRunRecord, parentDepth: number): ToolDefinition => {
		return {
			name: "Agent",
			label: "Agent",
			description: words.nestedAgentDescription({ catalog: childCatalog(parentRecord.cwd) }),
			// Same CC-parity surface as the main Agent tool (H1): `prompt` is
			// accepted as `task`, `description` is tolerated, and the agent name is
			// matched case-insensitively — a nested subagent is just as likely to be
			// CC-trained.
			// In a fork it declares the parent's Agent schema (fork-cache.ts
			// withParentParameters); execute() refuses the options a nested run lacks,
			// with the fix named.
			parameters: nestedAgentParams(words) as never,
			prepareArguments: prepareAgentArguments as never,
			async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
				const ctx = shared.lastCtx;
				const p = (params ?? {}) as { subagent_type?: unknown; task?: unknown; prompt?: unknown; name?: unknown; description?: unknown; model?: unknown; thinking?: unknown; isolation?: unknown; action?: unknown };
				const description = typeof p.description === "string" && p.description.trim() ? p.description.trim() : undefined;
				const agentName = typeof p.subagent_type === "string" ? p.subagent_type : "";
				const taskInput = typeof p.task === "string" ? p.task : typeof p.prompt === "string" ? p.prompt : "";
				const task = taskInput.trim();
				if (!ctx) return refuseCall({ kind: "hostNotReady" });
				if (agentName.toLowerCase() === FORK_AGENT) return refuseCall({ kind: "nestedFork" });
				const agents = loadAgents(parentRecord.cwd);
				// Only the parent's schema, which a fork declares, offers these.
				if (p.action === "list") return { content: [{ type: "text" as const, text: subagentResultText().catalogList({ rows: catalogLines(agents) }) }], details: {} };
				const unsupported = (["model", "thinking", "isolation"] as const).filter((key) => p[key] != null);
				if (unsupported.length > 0) return refuseCall({ kind: "nestedOptions", options: unsupported });
				const agentDef = agents.find((a) => a.name.toLowerCase() === agentName.toLowerCase());
				if (!agentDef) {
					return refuseCall({ kind: "nestedUnknownAgent", ...(agentName ? { name: agentName } : {}), catalog: catalogLines(agents) });
				}
				if (!task) return refuseCall({ kind: "taskRequired" });
				const badName = peerRunNameRefusal(typeof p.name === "string" ? p.name : undefined);
				if (badName) return refuseCall(badName);

				const { name, note: renamedNote } = resolveRunName(registry, agentDef.name, typeof p.name === "string" ? p.name : undefined);
				// Same parent-side model resolution as the main Agent tool, minus
				// per-call overrides: the agent's own model, else the configured
				// default, else the session model.
				const available = usableModels(ctx);
				const resolution = resolveSubagentModel({
					agentModel: agentDef.model,
					configuredDefault: configuredSubagentDefault(ctx.model),
					sessionModel: ctx.model,
					available,
					requireImageInput: supportsImageInput(ctx.model),
				});
				for (const notice of userNotices(resolution)) notifyModelOnce(ctx, notice);
				const modelNotes = subagentModelNotes(resolution);
				const resolved = resolution.model ? modelSpec(resolution.model) : undefined;

				const taskId = generateTaskId();
				const record: AgentRunRecord = {
					name,
					agent: agentDef.name,
					taskId,
					...runFiles(ctx, taskId),
					// The SPAWNING agent's cwd, not the top-level session's: a worktree-
					// isolated parent's nested spawns must work in the same worktree.
					cwd: parentRecord.cwd,
					model: resolved,
					thinking: undefined,
					depth: parentDepth + 1,
					...(description ? { description } : {}),
				};
				registry.add(record); // SendMessage from main can reach the nested run too
				parentTaskOf.set(taskId, parentRecord.taskId);
				/** A refused spawn never ran: no agent to list or message, and its name is free again. */
				const refuseSpawn = (refusal: Parameters<typeof refuseCall>[0]) => {
					registry.remove(taskId);
					parentTaskOf.delete(taskId);
					const refused = refuseCall(refusal);
					return { ...refused, details: { ...refused.details, agentRuns: [] as AgentRunRecord[] } };
				};

				// The main conversation's Agent calls are classified as delegations
				// (matcher DELEGATION_TOOLS); a child's nested spawn must be judged the
				// same way — a prompt-injected child could otherwise hand a task the
				// parent would never be allowed to a grandchild unclassified (review
				// S8). The child's own gate never sees this call (Agent is NEVER_GATE
				// there), so route it through the parent's bridge here. Fails closed.
				try {
					const bridge = getPermissionBridge();
					const verdict = bridge
						? await bridge({ toolName: "Agent", input: { subagent_type: agentDef.name, prompt: task, description: name }, cwd: parentRecord.cwd, signal, parentToolCallId: mainCallOf(parentRecord.taskId) })
						: undefined;
					if (verdict?.block) return refuseSpawn({ kind: "nestedDenied", reason: verdict.reason });
					if (!bridge) return refuseSpawn({ kind: "nestedNoBridge" });
				} catch (error) {
					return refuseSpawn({ kind: "nestedCheckFailed", osMessage: (error as Error).message });
				}

				const { result } = await executeRun(
					{
						request: {
							agent: agentDef.name,
							task,
							name,
							description,
							model: resolved,
							fallbackModel: spawnFallbackModel(resolved, resolution.source, ctx.model),
						},
						record,
						agentDef,
					},
					ctx,
					signal, // the spawning child aborting (stop/esc) kills the nested run
					undefined,
					{ taskId: parentRecord.taskId, depth: parentDepth },
				);
				const notes = [...(renamedNote ? [renamedNote] : []), ...modelNotes];
				return {
					content: [
						{
							type: "text" as const,
							text: `${notes.length ? `${notes.join("\n")}\n\n` : ""}${withReview(bounded(result.output, `${record.taskId}-report`, OUTPUT_CAP), result.harnessNote)}\n\n(${formatStats(result.toolCalls, result.usage)})`,
						},
					],
					details: { agentRuns: [record] },
					isError: result.failed ?? false,
				};
			},
		} as ToolDefinition;
	};

	/**
	 * The spawn tool a run is entitled to. THE one depth gate: it reads the
	 * record's own depth (set once at creation), so every handout site —
	 * fresh spawn, background resident, SendMessage resume — enforces
	 * MAX_SPAWN_DEPTH identically. A resumed grandchild stays capped. Only a
	 * `resident` run can receive a cron fire, so any other run's cron_create refuses.
	 */
	const spawnToolsFor = (record: AgentRunRecord, { resident = false } = {}): ToolDefinition[] => {
		const depth = record.depth ?? 0;
		// The child's cron tools reach this session's store (lib/agents/agent-cron.ts);
		// none when the background feature is off (no store answers them). Each is
		// asked on its own, against the tools this session can have: pi's tool flags
		// restrict every child as they restrict this session (lib/agents/agent-catalog.ts
		// agentToolOptions), and a fork's tools must match this session's to read its
		// cache. The flags can take out one of the three.
		const cronText = profileText().background?.cron;
		const cron = cronText
			? (agentCronTools(pi.events, { agentId: record.taskId, cwd: record.cwd, resident }, cronWords(cronText)) as unknown as ToolDefinition[]).filter((tool) => toolLive(tool.name))
			: [];
		return depth < MAX_SPAWN_DEPTH ? [childAgentTool(record, depth), ...cron] : cron;
	};

	// A fired cron job of a subagent's: to that agent while it lives (Claude
	// Code's task-notification delivery); otherwise the background extension drops it.
	pi.events.on(AGENT_CRON_FIRE_CHANNEL, (data) => {
		const fire = data as AgentCronFire;
		const resident = residents.get(fire.agentId);
		if (!resident || resident.handle.exited()) return;
		fire.delivered = true;
		// A send that fails after all ends the job, as a fire to an ended agent does.
		void resident.handle.send(fire.text(resident.handle.conversation)).catch(() => {
			pi.events.emit(AGENT_CRON_CHANNEL, { op: "delete", agentId: fire.agentId, id: fire.jobId } satisfies AgentCronRequest);
		});
	});

	return { spawnToolsFor };
}
