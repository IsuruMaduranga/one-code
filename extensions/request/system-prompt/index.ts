/**
 * system-prompt extension — replaces pi's default system prompt with the
 * adapted Claude Code prompt on every turn via before_agent_start, and on a
 * turn opened from idle (which skips that hook) via context_with_system
 * (idle-turn.ts).
 *
 * The environment facts are cached per cwd so the generated text is
 * byte-stable across turns and provider prompt caching stays effective.
 * Claude Code's `# Environment` block and model line are not in the prompt:
 * this extension queues them as the first two first-message context blocks,
 * which a model that takes a mid-conversation system message gets there
 * instead (system-reminder). The scratchpad path the block names embeds the
 * session id — derived at session_start, constant within the session.
 *
 * Both are live state with facts: the scratchpad the block names and whether
 * the run is one-shot. Inside an epoch message 1 is the record, so a /fork
 * (a new session id, so a new scratchpad) or a session continued in another
 * run mode is announced on the request's tail, live minus what the epoch
 * told (RENDER_CHANNEL), never by rewriting message 1.
 */

import { productBrand, userProfilesDir } from "../../lib/profile/brand.mjs";
import { tildify } from "../../lib/profile/paths.ts";
import { homedir } from "node:os";
import { feature } from "../../lib/profile/feature.ts";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { environmentBlock, modelLine } from "../../lib/context/environment-block.ts";
import { GIT_SNAPSHOT_OWNER_CHANNEL } from "../../lib/context/git-status.ts";
import { interactiveSessionNote, oneShotSessionNote, sessionOutlivesTurn } from "../../lib/notify/notifications.ts";
import { taskToolsEnabled } from "../../lib/models/model-tier.ts";
import { sessionModelTier } from "../../lib/models/session-model-tier.ts";
import { CONTEXT_ORDER, REMINDER_CHANNEL, RENDER_CHANNEL, type RenderRequest, STACK_QUERY_CHANNEL, type StackQuery, toldBlockFact } from "../../lib/request/reminders.ts";
import { privateSessionScratchpadDir } from "../../lib/core/scratchpad.ts";
import { collectEnvironment, type EnvironmentInfo } from "./environment.ts";
import { totalTokensBlock, turnTokenBudget } from "../../lib/context/budget.ts";
import { activeProfile, featureEnabled, toolLive } from "../../lib/profile/profile.ts";
import { sessionView } from "../../lib/agents/child-extensions.ts";
import { optionsForIdleTurn, withSystemHead, withoutModelSection } from "./idle-turn.ts";
import { buildClaudeCodeSystemPrompt } from "./template.ts";
import { SYSTEM_PROMPT_SECTION_CHANNEL, type SystemPromptSection, scratchpadMoved } from "./text.ts";
import { WORKSPACE_CHANNEL, type WorkspaceAnnouncement } from "../../lib/rules/workspace-channel.ts";
import { PROMPT_OPTIONS_CHANNEL, type PromptOptionsAnnouncement, SYSTEM_PROMPT_REQUEST_CHANNEL, type SystemPromptRequest } from "../../lib/ui/prompt-options.ts";

/** The told fact of the scratchpad the environment block names. */
const SCRATCHPAD_FACT = "environment:scratchpad";
/** The told mode of the one-shot run note. */
const ONE_SHOT_MODE = "one-shot";

/** The notice that this session's scratchpad is not the one message 1 names (a /fork is a new session). */
function scratchpadChangedNote(dir: string): string {
	return scratchpadMoved({ dir });
}

function systemPromptExtension(pi: ExtensionAPI) {
	// The launch's choice of profile is read from the command line before any
	// extension loads (lib/profile/brand.mjs); the flags are registered so pi
	// accepts them and lists them in --help.
	pi.registerFlag("profile", {
		description: `Run under a profile: ${(productBrand.profiles ?? []).length > 0 ? `one of the product's (${productBrand.profiles!.join(", ")}) or ` : ""}your own, a folder in ${tildify(userProfilesDir(), homedir())}`,
		type: "string",
	});
	// pi matches a flag's name by its exact spelling, so each id is registered as written and in lower case.
	for (const id of new Set((productBrand.profiles ?? []).flatMap((name) => [name, name.toLowerCase()]))) pi.registerFlag(id, { description: `Run under the ${id} profile (--profile ${id})`, type: "boolean" });
	const requestTier = sessionModelTier(pi);
	// The session's tools and features, fixed for the process: what announced sections render for.
	const view = sessionView(pi);
	let cachedEnv: EnvironmentInfo | undefined;
	let cachedKey = "";
	let scratchpad: string | undefined;
	// The workspace directories as the session started. The permissions
	// extension announces them from its own session_start, which runs before
	// this one (load order), so this handler does not reset them.
	let workspaceDirs: string[] = [];
	/** The options the last before_agent_start saw; a turn opened from idle rebuilds from them. */
	let lastOptions: BuildSystemPromptOptions | undefined;
	/** Whether this run is one-shot (`-p`, json): the turn_start that queued the blocks saw it. */
	let oneShotRun = false;
	// Sections other extensions add (a product's domain section), announced
	// while extensions load; a later announcement with the same id replaces
	// the earlier one in its place.
	const extraSections = new Map<string, SystemPromptSection>();
	pi.events.on(SYSTEM_PROMPT_SECTION_CHANNEL, (data) => {
		const section = data as SystemPromptSection | undefined;
		if (!section?.id || typeof section.render !== "function" || (section.place !== "lead" && section.place !== "tail")) return;
		extraSections.set(section.id, section);
	});
	pi.events.on(WORKSPACE_CHANNEL, (data) => {
		const dirs = (data as WorkspaceAnnouncement | undefined)?.dirs;
		workspaceDirs = Array.isArray(dirs) ? dirs.filter((dir): dir is string => typeof dir === "string") : [];
	});

	pi.on("session_start", (_event, ctx) => {
		// The environment block's scratchpad line promises a usable directory, so
		// the extension that makes the promise creates it. Failure (unwritable
		// /tmp) drops the line rather than promising a directory writes will error
		// on. On a shared /tmp it must also be private to this user
		// (lib/core/scratchpad.ts ensurePrivateScratchpad); otherwise the line is dropped.
		scratchpad = privateSessionScratchpadDir(ctx.cwd, ctx.sessionManager.getSessionId());
		// The main session's context block carries Claude Code's git snapshot (instructions).
		pi.events.emit(GIT_SNAPSHOT_OWNER_CHANNEL, {});

		// Another session's options (a named agent's customPrompt, its tool set)
		// must not shape this one's idle turns.
		lastOptions = undefined;
	});

	const environment = (cwd: string): EnvironmentInfo => {
		if (!cachedEnv || cachedKey !== cwd) {
			cachedEnv = collectEnvironment(cwd);
			cachedKey = cwd;
		}
		return cachedEnv;
	};
	/** The environment for `cwd` without filling the cache: /context asks before the first turn and must not change what it sends. */
	const peekEnvironment = (cwd: string): EnvironmentInfo => (cachedEnv && cachedKey === cwd ? cachedEnv : collectEnvironment(cwd));

	const buildPrompt = (options: BuildSystemPromptOptions, ctx: ExtensionContext, env: (cwd: string) => EnvironmentInfo = environment): string => {
		const tier = requestTier();
		// The same constant the context-budget extension puts on every user
		// message, and only while that extension runs.
		const totalTokensLine = featureEnabled("context-budget") ? totalTokensBlock(turnTokenBudget()) : null;
		// The user's own profile (lib/profile/user-profile.ts): its text after the prompt, or in its place.
		const user = activeProfile().user;
		const appended = [options.appendSystemPrompt, user?.appendSystemPrompt].filter(Boolean).join("\n\n");
		if (user?.systemPrompt !== undefined) return [user.systemPrompt, appended].filter(Boolean).join("\n\n");
		if (user?.appendSystemPrompt !== undefined) options = { ...options, appendSystemPrompt: appended };
		return buildClaudeCodeSystemPrompt(options, env(ctx.cwd), tier, totalTokensLine, taskToolsEnabled() && toolLive("task_create"), [...extraSections.values()], view);
	};

	// Claude Code's environment block and model line, the first two blocks of the
	// first-message context, on every turn (a named agent's own prompt gets
	// neither, as before). Re-queued per turn under
	// fixed keys, so the text changes only when the facts do: a model switch
	// changes the model line, and the new model reads its own cache anyway.
	const environmentText = (env: EnvironmentInfo) => environmentBlock({ ...env, scratchpadDir: scratchpad, workspaceDirs });
	pi.on("turn_start", (_event, ctx) => {
		// A first turn opened from idle has no options yet and still gets them, so
		// message 1 never gains them later.
		if (lastOptions?.customPrompt) return;
		const env = environment(ctx.cwd);
		pi.events.emit(REMINDER_CHANNEL, {
			text: environmentText(env),
			key: "environment",
			placement: "first-prepend",
			order: CONTEXT_ORDER.environment,
			facts: [toldBlockFact(SCRATCHPAD_FACT, scratchpad ?? "")],
		});
		oneShotRun = !sessionOutlivesTurn(ctx.mode);
		if (oneShotRun) {
			pi.events.emit(REMINDER_CHANNEL, {
				text: oneShotSessionNote(),
				key: "one-shot",
				placement: "first-prepend",
				order: CONTEXT_ORDER.oneShot,
				facts: [{ kind: "mode", key: ONE_SHOT_MODE, on: true }],
			});
		} else {
			pi.events.emit(REMINDER_CHANNEL, { key: "one-shot", remove: true });
		}
		if (ctx.model) {
			pi.events.emit(REMINDER_CHANNEL, {
				text: modelLine(ctx.model),
				key: "model-line",
				placement: "first-prepend",
				order: CONTEXT_ORDER.modelLine,
			});
		}
	});

	// /context before the first turn: the two blocks turn_start will queue, built without queueing them or caching the environment.
	pi.events.on(STACK_QUERY_CHANNEL, (data) => {
		const query = data as StackQuery;
		const ctx = query.ctx as (ExtensionContext & { getSystemPromptOptions?: () => BuildSystemPromptOptions }) | undefined;
		if (!ctx || !query.stack || query.stack.some((entry) => entry.key === "environment")) return;
		// Before the first prompt no options are kept: a launch's custom prompt shows in pi's base options (a command's ctx has them).
		const customPrompt = lastOptions ? lastOptions.customPrompt : ctx.getSystemPromptOptions?.().customPrompt;
		if (customPrompt) return;
		query.stack.push({ key: "environment", text: environmentText(peekEnvironment(ctx.cwd)), order: CONTEXT_ORDER.environment });
		if (ctx.model) query.stack.push({ key: "model-line", text: modelLine(ctx.model), order: CONTEXT_ORDER.modelLine });
	});

	// Inside an epoch, what changed since message 1 was rendered goes on the tail.
	pi.events.on(RENDER_CHANNEL, (data) => {
		const request = data as RenderRequest;
		if (request.epoch || lastOptions?.customPrompt) return;
		const told = request.toldBlocks.get(SCRATCHPAD_FACT);
		const live = toldBlockFact(SCRATCHPAD_FACT, scratchpad ?? "");
		if (told !== undefined && told !== live.hash && scratchpad) {
			request.blocks.push({ text: scratchpadChangedNote(scratchpad), facts: [live] });
		}
		if ((request.modes.get(ONE_SHOT_MODE) ?? false) !== oneShotRun) {
			request.blocks.push({ text: oneShotRun ? oneShotSessionNote() : interactiveSessionNote(), facts: [{ kind: "mode", key: ONE_SHOT_MODE, on: oneShotRun }] });
		}
	});

	// A copy: pi goes on mutating this object after the handlers return
	// (forceSystemPrompt, the live selectedTools).
	const copyOptions = (options: BuildSystemPromptOptions): BuildSystemPromptOptions => ({
		...options,
		selectedTools: options.selectedTools && [...options.selectedTools],
	});

	// A command that starts background work before any prompt announces pi's
	// options (lib/ui/prompt-options.ts), so the turn its completion opens is built
	// like a typed one. A typed prompt's own options always win.
	pi.events.on(PROMPT_OPTIONS_CHANNEL, (data) => {
		const options = (data as PromptOptionsAnnouncement | undefined)?.options;
		if (!lastOptions && options && typeof options === "object") lastOptions = copyOptions(options as BuildSystemPromptOptions);
	});

	pi.on("before_agent_start", (event, ctx) => {
		lastOptions = copyOptions(event.systemPromptOptions);
		// A named agent (or a `--system-prompt` launch) supplies its own prompt via
		// customPrompt. Return nothing so pi's own builder uses it verbatim, rather
		// than clobbering it with the tiered One Code prompt.
		if (event.systemPromptOptions.customPrompt) return;
		return { systemPrompt: buildPrompt(event.systemPromptOptions, ctx) };
	});

	// A turn opened from idle (a cron tick, a background completion) skips
	// before_agent_start and would run on pi's default prompt (idle-turn.ts).
	// In a prompt() run pi's forced-prompt projection runs after this and
	// installs the same text, so the head is rebuilt on every request.
	/** The prompt the session's next request carries; undefined when pi's own builder supplies it. */
	const nextRequestPrompt = (ctx: ExtensionContext): string | undefined =>
		!lastOptions || lastOptions.customPrompt ? undefined : buildPrompt(optionsForIdleTurn(lastOptions, pi.getActiveTools()), ctx);

	pi.on("context_with_system", (event, ctx) => {
		const prompt = nextRequestPrompt(ctx);
		if (prompt === undefined) {
			// pi's own builder supplies this prompt (a named agent's, a `--system-prompt`
			// launch's): it goes out as before pi 1.9.1 named the model in it.
			const messages = withoutModelSection(event.messages);
			return messages === event.messages ? undefined : { messages };
		}
		return { messages: withSystemHead(event.messages, prompt, getCurrentSystemMessage(event.messages)) };
	});

	// A fork inherits this prompt, not pi's (lib/ui/prompt-options.ts).
	// Before the first prompt, /context passes pi's base options: the prompt that
	// prompt will carry, built without keeping the options or caching the environment.
	pi.events.on(SYSTEM_PROMPT_REQUEST_CHANNEL, (data) => {
		const request = data as SystemPromptRequest;
		const ctx = request.ctx as ExtensionContext;
		const base = !lastOptions ? (request.options as BuildSystemPromptOptions | undefined) : undefined;
		let prompt: string | undefined;
		if (!base) prompt = nextRequestPrompt(ctx);
		else if (!base.customPrompt) prompt = buildPrompt(base, ctx, peekEnvironment);
		if (prompt !== undefined) request.prompt = prompt;
	});
}

export default feature("system-prompt", systemPromptExtension);
