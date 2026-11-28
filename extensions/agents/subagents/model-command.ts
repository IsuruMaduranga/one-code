/**
 * `/subagent`: show, set or clear the default model for subagent and workflow
 * runs. A typed choice is checked against the registry and its credentials
 * before it is saved; with no argument the TUI opens a picker.
 */

import { brand } from "../../lib/profile/brand.mjs";
import { knobLimit, knobNames } from "../../lib/profile/knobs.ts";
import os from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, supportsImageInput } from "../../lib/models/model-policy.ts";
import { applicableSubagentDefault, AUTO_SUBAGENT_MODEL, loadSubagentDefault, persistSubagentModel, SUBAGENT_MODEL_KNOB } from "../../lib/models/subagent-default.ts";
import { resolveSubagentModel, subagentModelsReminder } from "../../lib/models/subagent-model.ts";
import { configuredDefaultLine, knobsNotApplied } from "../../lib/models/subagent-model-text.ts";
import { modelPickerComponent, pickerSpec, toPickerEntries, type PickerEntry } from "../../lib/models/model-picker.ts";
import { chosenModelWarnings } from "../../lib/models/model-choice-warnings.ts";
import { readSuggestNewerModels, SETTINGS_DISPLAY } from "../../lib/profile/product-settings.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { extendingCompletions } from "../../lib/ui/argument-hints.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import type { createCapabilityBlocks } from "./capability-blocks.ts";

export function registerSubagentModelCommand(
	deps: {
		pi: ExtensionAPI;
		usableModels: (ctx: ExtensionContext) => Model<Api>[];
	} & Pick<ReturnType<typeof createCapabilityBlocks>, "emitModelStatus" | "noticedModels">,
): void {
	const { pi, usableModels, emitModelStatus, noticedModels } = deps;
	const subagentKnobs = () => ({ names: knobNames(SUBAGENT_MODEL_KNOB), limit: knobLimit(SUBAGENT_MODEL_KNOB) });

	const showSubagentModelStatus = (ctx: ExtensionContext) => {
		const configured = loadSubagentDefault(os.homedir());
		const applicable = applicableSubagentDefault(configured, ctx.model);
		const available = usableModels(ctx);
		const resolution = resolveSubagentModel({
			configuredDefault: applicable,
			sessionModel: ctx.model,
			available,
			requireImageInput: supportsImageInput(ctx.model),
		});
		ctx.ui.notify(
			[
				configuredDefaultLine(configured, applicable !== undefined, subagentKnobs()),
				`effective: ${resolution.model ? `${resolution.model.provider}/${resolution.model.id}` : "none"} (${resolution.source})`,
				...(resolution.notices.length ? [resolution.notices.join("\n")] : []),
				...(resolution.source === "default" && resolution.model
					? chosenModelWarnings({ available, sessionModel: ctx.model, chosen: resolution.model, role: "subagent", suggestNewer: readSuggestNewerModels(os.homedir()) }).map((warning) => `! ${warning.text} ${warning.fix}`)
					: []),
				"Set it with /subagent <provider/model-id|sonnet|opus|haiku|fable|inherit|auto>, or clear with /subagent clear.",
			].join("\n"),
			"info",
		);
	};

	/**
	 * Persist a chosen subagent default. `inherit` (session model) and `auto`
	 * (the automatic pick on every provider, hiding an inherited variable) are
	 * literal, no auth needed; any other spec is validated against the registry and its
	 * auth checked before saving — a default with no credentials would fail
	 * every subagent spawn. The value is saved as the literal spec, so an alias
	 * like `sonnet` keeps per-session alias semantics (see model-select.ts).
	 */
	const applySubagentModelChoice = async (spec: string, ctx: ExtensionContext): Promise<void> => {
		if (spec === "inherit") {
			try {
				persistSubagentModel("inherit", os.homedir());
			} catch (error) {
				ctx.ui.notify("Could not save subagent model: " + (error as Error).message, "error");
				return;
			}
			emitModelStatus(ctx);
			ctx.ui.notify(`Subagent default set to the session model ("inherit", saved to ${SETTINGS_DISPLAY}).`, "info");
			return;
		}
		if (spec === AUTO_SUBAGENT_MODEL) {
			try {
				persistSubagentModel(AUTO_SUBAGENT_MODEL, os.homedir());
			} catch (error) {
				ctx.ui.notify("Could not save subagent model: " + (error as Error).message, "error");
				return;
			}
			emitModelStatus(ctx);
			ctx.ui.notify(
				`Subagent default set to automatic selection on every provider ("auto", saved to ${SETTINGS_DISPLAY}); ${knobsNotApplied(subagentKnobs().names)}.`,
				"info",
			);
			return;
		}

		const available = usableModels(ctx);
		const resolution = resolveSubagentModel({
			requested: spec,
			sessionModel: ctx.model,
			available,
			requireImageInput: supportsImageInput(ctx.model),
		});
		if (resolution.unresolved) {
			const fallback = resolveSubagentModel({
				configuredDefault: applicableSubagentDefault(loadSubagentDefault(os.homedir()), ctx.model),
				sessionModel: ctx.model,
				available,
				requireImageInput: supportsImageInput(ctx.model),
			});
			ctx.ui.notify(
				`${resolution.unresolvedReason ?? `No available model matches "${spec}".`}\n\n` +
					subagentModelsReminder({
						available,
						sessionModel: ctx.model,
						defaultModel: fallback.model,
						defaultSource: fallback.source,
						requireImageInput: supportsImageInput(ctx.model),
					}),
				"error",
			);
			return;
		}
		const resolved = resolution.model;
		if (resolved) {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(resolved);
			if (!auth.ok) {
				ctx.ui.notify(`Cannot use ${resolved.provider}/${resolved.id}: ${auth.error}. Not saved.`, "error");
				return;
			}
		}
		try {
			// Stamp the session's containment identity (provider for direct vendors,
			// provider:route:vendor on gateways) so a later session on a different
			// provider/vendor can treat this cross-provider choice as stale (a
			// deliberate choice made here stays honored; see resolveSubagentModel).
			persistSubagentModel(spec, os.homedir(), ctx.model ? modelIdentity(ctx.model).containment : undefined);
		} catch (error) {
			ctx.ui.notify("Could not save subagent model: " + (error as Error).message, "error");
			return;
		}
		ctx.ui.notify(`Subagent default set to "${spec}" (saved to ${SETTINGS_DISPLAY}).`, "info");
		// What the choice costs, shown now even if an earlier choice already
		// raised the same line; marked noticed so the status refresh is quiet.
		if (resolved) {
			for (const warning of chosenModelWarnings({ available, sessionModel: ctx.model, chosen: resolved, role: "subagent", suggestNewer: readSuggestNewerModels(os.homedir()) })) {
				const message = `${warning.text} ${warning.fix}`;
				noticedModels.add(message);
				ctx.ui.notify(message, "warning");
			}
		}
		emitModelStatus(ctx);
	};

	registerLocalCommand(pi, "subagent", {
		description: "Set the default model for subagent/workflow runs: /subagent [provider/model-id|inherit|auto|status|clear]",
		argumentHint: "[provider/model-id|inherit|auto|status|clear]",
		getArgumentCompletions: (prefix) => extendingCompletions(prefix, ["inherit", AUTO_SUBAGENT_MODEL, "status", "clear"].map((value) => ({ value, label: value }))),
		handler: async (args, ctx) => {
			const typed = args.trim();
			if (typed === "clear") {
				try {
					persistSubagentModel(undefined, os.homedir());
				} catch (error) {
					ctx.ui.notify("Could not update settings: " + (error as Error).message, "error");
					return;
				}
				emitModelStatus(ctx);
				ctx.ui.notify(
					`subagentModel cleared — the default is ${knobNames(SUBAGENT_MODEL_KNOB).join(" or ")} or managed settings when applicable, else ${brand.name}'s automatic same-provider profile.`,
					"info",
				);
				return;
			}
			if (typed === "inherit" || typed === AUTO_SUBAGENT_MODEL) {
				await applySubagentModelChoice(typed, ctx);
				return;
			}
			if (typed === "status") {
				showSubagentModelStatus(ctx);
				return;
			}
			if (typed) {
				await applySubagentModelChoice(typed, ctx);
				return;
			}

			// The picker needs focus and a terminal; elsewhere show status.
			if (!ctx.hasUI || ctx.mode !== "tui") {
				showSubagentModelStatus(ctx);
				return;
			}
			const available = usableModels(ctx);
			if (available.length === 0) {
				ctx.ui.notify("No models are available — authenticate a provider first.", "warning");
				return;
			}
			const configured = loadSubagentDefault(os.homedir());
			const current = configured && configured.spec.includes("/") ? configured.spec : undefined;
			const entries = toPickerEntries(available);

			const chosen = await panelUi(pi.events, ctx.ui).custom<PickerEntry | null>((tui, theme, _keybindings, done) =>
				modelPickerComponent(
					{
						entries,
						current,
						title: "Select the default subagent model",
						subtitle: "Default for subagent/workflow runs unless overridden",
					},
					tui,
					theme,
					done,
				),
			);

			if (chosen) await applySubagentModelChoice(pickerSpec(chosen), ctx);
		},
	});
}
