/**
 * One Code's words for the web-fetch agent: its listing row and prompt
 * (profile/agents/web-fetch.md) and the prompt of the call that
 * summarizes the rest of a long page (profile/text/web-fetch/index.ts), each
 * compatible with Claude Code's word for word, with One Code's tool names.
 */
import { describe, expect, it } from "vitest";
import { activeProfile, requireText } from "../../extensions/lib/profile/profile.ts";
import { webFetchAgentDefinition } from "../../extensions/agents/subagents/web-fetch-agent.ts";
import { withoutTools } from "../../extensions/lib/profile/live-tools.ts";
import { WEB_FETCH_FOLLOW_UP } from "../text/subagents/index.ts";

const agent = webFetchAgentDefinition(requireText("subagents"))!;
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

describe("the web-fetch agent's row", () => {
	it("loads the bundled reader with its model and tool restrictions", () => {
		expect(agent).toMatchObject({
			name: "web-fetch", source: "built-in", model: "haiku", tools: ["web_fetch"],
			excludeTools: ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"],
		});
	});

	it("is the agent's description with One Code's tool names", () => {
		expect(agent.description.startsWith("Use this to fetch and read web pages / URLs when you do not have a direct web_fetch tool of your own (if you do, just call it).")).toBe(true);
		expect(agent.description).toContain(" so the Agent tool's own advice on when to spawn does not apply.");
		expect(agent.description).toContain(" web_fetch saves such files only inside this session's `tool-results` directory,");
		expect(agent.description.endsWith("It WILL FAIL for authenticated or private URLs (Google Docs, Confluence, Jira, private GitHub repositories) — use `gh` or an authenticated MCP tool for those.")).toBe(true);
		expect(agent.description).not.toMatch(/WebFetch|Claude Code/);
	});

	it("drops the follow-up passage when pi's flags take SendMessage out", () => {
		const words = webFetchAgentDefinition(activeProfile().textFor(withoutTools(activeProfile().live, ["SendMessage"])).subagents!);
		expect(agent.description).toContain(WEB_FETCH_FOLLOW_UP);
		expect(words?.description).toBe(agent.description.replace(WEB_FETCH_FOLLOW_UP, ""));
		expect(words?.description).not.toContain("SendMessage");
	});
});

describe("the web-fetch agent's prompt", () => {
	it("introduces the agent as One Code's and names web_fetch", () => {
		expect(
			agent.systemPrompt.startsWith(
				"You are a web-reading specialist for One Code. The caller gives you one or more URLs and says what it needs from them. You fetch the pages with web_fetch, read them, and report back; the caller never sees the page content, only your report.\n\nHow to work:\n- web_fetch here returns the raw page as markdown inside <fetched-web-content> tags rather than a summary.",
			),
		).toBe(true);
		expect(agent.systemPrompt).not.toMatch(/WebFetch|Claude Code/);
	});

	it("ties the quoting rules to the frame's source note", () => {
		expect(agent.systemPrompt).toContain(
			`- The result for a fetched page opens with a "Fetched" line, above the tags. If that line says the page came from a non-preapproved source, these reporting rules apply to what you report from that page:\n${RULES}\n`,
		);
	});

	it("ends with the follow-up paragraph, leaving the generic subagent notes to the harness", () => {
		expect(
			agent.systemPrompt.endsWith(
				"\n\nExpect follow-up questions about pages you have already read. Answer them from the content already in your context; only re-fetch when asked to, when you need a page you have not read yet, or when the content may have changed.",
			),
		).toBe(true);
	});
});
