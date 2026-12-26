/**
 * The system prompt for a turn that never passed `before_agent_start`.
 *
 * pi applies a `before_agent_start` prompt to the run that `prompt()` starts,
 * and drops it when that run settles. A turn an extension opens from idle
 * (`sendMessage(…, {triggerTurn: true})`: a cron or `/loop` tick, a background
 * shell, agent or monitor completion) skips that hook, so pi builds its
 * default prompt for it, the model loses One Code's instructions, and the
 * first such turn rewrites the prompt cache (findings §27; upstream ask #17).
 * The `context_with_system` handler rebuilds our prompt for every request from
 * the options the last `before_agent_start` saw, and installs it the way pi's
 * forced-prompt projection does. In a `prompt()` run that projection runs
 * afterwards and installs the same text. Pure: no pi imports.
 */

/** The option fields the prompt builder reads, as pi's `BuildSystemPromptOptions` carries them. */
export interface PromptToolOptions {
	selectedTools?: string[];
}

/**
 * The options to rebuild from: the last `before_agent_start` options with the
 * live tool set. An unchanged set keeps its old order, so the rebuilt prompt
 * is byte-identical to the one the cache holds; a changed one (plan mode, a
 * tool loaded while idle) is listed as pi now holds it.
 */
export function optionsForIdleTurn<T extends PromptToolOptions>(last: T, activeTools: string[]): T {
	const previous = last.selectedTools ?? [];
	const live = new Set(activeTools);
	const unchanged = previous.length === live.size && previous.every((name) => live.has(name));
	return unchanged ? last : { ...last, selectedTools: activeTools };
}

/** A transcript entry as far as the system head is concerned. */
export interface TranscriptEntry {
	role: string;
	timestamp?: number;
}

/** pi's replayed system message (`getCurrentSystemMessage`): its tools and timestamp carry over. */
export interface CurrentSystemMessage {
	toolsAdded?: unknown[];
	timestamp?: number;
}

/**
 * `messages` with every system message collapsed into one head holding
 * `prompt` and the current tools, as pi's `_installAgentForcedPromptProjection`
 * builds it, so a turn opened from idle sends the same request shape as a
 * typed one.
 */
export function withSystemHead<M extends TranscriptEntry>(
	messages: M[],
	prompt: string,
	current: CurrentSystemMessage | undefined,
	now: number = Date.now(),
): M[] {
	const head = {
		role: "system",
		content: prompt,
		...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
		timestamp: current?.timestamp ?? now,
	} as unknown as M;
	return [head, ...messages.filter((message) => message.role !== "system")];
}

/**
 * `messages` without pi's `model` section. Since pi 1.9.1 a prompt pi builds
 * itself names the request's model in a `model` section, and a model switch
 * appends a system message that patches it. A named agent's own prompt and a
 * `--system-prompt` launch's reach the model through pi's builder, so the
 * request drops the section and keeps the prompt those sessions always sent.
 * The session file keeps pi's messages. A message left with nothing else is
 * dropped; the same array comes back when no message carries the section.
 */
export function withoutModelSection<M extends TranscriptEntry>(messages: M[]): M[] {
	let changed = false;
	const kept: M[] = [];
	for (const message of messages) {
		const { sections, ...rest } = message as M & { sections?: Record<string, string | null> };
		if (message.role !== "system" || !sections || !("model" in sections)) {
			kept.push(message);
			continue;
		}
		changed = true;
		const { model: _model, ...others } = sections;
		const system = rest as { content?: string | unknown[]; toolsAdded?: unknown[]; toolsRemoved?: unknown[] };
		const bare = Object.keys(others).length === 0;
		if (bare && !system.content?.length && !system.toolsAdded?.length && !system.toolsRemoved?.length) continue;
		kept.push((bare ? rest : { ...rest, sections: others }) as unknown as M);
	}
	return changed ? kept : messages;
}

/** A `context_with_system` result that drops the `model` section, or undefined when no message carries one. */
export function modelSectionStripped<M extends TranscriptEntry>(messages: M[]): { messages: M[] } | undefined {
	const kept = withoutModelSection(messages);
	return kept === messages ? undefined : { messages: kept };
}
