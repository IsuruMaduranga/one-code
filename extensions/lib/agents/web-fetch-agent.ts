/**
 * The built-in `web-fetch` agent (no pi imports): where it is offered in place of a
 * direct web_fetch, and the channel the web-fetch tool asks it on.
 *
 * Claude Code gives the main session either WebFetch or the agent, never
 * both. One Code offers the agent where the session model delegates well (the
 * frontier and workhorse tiers): there the main session's web_fetch is
 * withdrawn and the agent reads pages for it. On cheap and tiny models, which
 * delegate poorly, the session keeps web_fetch and no agent is listed. The
 * agent also needs its feature on, a profile that words it, both the Agent
 * tool and web_fetch in the session, and no deny rule that refuses it (as
 * Claude Code does not offer its agent under one). A child session keeps its
 * own web_fetch; inside the agent's own session the tool is up front and
 * returns the page itself (tools/web-fetch/frame.ts).
 */

import { homedir } from "node:os";
import { brandedId } from "../profile/brand.mjs";
import { atLeastTier } from "../models/model-tier.ts";
import type { PromptTier } from "../models/prompt-tiers.ts";
import { decide, extractSubject, parseRules } from "../rules/matcher.ts";
import { loadPermissionSettings } from "../rules/settings.ts";

export const WEB_FETCH_AGENT = "web-fetch";

/** What decides whether the agent is offered. */
export interface WebFetchAgentFacts {
	/** The `web-fetch-agent` feature is on. */
	featureOn: boolean;
	/** The profile words the agent (`SubagentsText.webFetchAgent`). */
	defined: boolean;
	/** The session can have the Agent tool. */
	agentTool: boolean;
	/** The session can have web_fetch, the agent's one tool. */
	webFetchTool: boolean;
	/** A deny rule refuses every Agent call for this agent (`webFetchAgentDenied`). */
	denied: boolean;
	/** The session model's tier (lib/models/session-model-tier.ts). */
	tier: PromptTier;
}

/** Whether the main session gets the web-fetch agent in place of web_fetch. */
export function webFetchAgentOffered(facts: WebFetchAgentFacts): boolean {
	return facts.featureOn && facts.defined && facts.agentTool && facts.webFetchTool && !facts.denied && atLeastTier(facts.tier, "workhorse");
}

/**
 * Whether the user's deny rules for the folder `cwd` refuse every Agent call
 * for the web-fetch agent (`Agent`, `Agent(web-fetch)`): the gate's own
 * decision (lib/rules/matcher.ts decide) on the deny rules alone, since an ask
 * rule or the mode still lets the agent run. It reads the settings files, so
 * it is asked at a session start or a model switch, not per request. A
 * failure to read them counts as no deny.
 */
export function webFetchAgentDenied(cwd: string, home: string = homedir()): boolean {
	try {
		const deny = parseRules(loadPermissionSettings(cwd, home).deny);
		const subject = extractSubject("Agent", { subagent_type: WEB_FETCH_AGENT });
		const verdict = decide({ toolName: "Agent", subject, cwd, mode: "default", deny, ask: [], allow: [] });
		return verdict.decision === "deny" && verdict.cause === "rule";
	} catch {
		return false;
	}
}

/**
 * The web-fetch tool asks the subagents extension, which owns the agent
 * catalog, whether the agent is offered now: it emits `{}` and reads back
 * `offered`, left unset when no extension answers (the subagents feature is
 * off, or the session is a child).
 */
export const WEB_FETCH_AGENT_QUERY_CHANNEL = brandedId("web-fetch-agent-query");

export interface WebFetchAgentQuery {
	offered?: boolean;
}

/** Whether the web-fetch agent stands in for web_fetch in this session now; false when nothing answers. */
export function webFetchAgentInForce(events: { emit(channel: string, data: unknown): void }): boolean {
	const query: WebFetchAgentQuery = {};
	events.emit(WEB_FETCH_AGENT_QUERY_CHANNEL, query);
	return query.offered === true;
}
