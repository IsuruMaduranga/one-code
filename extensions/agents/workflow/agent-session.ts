/**
 * In-process subagent execution — the one place the workflow extension
 * touches pi's SDK. Each agent() call becomes a real agent session with an
 * in-memory session file; the run shares a single ModelRuntime across all its
 * agents (building one per agent is expensive). The resource loader is NOT
 * shared: disposing one session on a loader invalidates the loader's runtime
 * for every other session built on it (lib/agents/agent-loader.ts, LIFECYCLE-REVIEW
 * H3), so each agent() call opens its own through `openChildSession`, which
 * also emits the `session_start` pi's SDK never sends (H2).
 *
 * Each loader uses `noExtensions: true`, which structurally blocks recursive
 * orchestration (no workflow tool inside subagents) — and would also drop One
 * Code's permission gate, so `permissionGateFactory` is passed via
 * `extensionFactories`, which DefaultResourceLoader always loads.
 */

import { childWriteWatcher } from "../../lib/agents/child-writes.ts";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { type AgentSession, getAgentDir, type ModelRuntime, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Api, type Model, validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { whenAborted } from "../../lib/core/abort.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { createSharedModelRuntime, disposeChildSession, finalAssistantText, openChildSession, promptChild } from "../../lib/agents/agent-loader.ts";
import { modelSpec as modelSpecOf, supportsImageInput } from "../../lib/models/model-policy.ts";
import { isModelUnavailableError } from "../../lib/models/classifier-model.ts";
import { agentPromptIdentity, PrefixWarmGate, prefixWarmKey } from "../../lib/side-calls/prefix-warm-gate.ts";
import type { PermissionBridge } from "../../lib/agents/subagent-gate.ts";
import { localGateMode, MODE_ENV } from "../../lib/agents/permission-gate.ts";
import type { HookBridge } from "../../lib/agents/hook-bridge.ts";
import { summarizeArgs } from "../../lib/ui/tui-render.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import { type AgentDefinition, agentFileSources, agentToolOptions, childMcpTools, discoverAgents, toolsRemovedByFlags, unusableAllowlistError } from "../../lib/agents/agent-catalog.ts";
import { defaultDiscoverRoots, discoverPlugins } from "../../lib/plugins/plugins.ts";
import { childExtensionPaths } from "../../lib/agents/child-extensions.ts";
import { oneTurnHandbackSlot, subagentHandbackExtension } from "../../lib/agents/subagent-handback.ts";
import type { SubagentDefault } from "../../lib/models/subagent-default.ts";
import { expensiveModelGate, refusedChoiceMenuLines, resolveSubagentModel } from "../../lib/models/subagent-model.ts";
import { withoutUnusable } from "../../lib/models/model-unusable.ts";
import { cleanupWorktree, createWorktree, isGitRepo, type Worktree } from "../../lib/agents/agent-worktree.ts";
import type { AgentCallOptions, AgentCallResult, AgentEffort, AgentRunUpdate, KeptWorktree } from "./types.ts";
import { WorkflowScriptError } from "./types.ts";
import { workflowWords } from "./words.ts";
import { type DeferRequest, deferLikeParentExtension, injectedByParent } from "../../lib/request/deferred.ts";
import { workflowResultText, workflowStructuredResultText } from "./text.ts";

const MAX_SCHEMA_RETRIES = 2;
const OUTPUT_CAP = 50_000;

export interface AgentRunnerOptions {
	cwd: string;
	/** Session model, retained as the final fallback. */
	defaultModel: unknown;
	/** `/subagent` user/managed default (with its staleness stamp); automatic role selection follows it. */
	configuredDefault?: SubagentDefault;
	defaultEffort?: AgentEffort | string;
	/** Surface model-resolution notices (fallbacks, provider crossings) in the run log. */
	onNotice?: (message: string) => void;
	/** Models this account cannot run (`provider/id`), learned this session — dropped from the catalog before resolving (lib/models/model-unusable.ts). */
	unusableModels?: () => ReadonlySet<string>;
	/** An agent's provider refused its model as not usable on this account (`isModelUnavailableError`): report it so every picker skips it. */
	onModelUnusable?: (model: string, reason: string) => void;
	/** An agent's edit or write changed a file (lib/agents/child-writes.ts), for the parent's file-tracker. */
	onChildWrite?: (path: string, agent: string | undefined) => void;
	/**
	 * The parent permissions extension's decision closure (same bridge the
	 * subagent runner uses): when present, a workflow agent's tool calls route
	 * through the parent's real permission pipeline — mode inheritance, the
	 * auto-mode classifier, prompts bubbled to the user. Without it the child
	 * gate falls back to fail-closed local rules, which deny every bash call
	 * that would normally ask — unusable outside auto/bypass modes.
	 */
	getPermissionBridge?: () => PermissionBridge | undefined;
	/** The parent hooks extension's bridge, so the user's tool hooks run for workflow agents too. */
	getHookBridge?: () => HookBridge | undefined;
	/** Each finished agent's dollar cost (review S13: workflow agents never reached the footer). */
	onUsage?: (cost: number) => void;
	/**
	 * The parent's live MCP tools (lib/plugins/mcp-share.ts `watchMcpTools`), injected
	 * as custom tools over the parent's connections, as the subagent runner does.
	 */
	getMcpTools?: () => ToolDefinition[] | Promise<ToolDefinition[]>;
	/** The tools the parent defers (lib/request/deferred.ts DEFERRED_QUERY_CHANNEL): the agent defers them too, so its MCP tools are listed, not declared. */
	getParentDeferred?: () => DeferRequest[];
	/** Where an answer past OUTPUT_CAP is saved (`<dir>/tool-results/`): the run's directory. */
	resultsDir?: string;
}

/**
 * Judge one `agent()` prompt as a delegation before the child starts — the
 * same `Agent` check the main conversation's spawns and a subagent's nested
 * spawns go through (matcher DELEGATION_TOOLS; agents/subagents/nested-agent-tool.ts). The one
 * `workflow` call was classified when the script was submitted, but every
 * prompt is computed inside the vm afterwards, often from an earlier agent's
 * output, and until 2026-09-05 none of them was judged
 * (PERMISSIONS-REVIEW-2026-09-05 L4). Outside auto mode the bridge allows at
 * once (Agent is auto-allowed there unless a deny rule names it). Without a
 * bridge — no publishing parent — the run is allowed unless the live mode is
 * auto, whose classifier is only reachable through the parent; then it fails
 * closed. A refusal is thrown as a plain Error, i.e. an agent failure (the
 * call resolves null, CC semantics), not a WorkflowScriptError: the script's
 * other agents still run.
 */
export async function judgeWorkflowDelegation(input: {
	bridge: PermissionBridge | undefined;
	liveMode: string;
	prompt: string;
	agentType?: string;
	label?: string;
	cwd: string;
	signal?: AbortSignal;
}): Promise<void> {
	if (!input.bridge) {
		if (input.liveMode === "auto") {
			throw new Error(workflowResultText.callProblem({ kind: "noClassifierLink" }));
		}
		return;
	}
	const verdict = await input.bridge({
		toolName: "Agent",
		input: { subagent_type: input.agentType, prompt: input.prompt, description: input.label },
		cwd: input.cwd,
		signal: input.signal,
	});
	if (verdict?.block) throw new Error(workflowResultText.callProblem({ kind: "refusedByGate", reason: String(verdict.reason) }));
}

/**
 * Shared per-run spawn state. Create once per workflow run, `dispose()` when
 * the run ends.
 */
const THINKING_SUFFIX = /^(off|minimal|low|medium|high|xhigh|max)$/i;

export interface WorkflowModelInput {
	opts: AgentCallOptions;
	agentModel?: string;
	configuredDefault?: SubagentDefault;
	sessionModel?: Model<Api>;
	available: Model<Api>[];
	defaultEffort?: string;
}

/** Pure workflow-facing wrapper around the shared subagent resolver. */
export function resolveWorkflowAgentModel(input: WorkflowModelInput): {
	model?: Model<Api>;
	thinkingLevel: string | undefined;
	notices: string[];
} {
	let requested = input.opts.model;
	let suffixLevel: string | undefined;
	if (requested) {
		const colon = requested.lastIndexOf(":");
		if (colon > 0 && THINKING_SUFFIX.test(requested.slice(colon + 1))) {
			suffixLevel = requested.slice(colon + 1).toLowerCase();
			requested = requested.slice(0, colon);
		}
	}

	const resolution = resolveSubagentModel({
		requested,
		agentModel: input.agentModel,
		configuredDefault: input.configuredDefault,
		sessionModel: input.sessionModel,
		available: input.available,
		requireImageInput: supportsImageInput(input.sessionModel),
	});
	if (resolution.unresolved) {
		const menu = refusedChoiceMenuLines({ configuredDefault: input.configuredDefault, sessionModel: input.sessionModel, available: input.available });
		throw new WorkflowScriptError(
			workflowResultText.callProblem({
				kind: "modelUnavailable",
				model: resolution.unresolved,
				...(resolution.unresolvedReason ? { reason: resolution.unresolvedReason } : {}),
				menu,
			}),
		);
	}
	const gate = expensiveModelGate(resolution, input.sessionModel, input.opts.allowExpensive);
	if (gate) {
		throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "expensiveModel", gate }));
	}
	return {
		model: resolution.model,
		thinkingLevel: input.opts.effort ?? suffixLevel ?? input.defaultEffort,
		notices: resolution.notices,
	};
}

export class AgentRunner {
	private readonly options: AgentRunnerOptions;
	private readonly modelRuntime: ModelRuntime;
	private readonly agentCatalog: AgentDefinition[];
	private readonly availableModels: Model<Api>[];
	/**
	 * `parallel()` children of one agent type share a request prefix; the first
	 * starts streaming before the rest go, so the fan-out writes the prefix once
	 * and reads it N-1 times (lib/side-calls/prefix-warm-gate.ts).
	 */
	private readonly warmGate = new PrefixWarmGate();
	/** The agent types whose tools pi's flags cut, already told in the notices: once per run. */
	private readonly toldToolsLeftOut = new Set<string>();

	private constructor(options: AgentRunnerOptions, modelRuntime: ModelRuntime, agentCatalog: AgentDefinition[], availableModels: Model<Api>[]) {
		this.options = options;
		this.modelRuntime = modelRuntime;
		this.agentCatalog = agentCatalog;
		this.availableModels = availableModels;
	}

	static async create(options: AgentRunnerOptions): Promise<AgentRunner> {
		const agentDir = getAgentDir();
		const modelRuntime = await createSharedModelRuntime(agentDir);
		// The Agent tool's registry: bundled and plugin agents too, not only the user and project folders.
		const plugins = discoverPlugins(defaultDiscoverRoots(agentDir, options.cwd));
		const agentCatalog = discoverAgents(agentFileSources(options.cwd, os.homedir(), plugins.agentDirs));
		const availableModels = [...(await modelRuntime.getAvailable())];
		return new AgentRunner(options, modelRuntime, agentCatalog, availableModels);
	}

	/**
	 * Same resolution the subagent tool uses (see lib/models/subagent-model.ts):
	 * aliases stay within the session's provider/vendor, exact references
	 * resolve anywhere but a provider crossing is logged, and pi's cross-provider
	 * fuzzy matcher is never consulted. A trailing ":level" effort suffix
	 * (pi's `--model sonnet:high` convention) is honoured before resolving.
	 */
	private resolveModel(opts: AgentCallOptions, agentModel?: string): { model: unknown; thinkingLevel: string | undefined } {
		const resolution = resolveWorkflowAgentModel({
			opts,
			agentModel,
			configuredDefault: this.options.configuredDefault,
			sessionModel: this.options.defaultModel as Model<Api> | undefined,
			available: withoutUnusable(this.availableModels, this.options.unusableModels?.() ?? new Set()),
			defaultEffort: this.options.defaultEffort as string | undefined,
		});
		for (const notice of resolution.notices) this.options.onNotice?.(notice);
		return { model: resolution.model ?? this.options.defaultModel, thinkingLevel: resolution.thinkingLevel };
	}

	async run(
		prompt: string,
		opts: AgentCallOptions,
		signal: AbortSignal,
		onUpdate?: (update: AgentRunUpdate) => void,
	): Promise<AgentCallResult> {
		let agentDef: AgentDefinition | undefined;
		if (opts.agentType) {
			agentDef = this.agentCatalog.find((a) => a.name === opts.agentType);
			if (!agentDef) {
				const known = this.agentCatalog.map((a) => a.name);
				throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "unknownAgentType", agentType: opts.agentType, known }));
			}
		}

		const modelSpec = this.resolveModel(opts, agentDef?.model);
		const resolvedModel = modelSpec.model as Model<Api> | undefined;
		if (resolvedModel?.id) onUpdate?.({ model: resolvedModel.id });

		await this.judgeDelegation(prompt, opts, agentDef, signal);

		// Before the worktree exists: a malformed schema would otherwise leak it.
		if (opts.schema) assertObjectSchema(opts.schema);

		// Also before the worktree: a rejection here would leak it the same way.
		const mcpTools = (await this.options.getMcpTools?.()) ?? [];

		let worktree: Worktree | undefined;
		let cwd = this.options.cwd;
		if (opts.isolation === "worktree") {
			if (!(await isGitRepo(this.options.cwd))) {
				throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "worktreeNeedsGit" }));
			}
			worktree = await createWorktree(this.options.cwd, opts.label ?? "wf-agent");
			cwd = worktree.path;
		}

		const capture: { called: boolean; value: unknown } = { called: false, value: undefined };
		// An agent without a schema hands its answer back through SubagentHandback,
		// as every child does; with a schema, structured_output is the hand-back.
		const handback = opts.schema ? undefined : oneTurnHandbackSlot();
		const structuredOutput = opts.schema ? buildStructuredOutputTool(opts.schema, capture) : undefined;
		const customTools: ToolDefinition[] = [
			...(structuredOutput ? [structuredOutput] : []),
			// The MCP tools pi's tool flags kept in this session, as the subagent runner gives them.
			...childMcpTools(mcpTools, agentDef),
		];
		// An agent file's tool that pi's tool flags removed: the agent still starts, and the script's notices say so once.
		const removed = toolsRemovedByFlags(agentDef);
		if (agentDef && removed.length > 0 && !this.toldToolsLeftOut.has(agentDef.name)) {
			this.toldToolsLeftOut.add(agentDef.name);
			this.options.onNotice?.(subagentResultText().toolsLeftOut({ name: agentDef.name, tools: removed }));
		}

		// The same child session a subagent gets (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26
		// H2, H3, M6): the curated child extensions, the parent's MCP tools, and the
		// agent file's tool lists through the one shared builder, which keeps
		// `structured_output` on an allowlist and applies `disallowedTools`.
		const session = await openChildSession({
			loader: {
				cwd: this.options.cwd,
				agentDir: getAgentDir(),
				systemPrompt: agentDef?.systemPrompt,
				extraExtensionPaths: childExtensionPaths(),
				// instructions (a child extension) injects the CLAUDE.md instructions itself.
				noContextFiles: true,
				extraFactories: [deferLikeParentExtension(this.options.getParentDeferred?.() ?? [], injectedByParent([])), ...(handback ? [subagentHandbackExtension(handback)] : [])],
				getPermissionBridge: this.options.getPermissionBridge,
				getHookBridge: this.options.getHookBridge,
			},
			session: {
				cwd,
				agentDir: getAgentDir(),
				modelRuntime: this.modelRuntime,
				model: modelSpec.model as never,
				thinkingLevel: modelSpec.thinkingLevel as never,
				...agentToolOptions(agentDef),
				customTools,
				sessionManager: SessionManager.inMemory(cwd),
			},
			onError: (error) => this.options.onNotice?.(workflowResultText.notice({ kind: "extensionError", label: opts.label, event: error.event, error: `${error.error}` })),
		}).catch(async (error: unknown) => {
			// Not yet under the prompt's try/finally: a session that fails to open
			// must not leak the worktree and its branch.
			if (worktree) await this.settleWorktree(worktree, opts.label, error);
			throw error;
		});

		const unhookAbort = whenAborted(signal, () => void session.abort());
		// Forward tool calls for the viewer's Activity pane, and report a provider
		// refusing the agent's model (the same check the subagent runner makes, so
		// the refusal reaches every automatic picker — lib/models/model-unusable.ts).
		// Never let a bad event shape kill the agent.
		const childWrote = childWriteWatcher(session.sessionManager?.getCwd?.() ?? this.options.cwd);
		const unsubscribe = session.subscribe((event) => {
			try {
				// Before pi 1.2 an abort made while pi prepared the prompt did nothing (promptChild).
				if (event.type === "agent_start" && signal.aborted) void session.abort();
				const wrote = childWrote(event as never);
				if (wrote) this.options.onChildWrite?.(wrote, opts.label);
				if (event.type === "message_end") {
					const reply = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string; provider?: string; model?: string } }).message;
					if (reply?.role === "assistant" && reply.stopReason === "error" && reply.errorMessage && reply.provider && reply.model && isModelUnavailableError(reply.errorMessage)) {
						this.options.onModelUnusable?.(modelSpecOf({ provider: reply.provider, id: reply.model }), reply.errorMessage);
					}
					return;
				}
				if (event.type !== "tool_execution_start" || !onUpdate) return;
				try {
					const argsSummary = summarizeArgs((event as { args?: unknown }).args);
					onUpdate({ tool: { name: event.toolName, argsSummary } });
				} catch {
					onUpdate({ tool: { name: event.toolName } });
				}
			} catch {
				// observer only
			}
		});
		// Same prompt identity + cwd + model = same request prefix (see warmGate).
		const model = session.model;
		const releasePrefix = await this.warmGate.admitOnFirstToken(
			prefixWarmKey(agentPromptIdentity(agentDef?.name), cwd, model ? modelSpecOf(model) : undefined),
			session,
		);
		let failure: unknown;
		try {
			// An allowlist that matched no real tool would run a tool-less agent.
			const unusable = unusableAllowlistError(
				agentDef,
				session.getAllTools().map((t) => t.name),
			);
			if (unusable) throw new WorkflowScriptError(unusable);
			// A stop during the waits above (MCP tools still connecting, the warm
			// gate) aborted a session that was idle: never send the first request.
			if (signal.aborted) throw new WorkflowScriptError(workflowResultText.runStop({ kind: "agentAborted" }));
			await promptChild(session, this.buildPrompt(prompt, Boolean(opts.schema)), () => signal.aborted);
			if (signal.aborted) throw new WorkflowScriptError(workflowResultText.runStop({ kind: "agentAborted" }));

			let value: unknown;
			if (structuredOutput) {
				value = await this.resolveStructuredOutput(session, capture, signal, structuredOutput);
			} else {
				// The handed-back report, else the agent's last message.
				const failed = handback?.report === undefined ? failedTurnText(session.messages) : undefined;
				if (failed) throw new Error(failed);
				value = handback?.report ?? finalAssistantText(session.messages);
				if (typeof value !== "string" || !value.trim()) {
					throw new Error(workflowResultText.agentFailure({ kind: "noOutput" }));
				}
				// Never cut: a long answer is saved to the run directory and the script
				// gets Claude Code's <persisted-output> block naming the file, which a
				// later agent can read (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 M1).
				value = persistIfLarge(value as string, {
					dir: this.options.resultsDir ?? sessionResultsDir(undefined),
					id: `agent-${randomBytes(4).toString("hex")}`,
					maxBytes: OUTPUT_CAP,
				});
			}

			const stats = session.getSessionStats();
			// cleanupWorktree keeps trees holding uncommitted changes or commits; report those.
			let kept: Worktree | undefined;
			if (worktree) {
				const removed = await cleanupWorktree(this.options.cwd, worktree);
				if (!removed) kept = worktree;
				worktree = undefined;
			}
			return {
				value,
				tokens: { input: stats.tokens.input, output: stats.tokens.output, total: stats.tokens.total },
				cost: stats.cost,
				worktreePath: kept?.path,
				worktreeBranch: kept?.branch,
			};
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			// Whatever the outcome — success, failure, or an abort (a user stop, or
			// the run finishing with this agent un-awaited) — the provider was
			// billed for what ran, so the footer's all-in cost sees it.
			const cost = session.getSessionStats().cost;
			if (cost > 0) this.options.onUsage?.(cost);
			releasePrefix(false);
			unsubscribe?.();
			unhookAbort();
			disposeChildSession(session);
			// A failed or aborted agent can still have edited or committed in its
			// worktree: settled after the session is gone, before the error reaches
			// the caller, so the kept path rides on it.
			if (worktree) await this.settleWorktree(worktree, opts.label, failure);
		}
	}

	/**
	 * Remove a failed agent's worktree, or keep it when it holds changes or
	 * commits: then the run log names it, and the kept path rides on `error`
	 * (`keptWorktreeOf`) so the agent's end event and the run report list it.
	 */
	private async settleWorktree(worktree: Worktree, label: string | undefined, error: unknown): Promise<void> {
		if (await cleanupWorktree(this.options.cwd, worktree)) return;
		const kept: KeptWorktree = { path: worktree.path, branch: worktree.branch };
		this.options.onNotice?.(workflowResultText.notice({ kind: "worktreeKept", label, path: kept.path, branch: kept.branch }));
		if (error instanceof Error) (error as Error & { keptWorktree?: KeptWorktree }).keptWorktree = kept;
	}

	private judgeDelegation(prompt: string, opts: AgentCallOptions, agentDef: AgentDefinition | undefined, signal: AbortSignal): Promise<void> {
		return judgeWorkflowDelegation({
			bridge: this.options.getPermissionBridge?.(),
			liveMode: localGateMode(process.env[MODE_ENV], undefined),
			prompt,
			agentType: agentDef?.name,
			label: opts.label,
			cwd: this.options.cwd,
			signal,
		});
	}

	private buildPrompt(prompt: string, structured: boolean): string {
		return workflowWords().agentPrompt({ prompt, structured });
	}

	private async resolveStructuredOutput(
		session: AgentSession,
		capture: { called: boolean; value: unknown },
		signal: AbortSignal,
		tool: ToolDefinition,
	): Promise<unknown> {
		for (let attempt = 0; attempt < MAX_SCHEMA_RETRIES && !capture.called; attempt++) {
			if (signal.aborted) throw new WorkflowScriptError(workflowResultText.runStop({ kind: "agentAborted" }));
			await promptChild(session, workflowResultText.structuredNudge, () => signal.aborted);
		}
		if (capture.called) return capture.value;
		const extracted = extractStructuredOutput(finalAssistantText(session.messages), tool);
		if (extracted !== undefined) return extracted;
		throw new Error(failedTurnText(session.messages) ?? workflowResultText.agentFailure({ kind: "noStructuredOutput" }));
	}

	dispose(): void {
		// The ModelRuntime holds no OS resources that need explicit teardown today
		// (each agent()'s loader dies with its session); this hook exists so
		// run-manager can stay correct if that changes.
	}
}

/**
 * Why the agent's last request did not finish, if it did not: pi ends the turn
 * without throwing on a provider error or a guard's stop, and the text before
 * it is what the agent said on the way ("Let me read the file first."), not
 * its answer.
 */
function failedTurnText(messages: AgentMessage[]): string | undefined {
	const last = messages.findLast((message) => message.role === "assistant");
	if (last?.stopReason === "error") return subagentResultText().failure({ kind: "providerError", error: last.errorMessage || "unknown provider error", output: "" });
	if (last?.stopReason === "aborted") return subagentResultText().failure({ kind: "aborted", why: "stopped", output: "" });
	return undefined;
}

/** Terminating tool capturing schema-validated output (pi validates params pre-execute). */
function buildStructuredOutputTool(schema: Record<string, unknown>, capture: { called: boolean; value: unknown }): ToolDefinition {
	assertObjectSchema(schema);
	return {
		name: "structured_output",
		label: "Structured Output",
		description: workflowWords().structuredOutputTool.description,
		parameters: Type.Unsafe(schema as never) as never,
		async execute(_toolCallId: string, params: unknown) {
			capture.called = true;
			capture.value = params;
			return {
				content: [{ type: "text" as const, text: workflowStructuredResultText.received }],
				details: params,
				terminate: true,
			};
		},
	} as ToolDefinition;
}

/** A structured_output schema must be an object schema with properties. */
function assertObjectSchema(schema: Record<string, unknown>): void {
	if (schema.type !== "object" || typeof schema.properties !== "object") {
		throw new WorkflowScriptError(workflowResultText.callProblem({ kind: "schemaNotObjectWithProperties" }));
	}
}

/** Try JSON in the final text against the same schema as a structured_output call. */
function extractStructuredOutput(text: string, tool: ToolDefinition): unknown {
	const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
	const braceIndex = text.indexOf("{");
	const bracketIndex = text.indexOf("[");
	const candidates = [
		fenced?.[1],
		braceIndex >= 0 ? text.slice(braceIndex) : undefined,
		bracketIndex >= 0 ? text.slice(bracketIndex) : undefined,
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			return validateToolArguments(tool, { type: "toolCall", id: "", name: tool.name, arguments: JSON.parse(candidate) });
		} catch {
			// Try the next candidate form.
		}
	}
	return undefined;
}
