/**
 * lsp extension — language-server diagnostics, the way Claude Code surfaces them.
 *
 * Four behaviors:
 *  1. A session-wide watcher (watcher.ts): new diagnostics — cross-file, all
 *     severities, deduplicated against what was already delivered — ride the
 *     tool result of the round that surfaced them as a raw `<new-diagnostics>`
 *     block (a reminder-queue one-shot, delivered on the trailing tool result
 *     of the next request — the exact place a Claude Code session shows them), or the message that opens the next run when they arrived
 *     while idle (`agent_start`, so a notification-opened run gets them too).
 *     Until 2026-09-05 they went out as a custom steer message of their own
 *     (a separate user turn on the wire). Editing a file clears its
 *     delivered-set so fixed-then-reintroduced issues resurface. After an edit
 *     or write, the built-in TypeScript server refreshes its other open
 *     documents before checking the edited file.
 *  2. Plugin-provided servers (plugin-servers.ts): an enabled plugin's
 *     `.lsp.json` / manifest `lspServers` adds servers routed by file
 *     extension, taking precedence over the built-in table — installing the
 *     plugin is explicit intent. Built-in servers keep root-marker detection;
 *     plugin servers root at `workspaceFolder ?? cwd`.
 *  3. An `lsp_diagnostics` tool (deferred behind `tool_search`) for asking
 *     about a file on demand. It first re-sends any other open file whose
 *     stat moved on disk, so the answer does not rest on an old copy.
 *  4. A product extension's channels (request-channel.ts) on a server the
 *     profile declares: its own requests, and its reports of files changed
 *     on disk.
 *
 * Claude Code has no other LSP tools; navigation goes through grep/find.
 */

import { feature } from "../../lib/profile/feature.ts";
import { mkdirSync } from "node:fs";
import { extname, relative } from "node:path";
import { StringEnum } from "../../lib/core/string-enum.ts";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { deferBaseTool } from "../../lib/request/deferred.ts";
import { absoluteFrom } from "../../lib/profile/paths.ts";
import { defaultDiscoverRoots, discoverPlugins, pluginResources } from "../../lib/plugins/plugins.ts";
import { REMINDER_CHANNEL, type ReminderPayload } from "../../lib/request/reminders.ts";
import { toolRenderers, cutPlainText } from "../../lib/ui/tui-render.ts";
import { type DiskChange, LspClient, type LspClientOptions, pathToUri } from "./client.ts";
import { filterDiagnostics, formatDiagnostics, type LspDiagnostic, type SeverityFilter } from "./format.ts";
import { describeStartFailure, INSTALL_HINTS } from "./install-hints.ts";
import { withKeepAlive } from "../../lib/core/keep-alive.ts";
import {
	pluginLanguageId,
	readManifestLspServers,
	type ResolvedPluginServer,
	resolveExtensionRouting,
	resolvePluginServers,
} from "./plugin-servers.ts";
import { findProjectRoot, serverForPath, typescriptPreflight } from "./servers.ts";
import { computeDelta, DeliveredTracker, fingerprintDiagnostic, formatNewDiagnostics, markDelivered } from "./watcher.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { singleFlight } from "../../lib/core/single-flight.ts";
import { findProjectRoot as findRepoRoot } from "../../lib/context/git.ts";
import { createLspTrustGate, needsProjectTrust } from "./trust.ts";
import { sandboxConfigured } from "../../lib/shell-run/sandbox.ts";
import { activeProfile, requireText } from "../../lib/profile/profile.ts";
import type { ResolvedFixHints, ResolvedLanguageServer } from "../../lib/profile/language-servers.ts";
import { withFixHints } from "./fix-hints.ts";
import { LSP_FILES_CHANGED_CHANNEL, LSP_REQUEST_CHANNEL, type LspFilesChangedEvent, type LspRequestEvent } from "./request-channel.ts";
import { failureOf } from "./failure.ts";
import type { LspFailure } from "./text.ts";
import { lspResultText } from "./text.ts";

/** Everything needed to spawn/reuse the server responsible for a path. */
interface ResolvedTarget {
	key: string;
	root: string;
	languageId: string;
	command: string;
	args: string[];
	options: LspClientOptions;
	/** The server from the built-in table, which can serve several document languages. */
	builtinServerId?: string;
	/** Set when a plugin config (not the built-in table) claimed the extension. */
	plugin?: ResolvedPluginServer;
	/** Set when the profile declared the server: trusted product configuration, so it starts without the project-trust prompt whatever its command. */
	fromProfile?: true;
	/** The profile's fix hints for this server's diagnostics (fix-hints.ts). */
	fixHints?: ResolvedFixHints;
}

interface PluginRouting {
	byExtension: Map<string, ResolvedPluginServer>;
	collisions: string[];
	diagnostics: string[];
}

function lspExtension(pi: ExtensionAPI) {
	const text = requireText("lsp");
	const clients = new Map<string, LspClient>();
	/** The fix hints of the client under each key, when its server declares some. */
	const clientHints = new Map<string, ResolvedFixHints>();
	const startFailures = new Map<string, LspFailure>();
	const warned = new Set<string>();
	const tracker = new DeliveredTracker();

	// Built lazily on the first file touched — never at session_start
	// (findings §15: serial session_start work delays the prompt).
	let routing: PluginRouting | undefined;
	const pluginRouting = (cwd: string): PluginRouting => (routing ??= buildPluginRouting(cwd));

	function buildPluginRouting(cwd: string): PluginRouting {
		const discovered = discoverPlugins(defaultDiscoverRoots(getAgentDir(), cwd));
		const diagnostics: string[] = [];
		const servers: ResolvedPluginServer[] = [];
		for (const plugin of discovered.enabledPlugins) {
			const { lspConfig } = pluginResources(plugin);
			const manifestServers = readManifestLspServers(plugin.path);
			if (!lspConfig && manifestServers === undefined) continue;
			const resolved = resolvePluginServers(
				{ name: plugin.name, path: plugin.path, dataRoot: plugin.dataRoot },
				lspConfig,
				manifestServers,
				process.env,
			);
			servers.push(...resolved.servers);
			diagnostics.push(...resolved.diagnostics);
		}
		const routed = resolveExtensionRouting(servers);
		return { byExtension: routed.byExtension, collisions: routed.collisions, diagnostics };
	}

	/** The target for a file a profile-declared server serves: rooted at the nearest marker, else the session's directory. */
	const productTarget = (server: ResolvedLanguageServer, path: string, cwd: string): ResolvedTarget => {
		const root = server.rootMarkers.length > 0 ? findProjectRoot(path, server.rootMarkers, cwd) : cwd;
		return {
			key: `profile:${server.name}:${root}`,
			root,
			languageId: server.languageByExtension[extname(path).toLowerCase()] ?? server.name,
			command: server.command,
			args: server.args,
			options: { env: server.env, initializationOptions: server.initializationOptions, startupTimeoutMs: server.startupTimeoutMs },
			fromProfile: true,
			...(server.fixHints ? { fixHints: server.fixHints } : {}),
		};
	};

	const resolveTarget = (path: string, cwd: string): ResolvedTarget | undefined => {
		const pluginServer = pluginRouting(cwd).byExtension.get(extname(path).toLowerCase());
		if (pluginServer) {
			return {
				key: pluginServer.key,
				root: pluginServer.workspaceFolder ?? cwd,
				languageId: pluginLanguageId(pluginServer, path),
				command: pluginServer.command,
				args: pluginServer.args,
				options: {
					env: pluginServer.env,
					initializationOptions: pluginServer.initializationOptions,
					settings: pluginServer.settings,
					startupTimeoutMs: pluginServer.startupTimeoutMs,
				},
				plugin: pluginServer,
			};
		}
		// The profile's own servers come before the base's table: a product that
		// declares one for an extension means it (an installed plugin still wins,
		// above, as the user's explicit choice).
		const extension = extname(path).toLowerCase();
		const productServer = activeProfile().languageServers.find((server) => server.languageByExtension[extension] !== undefined);
		if (productServer) return productTarget(productServer, path, cwd);
		const match = serverForPath(path);
		if (!match) return undefined;
		const root = findProjectRoot(path, match.config.rootMarkers, cwd);
		const builtinServerId = match.config.sharedId ?? match.languageId;
		return {
			key: `${builtinServerId}:${root}`,
			builtinServerId,
			root,
			languageId: match.languageId,
			command: match.config.command,
			args: match.config.args,
			options: {},
		};
	};

	/** Servers may be respawned this many times after a mid-session crash; beyond that the language is off for the session. */
	const MAX_RESPAWNS = 2;
	const respawns = new Map<string, number>();

	/**
	 * One startup per server key at a time: overlapping calls (two edits, or a
	 * diagnostics wait racing an edit) share it, since both would otherwise
	 * pass the empty-map check across the trust and backoff awaits and spawn a
	 * second server whose predecessor shutdown can no longer reach.
	 */
	const startOnce = singleFlight<LspClient | undefined>();
	const clientFor = (target: ResolvedTarget, ctx: ExtensionContext, retryTypeScriptInstall = false): Promise<LspClient | undefined> => {
		const running = clients.get(target.key);
		if (running?.isRunning) return Promise.resolve(running);
		// An explicit check may follow the install advice. Edits keep the cached failure.
		const kind = startFailures.get(target.key)?.kind;
		const retry = retryTypeScriptInstall && (kind === "noTypescript" || kind === "noTsserver");
		if (kind && !retry) return Promise.resolve(undefined);
		return startOnce(target.key, () => startClient(target, ctx));
	};

	const startClient = async (target: ResolvedTarget, ctx: ExtensionContext): Promise<LspClient | undefined> => {
		const { key } = target;

		const existing = clients.get(key);
		if (existing?.isRunning) return existing;
		// A server that runs project code starts only in a trusted project
		// (trust.ts); checked here so no caller can spawn one without it.
		if (!(await projectCodeAllowed(target, ctx)) || ctx.signal?.aborted) return undefined;
		if (existing) {
			// Crashed mid-session. Respawn with a short backoff, up to MAX_RESPAWNS
			// times; after that record why so downstream reports the real cause (a
			// server that was running and died) instead of falling through to
			// "install <command>" advice for an already-installed server — and so
			// the one-time post-edit warning still fires (review T10).
			const count = (respawns.get(key) ?? 0) + 1;
			respawns.set(key, count);
			if (count > MAX_RESPAWNS) {
				startFailures.set(key, { kind: "gaveUp", ...(existing.error ? { reason: existing.error } : {}), restarts: MAX_RESPAWNS });
				return undefined;
			}
			clients.delete(key);
			// A server whose input failed can still be running, or have left a
			// child that is: the new one must not start beside it.
			await existing.stop();
			await new Promise((resolve) => setTimeout(resolve, 500 * count));
		}

		if (ctx.signal?.aborted) return undefined;

		// Keyed on the command being spawned, not on where the config came from —
		// a plugin configuring typescript-language-server hits the same TS7 trap.
		if (target.command === "typescript-language-server") {
			const problem = typescriptPreflight(target.root);
			if (problem) {
				startFailures.set(key, problem);
				return undefined;
			}
			startFailures.delete(key);
		}

		if (target.plugin) mkdirSync(target.plugin.dataDir, { recursive: true });

		const client = new LspClient({ command: target.command, args: target.args }, target.root, target.options);
		clients.set(key, client);
		if (target.fixHints) clientHints.set(key, target.fixHints);
		try {
			await client.start();
			return client;
		} catch (error) {
			// A missing binary (spawn ENOENT) is rewritten into install guidance
			// here, once, so the warning, /lsp, and the tool all show it.
			const raw = client.error ?? failureOf(error);
			startFailures.set(key, describeStartFailure(raw, target.command, target.plugin?.pluginName));
			return undefined;
		}
	};

	/**
	 * Consent for a built-in server that runs the project's own code
	 * (trust.ts): trusted project → start; otherwise ask once per project in an
	 * interactive session, and with no UI or a "no" leave it off with a
	 * not-started failure the one-time notice and /lsp report.
	 */
	const trustGate = createLspTrustGate({ projectRoot: (dir) => findRepoRoot(dir) ?? dir });
	const projectCodeAllowed = async (target: ResolvedTarget, ctx: ExtensionContext): Promise<boolean> => {
		if (target.plugin || target.fromProfile || !needsProjectTrust(target.command, sandboxConfigured())) return true;
		const why = lspResultText.projectCodeReason(target.command);
		const confirm = ctx.hasUI
			? async (root: string) =>
					(await ctx.ui.confirm(
						`Start ${target.command} in this project?`,
						`${target.command} ${why}. Allow it only for a project you trust.\n\nThe answer for ${root} is remembered; /lsp trust allows it later.`,
						{ signal: ctx.signal },
					)) === true
			: undefined;
		if (await trustGate.allowed(target.root, confirm, ctx.signal)) return true;
		if (ctx.signal?.aborted) return false;
		startFailures.set(target.key, { kind: "notTrusted", command: target.command });
		return false;
	};

	/** One-time notice per server key so a missing server doesn't degrade silently. */
	const reportFailureOnce = (target: ResolvedTarget, notify: (message: string) => void) => {
		const failure = startFailures.get(target.key);
		if (failure && !warned.has(target.key)) {
			warned.add(target.key);
			// Server errors run to paragraphs; the transcript gets one line and
			// /lsp keeps the full status. The cap leaves room for a full
			// missing-binary line including its install command.
			const brief = lspResultText.failure(failure).split("\n")[0].replace(/\s+/g, " ").trim();
			const capped = cutPlainText(brief, 160);
			notify(`LSP unavailable for ${target.languageId}: ${capped} (/lsp for status)`);
		}
	};

	/** One-time notice when plugin LSP configs were invalid or collided. */
	const reportRoutingIssuesOnce = (ctx: ExtensionContext) => {
		const { collisions, diagnostics } = pluginRouting(ctx.cwd);
		if ((collisions.length === 0 && diagnostics.length === 0) || warned.has("plugin:routing")) return;
		warned.add("plugin:routing");
		if (!ctx.hasUI) return;
		const lines = [...diagnostics, ...collisions].slice(0, 4);
		ctx.ui.notify(`Plugin LSP config issues (/lsp for the full list):\n${lines.join("\n")}`, "warning");
	};

	/** All servers' current diagnostics, merged per document uri. */
	const mergedDiagnostics = (): Map<string, LspDiagnostic[]> => {
		const merged = new Map<string, LspDiagnostic[]>();
		for (const [key, client] of clients) {
			const hints = clientHints.get(key);
			for (const [uri, served] of client.allDiagnostics()) {
				// Tagged with the server's hint here, where which server sent it is still known.
				const list = withFixHints(served, hints);
				const existing = merged.get(uri);
				merged.set(uri, existing ? [...existing, ...list] : list);
			}
		}
		return merged;
	};

	// tool_result fires on EVERY tool call; re-fingerprinting all delivered
	// diagnostics each round is pure waste when nothing republished. -1 forces
	// a scan (used after clear-on-edit, where cached diagnostics become
	// deliverable again without a new publish).
	let lastPublishTally = 0;
	/** Edited files and documents re-sent or closed during refresh can surface diagnostics again. */
	const markChanged = (uris: readonly string[]) => {
		if (uris.length === 0) return;
		for (const uri of uris) tracker.clear(uri);
		lastPublishTally = -1;
	};

	/** Format the pending delta and commit it as delivered; undefined when clean. */
	const takePendingDelta = (cwd: string): string | undefined => {
		if (clients.size === 0) return undefined;
		const tally = [...clients.values()].reduce((sum, client) => sum + client.publishCount, 0);
		if (tally === lastPublishTally) return undefined;
		lastPublishTally = tally;
		const delta = computeDelta(mergedDiagnostics(), tracker);
		const block = formatNewDiagnostics(delta, cwd);
		if (!block) return undefined;
		markDelivered(delta, tracker);
		return block;
	};

	/**
	 * Queue the block where the model reads next. Raw (no `<system-reminder>`
	 * frame, as in Claude Code) and last-append: persisted as a pending entry,
	 * it rides the trailing tool result of the next request (the same mechanism
	 * as the file-tracker's per-round report); from `agent_start` it rides the
	 * message that opened the run.
	 */
	const queueNewDiagnostics = (text: string) => {
		pi.events.emit(REMINDER_CHANNEL, { text, placement: "last-append", raw: true } satisfies ReminderPayload);
	};

	pi.on("tool_result", async (event, ctx) => {
		// An edit/write is the one place a fresh publish can be usefully provoked:
		// sync the file, await the server's next publish, and reset the file's
		// delivered-set so a reintroduced issue resurfaces.
		if (!event.isError && (event.toolName === "edit" || event.toolName === "write")) {
			const raw = (event.input as { path?: unknown }).path;
			if (typeof raw === "string") {
				// One absolute spelling for everything below: the server key (root),
				// the delivered-set URI and the diagnostics request. A relative path
				// used to yield root `.` and a URI keyed on process.cwd(), so one file
				// could end up on a second server instance (findings §23).
				const path = absoluteFrom(ctx.cwd, raw);
				const target = resolveTarget(path, ctx.cwd);
				reportRoutingIssuesOnce(ctx);
				if (target) {
					// withKeepAlive: in a one-shot run this await can be the only
					// pending work, and everything the client holds is unref'd —
					// without a ref the loop drains and pi exits mid-tool (keep-alive.ts).
					await withKeepAlive(async () => {
						const client = await clientFor(target, ctx);
						if (client) {
							const refreshed = target.builtinServerId === "typescript" ? client.refreshOpenFiles(path) : [];
							markChanged([pathToUri(path), ...refreshed]);
							// Diagnostics after an edit are best effort. The file may already be gone.
							await client.getDiagnostics(path, target.languageId).catch(() => {});
						} else {
							reportFailureOnce(target, (message) => {
								if (ctx.hasUI) ctx.ui.notify(message, "warning");
							});
						}
					});
				}
			}
		}

		// Every tool round drains whatever is newly known — including dependents
		// of an earlier edit whose diagnostics arrived while other tools ran.
		// Diagnostics never wake an idle agent: a one-shot waits for the next
		// request, whoever opens it.
		const block = takePendingDelta(ctx.cwd);
		if (block) queueNewDiagnostics(block);
	});

	// Diagnostics that finished publishing while the agent was idle (session
	// resume, a server still typechecking after the turn ended) ride the message
	// that opens the next run. `agent_start`, not `before_agent_start`: pi emits
	// the latter only from `prompt()`, so a run a harness notification opened
	// (a `/loop` tick, an agent report) never fired it (STEERING-REVIEW H1).
	pi.on("agent_start", (_event, ctx) => {
		const block = takePendingDelta(ctx.cwd);
		if (block) queueNewDiagnostics(block);
	});

	pi.registerTool({
		name: "lsp_diagnostics",
		label: "Diagnostics",
		...toolRenderers("Diagnostics"),
		description: text.description,
		parameters: Type.Object({
			path: Type.String({ description: text.params.path }),
			severity: Type.Optional(StringEnum(["error", "warning", "all"] as const, { description: text.params.severity })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const path = absoluteFrom(ctx.cwd, params.path);
			const target = resolveTarget(path, ctx.cwd);
			// One keep-alive spans both awaits (same pattern as the tool_result hook).
			const fetched = target
				? await withKeepAlive(async () => {
						const client = await clientFor(target, ctx, target.builtinServerId === "typescript");
						if (!client) return undefined;
						// Other open files may have changed on disk since they were
						// sent, and the answer for this one can depend on them.
						markChanged(client.refreshOpenFiles(path));
						try {
							return { all: await client.getDiagnostics(path, target.languageId) };
						} catch (error) {
							if (error instanceof Error) error.message = lspResultText.diagnostics.readError(error as NodeJS.ErrnoException);
							throw error;
						}
					})
				: undefined;
			if (ctx.signal?.aborted) {
				return { content: [{ type: "text", text: lspResultText.cancelled }], details: { available: false }, isError: true };
			}
			if (!target || !fetched) {
				const failure = target ? startFailures.get(target.key) : undefined;
				return {
					content: [
						{
							type: "text",
							text: failure
								? lspResultText.failure(failure)
								: target
									? lspResultText.noServer({ languageId: target.languageId, command: target.command, installHint: INSTALL_HINTS[target.command] })
									: lspResultText.notConfigured,
						},
					],
					details: { available: false },
					// A language was recognised but its server is unavailable/failed —
					// that is an error, not a clean "no diagnostics". Only a genuinely
					// unsupported filetype (no match) is a non-error outcome.
					isError: Boolean(target),
				};
			}

			const { all } = fetched;
			// The model sees these in the tool result now; don't re-deliver them
			// as <new-diagnostics> on the next round.
			tracker.markDelivered(pathToUri(path), all.map(fingerprintDiagnostic));
			const filtered = filterDiagnostics(all, (params.severity ?? "all") as SeverityFilter);
			const relPath = relative(ctx.cwd, path) || path;
			return {
				content: [{ type: "text", text: formatDiagnostics(relPath, withFixHints(filtered, target.fixHints)) }],
				details: { count: filtered.length, languageId: target.languageId },
			};
		},
	});

	// A product extension's own request on a profile server's connection, and
	// its report of files changed on disk (request-channel.ts). A request needs
	// a live context to start the server, so it is refused before the
	// session's first event; a report never starts one.
	let liveCtx: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		liveCtx = ctx;
	});
	const declaredServer = (name: string): ResolvedLanguageServer => {
		const server = activeProfile().languageServers.find((candidate) => candidate.name === name);
		if (!server) throw new Error(`The profile declares no language server named "${name}".`);
		return server;
	};
	const answerRequest = async (request: LspRequestEvent): Promise<unknown> => {
		const ctx = liveCtx;
		if (!ctx) throw new Error("No session is running, so no language server can answer.");
		const server = declaredServer(request.server);
		const target = productTarget(server, absoluteFrom(ctx.cwd, request.file), ctx.cwd);
		return withKeepAlive(async () => {
			const client = await clientFor(target, ctx);
			if (!client) throw new Error(`The ${server.name} language server is not running: ${lspResultText.failure(startFailures.get(target.key) ?? { kind: "exitedQuietly" })}`);
			// The answer is about the files on disk: an open file the shell or
			// the user changed since it was sent must not be answered from the old copy.
			markChanged(client.refreshOpenFiles());
			return client.request(request.method, request.params, request.timeoutMs);
		});
	};
	pi.events.on(LSP_REQUEST_CHANNEL, (data) => {
		const request = data as LspRequestEvent;
		request.reply(answerRequest(request));
	});
	/** Synchronous, so a request the product sends next goes out after these notifications. */
	const applyReport = (report: LspFilesChangedEvent): void => {
		const server = declaredServer(report.server);
		const ctx = liveCtx;
		if (!ctx) return;
		const byClient = new Map<LspClient, DiskChange[]>();
		for (const change of report.changes) {
			const path = absoluteFrom(ctx.cwd, change.path);
			const client = clients.get(productTarget(server, path, ctx.cwd).key);
			// Not running, or still starting: it reads the disk when it starts.
			if (!client?.isRunning) continue;
			byClient.set(client, [...(byClient.get(client) ?? []), { path, type: change.type }]);
		}
		for (const [client, changes] of byClient) markChanged(client.applyDiskChanges(changes));
	};
	pi.events.on(LSP_FILES_CHANGED_CHANNEL, (data) => {
		const report = data as LspFilesChangedEvent;
		try {
			applyReport(report);
			report.reply(Promise.resolve());
		} catch (error) {
			report.reply(Promise.reject(error));
		}
	});

	registerLocalCommand(pi, "lsp", {
		description: "Show language server status: /lsp [trust]",
		argumentHint: "[trust]",
		getArgumentCompletions: () => [
			{ value: "trust", label: "let servers that run this project's code start here (rust-analyzer, jdtls)" },
		],
		handler: async (args, ctx) => {
			if (args.trim() === "trust") {
				const root = trustGate.trust(ctx.cwd);
				for (const [key, failure] of startFailures) {
					if (failure.kind === "notTrusted") {
						startFailures.delete(key);
						warned.delete(key);
					}
				}
				ctx.ui.notify(`Trusted ${root}: rust-analyzer and jdtls may start here. They run this project's build code.`, "info");
				return;
			}
			const lines = [...clients.entries()].map(
				([key, client]) => `${client.isRunning ? "running" : "stopped"} ${key} (${client.diagnosticsCount} diagnostics)`,
			);
			for (const [key, failure] of startFailures) lines.push(`failed  ${key}: ${lspResultText.failure(failure)}`);
			if (routing) {
				for (const line of routing.diagnostics) lines.push(`config  ${line}`);
				for (const line of routing.collisions) lines.push(`routing ${line}`);
			}
			ctx.ui.notify(lines.length ? lines.join("\n") : "No language servers started.", "info");
		},
	});

	pi.on("session_shutdown", async () => {
		// A product's request that settles after this must not start a server nothing will stop.
		liveCtx = undefined;
		await Promise.all([...clients.values()].map((client) => client.stop()));
		clients.clear();
	});

	deferBaseTool(pi.events, "lsp_diagnostics", ["diagnostics", "errors", "type error", "typecheck", "compile", "lint", "lsp"]);
}

export default feature("lsp", lspExtension);
