/**
 * One Code's words for the web-fetch agent: the prompt of the call that
 * summarizes the rest of a long page (profile/text/web-fetch/index.ts),
 * compatible with Claude Code's word for word.
 */
import { describe, expect, it } from "vitest";
import { requireText } from "../../extensions/lib/profile/profile.ts";

const overflow = requireText("webFetch").overflow;
const RULES = ` - Enforce a strict 125-character maximum for quotes from any source document. Open Source Software is ok as long as we respect the license.
 - Use quotation marks for exact language from articles; any language outside of the quotation should never be word-for-word the same.
 - You are not a lawyer and never comment on the legality of your own prompts and responses.
 - Never produce or reproduce exact song lyrics.`;

describe("the long-page summary's prompt", () => {
	it("puts the page between dashes, then the request, then the quoting rules", () => {
		expect(overflow.user({ page: "rest of the page", truncated: false, prompt: "Report what this page is in one sentence.", preapproved: false })).toBe(
			`\nWeb page content:\n---\nrest of the page\n---\n\nReport what this page is in one sentence.\n\nProvide a concise response based only on the content above. In your response:\n${RULES}\n`,
		);
	});

	it("notes a part cut to what the summary reads", () => {
		expect(overflow.user({ page: "head", truncated: true, prompt: "Q?", preapproved: false })).toContain("---\nhead\n\n[Content truncated due to length...]\n---\n\nQ?\n\n");
	});

	it("lets a preapproved documentation site be quoted freely", () => {
		expect(overflow.user({ page: "docs", truncated: false, prompt: "Q?", preapproved: true })).toBe(
			"\nWeb page content:\n---\ndocs\n---\n\nQ?\n\nProvide a concise response based on the content above. Include relevant details, code examples, and documentation excerpts as needed.\n",
		);
	});

	it("asks for a summary when the call had no request", () => {
		expect(overflow.user({ page: "p", truncated: false, preapproved: true })).toContain("---\n\nSummarize this content.\n\n");
	});
});
