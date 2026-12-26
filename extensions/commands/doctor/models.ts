/**
 * Which model each role runs on, and why (pure).
 *
 * The doctor does not re-decide anything: it calls the SAME resolvers the
 * session uses — `resolveSubagentModel` for delegated work, `classifierCandidates`
 * for auto mode's screener, `pickEconomicalContainedModel` for the web-fetch /
 * recap reader — and reports their answers next to their sources. The prompt
 * register comes from the session's frozen tier, or `resolveModelTier` in the
 * CLI. A user who asks "why did my subagent run on Haiku?" gets the resolver's
 * own notice, not a paraphrase.
 */

import { brand, envName } from "../../lib/profile/brand.mjs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { modeCycleKey } from "../../lib/ui/keys.ts";
import { featureEnabled, toolLive } from "../../lib/profile/profile.ts";
import { loadAutoModeConfig } from "../../lib/rules/auto-mode-config.ts";
import { type ClassifierFallback, classifierCandidates, describeCandidate, type ClassifierNotice, isSilentFallback } from "../../lib/models/classifier-model.ts";
import { chosenModelWarnings, type ChosenModelWarning } from "../../lib/models/model-choice-warnings.ts";
import { loadCatalogSources, readCatalogRefreshEnabled } from "../../lib/models/model-catalog-data.ts";
import { autoSelectSkipReason, catalogModelFor } from "../../lib/models/model-catalog.ts";
import { DAY_MS, modelsContainedToSession, modelSpec, pricedInput, supportsImageInput } from "../../lib/models/model-policy.ts";
import { newerModelSuggestion, type NewerModelSuggestion } from "../../lib/models/newer-model.ts";
import { productSettingsPath, readSuggestNewerModels, SETTINGS_DISPLAY } from "../../lib/profile/product-settings.ts";
import { productStateDir } from "../../lib/profile/paths.ts";
import {
	classifyModelTier,
	intrinsicTier,
	pickEconomicalContainedModel,
	type PromptTier,
	resolveModelTier,
	servedCatalogIds,
	tierOverride,
	searchToolsEnabled,
} from "../../lib/models/model-tier.ts";
import { applicableSubagentDefault, loadSubagentDefault, SUBAGENT_MODEL_KNOB, type SubagentDefault } from "../../lib/models/subagent-default.ts";
import { knobLimit } from "../../lib/profile/knobs.ts";
import { resolveSubagentModel, type SubagentModelResolution } from "../../lib/models/subagent-model.ts";
import { servedHostLabel } from "../../lib/request/openrouter-host.ts";
import { contextLabel, type Finding, priceLabel, type ReportLine, type ReportSection, type SessionView } from "./report.ts";

export interface ModelFacts {
	session?: Model<Api>;
	sessionTier?: PromptTier;
	newerModel?: NewerModelSuggestion;
	/** The register the system prompt is built in — the tier, or a *_PROMPT_TIER override. */
	promptTier: PromptTier;
	promptTierForced: boolean;
	subagent: SubagentModelResolution;
	subagentConfigured?: SubagentDefault;
	/** The configured default exists but does not apply to this session (another tool's variable on a model its provider excludes). */
	subagentConfiguredInapplicable: boolean;
	/** What the configured subagent default costs (newer model, far weaker than the session), when it is in effect. */
	subagentWarnings: ChosenModelWarning[];
	/**
	 * `configured`: the user's `autoMode.classifierModel`, as written. `fallback`: why the
	 * session model screens itself; a silent one has no notice, so this report is where it shows.
	 */
	classifier: { model?: Model<Api>; description?: string; notices: ClassifierNotice[]; fallback?: ClassifierFallback; configured?: string };
	reader?: { model: Model<Api>; via: "tier" | "session" };
	/** The session model's own tier and the rule that decided it (`classifyModelTier`, no *_PROMPT_TIER). */
	tierReason?: string;
	/** Whether the public model catalogs know the session model, and why automatic picks skip it, if they do. */
	inCatalog: boolean;
	skipReason?: string;
	/** The model catalogs in use (lib/models/model-catalog-data.ts). */
	catalog: { fetchedAt: string; refreshed: boolean; refreshEnabled: boolean };
}

const TIER_LABEL: Record<PromptTier, string> = {
	frontier: "frontier tier — terse prompt",
	workhorse: "workhorse tier — full prompt",
	cheap: "cheap tier — full prompt, Haiku register",
	tiny: "tiny tier — full prompt plus weak-model scaffolding",
};

/** The tier's label; the search tools are named only for a session that has them. */
export function tierLabel(tier: PromptTier, live: (tool: string) => boolean = toolLive): string {
	return searchToolsEnabled(tier, live) ? `${TIER_LABEL[tier]} and grep/find/ls` : TIER_LABEL[tier];
}

export function collectModelFacts(available: Model<Api>[], session: SessionView, home: string, env: NodeJS.ProcessEnv): ModelFacts {
	const sessionModel = session.model;
	const configuredAll = loadSubagentDefault(home, env);
	const configured = applicableSubagentDefault(configuredAll, sessionModel);
	// The live resolver's image gate (agents/subagents/agent-tool.ts), so the preview names what a spawn gets.
	const subagent = resolveSubagentModel({ configuredDefault: configured, sessionModel, available, requireImageInput: supportsImageInput(sessionModel) });
	const suggestNewer = readSuggestNewerModels(home, env);
	const autoConfig = loadAutoModeConfig(home);
	const chain = classifierCandidates({
		available,
		sessionModel,
		configured: autoConfig.classifierModel,
		configuredSetForContainment: autoConfig.classifierModelSetFor,
		suggestNewer,
	});
	const first = chain.candidates[0];
	const reader = pickEconomicalContainedModel(available, sessionModel);
	const sources = loadCatalogSources(productStateDir(env, home));
	const entry = sessionModel ? catalogModelFor(sessionModel) : undefined;
	return {
		catalog: {
			fetchedAt: sources.modelsDev.fetchedAt,
			refreshed: sources.refreshed === true,
			refreshEnabled: readCatalogRefreshEnabled(productSettingsPath(home, env), env),
		},
		tierReason: sessionModel ? classifyModelTier(sessionModel, {}, "capability").reason : undefined,
		inCatalog: entry !== undefined,
		skipReason: entry && sessionModel ? autoSelectSkipReason(entry, servedCatalogIds(modelsContainedToSession(available, sessionModel))) : undefined,
		newerModel: suggestNewer ? newerModelSuggestion(available, sessionModel) : undefined,
		session: sessionModel,
		sessionTier: sessionModel ? intrinsicTier(sessionModel) : undefined,
		promptTier: session.promptTier ?? resolveModelTier(sessionModel, env),
		promptTierForced: tierOverride(env) !== undefined,
		subagent,
		subagentConfigured: configuredAll,
		subagentConfiguredInapplicable: configuredAll !== undefined && configured === undefined,
		subagentWarnings:
			subagent.source === "default" && subagent.model
				? chosenModelWarnings({ available, sessionModel, chosen: subagent.model, role: "subagent", suggestNewer })
				: [],
		classifier: {
			model: first?.model,
			description: first ? describeCandidate(first) : undefined,
			notices: chain.notices,
			...(chain.fallback ? { fallback: chain.fallback } : {}),
			configured: autoConfig.classifierModel,
		},
		reader,
	};
}

const SUBAGENT_SOURCE: Record<SubagentModelResolution["source"], string> = {
	call: "named per call",
	agent: "from the agent file",
	default: "the configured default",
	automatic: "automatic: cheapest model on this provider in the main model's tier or above, cheaper than it",
	session: "the main model — nothing cheaper on this provider in its tier or above",
};

export function modelsSection(facts: ModelFacts, session: SessionView, findings: Finding[]): ReportSection {
	const lines: ReportLine[] = [];
	const { session: main } = facts;

	if (!main) {
		lines.push({
			text: "Main: none — no model is available, so a session cannot start work yet",
			level: "error",
		});
		return { title: "Models", lines };
	}

	const sourceNote =
		session.modelSource === "session"
			? "this session"
			: session.modelSource === "default-setting"
				? "saved default; the next start uses it"
				: session.modelSource === "first-available"
					? `${session.unusableDefault ? `the saved default ${session.unusableDefault} has no credentials` : "no saved default"} — pi picks the first available model at startup`
					: "";
	const details = [priceLabel(main), contextLabel(main.contextWindow), sourceNote].filter(Boolean).join(" · ");
	lines.push({ text: `Main: ${modelSpec(main)} — ${details}`, level: "ok" });
	if (facts.newerModel) {
		findings.push({ level: "warn", text: facts.newerModel.text, fix: facts.newerModel.fix });
	}
	lines.push({
		text: `Prompt register: ${tierLabel(facts.promptTier)}${facts.promptTierForced ? ` (forced by ${envName("PROMPT_TIER")})` : ""}`,
		indent: 1,
		level: "dim",
	});
	if (facts.sessionTier && facts.tierReason) {
		lines.push({ text: `Tier: ${facts.sessionTier} — ${facts.tierReason}`, indent: 1, level: "dim" });
	}
	if (facts.skipReason) lines.push({ text: `Automatic picks skip this model: ${facts.skipReason}`, indent: 1, level: "dim" });
	if (!facts.inCatalog && facts.tierReason !== "modelTiers setting" && facts.sessionTier !== "frontier") {
		findings.push({
			level: "warn",
			text: `${modelSpec(main)} is not in the public model catalogs (models.dev, OpenRouter), so its tier is a guess (${facts.sessionTier}) and automatic picks never choose it.`,
			fix: `Set its tier in ${SETTINGS_DISPLAY}: { "modelTiers": { "${modelSpec(main)}": "workhorse" } } (frontier, workhorse, cheap or tiny).`,
		});
	}
	if (session.thinkingLevel) lines.push({ text: `Effort: ${session.thinkingLevel} (/effort or shift+tab to change)`, indent: 1, level: "dim" });
	const served = session.openRouterHost;
	if (served) {
		const other = served.model !== modelSpec(main) ? ` on ${served.model}` : "";
		lines.push({ text: `OpenRouter host of the last reply${other}: ${servedHostLabel(served)}`, indent: 1, level: "dim" });
	}

	const sub = facts.subagent;
	if (sub.model) {
		lines.push({ text: `Subagents and workflow agents: ${modelSpec(sub.model)} — ${SUBAGENT_SOURCE[sub.source]}`, level: "ok" });
		if (facts.subagentConfigured) {
			const knob = facts.subagentConfigured.source === "subagentModel setting" ? `subagentModel in ${SETTINGS_DISPLAY}` : facts.subagentConfigured.envVar;
			lines.push({
				text: `Setting: "${facts.subagentConfigured.spec}" via ${knob}${facts.subagentConfiguredInapplicable ? ` — not applied: ${knob} is another tool's variable, ${knobLimit(SUBAGENT_MODEL_KNOB)}` : ""}`,
				indent: 1,
				level: facts.subagentConfiguredInapplicable ? "warn" : "dim",
			});
			// A warning line is a finding too, so the summary never says "No issues found" beside it.
			if (facts.subagentConfiguredInapplicable) {
				findings.push({
					level: "warn",
					text: `${knob} sets "${facts.subagentConfigured.spec}" for subagents, but it is ${knobLimit(SUBAGENT_MODEL_KNOB)}, so it is not used here.`,
					fix: `Choose the subagent model with /subagent (it writes subagentModel in ${SETTINGS_DISPLAY}), or unset the variable.`,
				});
			}
		}
		for (const notice of sub.notices) {
			lines.push({ text: notice, indent: 1, level: "warn" });
			findings.push({ level: "warn", text: `Subagent model: ${notice}`, fix: "Re-set the default with /subagent on this session, or /subagent clear." });
		}
		for (const warning of facts.subagentWarnings) {
			lines.push({ text: warning.text, indent: 1, level: "warn" });
			findings.push({ level: "warn", text: warning.text, fix: warning.fix });
		}
	} else {
		lines.push({ text: "Subagents: no model resolves", level: "error" });
	}

	const classifier = facts.classifier;
	if (classifier.model) {
		const live = session.permission?.classifier;
		const pinned = session.permission?.pinned && live ? ` — screening this session on ${live}` : "";
		lines.push({ text: `Auto-mode classifier: ${classifier.description ?? modelSpec(classifier.model)}${pinned}`, level: "ok" });
		if (classifier.configured) {
			lines.push({ text: `Setting: "${classifier.configured}" via autoMode.classifierModel in ${SETTINGS_DISPLAY} (/auto-mode model clear returns to automatic)`, indent: 1, level: "dim" });
		}
		lines.push({
			text: `Classifier policy: for the models ${brand.name}'s pairing table names, the table's pick on this provider (or this session's model), unless it costs more than this session's model or its window is smaller; otherwise the cheapest model on this provider in this session's tier or above, strictly cheaper than it, with a context window at least as large, not an experimental build and not a moving -latest alias, else this session's model; /auto-mode model chooses one by hand.`,
			indent: 1,
			level: "dim",
		});
	} else {
		lines.push({ text: "Auto-mode classifier: none — auto mode stays out of the mode cycle until a model is available", level: "warn" });
		findings.push({
			level: "warn",
			text: "No auto-mode classifier model resolves, so auto mode stays out of the mode cycle.",
			fix: "Choose one with /auto-mode model, or connect a provider with /login.",
		});
	}
	// The report is what the user asked for, so it names a silent fallback that no notice announced.
	if (isSilentFallback(classifier.fallback)) lines.push({ text: classifier.fallback!.text, indent: 1, level: "dim" });
	for (const notice of classifier.notices) {
		lines.push({ text: notice.text, indent: 1, level: notice.level === "warning" ? "warn" : "dim" });
		if (notice.level === "warning") {
			findings.push({
				level: "warn",
				text: `Classifier: ${notice.text}`,
				fix: classifier.configured
					? "Change it with /auto-mode model, or /auto-mode model clear for the automatic choice."
					: "Check provider authentication and model availability, or choose one with /auto-mode model.",
			});
		}
	}

	if (facts.reader) {
		lines.push({
			text: `Web-fetch and recap reader: ${modelSpec(facts.reader.model)} — ${facts.reader.via === "tier" ? "the cheapest cheap-tier model on this provider that costs no more than the main model (a workhorse or frontier one when there is none)" : "the main model"}`,
			level: "dim",
		});
	}

	// The catalogs every tier below frontier comes from, and how fresh they are.
	const cat = facts.catalog;
	const ageDays = Math.floor((Date.now() - Date.parse(cat.fetchedAt)) / DAY_MS);
	const age = ageDays <= 0 ? "today" : ageDays === 1 ? "1 day ago" : `${ageDays} days ago`;
	lines.push({
		text: `Model catalogs: models.dev, OpenRouter and Hugging Face, fetched ${age} (${cat.refreshed ? `refreshed by ${brand.name}` : "bundled with this release"})${cat.refreshEnabled ? "; refreshed daily from interactive sessions" : "; daily refresh off (refreshModelCatalog: false, or PI_OFFLINE)"}`,
		level: "dim",
	});
	if (session.permission) {
		const mode = session.permission.mode;
		const from = session.permission.source ? ` (${session.permission.source})` : "";
		lines.push({ text: `Permission mode: ${mode}${from} — ${modeCycleKey()} cycles, /permissions lists the rules`, level: "dim" });
	}

	if (facts.sessionTier === "tiny") {
		findings.push({
			level: "warn",
			text: `${modelSpec(main)} is classed as a tiny-tier model (a small model); automatic alternatives exclude tiny models, but the session model remains the classifier fallback.`,
			fix: `For coding work pick a cheap- or workhorse-tier model with /model${featureEnabled("doctor") ? "; see /doctor presets" : ""}.`,
		});
	}
	if (pricedInput(main) === undefined) {
		lines.push({
			text: "This model carries no price in the catalog, so automatic cost-based choices (cheaper subagents, a cheaper classifier) fall back to the main model.",
			indent: 1,
			level: "dim",
		});
	}
	return { title: "Models", lines };
}
