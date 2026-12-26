/**
 * Shared in-process agent wiring: the one place that builds a pi
 * `ModelRuntime` and a `DefaultResourceLoader` for an agent session that runs
 * inside this process. Used by both the workflow runner
 * (`extensions/agents/workflow/agent-session.ts`) and the subagent runner.
 *
 * Loaders are built with `noExtensions: true` so a child never auto-discovers
 * the whole One Code package (which would recurse into the subagent/workflow
 * tools and re-init UI/MCP/LSP). Fidelity is added back deliberately:
 * `permissionGateFactory` is always attached (a child has no permission
 * extension otherwise); callers pass `extraFactories` (e.g. instructions,
 * file-tracker) and `extraExtensionPaths` (curated stateless tool providers)
 * for what they need. `extensionFactories` and `additionalExtensionPaths` are
 * both loaded even under `noExtensions`.
 */

import os from "node:os";
import { join } from "node:path";
import {
	createEventBus,
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionError,
	type InlineExtension,
	ModelRuntime,
	type PromptOptions,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { HookBridge } from "./hook-bridge.ts";
import type { PermissionBridge } from "./subagent-gate.ts";
import { withShortCacheRetention } from "../request/cache-retention.ts";
import { markChildBus } from "./child-extensions.ts";
import { hookGateFactory } from "./hook-gate.ts";
import { permissionGateFactory } from "./permission-gate.ts";
import { releaseSideCalls } from "../side-calls/side-call-run.ts";
import { worktreeGuardFactory } from "./worktree-isolation.ts";

/** The last assistant message's text (the value an agent run returns). */
export function finalAssistantText(messages: AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		const content = (message as { content: unknown }).content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const text = content
				.filter((b): b is { type: "text"; text: string } => (b as { type?: string }).type === "text")
				.map((b) => b.text)
				.join("");
			if (text.trim()) return text;
		}
	}
	return "";
}

/**
 * The canonical model/auth runtime, shared across all agents in a run (building
 * one per agent is expensive). Children are tight loops, so it answers every
 * auth with the provider's 5-minute cache TTL rather than the main session's
 * 1-hour one (lib/request/cache-retention.ts).
 */
export async function createSharedModelRuntime(agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	return withShortCacheRetention(runtime);
}

export interface AgentLoaderOptions {
	cwd: string;
	agentDir: string;
	/** Per-agent system prompt (an agent's own prompt, or a fork's inherited one). */
	systemPrompt?: string;
	/** The built-in agent the session runs, which its extensions read (lib/agents/child-extensions.ts sessionView); none for a fork or an agent file. */
	agentName?: string;
	/** Inline factories to attach alongside the permission gate (instructions, file-tracker, injected tools). */
	extraFactories?: InlineExtension[];
	/** CLI-style extension entrypoints to load (curated stateless tool providers). Loaded even under noExtensions. */
	extraExtensionPaths?: string[];
	/** Tool names the permission gate must never gate (runtime-injected tools). */
	neverGate?: Set<string>;
	/**
	 * The parent permissions extension's decision closure. When present, the child's
	 * permission gate routes every tool call through it (mode inheritance, classifier,
	 * prompts bubbled to the user); when absent (headless runs with no publishing
	 * parent), the gate uses its fail-closed local fallback. A getter so it can be
	 * read lazily — the bridge may not be published yet when the loader is built.
	 */
	getPermissionBridge?: () => PermissionBridge | undefined;
	/**
	 * The parent hooks extension's bridge (lib/agents/hook-bridge.ts). When present,
	 * the user's PreToolUse/PostToolUse hooks run for the child's tool calls, before
	 * the guards and the permission gate (Claude Code runs hooks inside subagents).
	 * A getter, read per call, like the permission bridge.
	 */
	getHookBridge?: () => HookBridge | undefined;
	/** Resolves a child session id to its agent type, for the hook payload's `agent_type`. */
	agentTypeOf?: (sessionId: string | undefined) => string | undefined;
	/**
	 * Stop pi from appending CLAUDE.md/AGENTS.md to the child's system prompt. Set
	 * by a caller whose child session loads the `instructions` extension, which
	 * injects the `# claudeMd` reminder itself — otherwise the child carried the
	 * project instructions twice (review S10).
	 */
	noContextFiles?: boolean;
}

/**
 * Build and `reload()` a resource loader for an in-process agent session.
 *
 * ONE LOADER PER SESSION — never cache one across sessions. `AgentSession.dispose()`
 * invalidates the loader's shared extension runtime, not just the session's
 * runner: from then on every `pi.*` call from those extension instances throws
 * the stale-ctx error and their `pi.events.on` subscriptions are gone, silently
 * (pi's handler wrappers catch the throw, and an SDK session has no error
 * listener). A cached loader therefore broke the second child of the same
 * agent type, every SendMessage resume, every workflow agent after the first,
 * and any sibling still running when one was disposed
 * (LIFECYCLE-REVIEW-2026-09-06 H3, measured). A build costs ~3 ms once pi's
 * factory cache holds the extensions for that directory (jiti itself runs
 * with `moduleCache: false`, findings §8), so there is nothing to save.
 */
export async function buildAgentLoader(options: AgentLoaderOptions): Promise<DefaultResourceLoader> {
	const loader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir,
		// A bus that tells the session's extensions they run in a child (lib/agents/child-extensions.ts sessionView).
		eventBus: markChildBus(createEventBus(), options.agentName),
		noExtensions: true,
		...(options.noContextFiles ? { noContextFiles: true } : {}),
		extensionFactories: [
			// Order is load-bearing, mirroring the main session's extension order:
			// hooks first (a hook's updatedInput must be what every guard judges),
			// then the worktree git-isolation guard, then the permission gate.
			// Permission-autoallowed orchestration tools still run the user's hooks.
			...(options.getHookBridge ? [hookGateFactory(options.getHookBridge, { agentTypeOf: options.agentTypeOf })] : []),
			worktreeGuardFactory(options.cwd),
			permissionGateFactory(options.cwd, os.homedir(), options.neverGate, options.getPermissionBridge),
			...(options.extraFactories ?? []),
		],
		...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
		...(options.extraExtensionPaths ? { additionalExtensionPaths: options.extraExtensionPaths } : {}),
	});
	await loader.reload();
	return loader;
}

export interface OpenChildSessionOptions {
	/**
	 * The loader for this one session: options to build it, or one already built
	 * by `buildAgentLoader` and never used by a session (see buildAgentLoader:
	 * a disposed session leaves its loader dead).
	 */
	loader: AgentLoaderOptions | DefaultResourceLoader;
	/** Everything else `createAgentSession` takes: cwd, model, tools, customTools, sessionManager, … */
	session: Omit<CreateAgentSessionOptions, "resourceLoader" | "sessionStartEvent">;
	/**
	 * Why the child starts — a fresh run, a resume of a persisted child session,
	 * or a fork of the parent transcript. Handlers read it the way they read pi's
	 * own (file-tracker reconstructs its read state on `resume`/`fork`).
	 */
	startReason?: "startup" | "resume" | "fork";
	/**
	 * A fork's parent session id. On Codex the fork's own requests go out under
	 * it, so they read the parent's prompt cache (see codexRoutingId).
	 */
	parentSessionId?: string;
	/**
	 * Where a child extension's handler errors go. An SDK session has no listener
	 * of its own, so without this a throwing child handler leaves no trace.
	 */
	onError?: (error: ExtensionError) => void;
}

/**
 * The session id a fork's agent should send its requests under, when it is not
 * the fork's own: its parent's, on Codex only.
 *
 * pi-ai builds a Codex request's `session-id` header, `x-client-request-id`
 * and body `prompt_cache_key` from `options.sessionId`, after every extension
 * hook, and the fork is its own session: so a fork read only a sliver of the
 * prefix it shares with its parent (findings §75). pi takes that option from
 * the public `Agent.sessionId`, read on every request, while the storage id
 * stays the session manager's: so files, compaction and side calls (their own
 * `<session>:<kind>` key, lib/side-calls/side-call-run.ts) keep the fork's id.
 *
 * Codex only, because other providers key more than the cache by the same id
 * (Anthropic's message-thread continuation, Bedrock's strict-tool flag), and on
 * the ones that key only the cache the ledger already sends the parent's body
 * key (extensions/request/ledger/wire.ts). pi's cache warmer starts only for
 * requests under the storage id, but it warms only models with a prompt-cache
 * lifetime, and no Codex model declares one (pi 1.6.0): nothing is lost.
 * A Codex WebSocket pooled under the parent's id is shared safely: a busy
 * socket makes the other session open its own, and a request that does not
 * extend a socket's last one is sent whole. Decided once at open: a child
 * session never switches its model.
 */
export function codexRoutingId(api: string | undefined, parentSessionId: string | undefined): string | undefined {
	return api === "openai-codex-responses" ? parentSessionId : undefined;
}

/**
 * Build a fresh loader, create the session on it, and START it: `createAgentSession`
 * never emits `session_start` — pi emits it only from `bindExtensions`, which the
 * CLI modes call and an SDK caller must call itself (measured, LIFECYCLE-REVIEW
 * H2; identical in 0.84.1 and 0.85.0). Until this helper existed no child ever
 * saw the event, so every child ran without `# claudeMd` (instructions), with
 * its deferred tools eager and unlisted (tool-search), without its tier's search
 * tools (search-tools) and without read-state reconstruction on a resume
 * (file-tracker). Binding also runs the child's `resources_discover` pass, the
 * way pi's own modes do.
 */
export async function openChildSession(options: OpenChildSessionOptions): Promise<AgentSession> {
	const loader = options.loader instanceof DefaultResourceLoader ? options.loader : await buildAgentLoader(options.loader);
	const { session } = await createAgentSession({
		...options.session,
		resourceLoader: loader,
		sessionStartEvent: { type: "session_start", reason: options.startReason ?? "startup" },
	});
	const routingId = codexRoutingId(session.model?.api, options.parentSessionId);
	if (routingId !== undefined) session.agent.sessionId = routingId;
	await session.bindExtensions({ onError: options.onError });
	return session;
}

/**
 * Prompt a child so that a stop always reaches it. pi awaits input hooks and
 * the model's auth before the run counts as active, and `abort()` does nothing
 * until it does: a stop in that window was lost, and the child went on to
 * request and act. `stopped` is asked again when the run starts, before its
 * first request. pi before 1.2 calls `preflightResult` too early for that, so
 * the runners also abort on the `agent_start` event.
 */
export async function promptChild(session: AgentSession, text: string, stopped: () => boolean, options?: PromptOptions): Promise<void> {
	await session.prompt(text, {
		...options,
		preflightResult: () => {
			if (stopped()) void session.abort();
		},
	});
}

/**
 * Dispose a child opened by openChildSession. `dispose()` never emits
 * `session_shutdown`, so the child's side-call keys (its web_fetch reader),
 * which that event releases in a main session, are released here
 * (lib/side-calls/side-call-run.ts).
 */
export function disposeChildSession(session: AgentSession): void {
	const sessionId = session.sessionManager.getSessionId();
	session.dispose();
	releaseSideCalls(sessionId);
}
