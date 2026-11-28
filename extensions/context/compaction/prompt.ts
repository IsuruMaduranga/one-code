/**
 * Compaction's request limits and the reading of its answer (pure). The
 * profile words the request and the stored summary (text.ts).
 *
 * Claude Code runs the call on the *session's own model* with max_tokens
 * 128000 (findings §47), keeping the system prompt, tools, and message
 * prefix intact, so the provider prompt cache pays for most of the compaction
 * call. The extension does the same; the cap is lowered to the model's output
 * limit and to the room the context window leaves.
 */

import type { Usage } from "@earendil-works/pi-ai";

export const COMPACTION_MAX_TOKENS = 128_000;

/**
 * The <summary> block is the surviving context; <analysis> is scratch work.
 *
 * Tags are matched at line starts: prose *mentions* the tags — the first live
 * run's analysis said "wrapped in `<analysis>` and `<summary>` tags", the
 * loose regex anchored on that mention, and the stored summary began with the
 * tail of the analysis. Greedy to the last closing tag, so an embedded example
 * cannot truncate the real block. A response without a block is undefined:
 * stored whole, a small model's answer to the newest message replaced the
 * conversation it should have summarized, so the hook asks once more instead.
 */
export function extractSummary(text: string): string | undefined {
	const lineAnchored = text.match(/^[ \t]*<summary>[ \t]*\n([\s\S]*)\n[ \t]*<\/summary>[ \t]*$/m);
	if (lineAnchored) return lineAnchored[1].trim() || undefined;
	// Loose fallback, only after dropping analysis blocks so an inline mention
	// there cannot become the anchor again.
	const withoutAnalysis = text.replace(/<analysis>[\s\S]*?<\/analysis>/g, "");
	return withoutAnalysis.match(/<summary>([\s\S]*)<\/summary>/)?.[1].trim() || undefined;
}

/** The field-wise sum of two calls' usage: a retried compaction reports both. */
export function combinedUsage(first: Usage, second: Usage): Usage {
	return {
		...second,
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}
