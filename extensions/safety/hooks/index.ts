/**
 * hooks extension — Claude Code-compatible command hooks.
 *
 * Reads CC hook config (user/managed .claude settings always; project/local
 * after a once-per-config consent — trust.ts; plugin hooks/hooks.json as user
 * scope), matches CC-style matchers against tool calls and lifecycle events,
 * runs the commands with the CC stdin/stdout protocol (protocol.ts,
 * executor.ts), and applies the verdicts.
 *
 * Position in package.json pi.extensions is load-bearing: this extension must
 * run its tool_call handler BEFORE worktree/file-tracker/permissions, so hook
 * matchers and updatedInput see the tool call as the model produced it, and
 * everything downstream — including the permission gate, safety floor, and
 * auto-mode classifier — evaluates the hook-rewritten input (CC semantics).
 *
 * A hook can block anything, loaders included (tool_search/skill/
 * structured_output) — full CC fidelity, the user's config is the user's
 * choice; see working-docs/findings.md for the foot-gun note. A hook can never
 * pre-approve: "allow" is informational and the permission gate still runs.
 *
 * pi's emitToolCall has no try/catch around handlers, so every hook dispatch
 * here is wrapped — a throwing hook fails open, never takes the turn down.
 *
 * Hook context reaches the model in Claude Code's `hook_additional_context`
 * shape — a `<system-reminder>` in text.ts's words — never as a
 * message of its own: PreToolUse context is queued as a one-shot on
 * the reminder channel, so it lands INSIDE the tool result it belongs to,
 * persisted, at no extra turn; PostToolUse context is appended to the result
 * the same way; prompt, session and compaction context is a one-shot too,
 * persisted as a `one-code:pending` entry when the hook answers, so it rides
 * the next request whatever opens it (a prompt, a notification, the
 * continuation after a mid-turn compaction) and counts as delivered only when
 * that request's reply stays on the branch (lib/request/ledger/fold.ts). Until
 * 2026-09-05 each was a custom steer (one extra LLM turn per hook per tool,
 * pi draining one steer per call) and prompt context landed BEFORE the prompt
 * (STEERING-REVIEW-2026-09-05 M6); until 2026-10-21 prompt, session and
 * compaction context was a `before_agent_start` message, taken off its queue
 * before the request went out and held until a run started (round 3,
 * R3-M14).
 *
 * Subagents: the tool hooks also run for a child's tool calls, through the
 * bridge published on `SUBAGENT_HOOK_CHANNEL` (lib/agents/hook-bridge.ts): the child
 * calls back into this extension, which dispatches with the parent's context
 * (settings, consent, logging) and a payload naming the child.
 */

import { knobValue } from "../../lib/profile/knobs.ts";
import { brandedId } from "../../lib/profile/brand.mjs";
import { feature } from "../../lib/profile/feature.ts";
import { randomUUID } from "node:crypto";
import { contentText } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DESKTOP_NOTIFICATION_CHANNEL, type DesktopNotification } from "../../lib/notify/desktop.ts";
import { RunOutcomeLatch } from "../../lib/notify/interrupt.ts";
import { querySessionWork } from "../../lib/notify/session-work.ts";
import { createPluginDataDir, defaultDiscoverRoots } from "../../lib/plugins/plugins.ts";
import { appendHookLog, formatDebugLine, hooksDebugEnabled, hooksLogPath } from "./debug.ts";
import { defaultHookShell, runHookCommand } from "./executor.ts";
import { PRECOMPACT_INSTRUCTIONS_CHANNEL, type PreCompactInstructions } from "../../lib/request/precompact-instructions.ts";
import { changedSince, type FileSnapshot, fileToolTarget, snapshotFile } from "./formatter-notice.ts";
import { matcherApplies, ccToolName, toolMatchCandidates, ccToolInput, nativeToolInput } from "../../lib/rules/hook-matcher.ts";
import { loadPluginHooks } from "./plugin-hooks.ts";
import {
	applyPostToolUseOutcome,
	type CcHookEvent,
	type HookOutcome,
	type HookStdinPayload,
	type MergedHookOutcome,
	cancelledOutcome,
	interpretHookResult,
} from "../../lib/rules/hook-protocol.ts";
import { type HookCommand, type HooksSource, loadHookSettings } from "./settings.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { REMINDER_CHANNEL, type ReminderPayload, wrapReminder } from "../../lib/request/reminders.ts";
import { type ChildHookCall, type ChildHookResult, type HookBridge, SUBAGENT_HOOK_CHANNEL, type SubagentHookPayload } from "../../lib/agents/hook-bridge.ts";
import { projectHooksApproved } from "./trust.ts";
import { PromptContextRouter } from "./prompt-context.ts";
import { SKILL_INVOCATION_TYPE, type SkillInvocationDetails } from "../../lib/plugins/skill-invoke.ts";
import { consentDialog } from "../../lib/consent/consent-dialogs.ts";
import { followWorkCwd } from "../../lib/agents/worktree-channel.ts";
import { hooksText } from "./text.ts";

/**
 * Every hook text that reaches the model is bounded through this: additional
 * context, a string or (JSON-encoded) object updatedToolResult, a block reason,
 * a Stop stopReason. The executor allows 1 MB per stream, and a runaway hook
 * would otherwise dump all of it into context (reviews T5, M2). Past the cap the
 * full text is PERSISTED under the session's tool-results (Claude Code's
 * convention) and the model gets a preview plus the path — nothing is cut away.
 */
const HOOK_MODEL_TEXT_CAP = 20_000;
// A random id, never a counter: the results directory is shared by every
// session of the project, and a counter restarts with each process and each
// /reload, so a later hook overwrote a file an earlier transcript points to
// (design.md section 14). Two hooks finishing in the same millisecond still get
// two files (review M2).
function capHookText(text: string, ctx: HookDispatchCtx, label: string): string {
	return persistIfLarge(text, { dir: sessionResultsDir(ctx), id: `hook-${label}-${randomUUID()}`, maxBytes: HOOK_MODEL_TEXT_CAP });
}

/** Which of an event's hooks a dispatch runs, and how far its consent question reaches. */
interface DispatchMatch {
	candidates?: string[];
	ignoreMatcher?: boolean;
	/** Ask consent for the project's hooks of every event, not this one's only: the user just typed a prompt. */
	consentForEveryEvent?: boolean;
}

interface MatchedHook {
	source: HooksSource;
	hook: HookCommand;
}

/**
 * What the hook pipeline reads off a context — the live `ExtensionContext` is
 * assignable, and a SessionEnd dispatch runs on a snapshot of the same shape
 * (see `shutdownCtx`) after the real one has been disposed.
 */
interface HookDispatchCtx {
	cwd: string;
	hasUI: boolean;
	sessionManager: { getSessionId(): string; getSessionFile(): string | undefined; getSessionDir?(): string | undefined };
	ui: { confirm(title: string, message: string, options?: { signal?: AbortSignal }): Promise<boolean | undefined>; notify(message: string, type: "info"): void };
	signal?: AbortSignal;
	/** Set on the shutdown snapshot: no consent prompt, no notices — the session is gone. */
	sessionEnded?: true;
}

/** Claude Code's default cap on consecutive Stop-hook continuations in one user turn. */
const MAX_STOP_CONTINUATIONS = 8;

/** The customType of the Stop hook's continuation message. */
const STOP_CONTINUATION_TYPE = brandedId("hook-stop");

/** Whether a `before_agent_start` opens the Stop hook's own continuation run (pi 1.2.0 fires it for custom runs). */
function isStopContinuation(event: unknown): boolean {
	const run = event as { messageType?: string; message?: { customType?: string } };
	return run.messageType === "custom" && run.message?.customType === STOP_CONTINUATION_TYPE;
}

function hooksExtension(pi: ExtensionAPI) {
	const contextText = (event: CcHookEvent, added: string) => hooksText.additionalContext({ event, text: added });
	/** A PostToolUse hook's added context and the notice of a file it changed, as one appended block. */
	const postToolUseContext = (added: string | undefined, changedPath: string | undefined) =>
		[added && wrapReminder(contextText("PostToolUse", added)), changedPath && wrapReminder(hooksText.fileChangedByHook({ path: changedPath }))]
			.filter(Boolean)
			.join("\n") || undefined;
	const workCwd = followWorkCwd(pi.events);
	let stopHookBlocks = 0;
	/** Prompt, session and compaction hook context, as a one-shot the next request carries (lib/request/reminders.ts). */
	const deliverContext = (event: CcHookEvent, added: string) => pi.events.emit(REMINDER_CHANNEL, { text: contextText(event, added), placement: "last-append" });
	/** UserPromptSubmit context, held until pi delivers its prompt (prompt-context.ts). */
	const promptContext = new PromptContextRouter();
	/** The last context seen, for bridged child calls (dispatched parent-side). */
	let lastCtx: ExtensionContext | undefined;
	/**
	 * The in-flight SessionStart hook dispatch. It runs OFF the `session_start`
	 * path so the editor opens immediately (a slow hook used to hold the prompt
	 * for its whole run — TUI-REVIEW M2); the first `before_agent_start` awaits it
	 * so the first turn still carries the hook's additionalContext, and the
	 * first-run approval dialog still gates execution.
	 */
	let sessionStartPending: Promise<void> | undefined;
	/** Bumped on every session_start; a superseded dispatch checks it before writing context. */
	let sessionGen = 0;
	/** Covers startup hooks and other dispatches that have no active turn signal. */
	let sessionAbort = new AbortController();

	const notify = (ctx: HookDispatchCtx, message: string) => {
		if (ctx.sessionEnded) return; // session gone; nowhere to show it
		if (ctx.hasUI) ctx.ui.notify(message, "info");
		else process.stderr.write(`${message}\n`);
	};

	/** All hooks for an event across trusted sources, matcher already applied. */
	const collectHooks = async (
		ctx: HookDispatchCtx,
		event: CcHookEvent,
		matchValue: DispatchMatch,
	): Promise<MatchedHook[]> => {
		const loaded = loadHookSettings(ctx.cwd);
		const pluginSources = loaded.disabled ? [] : loadPluginHooks(defaultDiscoverRoots(getAgentDir(), ctx.cwd), loaded.diagnostics);
		if (hooksDebugEnabled()) {
			for (const diagnostic of loaded.diagnostics) process.stderr.write(`[hooks] ${diagnostic}\n`);
		}

		const projectSources = loaded.sources.filter((s) => s.scope === "project" || s.scope === "local");
		// The user's own prompt asks for consent to the project's hooks of every
		// event: a hook for an event that never asks (Notification) is approved
		// here, while the user is present. A loaded source always holds some
		// event's hooks (settings.ts keeps no empty one).
		const hasProjectHooks = projectSources.some((s) => matchValue.consentForEveryEvent || s.config[event]?.length);
		let projectAllowed = true;
		if (hasProjectHooks) {
			projectAllowed = await projectHooksApproved(ctx.cwd, projectSources, {
				hasUI: ctx.hasUI,
				// A Notification fires when the user is away (a prompt waiting, the
				// session idle): no consent dialog there, so unapproved project hooks
				// are skipped until the user's next prompt asks (consentForEveryEvent)
				// or a stored approval allows them.
				noPrompt: ctx.sessionEnded || event === "Notification",
				signal: ctx.signal,
				confirm: (title, message) => consentDialog(pi.events, (signal) => ctx.ui.confirm(title, message, { signal: signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal })),
				notify: (message) => notify(ctx, message),
			});
		}

		const sources = [
			...loaded.sources.filter((s) => s.scope === "user" || s.scope === "managed"),
			...pluginSources,
			...(projectAllowed ? projectSources : []),
		];

		const matched: MatchedHook[] = [];
		for (const source of sources) {
			const commands = new Map<string, HookCommand>();
			for (const entry of source.config[event] ?? []) {
				const applies = matchValue.ignoreMatcher || matcherApplies(entry.matcher, matchValue.candidates ?? []);
				if (!applies) continue;
				for (const hook of entry.hooks) {
					// Keep the last matching options at the command's original position.
					commands.set(`${hook.shell ?? defaultHookShell()}\0${hook.command}`, hook);
				}
			}
			for (const hook of commands.values()) matched.push({ source, hook });
		}
		return matched;
	};

	const basePayload = (ctx: HookDispatchCtx, event: CcHookEvent): HookStdinPayload => ({
		session_id: ctx.sessionManager.getSessionId(),
		transcript_path: ctx.sessionManager.getSessionFile() ?? "",
		cwd: workCwd(ctx.cwd),
		hook_event_name: event,
	});

	/** A single outcome with its block reason worded (a cancel before or after the hooks ran). */
	const worded = ({ block, ...rest }: HookOutcome): MergedHookOutcome => (block ? { ...rest, block: { reason: hooksText.blockReason(block) } } : rest);

	/**
	 * Run every matched hook in parallel (CC runs matching hooks concurrently)
	 * and merge: first block wins, updatedInput merges in order, contexts and
	 * systemMessages concatenate. Any throw inside is caught → fail open.
	 */
	const dispatch = async (
		ctx: HookDispatchCtx,
		event: CcHookEvent,
		matchValue: DispatchMatch,
		payloadOrFactory: HookStdinPayload | (() => Promise<HookStdinPayload | undefined>),
		/** Runs once, only when hooks will actually run — the point where a caller can snapshot state the hooks may change. */
		willRun?: () => void,
	): Promise<MergedHookOutcome> => {
		const merged: MergedHookOutcome = {};
		const signal = ctx.sessionEnded ? ctx.signal : ctx.signal ? AbortSignal.any([ctx.signal, sessionAbort.signal]) : sessionAbort.signal;
		try {
			const hooks = await collectHooks({ ...ctx, signal }, event, matchValue);
			const payload = typeof payloadOrFactory === "function" ? await payloadOrFactory() : payloadOrFactory;
			if (!payload || hooks.length === 0) return merged;
			// Cancelled before the hooks ran: the gating events block, as a mid-run cancel does.
			if (signal?.aborted) return worded(cancelledOutcome(event));
			willRun?.();
			const stdin = JSON.stringify(payload);
			const outcomes = await Promise.allSettled(
				hooks.map(async ({ source, hook }) => {
					createPluginDataDir(source.env, getAgentDir());
					const run = await runHookCommand(hook.command, stdin, {
						// The calling session's worktree or child's directory; settings,
						// consent and CLAUDE_PROJECT_DIR still belong to the parent project.
						cwd: payload.cwd,
						signal,
						timeoutSeconds: hook.timeout,
						shell: hook.shell,
						projectDir: ctx.cwd,
						env: source.env,
						// SessionEnd is fire-and-forget at shutdown: it must not hold a
						// one-shot process open. Every other hook is awaited work that
						// must (executor.ts, the event-loop drain).
						detached: event === "SessionEnd",
					});
					const outcome = interpretHookResult(event, run);
					const decision = outcome.block ? "block" : outcome.additionalContext ? "context" : run.exitCode === 0 || run.exitCode === 2 ? "allow" : "error";
					const logEntry = {
						event,
						scope: source.pluginName ? `plugin:${source.pluginName}` : source.scope,
						command: hook.command,
						decision: decision as "allow" | "block" | "context" | "error",
						reason: outcome.block && hooksText.blockReason(outcome.block),
						exitCode: run.exitCode,
						durationMs: run.durationMs,
					};
					if (hooksDebugEnabled()) process.stderr.write(`${formatDebugLine(logEntry)}\n`);
					if (knobValue("HOOKS_DEBUG") === "2") {
						appendHookLog({ ts: new Date().toISOString(), sessionId: payload.session_id, ...logEntry }, hooksLogPath());
					}
					return outcome;
				}),
			);
			if (signal?.aborted) return worded(cancelledOutcome(event));
			for (const result of outcomes) {
				// One broken response must not erase another hook's deny or let the
				// tool run while the other hooks are still deciding.
				if (result.status === "rejected") {
					if (hooksDebugEnabled()) process.stderr.write(`[hooks] hook error (${event}): ${String(result.reason)}\n`);
					continue;
				}
				const outcome = result.value;
				if (outcome.preventContinuation) merged.preventContinuation = true;
				// A block reason becomes model-facing text (the tool result, or a
				// Stop follow-up), so it is bounded like the other hook texts —
				// stderr on an exit-2 hook is easily a full stack trace (review M2).
				if (!merged.block && outcome.block) {
					merged.block = { reason: capHookText(hooksText.blockReason(outcome.block), ctx, `${event}-block`) };
				}
				if (outcome.updatedInput) merged.updatedInput = { ...merged.updatedInput, ...outcome.updatedInput };
				if ("updatedToolResult" in outcome) {
					// A non-string replacement is JSON-encoded before it reaches the
					// model, so stringify then cap it too — not just the string case.
					const replacement =
						typeof outcome.updatedToolResult === "string" ? outcome.updatedToolResult : JSON.stringify(outcome.updatedToolResult);
					merged.updatedToolResult = capHookText(replacement, ctx, `${event}-result`);
				}
				if (outcome.additionalContext) {
					merged.additionalContext = capHookText(
						[merged.additionalContext, outcome.additionalContext].filter(Boolean).join("\n"),
						ctx,
						`${event}-context`,
					);
				}
				if (outcome.systemMessage) {
					merged.systemMessage = [merged.systemMessage, outcome.systemMessage].filter(Boolean).join("\n");
				}
			}
		} catch (error) {
			// Fail open: a broken hook pipeline must never take the turn down.
			if (hooksDebugEnabled()) {
				process.stderr.write(`[hooks] dispatch error (${event}): ${error instanceof Error ? error.message : error}\n`);
			}
		}
		if (merged.systemMessage) notify(ctx, merged.systemMessage);
		return merged;
	};

	// ---- PreToolUse ---------------------------------------------------------
	pi.on("tool_call", async (event, ctx) => {
		const payload: HookStdinPayload = {
			...basePayload(ctx, "PreToolUse"),
			tool_name: ccToolName(event.toolName),
			tool_input: ccToolInput(event.toolName, event.input as Record<string, unknown>),
		};
		const outcome = await dispatch(ctx, "PreToolUse", { candidates: toolMatchCandidates(event.toolName) }, payload);
		if (outcome.block) return { block: true, reason: hooksText.preToolUseBlocked(outcome.block) };
		if (outcome.updatedInput) {
			// In-place, so worktree/file-tracker/permissions (later in the
			// extension order) all see the rewritten input — CC applies hook
			// input updates before permission evaluation. The hook answered in
			// CC's parameter names; translate back to the tool's own.
			Object.assign(event.input as Record<string, unknown>, nativeToolInput(event.toolName, outcome.updatedInput));
		}
		// A one-shot pending when this call's result is stored is written into
		// that result by the system-reminder extension — CC's shape, no extra turn.
		if (outcome.additionalContext) pi.events.emit(REMINDER_CHANNEL, { text: contextText("PreToolUse", outcome.additionalContext) });
		return undefined;
	});

	// ---- PostToolUse --------------------------------------------------------
	pi.on("tool_result", async (event, ctx) => {
		const payload: HookStdinPayload = {
			...basePayload(ctx, "PostToolUse"),
			tool_name: ccToolName(event.toolName),
			tool_input: ccToolInput(event.toolName, event.input as Record<string, unknown>),
			tool_response: { content: event.content, is_error: event.isError },
		};
		// A hook that rewrites the file the model just edited is otherwise invisible
		// to it: this extension awaits the hook and loads before file-tracker, so
		// the tracker records the hook's version as the model's own write
		// (formatter-notice.ts, review M1). Snapshot only when hooks will run.
		const target = event.isError ? undefined : fileToolTarget(event.toolName, event.input, payload.cwd);
		let before: FileSnapshot | undefined;
		const outcome = await dispatch(ctx, "PostToolUse", { candidates: toolMatchCandidates(event.toolName) }, payload, () => {
			if (target) before = snapshotFile(target);
		});
		const changed = target && before && changedSince(target, before) ? target : undefined;
		// CC feeds PostToolUse block reasons back to the model in the result the
		// same way; the assembly rules live in applyPostToolUseOutcome.
		const content = applyPostToolUseOutcome(event.content, {
			objection: outcome.block && hooksText.postToolUseBlocked(outcome.block),
			updatedToolResult: outcome.updatedToolResult,
			additionalContext: postToolUseContext(outcome.additionalContext, changed),
		}, event.toolName);
		if (!content) return undefined;
		return { content, isError: event.isError };
	});

	/**
	 * Await the backgrounded SessionStart dispatch, if one is pending. Every
	 * caller awaits the same dispatch, and it is forgotten only once it settles:
	 * a notification opening the first turn and a prompt typed meanwhile both
	 * wait for it, rather than the second returning at once.
	 */
	const drainSessionStart = async () => {
		const pending = sessionStartPending;
		if (!pending) return;
		try {
			await pending;
		} catch {
			// dispatch already reports its own failures; never block the turn on one.
		}
		if (sessionStartPending === pending) sessionStartPending = undefined;
	};

	// ---- UserPromptSubmit ---------------------------------------------------
	pi.on("input", async (event, ctx) => {
		// A new idle prompt means an earlier idle one was delivered or never will
		// be (an extension after this one handled it): its context is stale. An
		// extension's prompt (a command's sendUserMessage) counts too, or its
		// message would take that context as its own.
		if (!event.streamingBehavior) promptContext.dropIdle();
		if (event.source === "extension") return undefined;
		// Set for a message queued mid-turn (pi 0.86+ fires `input` for
		// steer/followUp). The Stop latch is reset in before_agent_start, where a
		// turn really starts: pi re-checks streaming after these handlers, so a
		// queued message whose turn ended during the hook opens a new turn.
		const gen = sessionGen;
		// Drain the backgrounded SessionStart dispatch before this prompt's own
		// UserPromptSubmit context, so their order in the first turn is unchanged
		// (SessionStart context precedes UserPromptSubmit). before_agent_start is
		// the backstop for turns with no input event (one-shot, programmatic).
		await drainSessionStart();
		if (gen !== sessionGen) return { action: "handled" as const };
		const payload: HookStdinPayload = { ...basePayload(ctx, "UserPromptSubmit"), prompt: event.text };
		const outcome = await dispatch(ctx, "UserPromptSubmit", { ignoreMatcher: true, consentForEveryEvent: true }, payload);
		if (gen !== sessionGen) return { action: "handled" as const };
		if (outcome.block) {
			notify(ctx, `Prompt blocked by UserPromptSubmit hook: ${outcome.block.reason}`);
			return { action: "handled" as const };
		}
		// The context waits for pi to deliver this prompt (message_start below),
		// queued mid-turn or not, so it rides the prompt's own request and never a
		// run a notification opens first. A queued message is held without
		// context too, so its delivery never takes an idle prompt's.
		const held = outcome.additionalContext ? contextText("UserPromptSubmit", outcome.additionalContext) : undefined;
		if (event.streamingBehavior) promptContext.holdQueued(event.text, held);
		else if (held) promptContext.holdIdle(event.text, held);
		return undefined;
	});

	// pi awaits this before the request that carries the delivered message, so a
	// one-shot emitted here is pinned to that message: after the prompt, as the
	// before_agent_start message is for a prompt that opens a turn.
	pi.on("message_start", async (event) => {
		const gen = sessionGen;
		const message = event.message;
		// Pinned to its prompt: when that prompt's request fails, the next prompt's
		// request resends it with its own context, not with this one's.
		const emit = (text: string) => pi.events.emit(REMINDER_CHANNEL, { text, placement: "last-append", promptTimestamp: message.timestamp } satisfies ReminderPayload);
		if (message.role === "user") {
			if (promptContext.isEmpty) return;
			// A queued message delivers as typed, so an exact match is its own; the
			// idle prompt's message may carry its expansion instead.
			const released = promptContext.release(contentText(message.content, ""));
			if (released) emit(released);
			return;
		}
		if (message.role !== "custom") return;
		// A background completion that opens the first turn skips
		// before_agent_start: the SessionStart context must be pending before its
		// request is rendered.
		await drainSessionStart();
		// A `/skill:` command the skill extension took over arrives as its hidden
		// message, carrying the typed text: that prompt's context rides it.
		if (message.customType !== SKILL_INVOCATION_TYPE || promptContext.isEmpty) return;
		const input = (message.details as Partial<SkillInvocationDetails> | undefined)?.input;
		const queued = typeof input === "string" ? promptContext.release(input, true) : undefined;
		if (gen === sessionGen && queued) emit(queued);
	});

	// The first turn waits for the backgrounded SessionStart dispatch, so its
	// context is pending before the request is rendered.
	pi.on("before_agent_start", async (event, ctx) => {
		const gen = sessionGen;
		lastCtx = ctx;
		// The SessionStart dispatch runs in the background from session_start; the
		// first turn must wait for it so its additionalContext is present (and, on
		// first run, so its approval dialog gates execution before the model runs).
		// The `input` handler usually drained it already; this is the backstop for
		// turns with no input event.
		await drainSessionStart();
		if (gen !== sessionGen) return;
		// Every run that opens lands here (on pi 1.2.0 also one an extension
		// opened; a queued delivery does not). Only the Stop hook's own
		// continuation keeps the cap counting: a notification or scheduled run
		// starts a fresh turn, as a prompt does.
		if (!isStopContinuation(event)) stopHookBlocks = 0;
	});

	// ---- SessionStart / SessionEnd -----------------------------------------
	const dispatchSessionStart = async (ctx: ExtensionContext, source: string, gen: number) => {
		// Reserve project-hook consent synchronously, before MCP and external
		// imports enqueue their dialogs. Only defer the payload: worktree's later
		// synchronous session_start handler must restore cwd before we capture it.
		const outcome = await dispatch(ctx, "SessionStart", { candidates: [source] }, async () => {
			await new Promise<void>((resolve) => setImmediate(resolve));
			return gen === sessionGen ? { ...basePayload(ctx, "SessionStart"), source } : undefined;
		});
		// A later session_start (rapid /clear, resume) may have superseded this one
		// while its hook ran; discard the stale result instead of pushing it into
		// the new session's context.
		if (gen === sessionGen && outcome.additionalContext) deliverContext("SessionStart", outcome.additionalContext);
	};

	pi.on("session_start", (event, ctx) => {
		sessionAbort.abort();
		sessionAbort = new AbortController();
		lastCtx = ctx;
		const gen = ++sessionGen;
		promptContext.clear();
		sessionStartPending = undefined;
		stopHookBlocks = 0;
		// Publish the child hook bridge (subagent-bridge.ts). The closures read
		// live parent state per call, so once per session start is enough.
		pi.events.emit(SUBAGENT_HOOK_CHANNEL, { bridge: childHookBridge } satisfies SubagentHookPayload);
		// Claude Code's sources are startup | resume | clear | compact; pi's
		// `new` (/clear, /new) is a clear — the process-launch case arrives as
		// `startup` already. `compact` is dispatched from session_compact below.
		const reason = (event as { reason?: string }).reason ?? "startup";
		if (reason === "reload" || reason === "fork") return;
		// Run the dispatch OFF this handler so the prompt editor opens immediately;
		// the first before_agent_start awaits the promise (TUI-REVIEW M2). The
		// detached `.catch` only suppresses an unhandled rejection before that
		// await attaches — the real error still surfaces there.
		sessionStartPending = dispatchSessionStart(ctx, reason === "new" ? "clear" : reason, gen);
		sessionStartPending.catch(() => {});
	});

	// ---- Notification ---------------------------------------------------------
	// Claude Code runs the Notification hooks with every desktop notification
	// (a prompt waiting, the session idle), matched on notification_type. The
	// desktop-notify extension announces each one; it sends none after
	// session_shutdown, and a notification from an ended session is dropped here.
	pi.events.on(DESKTOP_NOTIFICATION_CHANNEL, (data) => {
		const notification = data as Partial<DesktopNotification> | undefined;
		const ctx = lastCtx;
		if (!ctx || sessionAbort.signal.aborted || typeof notification?.message !== "string" || typeof notification.notificationType !== "string") return;
		const payload: HookStdinPayload = {
			...basePayload(ctx, "Notification"),
			message: notification.message,
			...(notification.title !== undefined ? { title: notification.title } : {}),
			notification_type: notification.notificationType,
		};
		void dispatch(ctx, "Notification", { candidates: [notification.notificationType] }, payload);
	});

	// ---- Subagent bridge ----------------------------------------------------
	/** A child's payload: the child's identity, the parent's config and consent. */
	const childPayload = (call: ChildHookCall, event: CcHookEvent): HookStdinPayload => ({
		session_id: call.sessionId ?? "",
		transcript_path: call.transcriptPath ?? "",
		cwd: call.cwd,
		hook_event_name: event,
		tool_name: ccToolName(call.toolName),
		tool_input: ccToolInput(call.toolName, call.input),
		agent_id: call.sessionId,
		agent_type: call.agentType,
	});
	/**
	 * The parent's settings/consent context with the CHILD's run signal. A
	 * background child outlives the parent's turn, so Esc in the parent must
	 * not skip a child's deny hook; stopping the child must cancel its hooks.
	 */
	const childDispatchCtx = (ctx: ExtensionContext, call: ChildHookCall): HookDispatchCtx => ({
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		sessionManager: ctx.sessionManager,
		ui: ctx.ui,
		signal: call.signal,
	});
	const childHookBridge: HookBridge = {
		async preToolUse(call) {
			const ctx = lastCtx && childDispatchCtx(lastCtx, call);
			if (!ctx) return {};
			const outcome = await dispatch(ctx, "PreToolUse", { candidates: toolMatchCandidates(call.toolName) }, childPayload(call, "PreToolUse"));
			return {
				refusal: outcome.block && hooksText.preToolUseBlocked(outcome.block),
				updatedInput: outcome.updatedInput ? nativeToolInput(call.toolName, outcome.updatedInput) : undefined,
				additionalContext: outcome.additionalContext ? contextText("PreToolUse", outcome.additionalContext) : undefined,
			};
		},
		async postToolUse(result: ChildHookResult) {
			const ctx = lastCtx && childDispatchCtx(lastCtx, result);
			if (!ctx) return {};
			const payload: HookStdinPayload = {
				...childPayload(result, "PostToolUse"),
				tool_response: { content: result.content, is_error: result.isError },
			};
			// The CHILD's cwd, not the parent's: a worktree-isolated subagent edits
			// its own copy, and resolving against ctx.cwd would snapshot the main
			// checkout — missing the hook's rewrite, or reporting an unrelated change.
			const target = result.isError ? undefined : fileToolTarget(result.toolName, result.input, result.cwd);
			let before: FileSnapshot | undefined;
			const outcome = await dispatch(ctx, "PostToolUse", { candidates: toolMatchCandidates(result.toolName) }, payload, () => {
				if (target) before = snapshotFile(target);
			});
			const changed = target && before && changedSince(target, before) ? target : undefined;
			return {
				objection: outcome.block && hooksText.postToolUseBlocked(outcome.block),
				updatedToolResult: outcome.updatedToolResult,
				additionalContext: postToolUseContext(outcome.additionalContext, changed),
			};
		},
	};

	pi.on("session_shutdown", (event, ctx) => {
		// Also cancels a queued SessionStart before its deferred dispatch touches a disposed context.
		sessionGen += 1;
		sessionAbort.abort();
		// A reload re-runs the extensions but keeps the conversation (pi's
		// AgentSession.reload): not a session end, Claude Code has no such event.
		if (event.reason === "reload") return;
		// Claude Code's SessionEnd carries `reason`: clear | logout | prompt_input_exit
		// | other. pi's `new` (/clear, /new) is a clear; a `quit` from the TUI is the
		// user leaving the prompt; a headless run's end, a resume and a fork are
		// `other` (LIFECYCLE-REVIEW-2026-09-06 M4).
		const reason = event.reason === "new" ? "clear" : event.reason === "quit" && ctx.hasUI ? "prompt_input_exit" : "other";
		const payload: HookStdinPayload = { ...basePayload(ctx, "SessionEnd"), reason };
		// Fire and forget: the process is on its way out; nothing to apply. The ctx
		// is frozen first: after this handler returns pi disposes the session and
		// every getter on the real ctx throws, so a dispatch that awaited (the
		// project-hooks consent read) would then fail inside its own try and the
		// hook silently would not run. Consent is never PROMPTED at shutdown: a
		// project config that was never approved is skipped, as in headless runs.
		void dispatch(shutdownCtx(ctx), "SessionEnd", { candidates: [reason] }, payload);
	});

	/** The subset of ctx `dispatch` reads, snapshotted so it survives the session's disposal. */
	const shutdownCtx = (ctx: ExtensionContext): HookDispatchCtx => {
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		const sessionDir = ctx.sessionManager.getSessionDir();
		return {
			sessionEnded: true,
			cwd: ctx.cwd,
			hasUI: false,
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile, getSessionDir: () => sessionDir },
			ui: { confirm: async () => false, notify: () => {} },
		};
	};

	// ---- Stop ---------------------------------------------------------------
	// agent_settled, not agent_end: CC fires Stop once, when the main agent has
	// finished responding, and a turn can hold several runs (`lib/notify/interrupt.ts`).
	// Dispatching per run would run the user's Stop hook several times per turn and
	// let a blocking hook inject its follow-up mid-retry.
	const stopOutcome = new RunOutcomeLatch();
	pi.on("agent_end", (event, ctx) => {
		stopOutcome.record(event.messages, ctx.signal?.aborted);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const gen = sessionGen;
		// A queued message pi never delivered as typed (expanded, or taken over by
		// an extension) keeps no context for a later, unrelated prompt; an idle
		// prompt that opened no run of its own (one handled after this extension)
		// keeps none either.
		promptContext.clear();
		// CC skips Stop when the turn ended on an API error (a blocking hook would
		// spiral: error → block → retry → error) or on a user interrupt (its query
		// loop returns on the abort signal before the stop-hook step). An empty latch
		// means no run ended in this turn, which is not a response to stop on either.
		if (stopOutcome.take() !== "ok") return;
		// Claude Code's two lists of what will wake the session later, filled by the
		// background extension (lib/notify/session-work.ts); empty arrays when none.
		const work = querySessionWork(pi.events);
		const payload: HookStdinPayload = {
			...basePayload(ctx, "Stop"),
			stop_hook_active: stopHookBlocks > 0,
			background_tasks: work.tasks,
			session_crons: work.crons,
		};
		const outcome = await dispatch(ctx, "Stop", { ignoreMatcher: true }, payload);
		if (gen !== sessionGen || outcome.preventContinuation || !outcome.block) return;
		// Claude Code limits repeated Stop blocks to eight continuations. A hook
		// that ignores stop_hook_active must not run up an unbounded model loop.
		if (stopHookBlocks >= MAX_STOP_CONTINUATIONS) {
			notify(ctx, `Stop hook continuation limit reached (${MAX_STOP_CONTINUATIONS}); ending the turn.`);
			return;
		}
		stopHookBlocks += 1;
		try {
			pi.sendMessage(
				{
					customType: STOP_CONTINUATION_TYPE,
					content: hooksText.stopBlocked(outcome.block),
					display: false,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			// Session is gone; nothing to continue.
		}
	});

	// ---- PreCompact / PostCompact ------------------------------------------
	// Claude Code's trigger is manual | auto; pi's threshold and overflow
	// reasons are both `auto`. Both payloads mirror CC's PreCompactHookInput /
	// PostCompactHookInput field for field.
	const compactTrigger = (event: { reason?: string }): "manual" | "auto" => (event.reason === "manual" ? "manual" : "auto");

	pi.on("session_before_compact", async (event, ctx) => {
		const trigger = compactTrigger(event);
		const payload: HookStdinPayload = {
			...basePayload(ctx, "PreCompact"),
			trigger,
			custom_instructions: event.customInstructions ?? "",
		};
		// Pi cancels compaction separately from the active agent turn.
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, event.signal]) : event.signal;
		const outcome = await dispatch({ ...ctx, signal }, "PreCompact", { candidates: [trigger] }, payload);
		if (outcome.block) {
			notify(ctx, `Compaction cancelled by PreCompact hook: ${outcome.block.reason}`);
			return { cancel: true };
		}
		// These instructions belong to the summarizer, not the next user turn.
		// The signal keeps them scoped to this attempt if compaction is cancelled.
		if (outcome.additionalContext) {
			pi.events.emit(PRECOMPACT_INSTRUCTIONS_CHANNEL, {
				signal: event.signal,
				instructions: outcome.additionalContext,
			} satisfies PreCompactInstructions);
		}
		return undefined;
	});

	pi.on("session_compact", async (event, ctx) => {
		const gen = sessionGen;
		const trigger = compactTrigger(event);
		const payload: HookStdinPayload = {
			...basePayload(ctx, "PostCompact"),
			trigger,
			compact_summary: event.compactionEntry.summary,
		};
		const outcome = await dispatch(ctx, "PostCompact", { candidates: [trigger] }, payload);
		if (gen !== sessionGen) return;
		if (outcome.additionalContext) deliverContext("PostCompact", outcome.additionalContext);
		// CC fires SessionStart(source: "compact") after compaction. Awaited inline
		// (not backgrounded), so the current generation is still in force.
		await dispatchSessionStart(ctx, "compact", sessionGen);
	});
}

export default feature("hooks", hooksExtension);
