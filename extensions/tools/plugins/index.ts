/**
 * plugins extension — Claude Code plugin support.
 *
 * Two jobs:
 *
 *  1. Wire installed plugins' slash commands in (agents/skills/MCP/LSP/hooks
 *     are consumed by their own extensions via discoverPlugins — module state
 *     is not shared between extension files, so each re-derives).
 *  2. The /plugins panel: a bounded tabbed manager (Discover / Installed /
 *     Marketplaces / Errors) that docks below the transcript like Claude Code's
 *     (see PANEL_MAX_HEIGHT), over the marketplace backend in ./marketplace and
 *     ./install. All layout/key logic is pure in ./panel; this file owns
 *     mutable state, async marketplace/install work, and repaints.
 *
 * Every write goes to the One Code plugin root (lib/plugins/plugin-root.ts) —
 * ~/.claude is read-only here, always.
 */

import { brand } from "../../lib/profile/brand.mjs";
import { otherToolName } from "../../lib/profile/sources.ts";
import { feature } from "../../lib/profile/feature.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFavorites, toggleFavorite } from "./favorites.ts";
import { announceArgumentHint, type CommandHint, frontmatterCommandHint } from "../../lib/ui/argument-hints.ts";
import { MCP_STATUS_CHANNEL, MCP_STATUS_REQUEST_CHANNEL, type McpStatusEvent } from "../../lib/plugins/mcp-status.ts";
import { canShowCustomUi, notifyOrPrint, notifyRpcReadOnly, printAnswer } from "../../lib/notify/headless-output.ts";
import { createUserMessageSender, sessionOutlivesTurn } from "../../lib/notify/notifications.ts";
import { ONE_SHOT_COMMAND_FAILED_CHANNEL } from "../../lib/notify/interrupt.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { setOverride } from "../../lib/plugins/plugin-overrides.ts";
import { pathWithinBase, pluginRoot } from "../../lib/plugins/plugin-root.ts";
import {
	defaultDiscoverRoots,
	type DiscoveredPlugins,
	discoverPlugins,
	createPluginDataDir,
	expandPluginVariables,
	pluginVariables,
	findPluginSkills,
	invalidatePluginsCache,
	type Plugin,
	pluginResources,
} from "../../lib/plugins/plugins.ts";
import { estimateSkillTokens } from "../../lib/plugins/skill-scan.ts";
import { readSkillStates, setSkillOverride } from "../../lib/plugins/skill-overrides.ts";
import { boundedDockHeight, safeThemeBold, safeThemeInverse, safeThemePaint, truncateLine } from "../../lib/ui/tui-render.ts";
import { readUsage, recordUsage } from "../../lib/plugins/usage-tracker.ts";
import { fetchInstallCounts, readCachedCounts } from "./counts.ts";
import { installPlugin, uninstallPlugin } from "./install/install.ts";
import { setInstalledEnabled } from "./install/registry.ts";
import {
	ensureOfficialRegistered,
	isStale,
	OFFICIAL_MARKETPLACE_NAME,
	OFFICIAL_MARKETPLACE_SOURCE,
} from "./marketplace/official.ts";
import { parseMarketplaceInput } from "./marketplace/parse.ts";
import {
	availableMarketplaceName,
	readKnownMarketplaces,
	removeKnownMarketplace,
	writeKnownMarketplace,
} from "./marketplace/registry.ts";
import { installLocationFor, marketplaceCacheDir, type MarketplaceSnapshot, syncMarketplace } from "./marketplace/sync.ts";
import { MarketplaceOperations } from "./marketplace/operations.ts";
import type { KnownMarketplace } from "./marketplace/types.ts";
import { decodePanelKey } from "./panel/keys.ts";
import { type DiscoverDetail, renderPanel, type PanelPaint } from "./panel/render.ts";
import { buildDiscoverRows, buildInstalledRows, buildMarketplaceRows, type DiscoverRow } from "./panel/rows.ts";
import { applyPanelKey, initialPanelState, type PanelEffect, type PanelView } from "./panel/state.ts";
import { expandTemplate, runSandboxedPlaceholder } from "./shell-expand.ts";
import { watchPermissionBridge } from "../../lib/agents/subagent-gate.ts";
import { followWorkCwd } from "../../lib/agents/worktree-channel.ts";
import { parseFrontmatterLoosely } from "../../lib/core/frontmatter.ts";
import { sessionAlive } from "../../lib/notify/session-lifecycle.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { promptCommandText } from "../../lib/plugins/skill-invoke.ts";
import { PAGING_PANEL, panelUi } from "../../lib/ui/panel-focus.ts";


// The panel is a bounded dock like Claude Code's /plugins, NOT a full-screen
// takeover: it swaps the editor container and leaves the transcript visible
// above it. Cap the height so the conversation stays on screen; smaller
// terminals still shrink to fit. ~6 discover rows show at this cap.
const PANEL_MAX_HEIGHT = 22;

/** An empty discovery result — the fallback when a scan throws. */
function emptyDiscovered(): DiscoveredPlugins {
	return {
		plugins: [],
		enabledPlugins: [],
		agentDirs: [],
		skills: [],
		commands: [],
		mcpConfigs: [],
		mcpConfigPlugins: new Map(),
		byPlugin: new Map(),
	};
}

/**
 * discoverPlugins can throw on a malformed installed plugin (a bad manifest, an
 * unreadable file). This extension is the one that runs discovery at LOAD time,
 * where a throw becomes "Failed to load extension" and aborts pi entirely — so
 * it degrades to "no plugins" instead of taking the whole session down (review H2).
 */
function safeDiscover(roots: ReturnType<typeof defaultDiscoverRoots>): DiscoveredPlugins {
	try {
		return discoverPlugins(roots);
	} catch (error) {
		console.error(`${brand.name}: plugin discovery failed, continuing without plugins: ${(error as Error).message}`);
		return emptyDiscovered();
	}
}

function pluginsExtension(pi: ExtensionAPI) {
	const sendUserMessage = createUserMessageSender(pi);
	const getPermissionBridge = watchPermissionBridge(pi);
	const workCwd = followWorkCwd(pi.events);
	// False once the session is replaced: a panel action still awaiting then
	// throws on its first pi.* call, which is expected and not an error to show.
	const alive = sessionAlive(pi);
	const registeredCommands = new Set<string>();
	// Load-time discovery has no ctx, so it runs on process.cwd(); session_start
	// below re-discovers on the session's real cwd (they differ under `pi -C`
	// and in RPC children) so project-scoped plugin settings are the right ones.
	let discovered = safeDiscover(defaultDiscoverRoots(getAgentDir()));

	const registerCommands = (plugins: DiscoveredPlugins) => {
		for (const command of plugins.commands) {
			if (registeredCommands.has(command.name)) continue;
			// Two marketplaces may ship a plugin of the same name (they are keyed by
			// `<name>@<marketplace>`); the command belongs to the ENABLED one.
			const plugin =
				plugins.plugins.find((p) => p.name === command.plugin && p.enabled) ??
				plugins.plugins.find((p) => p.name === command.plugin);
			if (!plugin) continue;
			registeredCommands.add(command.name);
			registerPluginCommand(pi, plugin, command.name, command.path, sendUserMessage, getPermissionBridge, workCwd);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.cwd === process.cwd()) return;
		invalidatePluginsCache();
		discovered = safeDiscover(defaultDiscoverRoots(getAgentDir(), ctx.cwd));
		registerCommands(discovered);
	});
	registerCommands(discovered);

	// Latest MCP snapshot; the panel triggers a request on open (the bus does
	// not replay, and this extension can't read the mcp extension's state).
	let mcpStatus: McpStatusEvent | undefined;
	let repaintPanel: ((snapshot?: MarketplaceSnapshot) => void) | undefined;
	pi.events.on(MCP_STATUS_CHANNEL, (event) => {
		mcpStatus = event as McpStatusEvent;
		repaintPanel?.();
	});

	let panelOpen = false;
	const operations = new MarketplaceOperations();

	const openPanel = async (ctx: ExtensionContext): Promise<void> => {
		if (panelOpen) return;
		panelOpen = true;
		let restartNotice = false;
		try {
			await panelUi(pi.events, ctx.ui, PAGING_PANEL).custom<null>((tui, theme, _keybindings, done) => {
				const paint: PanelPaint = {
					fg: safeThemePaint(theme),
					bold: safeThemeBold(theme),
					inverse: safeThemeInverse(theme),
				};
				const roots = defaultDiscoverRoots(getAgentDir(), ctx.cwd);
				const productRoot = roots.productRoot;

				const state = initialPanelState();
				const snapshots = new Map<string, MarketplaceSnapshot>();
				const actionErrors: string[] = [];
				const busy = new Set<string>();
				let counts = readCachedCounts(productRoot);
				let known: Record<string, KnownMarketplace> = {};

				// Two caches: rendered lines (per width, cleared on ANY repaint) and
				// the view model (fs scans — cleared only when data actually changed,
				// so a cursor move or ticker tick never re-reads the disk).
				let cache: { width: number; lines: string[] } | undefined;
				let viewCache: PanelView | undefined;
				const repaint = () => {
					cache = undefined;
					tui.requestRender();
				};
				/** Data changed (effect ran, async work landed, search edited). */
				const refresh = () => {
					viewCache = undefined;
					repaint();
				};
				repaintPanel = (snapshot) => {
					if (snapshot) {
						snapshots.set(snapshot.name, snapshot);
						known = { ...known, [snapshot.name]: snapshot.known };
					}
					refresh();
				};
				// The ticker only animates in-flight async work; every real state
				// change repaints explicitly.
				const ticker = setInterval(() => {
					if (operations.active || busy.size > 0) repaint();
				}, 500);
				ticker.unref?.();

				const rediscover = () => {
					invalidatePluginsCache();
					discovered = discoverPlugins(roots);
					registerCommands(discovered);
					viewCache = undefined;
				};

				const showProgress = async <T>(label: string, work: Promise<T>, marketplace?: string): Promise<T | undefined> => {
					const pending = operations.track(label, work, marketplace);
					repaint();
					try {
						return await pending;
					} catch (error) {
						actionErrors.push(`${label} failed: ${(error as Error).message}`);
						return undefined;
					} finally {
						repaintPanel?.();
					}
				};

				const syncOne = async (name: string, entry: KnownMarketplace, refreshContent: boolean) => {
					const snapshot = await showProgress(
						`${refreshContent ? "updating" : "loading"} ${name}…`,
						syncMarketplace(productRoot, name, entry, { refresh: refreshContent }),
						name,
					);
					if (snapshot) repaintPanel?.(snapshot);
				};

				// Lazy startup work — on open only, never at session start: register
				// the official marketplace, sync every known one (refresh official
				// when stale), fetch install counts, ask mcp for a status snapshot.
				const openTasks = async () => {
					ensureOfficialRegistered(
						productRoot,
						installLocationFor(productRoot, OFFICIAL_MARKETPLACE_NAME, OFFICIAL_MARKETPLACE_SOURCE),
					);
					known = readKnownMarketplaces(productRoot);
					// The counts fetch is independent of the marketplace syncs.
					await Promise.all([
						...Object.entries(known).map(([name, entry]) =>
							syncOne(name, entry, name === OFFICIAL_MARKETPLACE_NAME && isStale(entry)),
						),
							showProgress("fetching install counts…", fetchInstallCounts(productRoot)).then((fetched) => {
							if (fetched) counts = fetched;
						}),
					]);
				};
				// void'ed panel work: a late throw (a pi.* call on a replaced session)
				// must never surface as an unhandled rejection (LIFECYCLE-REVIEW L2);
				// any other failure is shown in the panel's error list.
				const guarded = (work: Promise<unknown>) =>
					work.catch((error) => {
						if (!alive()) return;
						actionErrors.push((error as Error).message);
						state.notice = (error as Error).message;
						refresh();
					});
				void guarded(openTasks());
				pi.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});

				const buildView = (): PanelView => {
					const installedIds = new Set(discovered.plugins.map((p) => p.id));
					const usage = readUsage(productRoot);
					const favorites = readFavorites(productRoot);
					const skillOverrides = readSkillStates(productRoot);
					// /plugins manages plugin skills only; project/user skills (with their
					// on/name-only/user-only/off nuance) belong to the /skills panel. Build
					// the rows straight from the discovered plugin skills — no project/user
					// dir scan whose results would only be filtered back out.
					const skills = discovered.enabledPlugins
						.flatMap((plugin) => {
							const dir = pluginResources(plugin).skillsDir;
							return dir ? findPluginSkills(plugin, dir) : [];
						})
						.map((skill) => ({
							name: skill.name,
							path: skill.path,
							scope: "plugin" as const,
							tokens: estimateSkillTokens(skill.path),
						}));
					return {
						discover: buildDiscoverRows({
							snapshots: [...snapshots.values()],
							installedIds,
							counts,
							busy,
							search: state.search.discover,
						}),
						installed: buildInstalledRows({
							plugins: discovered.plugins,
							mcpServers: mcpStatus?.servers,
							skills,
							usage,
							skillOverrides,
							favorites,
							busy,
							search: state.search.installed,
						}),
						marketplaces: buildMarketplaceRows({ known, snapshots, installedIds }),
						errors: [...[...snapshots.values()].flatMap((s) => s.errors), ...actionErrors],
					};
				};

				const currentView = (): PanelView => (viewCache ??= buildView());

				const discoverDetails = (): Map<string, DiscoverDetail> => {
					const details = new Map<string, DiscoverDetail>();
					for (const snapshot of snapshots.values()) {
						if (!snapshot.manifest) continue;
						for (const entry of snapshot.manifest.plugins) {
							const contributions: string[] = [];
							const provides: Array<[string, string]> = [
								["commands", "commands"],
								["agents", "agents"],
								["skills", "skills"],
								["mcpServers", "MCP servers"],
								["lspServers", "LSP servers"],
								["hooks", "hooks"],
							];
							for (const [key, label] of provides) if (entry.raw[key] !== undefined) contributions.push(label);
							if (typeof entry.source === "string") contributions.push(`files: ${entry.source}`);
							details.set(`${entry.name}@${snapshot.name}`, {
								version: entry.version,
								author: entry.author?.name,
								category: entry.category,
								contributions,
							});
						}
					}
					return details;
				};

				const close = () => {
					clearInterval(ticker);
					repaintPanel = undefined;
					restartNotice = state.restartNeeded;
					done(null);
				};

				const installToggle = async (row: DiscoverRow) => {
					const plugin = discovered.plugins.find((p) => p.id === row.id);
					if (row.installed && plugin?.originRoot === "claude") {
						state.notice = `${row.name} was installed by ${otherToolName()} — uninstall it there (files are read-only here).`;
						return;
					}
					busy.add(row.id);
					refresh();
					try {
						if (row.installed) {
							uninstallPlugin(productRoot, row.id);
						} else {
							const snapshot = snapshots.get(row.marketplace);
							const entry = snapshot?.manifest?.plugins.find((p) => p.name === row.name);
							if (!snapshot || !entry) throw new Error(`${row.marketplace} has no entry named ${row.name}`);
							await installPlugin(productRoot, row.marketplace, entry, snapshot.contentRoot);
						}
						state.restartNeeded = true;
						rediscover();
					} catch (error) {
						actionErrors.push((error as Error).message);
						state.notice = (error as Error).message;
					} finally {
						busy.delete(row.id);
						refresh();
					}
				};

				const runEffect = async (effect: PanelEffect) => {
					switch (effect.kind) {
						case "close":
							return close();
						case "installToggle":
							return installToggle(effect.row);
						case "setPluginEnabled": {
							if (effect.origin === "product") setInstalledEnabled(productRoot, effect.id, effect.enabled);
							else setOverride(productRoot, effect.id, effect.enabled);
							state.restartNeeded = true;
							rediscover();
							return;
						}
						case "uninstall": {
							uninstallPlugin(productRoot, effect.id);
							state.detail = undefined;
							state.restartNeeded = true;
							rediscover();
							return;
						}
						case "setSkillEnabled":
							setSkillOverride(productRoot, effect.overrideKey, effect.enabled);
							rediscover();
							return;
						case "toggleFavorite":
							toggleFavorite(productRoot, effect.target === "plugin" ? "plugin" : "skill", effect.key);
							return;
						case "addMarketplace": {
							const parsed = parseMarketplaceInput(effect.input, ctx.cwd);
							if ("error" in parsed) {
								state.notice = parsed.error;
								return;
							}
							const name = availableMarketplaceName(productRoot, parsed.suggestedName);
							const entry: KnownMarketplace = {
								source: parsed.source,
								installLocation: installLocationFor(productRoot, name, parsed.source),
								lastUpdated: new Date(0).toISOString(),
							};
							writeKnownMarketplace(productRoot, name, entry);
							known = { ...known, [name]: entry };
							state.tab = "marketplaces";
							return syncOne(name, entry, false);
						}
						case "removeMarketplace": {
							if (!operations.canRemove(effect.name)) {
								state.notice = `${effect.name} is updating. Try removing it when the update finishes.`;
								return;
							}
							if (effect.name === OFFICIAL_MARKETPLACE_NAME) {
								state.notice = "The official marketplace re-registers on next open; remove individual plugins instead.";
							}
							removeKnownMarketplace(productRoot, effect.name);
							snapshots.delete(effect.name);
							// Cached content lives under OUR marketplaces dir only — a
							// file/directory source's user-owned path is never touched, and
							// a name that would escape the cache dir deletes nothing.
							const cacheBase = marketplaceCacheDir(productRoot);
							if (pathWithinBase(cacheBase, effect.name)) {
								rmSync(join(cacheBase, effect.name), { recursive: true, force: true });
								rmSync(join(cacheBase, `${effect.name}.json`), { force: true });
							}
							const { [effect.name]: _removed, ...rest } = known;
							known = rest;
							return;
						}
						case "refreshMarketplace": {
							const entry = known[effect.name];
							return entry ? syncOne(effect.name, entry, true) : undefined;
						}
					}
				};

				return {
					render: (width: number) => {
						if (cache?.width === width) return cache.lines;
						const rows = (tui as { terminal: { rows: number } }).terminal.rows;
						const height = boundedDockHeight(rows, PANEL_MAX_HEIGHT);
						const lines = renderPanel(
							{
								state,
								view: currentView(),
								width,
								height,
								loading: operations.labels,
								discoverDetails: discoverDetails(),
								restartNeeded: state.restartNeeded,
							},
							paint,
						).map((line) => truncateLine(line, width));
						cache = { width, lines };
						return lines;
					},
					handleInput: (data: string) => {
						const key = decodePanelKey(data);
						if (!key) return;
						const effect = applyPanelKey(state, key, currentView());
						// Search edits change which rows exist; effects change the data
						// underneath. Pure navigation keeps the cached view.
						if (effect || key.kind === "text" || key.kind === "backspace" || key.kind === "back") {
							viewCache = undefined;
						}
						if (effect) void guarded(runEffect(effect));
						repaint();
					},
					invalidate: () => {
						cache = undefined;
					},
					// Covers dismissal paths that aren't esc (session end, another
					// overlay) — without this the ticker outlives the component.
					dispose: () => {
						clearInterval(ticker);
						repaintPanel = undefined;
					},
				};
			});
		} finally {
			panelOpen = false;
		}
		if (restartNotice && ctx.hasUI) {
			ctx.ui.notify(
				"Plugin changes saved. Commands and the /plugins list update immediately; MCP servers, agents, and hooks apply on the next session restart.",
				"info",
			);
		}
	};

	registerLocalCommand(pi, "plugins", {
		description: "Browse, install, and manage plugins and marketplaces",
		handler: async (args, ctx) => {
			if (canShowCustomUi(ctx)) {
				await openPanel(ctx);
				return;
			}
			notifyRpcReadOnly(ctx, "/plugins", "install or manage plugins and marketplaces");
			// Non-interactive fallback: the old text listing.
			const lines = discovered.plugins.map((plugin) => {
				const summary = discovered.byPlugin.get(plugin.id);
				const parts: string[] = [];
				if (summary?.agents) parts.push("agents");
				if (summary?.skills) parts.push(`${summary.skills} skill${summary.skills === 1 ? "" : "s"}`);
				if (summary?.commands) parts.push(`${summary.commands} command${summary.commands === 1 ? "" : "s"}`);
				if (summary?.mcp) parts.push("mcp");
				if (summary?.lsp) parts.push("lsp");
				const state = plugin.enabled ? "" : " (disabled)";
				return `${plugin.name}${plugin.version && plugin.version !== "unknown" ? ` ${plugin.version}` : ""}${state} — ${parts.join(", ") || "nothing usable"}`;
			});
			const listing = lines.length ? lines.join("\n") : "No plugins installed.";
			if (ctx.hasUI) ctx.ui.notify(listing, "info");
			else printAnswer(ctx, listing);
		},
	});
}

function registerPluginCommand(pi: ExtensionAPI, plugin: Plugin, name: string, path: string, sendUserMessage: ReturnType<typeof createUserMessageSender>, getPermissionBridge: ReturnType<typeof watchPermissionBridge>, workCwd: (sessionCwd: string) => string): void {
	let description = `Command from the ${plugin.name} plugin`;
	let argumentHint: CommandHint | undefined;
	try {
		const { frontmatter } = parseFrontmatterLoosely(readFileSync(path, "utf-8")) as {
			frontmatter?: Record<string, unknown>;
		};
		if (typeof frontmatter?.description === "string") description = frontmatter.description;
		argumentHint = frontmatterCommandHint(frontmatter);
	} catch {
		// Fall back to the generic description.
	}

	if (argumentHint) announceArgumentHint(pi, name, argumentHint);
	pi.registerCommand(name, {
		description: argumentHint?.hint ? `${description} (${argumentHint.hint})` : description,
		handler: async (args, ctx) => {
			// Registered commands cannot be removed from pi. Resolve their live
			// owner and path on invocation, after toggles, updates or a cwd change.
			const current = safeDiscover(defaultDiscoverRoots(getAgentDir(), ctx.cwd));
			const command = current.commands.find((entry) => entry.name === name);
			const plugin = command && current.enabledPlugins.find((entry) =>
				entry.name === command.plugin && dirname(command.path) === join(entry.path, "commands"),
			);
			if (!command || !plugin) {
				notifyOrPrint(ctx, `/${name} is unavailable in this project. Enable or reinstall its plugin in /plugins, then retry.`, "error");
				if (!sessionOutlivesTurn(ctx.mode)) pi.events.emit(ONE_SHOT_COMMAND_FAILED_CHANNEL, {});
				return;
			}
			const path = command.path;
			let body: string;
			try {
				const parsed = parseFrontmatterLoosely(readFileSync(path, "utf-8")) as { body: string };
				body = expandPluginVariables(parsed.body, plugin);
				createPluginDataDir(pluginVariables(plugin), getAgentDir());
			} catch (error) {
				notifyOrPrint(ctx, `Could not read ${path}: ${(error as Error).message}. Restore the command file or reinstall the ${plugin.name} plugin, then retry.`, "error");
				// A one-shot run must not exit 0 for a command that never ran (request/run-status/index.ts).
				if (!sessionOutlivesTurn(ctx.mode)) pi.events.emit(ONE_SHOT_COMMAND_FAILED_CHANNEL, {});
				return;
			}
			// A `!`command's output (a `git diff` of a large change) lands in the
			// user turn: persist it past the cap so the model gets a preview plus
			// the path, never a wall of text (review L3).
			const dir = sessionResultsDir(ctx);
			const runId = randomUUID();
			let expanded: string;
			try {
				// Placeholders run where the session works: an entered worktree, not the checkout it left.
				expanded = await expandTemplate(body, args, workCwd(ctx.cwd), {
					// A unique id per run: the directory is shared across sessions and processes.
					persist: (text, index) => persistIfLarge(text, { dir, id: `plugin-cmd-${name}-${runId}-${index}` }),
					run: async (command, cwd) => {
						const decide = getPermissionBridge();
						if (!decide) throw new Error("The permission gate is unavailable. Load the permissions extension before running shell placeholders.");
						const decision = await decide({ toolName: "bash", input: { command }, cwd, model: ctx.model });
						if (decision?.block) throw new Error(`Shell placeholder blocked: ${decision.reason}`);
						return runSandboxedPlaceholder(command, cwd);
					},
				});
			} catch (error) {
				notifyOrPrint(ctx, `Could not expand /${name}: ${(error as Error).message}`, "error");
				if (!sessionOutlivesTurn(ctx.mode)) pi.events.emit(ONE_SHOT_COMMAND_FAILED_CHANNEL, {});
				return;
			}
			recordUsage(pluginRoot(getAgentDir()), "command", name);
			// Deliver as a user turn, which is how Claude Code runs a command template.
			await sendUserMessage(ctx, promptCommandText(name, args.trim(), expanded));
		},
	});
}

export default feature("plugins", pluginsExtension);
