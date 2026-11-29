/**
 * The three capability blocks the subagent extension owns on message 1: the
 * model menu, the agent catalog and the tiny tier's delegation steer. They
 * are live state that an epoch renders; inside an epoch a change rides the
 * request's tail. Also the automatic default model, cached for the session,
 * and the status the banner shows.
 */

import { toolLive } from "../../lib/profile/profile.ts";
import os from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentSourcesStamp } from "../../lib/agents/agent-catalog.ts";
import { modelSpec, supportsImageInput } from "../../lib/models/model-policy.ts";
import { configuredSubagentDefault, type SubagentDefault } from "../../lib/models/subagent-default.ts";
import {
	resolveSubagentModel,
	type SubagentModelResolution,
	SUBAGENT_STATUS_CHANNEL,
	userNotices,
	refusedModelNote,
	subagentModelsReminder,
	subagentStatusModel,
} from "../../lib/models/subagent-model.ts";
import { chosenModelWarnings } from "../../lib/models/model-choice-warnings.ts";
import { readSuggestNewerModels } from "../../lib/profile/product-settings.ts";
import type { sessionModelTier } from "../../lib/models/session-model-tier.ts";
import { CONTEXT_ORDER, REMINDER_CHANNEL, RENDER_CHANNEL, type RenderRequest, toldBlockFact, untoldBlockFact } from "../../lib/request/reminders.ts";
import type { SubagentsText } from "./text.ts";
import { liveUiCtx } from "../../lib/ui/tui-render.ts";
import { SUBAGENT_DEFAULT_CHANGED_CHANNEL } from "../../lib/rules/settings-channels.ts";
import { subagentResultText } from "../../lib/agents/subagent-text.ts";
import type { SharedFlags, SubagentHost } from "./run-shapes.ts";
import type { createAgentCatalog } from "./catalog.ts";

/** The three capability blocks subagents owns on message 1. */
type SubagentBlockKey = "subagent-models" | "subagent-agents" | "subagent-delegation";
const BLOCK_ORDER: Record<SubagentBlockKey, number> = {
	"subagent-models": CONTEXT_ORDER.subagentModels,
	"subagent-agents": CONTEXT_ORDER.agents,
	"subagent-delegation": CONTEXT_ORDER.delegation,
};

export function createCapabilityBlocks(
	deps: {
		pi: ExtensionAPI;
		shared: Readonly<SharedFlags>;
		words: SubagentsText;
		requestTier: ReturnType<typeof sessionModelTier>;
		unusableModels: ReadonlySet<string>;
		/** Whether the catalog lists the web-fetch agent now (it follows the model's tier). */
		webFetchOffered: () => boolean;
	} & Pick<SubagentHost, "usableModels"> &
		Pick<ReturnType<typeof createAgentCatalog>, "agentSources" | "describeAgents">,
) {
	const { pi, shared, words, requestTier, usableModels, unusableModels, agentSources, describeAgents, webFetchOffered } = deps;
	/** Notices about model fallbacks/crossings, shown once per distinct message. */
	const noticedModels = new Set<string>();
	const notifyModelOnce = (ctx: ExtensionContext, message: string) => {
		if (noticedModels.has(message)) return;
		noticedModels.add(message);
		ctx.ui.notify(message, "warning");
	};

	/**
	 * Session-scoped cache of the AUTOMATIC subagent default (no per-call or agent
	 * override), so the O(catalog) ranking is not rebuilt on every turn (the
	 * every-turn reminder/banner) or every no-override spawn. Keyed on the session
	 * model plus the configured default; catalog churn is deliberately ignored,
	 * matching the classifier's pin — the session commits to one default worker,
	 * and /model or /subagent both change the signature and recompute. A per-call
	 * `model` or an agent's frontmatter model still resolves fresh (they vary).
	 */
	let autoDefaultCache: { signature: string; resolution: SubagentModelResolution } | undefined;
	const resolveAutoDefault = (
		sessionModel: Model<Api> | undefined,
		available: Model<Api>[],
		configured: SubagentDefault | undefined,
	): SubagentModelResolution => {
		const session = sessionModel ? modelSpec(sessionModel) : "(none)";
		const signature = `${session}|${configured?.spec ?? ""}|${configured?.source === "subagentModel setting" ? (configured.setForContainment ?? "") : ""}|${configured?.source ?? ""}|${unusableModels.size}`;
		if (autoDefaultCache?.signature === signature) return autoDefaultCache.resolution;
		// The image-modality gate keys off the session model, which is part of the
		// cache signature above, so the cached resolution stays correct per session.
		const resolution = resolveSubagentModel({
			configuredDefault: configured,
			sessionModel,
			available,
			requireImageInput: supportsImageInput(sessionModel),
		});
		autoDefaultCache = { signature, resolution };
		return resolution;
	};

	// The three blocks are live state: what an epoch's message 1 says. Inside an
	// epoch message 1 is the record (extensions/request/ledger), so a refused model, a
	// /model or a /subagent change rides the request's tail, decided at render
	// time from the text the epoch last told, never a rewrite of the menu that
	// would re-cache the conversation and drop its earlier thinking (findings §46).
	/** The words each block is withdrawn with on the tail. */
	const WITHDRAWN = { "subagent-models": "modelsWithdrawn", "subagent-agents": "catalogWithdrawn", "subagent-delegation": "delegationWithdrawn" } as const satisfies Record<SubagentBlockKey, keyof SubagentsText>;
	/** The live text of each block; null when the block is absent. */
	const liveBlocks: Record<SubagentBlockKey, string | null> = { "subagent-models": null, "subagent-agents": null, "subagent-delegation": null };
	/** A model the account refused since the menu was last told: its narrow correction stands in for the whole menu. */
	let refusal: { refused: string[]; replacement: Model<Api> | undefined } | undefined;
	const publishBlock = (key: SubagentBlockKey, text: string | null) => {
		liveBlocks[key] = text;
		if (text === null) pi.events.emit(REMINDER_CHANNEL, { key, remove: true });
		else pi.events.emit(REMINDER_CHANNEL, { text, key, placement: "first-prepend", order: BLOCK_ORDER[key], facts: [toldBlockFact(key, text)] });
	};
	pi.events.on(RENDER_CHANNEL, (data) => {
		const request = data as RenderRequest;
		if (request.epoch) {
			refusal = undefined;
			return;
		}
		for (const key of Object.keys(liveBlocks) as SubagentBlockKey[]) {
			const text = liveBlocks[key];
			const fact = untoldBlockFact(request, key, text);
			if (!fact) continue;
			const facts = [fact];
			if (text === null) request.blocks.push({ text: words[WITHDRAWN[key]], facts });
			else if (key === "subagent-models" && refusal) request.blocks.push({ text: refusal.refused.map((model) => refusedModelNote(model, refusal?.replacement)).join("\n"), facts });
			else request.blocks.push({ text, facts });
		}
		refusal = undefined;
	});

	/**
	 * The every-turn menu reminder and the banner's subagent-default status.
	 * `refused` names a model the account just refused: inside an epoch that
	 * change rides a narrow correction instead of the whole menu.
	 */
	const modelMenu = (ctx: ExtensionContext, sessionModel = ctx.model) => {
		const available = usableModels(ctx);
		const configured = configuredSubagentDefault(sessionModel);
		const resolution = resolveAutoDefault(sessionModel, available, configured);
		const text = subagentModelsReminder({
			available, sessionModel, defaultModel: resolution.model, defaultSource: resolution.source, configured,
			requireImageInput: supportsImageInput(sessionModel),
		});
		return { available, configured, resolution, text };
	};
	const emitModelStatus = (ctx: ExtensionContext, sessionModel = ctx.model, refused?: string) => {
		const { available, configured, resolution, text } = modelMenu(ctx, sessionModel);
		for (const notice of userNotices(resolution)) notifyModelOnce(ctx, notice);
		// The user's own subagentModel setting is honoured, so say what it costs:
		// a newer model in its line, or a model far weaker than the session's.
		if (resolution.source === "default" && resolution.model) {
			for (const warning of chosenModelWarnings({ available, sessionModel, chosen: resolution.model, role: "subagent", suggestNewer: readSuggestNewerModels(os.homedir()) })) {
				notifyModelOnce(ctx, `${warning.text} ${warning.fix}`);
			}
		}
		// Every refusal since the menu was last told, each named, with the default as it is now.
		if (refused !== undefined) refusal = { refused: [...(refusal?.refused ?? []).filter((model) => model !== refused), refused], replacement: resolution.model };
		else if (refusal) refusal = { ...refusal, replacement: resolution.model };
		// The menu serves the Agent tool's and workflow agents' `model` field.
		publishBlock("subagent-models", toolLive("Agent") || toolLive("workflow") ? text : null);
		pi.events.emit(SUBAGENT_STATUS_CHANNEL, subagentStatusModel(configured, resolution));
	};

	/** The last catalog text and the stamp of the agent files it was built from. */
	let catalogMemo: { stamp: string; text: string } | undefined;
	/**
	 * The agent catalog as an every-turn reminder, as Claude Code does ("Available
	 * agent types are listed in <system-reminder> messages") — without it the
	 * model has to guess names or make a discovery call first. Rebuilt only when
	 * the agent files changed or the web-fetch agent came or went with the
	 * model's tier: every run start asks, and stating the files is
	 * cheaper than reading and parsing each one. The sources are resolved once
	 * per check (the plugin discovery behind them is a process-wide memo), and a
	 * rebuild reads the same ones the stamp stated.
	 */
	const agentCatalog = (ctx: ExtensionContext) => {
		const sources = agentSources(ctx.cwd);
		const stamp = `${ctx.cwd}\n${webFetchOffered()}\n${agentSourcesStamp(sources.fileSources)}`;
		if (catalogMemo?.stamp !== stamp) {
			catalogMemo = {
				stamp,
				text: subagentResultText().catalogBlock({ rows: describeAgents(ctx.cwd, sources) }),
			};
		}
		return catalogMemo.text;
	};
	// The blocks follow the tools the session can have (`toolLive`), the answer
	// every text naming a tool takes: registered, not active, so deferral or a
	// tier's withdrawal never flips a block, and pi's `--tools`/`--exclude-tools`
	// take a tool and its blocks out together (lib/profile/pi-tool-flags.ts). A
	// session resumed under other flags announces the change on the tail.
	const emitAgentCatalog = (ctx: ExtensionContext) => publishBlock("subagent-agents", toolLive("Agent") ? agentCatalog(ctx) : null);

	const emitDelegationSteer = () => publishBlock("subagent-delegation", requestTier() === "tiny" && toolLive("Agent") ? words.delegationSteer : null);
	// Another extension wrote `subagentModel` on disk (`/doctor preset`): drop the
	// cached automatic default and republish the reminder + banner status, the
	// same refresh `/subagent` itself performs after its own write.
	pi.events.on(SUBAGENT_DEFAULT_CHANGED_CHANNEL, () => {
		autoDefaultCache = undefined;
		const live = liveUiCtx(shared.lastCtx);
		if (live) emitModelStatus(live);
	});

	return { noticedModels, notifyModelOnce, resolveAutoDefault, emitModelStatus, emitAgentCatalog, emitDelegationSteer };
}
