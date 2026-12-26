/**
 * skill extension — Claude Code's Skill tool.
 *
 * pi's own mechanism lists skills in the system prompt and expects the model to
 * `read` the SKILL.md path. Claude Code instead exposes a `skill` tool, which
 * answers "Launching skill: <name>" with the skill's instructions beside it.
 * This adds that tool, so a skill can be invoked by name — including plugin
 * skills as `<plugin>:<skill>` — and expands a skill the user types into its
 * instructions before the model sees the message, as Claude Code does.
 *
 * Skills discovered by pi (which includes `~/.claude/skills` and
 * `.claude/skills` thanks to the resources extension) are read from
 * `before_agent_start`'s systemPromptOptions rather than rediscovered here.
 */

import type { LiveTools } from "../../lib/profile/live-tools.ts";
import { sessionView } from "../../lib/agents/child-extensions.ts";
import { feature } from "../../lib/profile/feature.ts";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getMarkdownTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { canShowCustomUi, notifyOrPrint, notifyRpcReadOnly, printAnswer } from "../../lib/notify/headless-output.ts";
import { pluginRoot } from "../../lib/plugins/plugin-root.ts";
import { isPathAtOrUnder } from "../../lib/profile/paths.ts";
import { createPluginDataDir, defaultDiscoverRoots, discoverPlugins, expandPluginVariables, pathInText, pluginVariables } from "../../lib/plugins/plugins.ts";
import { awaitOneShotTurn, sessionOutlivesTurn } from "../../lib/notify/notifications.ts";
import { PROMPT_OPTIONS_CHANNEL, type PromptOptionsAnnouncement, withoutModelSectionText } from "../../lib/ui/prompt-options.ts";
import { CONTEXT_ORDER, REMINDER_CHANNEL, RENDER_CHANNEL, type RenderRequest, STACK_QUERY_CHANNEL, type StackQuery } from "../../lib/request/reminders.ts";
import {
	nextSkillState,
	readSkillStates,
	setSkillState,
	type SkillScope,
	type SkillState,
	skillOverrideKey,
	skillStateFor,
} from "../../lib/plugins/skill-overrides.ts";
import { BUNDLED_SKILLS_DIR, estimateSkillTokens, promptTemplateNames, scanSkills, scopeIn, userSkillRoots } from "../../lib/plugins/skill-scan.ts";
import { sessionModelTier } from "../../lib/models/session-model-tier.ts";
import { readUsage, recordUsage, usageKey } from "../../lib/plugins/usage-tracker.ts";
import { boundedDockHeight, customMessageText, toolRenderers, safeThemeBold, safeThemePaint, truncateLine } from "../../lib/ui/tui-render.ts";
import {
	bareSkillMatches,
	parseSkillCommand,
	resolveSkill,
	SKILL_INVOCATION_TYPE,
	type SkillInvocationDetails,
	skillCommandCandidates,
	skillPromptText,
	typedSkillContent,
	withoutDuplicateSkillCommands,
} from "../../lib/plugins/skill-invoke.ts";
import { USER_MARKDOWN_CHANNEL, type UserMarkdownQuery, userRowTransform } from "../../lib/ui/user-message.ts";
import { codeReviewBody } from "./code-review.ts";
import { decodeSkillsKey } from "./panel/keys.ts";
import { frontmatterFlag, readableSkillLines, skillListingBudget, skillListingText, usageScore, withoutPiSkillsBlock } from "./listing.ts";
import { BUNDLED_SKILL_TOOLS } from "../../lib/profile/features.ts";
import { renderSkillsPanel, type SkillsPaint } from "./panel/render.ts";
import { listableSkillNames } from "./announce.ts";
import { applySkillsKey, followRow, initialSkillsState, type SkillsRow, visibleRows } from "./panel/state.ts";
import { announceArgumentHint, type CommandHint, frontmatterCommandHint } from "../../lib/ui/argument-hints.ts";
import { parseSlashCommand, SKILL_BODY_CHANNEL, type SkillBodyQuery, SLASH_EXPAND_CHANNEL, type SlashExpandQuery } from "../../lib/plugins/skill-body.ts";
import { parseFrontmatterLoosely } from "../../lib/core/frontmatter.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import { skillResultText } from "./text.ts";

interface IndexedSkill {
	name: string;
	description?: string;
	path: string;
	source: "project" | "plugin";
	scope: SkillScope;
	state: SkillState;
	pluginName?: string;
	/** The `when_to_use` frontmatter, which Claude Code lists after the description. */
	whenToUse?: string;
	/**
	 * A plugin command (`<plugin>:<command>`): listed for the model and
	 * loadable through the tool, as in Claude Code; typed, it stays the
	 * plugins extension's command.
	 */
	kind?: "command";
	/**
	 * Frontmatter `disable-model-invocation: true`: only the user starts it (a
	 * typed `/<name>`); it is left out of the model's listing and the `skill`
	 * tool refuses it, as Claude Code's Skill tool does.
	 */
	disableModelInvocation?: boolean;
}


/** Bounded dock like the /plugins panel — keeps the transcript visible above. */
const SKILLS_PANEL_MAX_HEIGHT = 24;

const BUNDLED_ROOT = resolve(BUNDLED_SKILLS_DIR);

/** A skill in One Code's own catalog, like one built into Claude Code: listed last, kept whole over budget, no folder named. */
const isBundled = (path: string): boolean => resolve(path).startsWith(BUNDLED_ROOT + sep);
/** A bundled skill that lacks a tool it calls (BUNDLED_SKILL_TOOLS): its body drives tools the session does not have. */
function bundledSkillOff(skill: { name: string; path?: string }, live: LiveTools): boolean {
	if (!skill.path || !isBundled(skill.path)) return false;
	return (BUNDLED_SKILL_TOOLS[skill.name] ?? []).some((tool) => !live.has(tool));
}
const CODE_REVIEW_PATH = join(BUNDLED_ROOT, "code-review", "SKILL.md");
const CODE_REVIEW_CELLS = join(BUNDLED_ROOT, "code-review", "cells");

function skillExtension(pi: ExtensionAPI) {
	// A child session lists only the skills whose tools it has (lib/agents/child-extensions.ts).
	const view = sessionView(pi);
	const text = view.text("skill");
	const requestTier = sessionModelTier(pi);
	/** pi resolves skills per turn; cache the latest list for the tool to use. */
	let piSkills: IndexedSkill[] = [];
	/** Session cwd, so project-level enabledPlugins settings apply to plugin skills. */
	let sessionCwd: string | undefined;
	/** The session's model: its context window sizes the listing, its tier picks code-review's body. */
	let sessionModel: Model<Api> | undefined;

	/**
	 * True once a `prompt()` has run (the only path that emits
	 * before_agent_start). Until then an idle skill delivery goes out as a user
	 * message: pi's `sendMessage(…, {triggerTurn})` skips that preamble, so a
	 * session opening with `/loop …` or `/simplify` ran its first request
	 * without our system prompt or reminder stack (lib/notify/notifications.ts,
	 * "First turn of a session"; upstream_prs.md #17). Later turns get the
	 * prompt from system-prompt's context_with_system handler (idle-turn.ts).
	 */
	let prompted = false;
	/**
	 * A one-shot run (`-p`, `--mode json`) ends when its prompt returns, so the
	 * bare `/<name>` skill forms are taken by the `input` hook there instead of
	 * registered as commands: a command can only start a second prompt, which
	 * the run does not wait for.
	 */
	let oneShot = false;
	/** The bare skill names a one-shot run takes in the `input` hook. */
	const oneShotSkillNames = new Set<string>();

	// A factory re-run builds each session's instance, so this is belt and braces
	// (lib/notify/notifications.ts resets its twin the same way).
	pi.on("session_start", (_event, ctx) => {
		prompted = false;
		oneShot = !sessionOutlivesTurn(ctx.mode);
		announcedSkills = false;
		sessionUsage = undefined;
		sessionModel = ctx.model;
	});
	/** The index as the current run's first request read it; a new run, or pi's skills for it, reads it again. */
	let runIndex: IndexedSkill[] | undefined;
	pi.on("agent_start", () => {
		runIndex = undefined;
	});
	// Inside an epoch the listing on message 1 is the record: a skill that became
	// listable since rides the request's tail with only its own line, decided
	// when the request goes out from what the epoch has told.
	pi.events.on(RENDER_CHANNEL, (data) => {
		const request = data as RenderRequest;
		if (request.epoch) return;
		const told = request.told.get("skills") ?? new Set<string>();
		// Read once per run: a run makes many requests, and the index reads every skill file.
		const all = (runIndex ??= index());
		const added = new Set(listableNow(all).filter((name) => !told.has(name)));
		if (added.size === 0) return;
		const text = listingText(all.filter((skill) => added.has(skill.name)));
		if (text) request.blocks.push({ text, facts: [{ kind: "skills", names: [...added] }] });
	});
	pi.on("model_select", (event) => {
		sessionModel = event.model;
	});
	/** Index the skills pi resolved for this turn and list them for the model. */
	const adoptPiSkills = (skills: unknown[], cwd: string) => {
		sessionCwd = cwd;
		const userRoots = userSkillRoots(os.homedir(), getAgentDir());
		piSkills = skills.map((skill) => {
			const record = skill as unknown as { name: string; description?: string; path?: string; filePath?: string; disableModelInvocation?: boolean };
			const path = record.path ?? record.filePath ?? "";
			return {
				name: record.name,
				description: record.description,
				path,
				source: "project" as const,
				scope: scopeIn(path, userRoots),
				state: "on" as const, // resolved per index() call below
				// pi reads only a YAML `true`; Claude Code also takes the string "true".
				disableModelInvocation: record.disableModelInvocation === true || (path ? readModelInvocationDisabled(path) : false),
			};
		});
		announceSkills();
	};
	/**
	 * Claude Code lists skills as a <system-reminder> on the first user message
	 * (its block 3), framed for the Skill tool — not in the system prompt. A
	 * session without that tool (an agent limited to read and bash, a main
	 * session started with fewer tools) gets the same block framed for reading
	 * the file, since pi's own section is dropped from every prompt below.
	 * `skills` is the whole index or, for a later notice, only the new ones.
	 */
	const listingText = (skills: IndexedSkill[], retain = true): string | undefined => {
		const tools = pi.getActiveTools();
		if (!tools.includes("skill")) {
			const lines = readableSkillLines(skills);
			return lines && skillResultText.readableListing({ lines, reader: tools.includes("read") ? "read" : "shell" });
		}
		const listing = describe(skills, retain);
		return listing === undefined ? undefined : `${skillResultText.listingHeader}\n\n${listing}`;
	};
	const listableNow = (skills: IndexedSkill[]) => listableSkillNames(skills, !pi.getActiveTools().includes("skill"));
	/** The listing as live state: what an epoch's message 1 says (the render step above announces later skills). */
	const announceSkills = () => {
		const all = index();
		const text = listingText(all);
		if (!text) {
			pi.events.emit(REMINDER_CHANNEL, { key: "skills", remove: true });
			return;
		}
		pi.events.emit(REMINDER_CHANNEL, {
			text,
			key: "skills",
			placement: "first-prepend",
			order: CONTEXT_ORDER.skills,
			facts: [{ kind: "skills", names: listableNow(all) }],
		});
	};
	pi.on("before_agent_start", (event, ctx) => {
		prompted = true;
		sessionModel = ctx.model ?? sessionModel;
		adoptPiSkills(event.systemPromptOptions.skills ?? [], ctx.cwd);
		runIndex = undefined;
		// The listing above is the one skills instruction: drop pi's own section
		// from the prompt (a child agent's own prompt carries it; the main
		// session's prompt is rebuilt without it).
		if (typeof event.systemPrompt !== "string") return;
		const stripped = withoutPiSkillsBlock(event.systemPrompt);
		// A forced text passes the request-time strip of pi's `model` section by, so it loses it here.
		return stripped === event.systemPrompt ? undefined : { systemPrompt: withoutModelSectionText(stripped) };
	});
	// /context before the first prompt: the listing that prompt will carry, built without announcing it.
	pi.events.on(STACK_QUERY_CHANNEL, (data) => {
		const query = data as StackQuery;
		if (prompted || !query.stack || query.stack.some((entry) => entry.key === "skills")) return;
		// Not retained: the usage the preview reads must not become the snapshot the first prompt's listing ranks by.
		const text = listingText(index((query.ctx as { cwd?: string } | undefined)?.cwd ?? sessionCwd), false);
		if (text) query.stack.push({ key: "skills", text, order: CONTEXT_ORDER.skills });
	});
	// The first turn a background completion opens (lib/ui/prompt-options.ts)
	// carries the same listing a typed first prompt would.
	// The first announcement wins, as in system-prompt: both describe one turn.
	let announcedSkills = false;
	pi.events.on(PROMPT_OPTIONS_CHANNEL, (data) => {
		const announced = data as PromptOptionsAnnouncement | undefined;
		const skills = (announced?.options as { skills?: unknown[] } | undefined)?.skills;
		if (prompted || announcedSkills || !announced?.cwd || !Array.isArray(skills)) return;
		announcedSkills = true;
		adoptPiSkills(skills, announced.cwd);
	});

	/**
	 * Description from a SKILL.md frontmatter, for skills pi hasn't resolved (the
	 * pre-first-turn scan) and for plugin skills (discoverPlugins carries none).
	 * Cached per path: the listing is rebuilt every turn and a description is
	 * stable for the session anyway (the listing must stay byte-stable for the
	 * cache prefix).
	 */
	const frontmatterCache = new Map<string, Record<string, unknown> | undefined>();
	/** A SKILL.md's frontmatter, read once per path: the description and the argument hint come from it. */
	const readFrontmatter = (path: string): Record<string, unknown> | undefined => {
		if (frontmatterCache.has(path)) return frontmatterCache.get(path);
		let frontmatter: Record<string, unknown> | undefined;
		try {
			frontmatter = parseFrontmatterLoosely(readFileSync(path, "utf-8")).frontmatter;
		} catch {
			frontmatter = undefined;
		}
		frontmatterCache.set(path, frontmatter);
		return frontmatter;
	};
	const readDescription = (path: string): string | undefined => {
		const description = readFrontmatter(path)?.description;
		return typeof description === "string" ? description : undefined;
	};
	const readWhenToUse = (path: string): string | undefined => {
		const whenToUse = readFrontmatter(path)?.when_to_use;
		return typeof whenToUse === "string" && whenToUse.trim() ? whenToUse : undefined;
	};

	/**
	 * A SKILL.md's `disable-model-invocation` flag, read apart from the
	 * description cache and again whenever the file changes: a flag added
	 * mid-session must stop the model loading the skill, while the listing's
	 * descriptions stay byte-stable.
	 */
	const invocationFlagCache = new Map<string, { mtimeMs: number; disabled: boolean }>();
	const readModelInvocationDisabled = (path: string): boolean => {
		let mtimeMs = -1;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			// Unreadable: parsed (and failed) below, cached under -1.
		}
		const cached = invocationFlagCache.get(path);
		if (cached && cached.mtimeMs === mtimeMs) return cached.disabled;
		let disabled = false;
		try {
			disabled = frontmatterFlag(parseFrontmatterLoosely(readFileSync(path, "utf-8")).frontmatter?.["disable-model-invocation"]);
		} catch {
			// No file, no flag.
		}
		invocationFlagCache.set(path, { mtimeMs, disabled });
		return disabled;
	};

	/** A SKILL.md's `argument-hint`, the prompt's placeholder after its command (lib/ui/argument-hints.ts). */
	const readArgumentHint = (path: string): CommandHint | undefined => frontmatterCommandHint(readFrontmatter(path));

	// Per-skill availability comes from the skill-overrides store (the /skills
	// panel cycles it, the /plugins panel manages plugin skills). The listing
	// and the tool both re-read it, so a change applies live.
	//
	// During a turn, project/user skills come from `piSkills` — pi already
	// resolved them for this turn (with descriptions), so no disk scan runs on
	// the per-turn listing path. Before the first turn `piSkills` is empty, so
	// the /skills command/panel falls back to a disk scan (reading each
	// SKILL.md's frontmatter for its description) — that's the gap that made a
	// fresh session's /skills show only plugin skills.
	//
	// The order is Claude Code's: project and user skills, then plugin commands
	// and plugin skills, then the bundled catalog.
	/** Every listable entry; `withCommands: false` leaves out plugin commands (and their frontmatter reads). */
	const index = (cwd = sessionCwd, withCommands = true): IndexedSkill[] => {
		const agentDir = getAgentDir();
		const home = os.homedir();
		const states = readSkillStates(pluginRoot(agentDir));
		const resolved = piSkills.filter((skill) => skill.path);
		const base =
			resolved.length > 0
				? resolved
				: scanSkills(cwd ?? process.cwd(), home, agentDir, [], BUNDLED_SKILLS_DIR).map((skill) => ({
						name: skill.name,
						description: readDescription(skill.path),
						path: skill.path,
						source: "project" as const,
						scope: skill.scope,
						state: "on" as const,
						disableModelInvocation: readModelInvocationDisabled(skill.path),
					}));
		const project = base.filter((skill) => !bundledSkillOff(skill, view.live)).map((skill) => ({
			...skill,
			whenToUse: readWhenToUse(skill.path),
			state: skillStateFor(states, skillOverrideKey(skill.scope, skill.name)),
		}));
		// Plugin skills from discoverPlugins are already filtered to enabled by
		// the same store; anything it returns is fully available (plugin skills
		// aren't governed by skillOverrides — managed via /plugins).
		const discovered = discoverPlugins(defaultDiscoverRoots(agentDir, cwd, home));
		const plugin = discovered.skills.map((skill) => ({
			name: skill.name,
			description: readDescription(skill.path),
			whenToUse: readWhenToUse(skill.path),
			path: skill.path,
			source: "plugin" as const,
			scope: "plugin" as const,
			state: "on" as const,
			pluginName: skill.plugin,
			disableModelInvocation: readModelInvocationDisabled(skill.path),
		}));
		// A plugin command is listed when it describes itself, as in Claude Code.
		const commands = !withCommands ? [] : discovered.commands.flatMap((command) => {
			const description = readDescription(command.path);
			const whenToUse = readWhenToUse(command.path);
			if (!description?.trim() && !whenToUse) return [];
			return [
				{
					name: command.name,
					description,
					whenToUse,
					path: command.path,
					source: "plugin" as const,
					scope: "plugin" as const,
					state: "on" as const,
					pluginName: command.plugin,
					kind: "command" as const,
					disableModelInvocation: readModelInvocationDisabled(command.path),
				},
			];
		});
		return [...project.filter((skill) => !isBundled(skill.path)), ...commands, ...plugin, ...project.filter((skill) => isBundled(skill.path))];
	};
	/** Skills proper: the /skills panel and the typed forms leave plugin commands to the plugins extension. */
	const skillsOnly = (cwd = sessionCwd): IndexedSkill[] => index(cwd, false);

	/**
	 * Usage as the session found it: read once, so the listing's ranking (and
	 * with it message 1 of the cached prefix) does not move when a skill is
	 * used mid-session or a day's decay crosses a threshold.
	 */
	let sessionUsage: { usage: ReturnType<typeof readUsage>; now: Date } | undefined;

	/**
	 * The listing, within Claude Code's budget for the session model's context
	 * window. `retain: false` (a preview) reads usage without keeping it as the
	 * session's snapshot.
	 */
	const describe = (source: IndexedSkill[] = index(), retain = true) => {
		const snapshot = sessionUsage ?? { usage: readUsage(pluginRoot(getAgentDir())), now: new Date() };
		if (retain) sessionUsage = snapshot;
		const { usage, now } = snapshot;
		const skills = source.map((skill) => ({
			...skill,
			bundled: isBundled(skill.path),
			usage: usageScore(usage[usageKey(skill.kind ?? "skill", skill.name)], now),
		}));
		return skillListingText(skills, skillListingBudget(sessionModel?.contextWindow));
	};

	pi.registerTool({
		name: "skill",
		label: "Skill",
		...toolRenderers<{ skill?: string; args?: string }>("Skill", {
			title: (a) => (a ? [a.skill, a.args].filter(Boolean).join(" ") : undefined),
			// The skill's text goes to the model; the transcript needs one line.
			result: (_r, a, isError) => (isError ? undefined : a?.skill ? `Loaded ${a.skill}` : undefined),
		}),
		description: text.description,
		promptSnippet: text.promptSnippet,
		parameters: Type.Object({
			skill: Type.Optional(Type.String({ description: text.params.skill })),
			args: Type.Optional(Type.String({ description: text.params.args })),
			list: Type.Optional(Type.Boolean({ description: text.params.list })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// `list`, or a bare call with no invoke signal, browses the catalog. A
			// call that passed `args` but no `skill` is an invocation that forgot to
			// name the skill — fail loudly rather than silently returning the
			// catalog, which a weak model reads as a non-sequitur (same archetype as
			// the subagent tool; see working-docs/decisions/subagents-workflows.md).
			const all = index();
			if (params.list || (!params.skill && params.args == null)) {
				return {
					content: [{ type: "text", text: skillResultText.available(skillListingText(all)) }],
					details: { skills: all.map((s) => s.name) } as Record<string, unknown>,
				};
			}
			if (!params.skill) {
				return {
					content: [
						{
							type: "text",
							text: skillResultText.noName(skillListingText(all)),
						},
					],
					details: {} as Record<string, unknown>,
					isError: true,
				};
			}

			const wanted = params.skill.replace(/^\//, "");
			// A bare name may match a plugin skill (`<plugin>:<name>`), but only
			// when exactly one plugin ships it — otherwise resolving silently would
			// run an arbitrary one, so ask which.
			const bareMatches = bareSkillMatches(all, wanted);
			const found = resolveSkill(all, wanted);

			if (!found) {
				const ambiguous = bareMatches.length > 1;
				const refusal = ambiguous
					? skillResultText.ambiguous({ query: params.skill, wanted, matches: bareMatches.map((s) => s.name) })
					: skillResultText.notFound({ query: params.skill, listing: skillListingText(all) });
				return {
					content: [{ type: "text", text: refusal }],
					details: {} as Record<string, unknown>,
					isError: true,
				};
			}

			// An off skill is refused (matching Claude Code, where invoking an off
			// skill by name returns the skillOverrides error). A user-only skill is
			// hidden from the model and runs only as the user's `/<name>`, which does
			// not come through this tool; a listing frozen before the user hid it can
			// still name it, so the tool refuses it too (./announce.ts).
			if (found.state === "off") {
				const manager = found.source === "plugin" ? "/plugins" : "/skills";
				return {
					content: [{ type: "text", text: skillResultText.off({ name: found.name, manager }) }],
					details: { skill: found.name, state: found.state } as Record<string, unknown>,
					isError: true,
				};
			}
			if (found.state === "user-only") {
				return {
					content: [{ type: "text", text: skillResultText.userOnly(found.name) }],
					details: { skill: found.name, state: found.state } as Record<string, unknown>,
					isError: true,
				};
			}

			// Only the user may start a skill marked `disable-model-invocation`
			// (a typed `/<name>` runs through deliverSkill, not this tool).
			if (found.disableModelInvocation || readModelInvocationDisabled(found.path)) {
				return {
					content: [{ type: "text", text: skillResultText.manualOnly(wanted) }],
					details: { skill: found.name } as Record<string, unknown>,
					isError: true,
				};
			}

			let promptText: string;
			try {
				const parsed = parseFrontmatterLoosely(readFileSync(found.path, "utf-8")) as { body: string };
				const { body, args } = skillBody(found, parsed.body.trim(), params.args?.trim() ?? "", ctx.cwd);
				promptText = skillPromptText(body, args, baseDirFor(found));
			} catch (error) {
				return {
					content: [{ type: "text", text: skillResultText.readFailed({ name: found.name, osMessage: (error as Error).message }) }],
					details: {} as Record<string, unknown>,
					isError: true,
				};
			}

			recordUsage(pluginRoot(getAgentDir()), found.kind ?? "skill", found.name);

			// A skill that takes arguments, called without any, returns its
			// no-argument body; say so, since a model previewing the skill would
			// otherwise follow it (the profile's missingArguments).
			const hint = params.args?.trim() ? undefined : readArgumentHint(found.path);
			const hintText = hint?.hint ?? hint?.argNames?.map((name) => `<${name}>`).join(" ");
			const note = hintText ? skillResultText.missingArguments(hintText) : undefined;

			// Claude Code's shape: the result says the skill is launching, and its
			// text follows as a block of its own.
			return {
				content: [
					{ type: "text", text: skillResultText.launching(found.name) },
					{ type: "text", text: note ? `${note.before}\n\n${promptText}\n\n${note.after}` : promptText },
				],
				details: { skill: found.name, path: found.path } as Record<string, unknown>,
			};
		},
	});

	/** The body with the folders it names filled in: `${CLAUDE_SKILL_DIR}`, and a plugin's own variables. */
	const withPaths = (found: IndexedSkill, body: string, cwd: string): string => {
		const text = found.kind === "command" ? body : body.replaceAll("${CLAUDE_SKILL_DIR}", () => pathInText(dirname(found.path)));
		if (found.source !== "plugin") return text;
		const plugin = discoverPlugins(defaultDiscoverRoots(getAgentDir(), cwd)).enabledPlugins.find((entry) => entry.name === found.pluginName && isPathAtOrUnder(found.path, entry.path));
		if (!plugin) return text;
		createPluginDataDir(pluginVariables(plugin), getAgentDir());
		return expandPluginVariables(text, plugin);
	};

	/**
	 * A skill's body and the arguments still to append: a generated body
	 * (lib/plugins/skill-body.ts, `/loop`) carries its arguments, a file's does not.
	 * The bundled code-review picks its body by tier and effort (code-review.ts).
	 */
	const skillBody = (found: IndexedSkill, written: string, args: string, cwd: string): { body: string; args: string } => {
		const fileBody = withPaths(found, written, cwd);
		if (found.kind === "command") return { body: fileBody, args };
		if (resolve(found.path) === CODE_REVIEW_PATH) {
			try {
				const review = codeReviewBody(CODE_REVIEW_CELLS, requestTier(), pi.getThinkingLevel(), args);
				return { body: review.body, args: review.args };
			} catch {
				// A cell file missing from an install: the SKILL.md body (the medium cell) still reviews.
			}
		}
		const query: SkillBodyQuery = { skill: found.name, path: found.path, args, cwd };
		pi.events.emit(SKILL_BODY_CHANNEL, query);
		return query.body !== undefined ? { body: query.body, args: "" } : { body: fileBody, args };
	};
	/** The folder Claude Code names before a skill's text; none for One Code's own catalog. */
	const baseDirFor = (found: IndexedSkill): string | undefined => (found.kind === "command" || isBundled(found.path) ? undefined : dirname(found.path));

	// A fired scheduled prompt that is a skill's slash command runs that skill,
	// as Claude Code's queue runs a fired `/babysit-prs` (lib/plugins/skill-body.ts).
	pi.events.on(SLASH_EXPAND_CHANNEL, (data) => {
		const query = data as SlashExpandQuery;
		const command = parseSlashCommand(query.text);
		if (!command) return;
		const found = resolveSkill(skillsOnly(query.cwd), command.name.replace(/^skill:/, ""));
		if (!found || found.state === "off") return;
		let fileBody: string;
		try {
			fileBody = parseFrontmatterLoosely(readFileSync(found.path, "utf-8")).body.trim();
		} catch {
			return;
		}
		recordUsage(pluginRoot(getAgentDir()), "skill", found.name);
		const { body, args } = skillBody(found, fileBody, command.args, query.cwd);
		query.expanded = typedSkillContent(found.name, command.args, skillPromptText(body, args, baseDirFor(found))).join("");
	});

	/** The `input` hook's answer that replaces the typed prompt with the skill's message. */
	type SkillTransform = { action: "transform"; text: string; images?: Array<{ type: "image"; data: string; mimeType: string }> };

	/**
	 * Run a resolved skill the way a user-typed command does: refuse an "off"
	 * skill (in EVERY mode — falling through would hand `/skill:` to pi's native
	 * expansion, which knows nothing of the overrides store and would run it; a
	 * one-shot run gets the refusal on stderr instead of a UI notice, never as
	 * silent execution), else deliver Claude Code's typed-skill message (the
	 * command breadcrumb and the skill's text) as a custom message: the model
	 * receives it as a user message (convertToLlm maps a custom message to one
	 * regardless of `display`) and no `skill` call is needed. It is displayed,
	 * drawn as the user row the session's first skill gets as a user message
	 * (the renderer below); `display` reaches only the TUI and pi's HTML export. Shared by the `/skill:<name>` interception, the
	 * typed `/<plugin>:<skill>` form and the bare `/<name>` commands.
	 */
	const deliverSkill = async (
		found: IndexedSkill,
		args: string,
		ctx: ExtensionContext & { waitForIdle?: () => Promise<void> },
		extra: {
			images?: Array<{ type: "image"; data: string; mimeType: string }>;
			streamingBehavior?: "steer" | "followUp";
			input?: string;
			/** Called from the `input` hook, which can hand the message back as the prompt's own text. */
			fromInput?: boolean;
		} = {},
	): Promise<"handled" | "unavailable" | SkillTransform> => {
		if (found.state === "off") {
			const where = found.source === "plugin" ? "/plugins" : "/skills";
			notifyOrPrint(ctx, `Skill "${found.name}" is turned off — enable it from ${where} to run it.`, "warning");
			return "handled";
		}
		let fileBody: string;
		try {
			fileBody = parseFrontmatterLoosely(readFileSync(found.path, "utf-8")).body.trim();
		} catch {
			return "unavailable";
		}
		recordUsage(pluginRoot(getAgentDir()), "skill", found.name);
		const { body, args: bodyArgs } = skillBody(found, fileBody, args, ctx.cwd);
		// Claude Code's typed-skill message: the command breadcrumb, then the
		// skill's text; any attached images ride after them.
		const [breadcrumb, text] = typedSkillContent(found.name, args, skillPromptText(body, bodyArgs, baseDirFor(found)));
		const content = [{ type: "text" as const, text: breadcrumb }, { type: "text" as const, text }, ...(extra.images ?? [])];
		if (!prompted && !extra.streamingBehavior) {
			// From the input hook the message becomes the typed prompt's own text
			// (the same bytes sendUserMessage would send: its text parts joined by a
			// newline). sendUserMessage starts a second prompt that is still in its
			// async preflight when this handler returns, so the session looks idle,
			// and a one-shot run disposed the session before that turn ran.
			if (extra.fromInput) return { action: "transform", text: `${breadcrumb}\n${text}`, images: extra.images };
			pi.sendUserMessage(content, { deliverAs: "followUp" });
			await awaitOneShotTurn(ctx);
			return "handled";
		}
		pi.sendMessage(
			{
				customType: SKILL_INVOCATION_TYPE,
				content,
				display: true,
				details: { skill: found.name, args, ...(extra.input !== undefined ? { input: extra.input } : {}) } satisfies SkillInvocationDetails,
			},
			{ triggerTurn: true, ...(extra.streamingBehavior ? { deliverAs: extra.streamingBehavior } : {}) },
		);
		// The turn we just triggered rides a fire-and-forget pi.sendMessage. In a
		// one-shot run (-p, --mode json) pi disposes the session the moment this
		// command/input handler returns, so without blocking the process would exit
		// before that turn ran — the skill would load with no agent response (issue
		// #1; real Claude Code runs the turn). Block until it settles there.
		await awaitOneShotTurn(ctx);
		return "handled";
	};

	// A skill typed after the first turn is drawn with pi's own user-message
	// component, its text through the user-message display rewrite
	// (USER_MARKDOWN_CHANNEL), so it shows the row the first turn's user
	// message shows: `❯ /<name> args`, or `/<name> args` with no marker step.
	pi.registerMessageRenderer(SKILL_INVOCATION_TYPE, (message, options) => {
		if (typeof UserMessageComponent !== "function") return undefined;
		const query: UserMarkdownQuery = {};
		pi.events.emit(USER_MARKDOWN_CHANNEL, query);
		return new UserMessageComponent(customMessageText(message.content), getMarkdownTheme(), options.outputPad, [userRowTransform(query)]);
	});

	// A user-typed `/skill:<name>` normally runs pi's own expansion, which submits
	// the skill's `<skill>` block as a *user message* — so loading a skill shows in
	// the transcript as a new user turn. Intercept it here, suppress pi's
	// expansion (return "handled"), and deliver through deliverSkill. An unknown
	// name, an ambiguous plugin match, or an unreadable file falls through to
	// pi's native handling. This also runs for a message queued mid-turn and for
	// RPC steer/followUp (`streamingBehavior` is set), so an off skill is refused
	// before it enters the queue.
	//
	// A typed `/<plugin>:<skill>` has no command of its own (plugin skills get
	// no bare alias), so it reached the model as text and the model called
	// `skill`; it is expanded here too, as Claude Code expands it. Only an exact
	// plugin-skill name is taken; anything else stays the user's text.
	//
	// In a one-shot run the bare `/<name>` forms are not commands (see
	// registerSkillCommands) and are taken here too, so the first skill becomes
	// the prompt's own text and the run waits for its turn.
	pi.on("input", async (event, ctx) => {
		const typed = parseSkillCommand(event.text) ?? oneShotBareSkill(event.text);
		const plugin = typed ? undefined : typedPluginSkill(event.text);
		const cmd = typed ?? plugin?.command;
		if (!cmd) return { action: "continue" };
		const found = plugin?.skill ?? resolveSkill(skillsOnly(ctx.cwd), cmd.name);
		if (!found) return { action: "continue" };
		const outcome = await deliverSkill(found, cmd.args, ctx, {
			images: event.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined,
			streamingBehavior: event.streamingBehavior,
			input: event.text,
			fromInput: true,
		});
		if (typeof outcome === "object") return outcome;
		return { action: outcome === "handled" ? "handled" : "continue" };
	});

	/** A typed bare `/<name> [args]` naming a skill whose command a one-shot run left unregistered. */
	const oneShotBareSkill = (text: string): { name: string; args: string } | undefined => {
		if (!oneShot || !text.startsWith("/")) return undefined;
		const command = parseSlashCommand(text);
		return command && oneShotSkillNames.has(command.name) ? command : undefined;
	};

	/** A typed `/<plugin>:<skill> [args]` naming a plugin skill exactly, and that skill. */
	const typedPluginSkill = (text: string): { command: { name: string; args: string }; skill: IndexedSkill } | undefined => {
		if (!text.startsWith("/")) return undefined;
		const command = parseSlashCommand(text);
		if (!command?.name.includes(":")) return undefined;
		const skill = skillsOnly().find((candidate) => candidate.source === "plugin" && candidate.name === command.name);
		return skill ? { command, skill } : undefined;
	};

	// Claude Code invokes a user/project skill as a bare `/<name>` (only plugin
	// skills carry a `<plugin>:` prefix); pi registers `/skill:<name>`. Register
	// each project/user/bundled skill as a bare extension command too, so
	// `/simplify` works and autocompletes. pi runs extension commands before the
	// `input` hook and before its own `/skill:`/template expansion — in prompt(),
	// so interactive, `-p` and RPC alike — and emits session_start before it
	// builds the autocomplete list, so aliases registered here are listed. A name
	// another command already owns is skipped (pi would rename BOTH to `name:1`/
	// `name:2`), as are pi's built-ins (matched by literal text before extensions
	// see them) and `.claude/commands` templates (pi resolves those per turn,
	// AFTER session_start, so they are pre-scanned from disk here — otherwise a
	// bare skill command would shadow a same-named template for the whole
	// session); those skills keep only their `/skill:` form. Commands can never
	// be unregistered, so the handler resolves the skill afresh at invocation:
	// a skill deleted or turned off since registration is refused, never run.
	const registeredSkillCommands = new Set<string>();
	const registerSkillCommands = (cwd: string | undefined, skills: IndexedSkill[] = skillsOnly(cwd)) => {
		let taken: string[];
		try {
			taken = pi.getCommands().map((command) => command.name);
		} catch {
			return; // not bound yet (load time) — session_start retries
		}
		const templates = promptTemplateNames(cwd ?? process.cwd(), os.homedir(), getAgentDir());
		for (const skill of skillCommandCandidates(skills, [...taken, ...templates, ...registeredSkillCommands, ...oneShotSkillNames])) {
			if (oneShot) {
				oneShotSkillNames.add(skill.name);
				continue;
			}
			registeredSkillCommands.add(skill.name);
			const hint = readArgumentHint(skill.path);
			if (hint) announceArgumentHint(pi, skill.name, hint);
			pi.registerCommand(skill.name, {
				description: skill.description ? `${skill.description} (skill)` : `Run the ${skill.name} skill`,
				handler: async (args, ctx) => {
					const found = resolveSkill(skillsOnly(ctx.cwd), skill.name);
					if (!found || (await deliverSkill(found, args.trim(), ctx)) === "unavailable") {
						notifyOrPrint(ctx, `Skill "${skill.name}" is no longer available (its SKILL.md was removed or is unreadable).`, "error");
					}
				},
			});
		}
	};
	pi.on("session_start", (_event, ctx) => {
		const skills = skillsOnly(ctx.cwd);
		registerSkillCommands(ctx.cwd, skills);
		// pi lists every skill a second time as `/skill:<name>`; drop that entry
		// where the bare command exists (withoutDuplicateSkillCommands). The
		// menu's Claude Code shape is branding's wrapper, beneath this one.
		if (ctx.hasUI && ctx.mode === "tui") {
			ctx.ui.addAutocompleteProvider((current) => ({
				...current,
				getSuggestions: async (lines, cursorLine, cursorCol, options) => {
					const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
					if (!suggestions) return suggestions;
					const items = withoutDuplicateSkillCommands(suggestions.items, suggestions.prefix, registeredSkillCommands);
					return items.length > 0 ? { ...suggestions, items } : null;
				},
				applyCompletion: (...args) => current.applyCompletion(...args),
				...(current.shouldTriggerFileCompletion ? { shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion!(...args) } : {}),
			}));
		}
		// pi's own `/skill:<name>` form, which pi lists only after the first turn.
		for (const skill of skills) {
			const hint = skill.source === "plugin" ? undefined : readArgumentHint(skill.path);
			if (hint) announceArgumentHint(pi, `skill:${skill.name}`, hint);
		}
	});
	// pi's per-turn resolution (frontmatter `name`, description required) can
	// surface skills the pre-turn disk scan missed; late registrations still
	// execute (autocomplete lists them after a /reload). Gated on an unseen
	// name so the steady state costs one Set lookup per skill per turn, not a
	// re-index (before_agent_start runs every turn).
	pi.on("before_agent_start", (_event, ctx) => {
		if (piSkills.some((skill) => !registeredSkillCommands.has(skill.name) && !oneShotSkillNames.has(skill.name))) registerSkillCommands(ctx.cwd);
	});

	const buildSkillsRows = (cwd: string | undefined): SkillsRow[] =>
		skillsOnly(cwd).map((skill) => ({
			key: skillOverrideKey(skill.scope, skill.name),
			name: skill.name,
			// The override key keeps the path's scope; the row names the catalog.
			scope: isBundled(skill.path) ? ("bundled" as const) : skill.scope,
			tokens: estimateSkillTokens(skill.path),
			state: skill.state,
			locked: skill.source === "plugin",
			pluginName: skill.pluginName,
		}));

	// The /skills panel: a bounded dock (like /plugins) that cycles each
	// project/user skill through on / name-only / user-only / off, persisting to
	// the skill-overrides store live. Plugin skills show locked (managed via
	// /plugins). Pure state/render live in ./panel; this owns repaint + writes.
	const openSkillsPanel = async (ctx: ExtensionContext): Promise<void> => {
		await panelUi(pi.events, ctx.ui).custom<null>((tui, theme, _keybindings, done) => {
			const paint: SkillsPaint = { fg: safeThemePaint(theme), bold: safeThemeBold(theme) };
			const state = initialSkillsState();
			let rows = buildSkillsRows(ctx.cwd);
			let notice: string | undefined;
			let cache: { width: number; lines: string[] } | undefined;
			const repaint = () => {
				cache = undefined;
				tui.requestRender();
			};
			return {
				render: (width: number) => {
					if (cache?.width === width) return cache.lines;
					const termRows = (tui as { terminal: { rows: number } }).terminal.rows;
					const height = boundedDockHeight(termRows, SKILLS_PANEL_MAX_HEIGHT);
					const lines = renderSkillsPanel({ state, rows, width, height, notice }, paint).map((line) =>
						truncateLine(line, width),
					);
					cache = { width, lines };
					return lines;
				},
				handleInput: (data: string) => {
					const key = decodeSkillsKey(data);
					if (!key) return;
					const before = visibleRows(rows, state);
					const anchorKey = before[state.cursor]?.key;
					const effect = applySkillsKey(state, key, before);
					notice = undefined;
					if (effect?.kind === "close") {
						done(null);
						return;
					}
					if (effect?.kind === "cycle") {
						// The toggle changes only the state; token/scope/name are stable,
						// so patch the one row instead of rescanning every skill from disk.
						const next = nextSkillState(effect.row.state);
						try {
							setSkillState(pluginRoot(getAgentDir()), effect.row.key, next);
							rows = rows.map((row) => (row.key === effect.row.key ? { ...row, state: next } : row));
						} catch (error) {
							notice = (error as Error).message;
						}
					} else if (effect?.kind === "locked") {
						notice = `${effect.row.name} is a plugin skill — manage it from /plugins.`;
					}
					// A sort toggle or a cycle under the state sort reorders the list.
					if ((key.kind === "text" || effect?.kind === "cycle") && anchorKey) followRow(state, visibleRows(rows, state), anchorKey);
					repaint();
				},
				invalidate: () => {
					cache = undefined;
				},
			};
		});
	};

	registerLocalCommand(pi, "skills", {
		reportsResult: true,
		description: "View and manage skills (on / name-only / user-only / off)",
		handler: async (args, ctx) => {
			if (canShowCustomUi(ctx)) {
				await openSkillsPanel(ctx);
				return "Skills dialog dismissed";
			}
			const readOnly = notifyRpcReadOnly(ctx, "/skills", "change skill states");
			// Non-interactive fallback: a flat listing with each skill's state.
			const lines = skillsOnly(ctx.cwd).map((skill) => {
				const label = skill.source === "plugin" ? "plugin" : skill.state;
				const desc = skill.description ? `: ${skill.description.split("\n")[0]}` : "";
				return `- ${skill.name} [${label}]${desc}`;
			});
			const listing = lines.length ? `Skills:\n${lines.join("\n")}` : "No skills available.";
			if (ctx.hasUI) ctx.ui.notify(listing, "info");
			else printAnswer(ctx, listing);
			return readOnly ? `${readOnly}\n${listing}` : listing;
		},
	});
}

export default feature("skill", skillExtension);
