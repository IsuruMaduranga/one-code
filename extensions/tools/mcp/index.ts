/**
 * mcp extension — Model Context Protocol client, which pi deliberately omits.
 *
 * Servers are configured in Claude Code's format (`.mcp.json`, `~/.claude.json`)
 * and their tools are registered as `mcp__<server>__<tool>`, so existing Claude
 * Code MCP setups and permission rules work unchanged.
 *
 * Every MCP tool is registered deferred: a handful of servers can contribute
 * dozens of tools, and putting all those schemas in the system prompt is exactly
 * what `tool_search` exists to avoid.
 *
 * Servers are connected once per session (their tool lists are needed to
 * register anything) and closed on `session_shutdown`. In the interactive main
 * session the connect runs in the background so remote servers cannot delay
 * the prompt; one-shots and subagent children await it (findings §15).
 */

import { feature } from "../../lib/profile/feature.ts";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MCP_RESOURCE_TOOLS } from "../../lib/request/deferrable-tools.ts";
import { deferBaseTool, deferTool } from "../../lib/request/deferred.ts";
import { MCP_TOOLS_CHANNEL } from "../../lib/plugins/mcp-share.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { emptyToolResultContent } from "../../lib/request/empty-tool-result.ts";
import { toolRenderers } from "../../lib/ui/tui-render.ts";
import {
	callTool,
	close,
	type Connection,
	connect,
	type FailedConnection,
	isSessionExpired,
	isUnauthorized,
	mcpFailuresReminder,
	mcpInstructionsReminder,
	readResource,
	readResourceDir,
} from "./client.ts";
import { CONTEXT_ORDER, REMINDER_CHANNEL, RENDER_CHANNEL, type RenderRequest } from "../../lib/request/reminders.ts";
import { join } from "node:path";
import {
	MCP_STATUS_CHANNEL,
	MCP_STATUS_REQUEST_CHANNEL,
	type McpServerStatus,
	type McpStatusEvent,
} from "../../lib/plugins/mcp-status.ts";
import { defaultDiscoverRoots, discoverPlugins } from "../../lib/plugins/plugins.ts";
import { readDisabledMcpServers, setMcpServerDisabled } from "../../lib/plugins/mcp-overrides.ts";
import { boundedDockHeight, safeThemeBold, safeThemePaint, truncateLine } from "../../lib/ui/tui-render.ts";
import { authenticate as runOAuthFlow, silentProvider } from "./oauth/flow.ts";
import { hasStoredTokens } from "./oauth/store.ts";
import { mcpChangeNotices, mcpDelta, mcpFacts, type McpSnapshot, mcpStartupNotices } from "./announce.ts";
import { decodeMcpKey } from "./panel/keys.ts";
import { type McpEntry, type McpEntryStatus } from "./panel/model.ts";
import { renderMcpPanel, type McpPaint } from "./panel/render.ts";
import { applyMcpKey, initialMcpState, type McpEffect } from "./panel/state.ts";
import { whenAborted } from "../../lib/core/abort.ts";
import { sessionAlive } from "../../lib/notify/session-lifecycle.ts";
import { loadServers, mcpConfigFiles, mcpConfigWhere, type McpServer, noMcpServersMessage, piMcpConfigPaths, registeredMcpServers } from "./config.ts";
import { type McpFile, openSources, otherToolSettings } from "../../lib/profile/sources.ts";
import { approveMcpServers, type McpTrustDeps, persistApproval, projectRootOf, reconnectRefusal } from "./trust.ts";
import {
	capDescription,
	describeContent,
	describeResourceContents,
	jsonSchemaToTypeBox,
	type McpContentBlock,
	type McpResourceContents,
	namespacedToolLabel,
	namespacedToolName,
} from "./schema.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { canShowCustomUi, notifyRpcReadOnly } from "../../lib/notify/headless-output.ts";
import { relativeDisplayPath } from "../../lib/profile/paths.ts";
import { consentDialog, startupConsentReady } from "../../lib/consent/consent-dialogs.ts";
import { panelUi } from "../../lib/ui/panel-focus.ts";
import { requireText } from "../../lib/profile/profile.ts";
import { failureOf } from "./failure.ts";
import { mcpResultText, mcpResourcesResultText } from "./text.ts";
import { maxToolNameLength, namesOverLimit, WIDEST_TOOL_NAME_LENGTH } from "../../lib/request/tool-name-limit.ts";

/** Shared "server name not found" tool result for the resource read/list-dir tools. */
function unknownServerError(name: string) {
	return {
		content: [{ type: "text" as const, text: mcpResourcesResultText.unknownServer({ name }) }],
		details: {} as { server?: string; uri?: string },
		isError: true,
	};
}

/** pi's own `mcp.json` files, read because our `/mcp` replaces pi 0.99's built-in MCP (config.ts). */
const piMcpConfigs = (cwd: string) => piMcpConfigPaths(getAgentDir(), cwd, CONFIG_DIR_NAME);

function mcpExtension(pi: ExtensionAPI) {
	const text = requireText("mcp");
	// MCP tools register only once their server connects, so a resumed
	// session's earlier MCP calls had no renderer until then (forever, for a
	// server that never connects) and drew in pi's fallback: a bold name and
	// the arguments as JSON. Give an unregistered `mcp__` name the row its
	// connected tool would get. pi 1.0.1 added the resolver.
	const fallbackRows = new Map<string, ReturnType<typeof toolRenderers>>();
	pi.registerToolRenderer?.((name, next) => {
		const registered = next();
		if (registered) return registered;
		const label = namespacedToolLabel(name);
		if (!label) return undefined;
		let rows = fallbackRows.get(name);
		if (!rows) fallbackRows.set(name, (rows = toolRenderers(label)));
		return rows;
	});
	const connections = new Map<string, Connection>();
	let failures: FailedConnection[] = [];
	const registered = new Map<string, { server: string; tool: string }>();
	let servers: McpServer[] = [];
	// http servers that returned a 401 with no stored tokens — authNeeded via OAuth,
	// distinct from a missing-env authNeeded (which Authenticate cannot fix).
	const oauthNeeded = new Set<string>();
	// Servers the user disabled (persisted in ~/.onecode) — discovered but not connected.
	let disabledNames = new Set<string>();
	// Project .mcp.json servers withheld this session (no consent yet, declined,
	// or disabled via Claude Code's disabledMcpjsonServers) — listed, not connected.
	const withheldNames = new Map<string, string>();
	// Config file paths contributed by plugins, so the panel can group them.
	let pluginConfigPaths = new Set<string>();
	/** Another tool's MCP files (the source view's `mcpFiles`) as of the last load: each one's scope and its name from the working directory. */
	let mcpFiles = new Map<string, { scope: McpFile["scope"]; shown: string }>();
	// pi 0.99's registry of servers other extensions register; absent on older pi.
	// Registered after the session started: our servers are read once per session.
	pi.on("mcp_servers_change", (_event, ctx) => {
		const text = "An extension changed its MCP servers; run /reload to connect the change.";
		if (ctx.hasUI) ctx.ui.notify(text, "info");
		else process.stderr.write(`${text}\n`);
	});
	const home = os.homedir();
	// Live tool definitions, shared with in-process subagents so they reach MCP
	// through these same open connections instead of connecting their own.
	const sharedTools: ToolDefinition[] = [];

	/**
	 * Where oversized results are persisted — the session dir, matching Claude
	 * Code's `<session-dir>/tool-results/<id>.txt`. A session-less run (`--no-session`)
	 * has no such dir, so a temp folder serves; the model gets the path either way.
	 */
	const resultsDir = (ctx: ExtensionContext | undefined): string => sessionResultsDir(ctx);

	/** The API of the session's model, for naming in /mcp the tools its provider refuses; unknown until a session starts. */
	let modelApi: string | undefined;
	pi.on("model_select", (event) => {
		modelApi = (event as { model?: { api?: string } }).model?.api ?? modelApi;
	});

	const registerToolsFor = (connection: Connection) => {
		// Names other extensions own, read once per batch (getAllTools builds every definition).
		let taken: Set<string> | undefined;
		for (const tool of connection.tools) {
			const name = namespacedToolName(connection.server.name, tool.name);
			// No provider takes a name over the widest limit, and a deferred
			// definition rides every request where the provider defers natively,
			// so one such name would fail every turn: leave it out with a reason in
			// /mcp. A name within it but over the current model's limit (64 on the
			// OpenAI family) is registered: the model can change, and tool-search
			// keeps it out of the active set while the model's provider refuses it
			// (lib/request/tool-name-limit.ts).
			if (name.length > WIDEST_TOOL_NAME_LENGTH) {
				failures.push({
					server: connection.server,
					error: mcpResultText.failure({ kind: "nameTooLong", tool: tool.name, length: name.length, max: WIDEST_TOOL_NAME_LENGTH }),
				});
				continue;
			}
			const owner = registered.get(name);
			// An unchanged tool on reconnect keeps its exact definition and loaded
			// state. Only a different raw server/tool pair is a name collision.
			if (owner?.server === connection.server.name && owner.tool === tool.name) continue;
			if (owner || (taken ??= new Set(pi.getAllTools().map((existing) => existing.name))).has(name)) {
				// Two tools sanitise to one name (`a.b` and `a_b`, or a server
				// reconnecting under a stale registration). Skipping silently would
				// make the second tool unreachable with no trace; record it where
				// the connection summary reports it.
				failures.push({
					server: connection.server,
					error: mcpResultText.failure({ kind: "nameTaken", tool: tool.name, name }),
				});
				continue;
			}
			registered.set(name, { server: connection.server.name, tool: tool.name });

			const def: ToolDefinition = {
				name,
				label: `${connection.server.name}: ${tool.name}`,
				...toolRenderers(`${connection.server.name}: ${tool.name}`),
				description: capDescription(tool.description) ?? mcpResultText.tool.description({ server: connection.server.name, tool: tool.name }),
				parameters: jsonSchemaToTypeBox(tool.inputSchema),
				async execute(toolCallId, params, signal, _onUpdate, ctx) {
					const live = connections.get(connection.server.name);
					if (!live) {
						return {
							content: [{ type: "text", text: mcpResultText.tool.notConnected(connection.server.name) }],
							details: {} as Record<string, unknown>,
							isError: true,
						};
					}
					try {
						// Checked on each connection the call goes to: a server that restarted may have changed the tool.
						const result = await onSession(live, signal, async (session) => {
							const current = session.tools.find((candidate) => candidate.name === tool.name);
							if (current && isDeepStrictEqual(current.inputSchema, tool.inputSchema)) return callTool(session, tool.name, (params ?? {}) as Record<string, unknown>, signal);
							return current ? mcpResultText.tool.schemaChanged(name) : mcpResultText.tool.gone({ server: connection.server.name, tool: tool.name });
						});
						if (typeof result === "string") return { content: [{ type: "text", text: result }], details: {} as Record<string, unknown>, isError: true };
						const { text: contentText, images } = describeContent(result.content as McpContentBlock[] | undefined, connection.server.name);
						const structuredText = result.structuredContent !== undefined ? JSON.stringify(result.structuredContent, null, 2) : "";
						const body = [contentText, structuredText].filter(Boolean).join("\n");
						const content = [
							...(body ? [{ type: "text" as const, text: persistIfLarge(body, { dir: resultsDir(ctx), id: toolCallId }) }] : []),
							...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
						];
						return {
							content: emptyToolResultContent(content, name) ?? content,
							details: { server: connection.server.name, tool: tool.name } as Record<string, unknown>,
							isError: result.isError === true,
						};
					} catch (error) {
						return {
							content: [{ type: "text", text: mcpResultText.tool.callFailed((error as Error).message) }],
							details: { server: connection.server.name, tool: tool.name } as Record<string, unknown>,
							isError: true,
						};
					}
				},
			};
			pi.registerTool(def);
			sharedTools.push(def);

			// Deferred: the model discovers these through tool_search.
			deferTool(pi.events, { name, keywords: [connection.server.name, tool.name.replace(/[_-]/g, " "), "mcp"] });
		}
		// Publish the live set so in-process subagents can share these connections.
		if (sharedTools.length > 0) pi.events.emit(MCP_TOOLS_CHANNEL, { tools: [...sharedTools] });
	};

	/** Resolves when every configured server has connected or failed. */
	let connecting: Promise<void> | undefined;
	let connectSettled = false;
	// False after session_shutdown: every pi.* call throws from then on (lib/notify/session-lifecycle.ts).
	const alive = sessionAlive(pi);

	/** The calls each connection is still answering. */
	const running = new WeakMap<Connection, Set<Promise<unknown>>>();
	const tracked = <T>(connection: Connection, call: Promise<T>): Promise<T> => {
		const calls = running.get(connection) ?? new Set();
		running.set(connection, calls.add(call));
		const done = () => void calls.delete(call);
		call.then(done, done);
		return call;
	};
	/** Close a replaced connection once the calls it is still answering have ended: closing it fails them, and a call may not be safe to repeat. */
	const retire = async (connection: Connection): Promise<void> => {
		connection.closing = true;
		const end = () => close(connection);
		pendingCloses.add(end);
		await Promise.allSettled(running.get(connection) ?? []);
		pendingCloses.delete(end);
		await end();
	};

	/**
	 * Connect one server, updating the live maps. Prior failure/authNeeded state
	 * for the server is cleared first, so this doubles as the reconnect path.
	 *   - An http server with stored OAuth tokens connects with the silent
	 *     provider (refreshing as needed); without tokens it connects with NO
	 *     provider so a 401 throws instead of popping a browser at startup.
	 *   - A 401 from an http server marks it authNeeded (OAuth); any other error
	 *     is a hard failure.
	 */
	/**
	 * Record a freshly established connection as the live one for its server:
	 * clear stale failure/authNeeded state, register its tools (and resource
	 * tools), and surface any listTools warnings. The single "now connected"
	 * path — both connectOne and the OAuth flow route through it, so neither can
	 * drift (e.g. drop the warnings step).
	 */
	const adoptConnection = (server: McpServer, connection: Connection): void => {
		failures = failures.filter((f) => f.server.name !== server.name);
		oauthNeeded.delete(server.name);
		// Two connects for one server can overlap (a Reconnect or an Authenticate
		// while the startup connect is still answering): the one replaced here is
		// closed, or its server would run until the process exits.
		const replaced = connections.get(server.name);
		if (replaced && replaced !== connection) void retire(replaced);
		connections.set(server.name, connection);
		// A server that dies (or drops the HTTP session) mid-session must not keep
		// reading "connected" with a stale tool count; its tools stay registered
		// and answer "not connected" until Reconnect in /mcp.
		connection.client.onclose = () => {
			if (connection.closing || !alive()) return;
			if (connections.get(server.name) !== connection) return;
			connections.delete(server.name);
			const tail = connection.stderrTail();
			failures.push({ server, error: mcpResultText.failure({ kind: "closedByServer", ...(tail ? { stderr: tail.slice(-1_000) } : {}) }) });
			emitInstructions();
		};
		let previousTools = connection.tools;
		connection.onToolsChanged = (failure) => {
			if (!alive() || connection.closing || connections.get(server.name) !== connection) return;
			if (failure) {
				const error = mcpResultText.failure(failure);
				failures.push({ server, error });
				pi.events.emit(REMINDER_CHANNEL, { text: mcpResultText.notices.refreshFailed({ server: server.name, failure: error }) });
				return;
			}
			const unavailable = previousTools.filter((old) => {
				const current = connection.tools.find((tool) => tool.name === old.name);
				return !current || !isDeepStrictEqual(current.inputSchema, old.inputSchema);
			});
			previousTools = connection.tools;
			registerToolsFor(connection);
			if (unavailable.length > 0) {
				pi.events.emit(REMINDER_CHANNEL, {
					text: mcpResultText.notices.toolsChanged({ server: server.name, tools: unavailable.map((tool) => namespacedToolName(server.name, tool.name)) }),
				});
			}
		};
		registerToolsFor(connection);
		for (const warning of connection.warnings) failures.push({ server, error: mcpResultText.failure(warning) });
		if (connection.resources.length > 0 || connection.resourceTemplates?.length) registerResourceTools();
	};

	/** Servers with a connect in flight (startup, a reconnect, an authenticate): not dropped while it runs. */
	const connectingNames = new Set<string>();
	// Keep each transport's close operation available through discovery and adoption.
	const pendingCloses = new Set<() => Promise<void>>();
	// A reopened /mcp panel can disable a server while its original sign-in is pending.
	const signIns = new Map<string, () => Promise<void>>();
	const connectOne = async (server: McpServer): Promise<void> => {
		failures = failures.filter((f) => f.server.name !== server.name);
		oauthNeeded.delete(server.name);
		const provider = server.kind === "http" && hasStoredTokens(server) ? silentProvider(server) : undefined;
		connectingNames.add(server.name);
		let closeOpening: (() => Promise<void>) | undefined;
		try {
			const connection = await connect(server, provider, (closeTransport) => {
				if (!alive()) throw new Error("MCP session ended before connecting");
				if (disabledNames.has(server.name)) throw new Error("MCP server disabled before connecting");
				closeOpening = closeTransport;
				pendingCloses.add(closeTransport);
			});
			if (!alive() || disabledNames.has(server.name)) {
				await close(connection);
				return;
			}
			adoptConnection(server, connection);
		} catch (error) {
			if (!alive() || disabledNames.has(server.name)) return;
			if (server.kind === "http" && isUnauthorized(error)) oauthNeeded.add(server.name);
			else failures.push({ server, error: mcpResultText.failure(failureOf(error)) });
		} finally {
			if (closeOpening) pendingCloses.delete(closeOpening);
			connectingNames.delete(server.name);
		}
	};

	/**
	 * Tell the MODEL about the servers, the way Claude Code does (findings §14):
	 * each connected server's own usage instructions (its initialize result), and
	 * which servers failed — otherwise it concludes the tools do not exist or the
	 * user has no access instead of reporting a connection failure the user can
	 * fix (review M4). Re-run on every connect, close, reconnect, authenticate,
	 * enable and disable. The two first-prepend blocks are live state: what an
	 * epoch's message 1 says. Inside an epoch the render step below announces
	 * only what changed since the epoch told it (./announce.ts).
	 */
	const liveSnapshot = (): McpSnapshot => ({
		connected: [...connections.values()].map((c) => ({ name: c.server.name, instructions: c.instructions })),
		failed: failures.filter((f) => !connections.has(f.server.name)).map((f) => ({ name: f.server.name, error: f.error })),
	});
	const emitInstructions = () => {
		const live = [...connections.values()];
		const snapshot = liveSnapshot();
		if (snapshot.failed.length === 0) {
			pi.events.emit(REMINDER_CHANNEL, { key: "mcp-failures", text: "", remove: true });
		} else {
			pi.events.emit(REMINDER_CHANNEL, {
				key: "mcp-failures",
				text: mcpFailuresReminder(snapshot.failed),
				placement: "first-prepend",
				order: CONTEXT_ORDER.mcp + 1,
				facts: mcpFacts({ connected: [], failed: snapshot.failed }),
			});
		}
		const instructions = mcpInstructionsReminder(live);
		if (instructions) {
			pi.events.emit(REMINDER_CHANNEL, {
				key: "mcp-instructions",
				text: instructions,
				placement: "first-prepend",
				order: CONTEXT_ORDER.mcp,
				facts: mcpFacts({ connected: snapshot.connected, failed: [] }),
			});
		} else {
			// No server has instructions anymore (e.g. the last one was disabled or
			// disconnected) — drop the stale block so an epoch does not tell the
			// model to use tools that are gone.
			pi.events.emit(REMINDER_CHANNEL, { key: "mcp-instructions", text: "", remove: true });
		}
	};
	// Inside an epoch, what changed since message 1 (or the last notice) rides
	// the request's tail, decided when the request goes out.
	pi.events.on(RENDER_CHANNEL, (data) => {
		const request = data as RenderRequest;
		if (request.epoch) return;
		const delta = mcpDelta(request.toldBlocks, liveSnapshot(), !connectSettled, connectingNames);
		const notices = mcpChangeNotices(delta);
		notices.forEach((text, i) => request.blocks.push({ text, ...(i === 0 ? { facts: delta.facts } : {}) }));
	});

	/**
	 * What the last config load warned about: files that failed to parse, and
	 * entries it skipped or reads another way. Shown once at startup, and kept
	 * for /mcp (its panel and its text forms), long after that notice is gone.
	 */
	let configNotes: string[] = [];

	/** Servers whose expired HTTP session is being reopened; parallel calls share one reconnect. */
	const reopening = new Map<string, Promise<void>>();
	const reopen = async (expired: Connection): Promise<void> => {
		const { server } = expired;
		await connectOne(server);
		if (!alive()) return;
		if (connections.get(server.name) === expired) {
			connections.delete(server.name);
			void retire(expired);
		}
		emitInstructions();
	};
	/** Send a request on a server's connection, once more on a new session when the server no longer knows this one. */
	const onSession = async <T>(connection: Connection, signal: AbortSignal | undefined, send: (connection: Connection) => Promise<T>): Promise<T> => {
		try {
			return await tracked(connection, send(connection));
		} catch (error) {
			const { name } = connection.server;
			if (!alive() || !isSessionExpired(connection, error)) throw error;
			if (connections.get(name) === connection) {
				const work = reopening.get(name) ?? reopen(connection).finally(() => reopening.delete(name));
				reopening.set(name, work);
				await new Promise<void>((resolve, reject) => {
					const detach = whenAborted(signal, () => reject(signal?.reason));
					work.then(resolve, reject).finally(detach);
				});
			}
			const next = connections.get(name);
			if (!next || next === connection) throw error;
			return tracked(next, send(next));
		}
	};

	/** How the consent check asks, tells and records a "No", for startup and for Reconnect alike. */
	const consentDeps = (ctx: ExtensionContext): McpTrustDeps => ({
		hasUI: ctx.hasUI,
		select: (title, options) => consentDialog(pi.events, (signal) => ctx.ui.select(title, options, { signal })),
		notify: (message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else process.stderr.write(`${message}\n`);
		},
		disable: (server) => {
			setMcpServerDisabled(server.name, true, "project", ctx.cwd, home);
			disabledNames.add(server.name);
		},
	});

	const connectAll = async (ctx: ExtensionContext) => {
		const plugins = discoverPlugins(defaultDiscoverRoots(getAgentDir(), ctx.cwd));
		pluginConfigPaths = new Set(plugins.mcpConfigs);
		mcpFiles = new Map(mcpConfigFiles(ctx.cwd, home).map((file) => [file.path, { scope: file.scope, shown: relativeDisplayPath(ctx.cwd, file.path) }]));
		const configErrors: string[] = [];
		const notes: string[] = [];
		servers = loadServers(ctx.cwd, home, process.env, [...pluginConfigPaths], {
			plugins: plugins.mcpConfigPlugins,
			onError: (path, message) => configErrors.push(`${path}: ${message}`),
			piConfigs: piMcpConfigs(ctx.cwd),
			onNote: (message) => notes.push(message),
			registered: registeredMcpServers(pi),
		});
		configNotes = [
			...(configErrors.length > 0 ? [`MCP config could not be parsed (ignored): ${configErrors.join("; ")}`] : []),
			...notes,
		];
		for (const text of configNotes) {
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			else process.stderr.write(`${text}\n`);
		}
		disabledNames = readDisabledMcpServers(ctx.cwd, home);
		// With no server configured there is nothing to connect; a resumed epoch
		// that told the model about one hears that it dropped at render time.
		if (servers.length === 0) return;

		// Disabled servers are listed but never connected; a server with an unset
		// credential env var stays "needs authentication" and is not attempted
		// (connecting with an empty token fails confusingly). A project .mcp.json
		// server needs the user's consent first (trust.ts — a cloned repo must not
		// run commands at startup). Everything else connects.
		const candidates = servers.filter((server) => !disabledNames.has(server.name) && !server.missingEnv?.length);
		// Reserve the modal position before the asynchronous policy read, so the
		// external-includes dialog cannot jump ahead of MCP's startup consent.
		const consent = await consentDialog(pi.events, (signal) => approveMcpServers(candidates, pluginConfigPaths, ctx.cwd, home, {
			...consentDeps(ctx),
			select: (title, options) => ctx.ui.select(title, options, { signal }),
		}));
		if (!consent || !alive()) return;
		withheldNames.clear();
		for (const { server, reason } of consent.withheld) {
			withheldNames.set(
				server.name,
				reason === "disabled-by-settings"
					? `disabled by disabledMcpjsonServers in ${otherToolSettings()}`
					: reason === "declined"
						? "not approved this session (project .mcp.json)"
						: "not approved (project .mcp.json; approve in an interactive session)",
			);
		}
		await Promise.all(consent.approved.map(connectOne));

		if (!alive()) return;

		// Warnings from servers that did connect are shown in /mcp, not as failures.
		const failed = failures.filter((f) => !connections.has(f.server.name));
		if (ctx.hasUI) {
			// Needs auth: an OAuth sign-in, or a credential variable that is not set (never attempted).
			const needsAuth = new Set([...oauthNeeded, ...servers.filter((server) => !disabledNames.has(server.name) && server.missingEnv?.length).map((server) => server.name)]).size;
			for (const text of mcpStartupNotices(new Set(failed.map((f) => f.server.name)).size, needsAuth)) ctx.ui.notify(text, "warning");
		} else if (failed.length > 0) {
			// Headless runs have no /mcp, so they keep each server's error on stderr.
			process.stderr.write(`${failed.map((f) => `MCP server "${f.server.name}" failed: ${f.error}`).join("\n")}\n`);
		}

		emitInstructions();
	};

	let resourceToolsRegistered = false;
	const registerResourceTools = () => {
		if (resourceToolsRegistered) return;
		resourceToolsRegistered = true;

		const registerResourceTool: ExtensionAPI["registerTool"] = (definition) => {
			pi.registerTool(definition);
			sharedTools.push(definition as ToolDefinition);
		};

		registerResourceTool({
			name: "list_mcp_resources",
			label: "MCP Resources",
			...toolRenderers("MCP Resources"),
			description: text.resources.descriptions.list_mcp_resources,
			parameters: Type.Object({
				server: Type.Optional(Type.String({ description: text.resources.params.list.server })),
			}),
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				// A bad `server` name must not read back as "this server has zero
				// resources" — validate it like read_mcp_resource does, else a typo
				// looks like an empty (but real) server.
				if (params.server && !connections.has(params.server)) {
					return {
						content: [{ type: "text", text: mcpResourcesResultText.unknownServer({ name: params.server, connected: [...connections.keys()] }) }],
						details: { count: 0 },
						isError: true,
					};
				}
				const lines: string[] = [];
				for (const connection of connections.values()) {
					if (params.server && connection.server.name !== params.server) continue;
					const server = connection.server.name;
					for (const resource of connection.resources) {
						lines.push(mcpResourcesResultText.line({ server, uri: resource.uri, name: resource.name, description: resource.description, template: false }));
					}
					for (const template of connection.resourceTemplates ?? []) {
						lines.push(mcpResourcesResultText.line({ server, uri: template.uriTemplate, name: template.name, description: template.description, template: true }));
					}
				}
				return {
					content: [
						{
							type: "text",
							text: lines.length ? persistIfLarge(lines.join("\n"), { dir: resultsDir(ctx), id: toolCallId }) : mcpResourcesResultText.none,
						},
					],
					details: { count: lines.length },
				};
			},
		});

		registerResourceTool({
			name: "read_mcp_resource",
			label: "Read MCP Resource",
			...toolRenderers("Read MCP Resource"),
			description: text.resources.descriptions.read_mcp_resource,
			parameters: Type.Object({
				server: Type.String({ description: text.resources.params.read.server }),
				uri: Type.String({ description: text.resources.params.read.uri }),
			}),
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				const connection = connections.get(params.server);
				if (!connection) return unknownServerError(params.server);
				try {
					const result = await onSession(connection, signal, (session) => readResource(session, params.uri, signal));
					const body = describeResourceContents(result.contents as McpResourceContents[] | undefined) || JSON.stringify({ contents: result.contents ?? [] });
					return {
						content: [
							{
								type: "text",
								text: persistIfLarge(body, { dir: resultsDir(ctx), id: toolCallId }),
							},
						],
						details: { server: params.server, uri: params.uri },
					};
				} catch (error) {
					return {
						content: [{ type: "text", text: mcpResourcesResultText.readFailed({ uri: params.uri, osMessage: (error as Error).message }) }],
						details: { server: params.server, uri: params.uri },
						isError: true,
					};
				}
			},
		});

		registerResourceTool({
			name: "read_mcp_resource_dir",
			label: "List MCP Resource Directory",
			...toolRenderers("List MCP Resource Directory"),
			description: text.resources.descriptions.read_mcp_resource_dir,
			parameters: Type.Object({
				server: Type.String({ description: text.resources.params.dir.server }),
				uri: Type.String({ description: text.resources.params.dir.uri }),
			}),
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				const connection = connections.get(params.server);
				if (!connection) return unknownServerError(params.server);
				try {
					const result = await onSession(connection, signal, (session) => readResourceDir(session, params.uri, signal));
					const entries = (result.resources ?? result.entries ?? []) as Array<{ uri?: string; name?: string; mimeType?: string }>;
					const lines = entries.map((e) => mcpResourcesResultText.directoryEntry({ uri: e.uri, name: e.name, mimeType: e.mimeType }));
					return {
						content: [
							{
								type: "text",
								text: lines.length ? persistIfLarge(lines.join("\n"), { dir: resultsDir(ctx), id: toolCallId }) : mcpResourcesResultText.directoryEmpty,
							},
						],
						details: { server: params.server, uri: params.uri },
					};
				} catch (error) {
					return {
						content: [{ type: "text", text: mcpResourcesResultText.directoryFailed({ uri: params.uri, osMessage: (error as Error).message }) }],
						details: { server: params.server, uri: params.uri },
						isError: true,
					};
				}
			},
		});

		for (const name of MCP_RESOURCE_TOOLS) {
			deferBaseTool(pi.events, name, text.resources.searchKeywords);
		}
		pi.events.emit(MCP_TOOLS_CHANNEL, { tools: [...sharedTools] });
	};

	pi.on("session_start", async (_event, ctx) => {
		// RPC's new_session emits session_start twice on the same instance
		// (lib/notify/session-lifecycle.ts): connect once. A second connect
		// replaced each connection in `connections`, and the replaced one was
		// never closed, so its server ran until the process exited.
		modelApi = (ctx.model as { api?: string } | undefined)?.api ?? modelApi;
		if (connecting) {
			if (!ctx.hasUI) await connecting;
			return;
		}
		// pi awaits session_start handlers serially before the prompt opens, and
		// remote servers take seconds to answer — awaiting here was the entire
		// "slow startup" (4.9s → 0.24s measured, findings §15). In the interactive
		// main session the connect runs in the background: tools register as each
		// server answers (tool_search handles late defers), and /mcp shows
		// "connecting" until it settles. Print-mode one-shots and subagent RPC
		// children still await — their single turn starts immediately and would
		// race past tools that are not registered yet.
		connecting = connectAll(ctx).catch((error) => {
			// A rejection here would otherwise be an unhandled-promise crash in
			// the background path; per-server failures are already collected in
			// `failures`, so this only catches setup bugs — surface them loud.
			if (ctx.hasUI) ctx.ui.notify(`MCP startup failed: ${(error as Error).message}`, "error");
		});
		// The external-includes question follows the startup hooks/MCP consent,
		// but does not wait for slow server connections.
		startupConsentReady(pi.events);
		connecting.finally(() => {
			connectSettled = true;
			// The session may be gone by now (/clear while a remote server was still
			// answering): pi's API throws from assertActive after session_shutdown,
			// and from a promise continuation that is an uncaught exception that
			// killed the process (STEERING-REVIEW-2026-09-05 H3, measured).
			if (!alive()) return;
			// Final publish, marked settled — emitted even with zero servers/tools so
			// a consumer that spawns children early (subagents) can stop waiting for
			// late-connecting servers instead of snapshotting an empty set forever.
			pi.events.emit(MCP_TOOLS_CHANNEL, { tools: [...sharedTools], settled: true });
		});
		if (!ctx.hasUI) {
			await connecting;
		}
	});

	pi.on("session_shutdown", async () => {
		const pending = [...pendingCloses, ...signIns.values()];
		await Promise.all([...pending.map((end) => end()), ...Array.from(connections.values(), close)]);
		connections.clear();
	});

	/** A note naming the first of a connection's tools the current model's provider refuses (tool-search keeps them inactive), or undefined. */
	const overLimitNote = (connection: Connection): string | undefined => {
		const byName = new Map(connection.tools.map((tool) => [namespacedToolName(connection.server.name, tool.name), tool.name]));
		const [name] = namesOverLimit([...byName.keys()].filter((candidate) => registered.get(candidate)?.server === connection.server.name), modelApi);
		if (name === undefined) return undefined;
		return mcpResultText.failure({ kind: "nameOverModelLimit", tool: byName.get(name) ?? name, length: name.length, max: maxToolNameLength(modelApi) });
	};

	// Single source of truth for a server's status, shared by the /plugins status
	// snapshot, the /mcp panel entries, and the text fallback.
	const deriveStatus = (server: McpServer): { status: McpEntryStatus; detail?: string; toolCount?: number } => {
		if (disabledNames.has(server.name)) return { status: "disabled" };
		const withheld = withheldNames.get(server.name);
		if (withheld) return { status: "disabled", detail: withheld };
		const connection = connections.get(server.name);
		if (connection) {
			// A server can connect yet warn (e.g. listTools/listResources failed);
			// adoptConnection files those under `failures`. Surface it so the warning
			// isn't collected-but-invisible.
			const warning = failures.find((f) => f.server.name === server.name)?.error ?? overLimitNote(connection);
			return { status: "connected", toolCount: connection.tools.length, detail: warning };
		}
		if (oauthNeeded.has(server.name)) return { status: "authNeeded" };
		if (server.missingEnv?.length) {
			return { status: "authNeeded", detail: `${server.missingEnv.join(", ")} not set in the environment` };
		}
		const failure = failures.find((f) => f.server.name === server.name);
		if (failure) return { status: "failed", detail: failure.error };
		return connectSettled ? { status: "failed", detail: "not connected" } : { status: "connecting" };
	};

	// The /plugins panel can't import this extension's state (jiti gives every
	// extension its own module instance), and the bus doesn't replay — so it
	// asks: a request event answered with a status snapshot.
	const buildStatusSnapshot = (): McpServerStatus[] =>
		servers.map((server) => {
			const { status, detail, toolCount } = deriveStatus(server);
			return { name: server.name, status, detail, toolCount, source: server.source };
		});

	pi.events.on(MCP_STATUS_REQUEST_CHANNEL, () => {
		pi.events.emit(MCP_STATUS_CHANNEL, { servers: buildStatusSnapshot(), settled: connectSettled } satisfies McpStatusEvent);
	});

	// --- /mcp panel ------------------------------------------------------------

	const shorten = (p: string) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);

	// One place that turns a server's config source into its display group, sort
	// rank, config-location label, and disable-persistence scope — so the four
	// can't drift apart. Plugin servers persist at project scope (mcp-overrides
	// has no plugin scope; per-repo is the right default for a plugin).
	interface Provenance {
		rank: number;
		group: string;
		configLocation: string;
		scope: "user" | "project";
	}
	const classify = (server: McpServer): Provenance => {
		if (pluginConfigPaths.has(server.source)) {
			return { rank: 3, group: "Plugin MCPs", configLocation: "Plugin configuration", scope: "project" };
		}
		// Another tool's files (the source view's `mcpFiles`) by the scope it gives them.
		const file = mcpFiles.get(server.source);
		if (file?.scope === "user" || server.piOrigin === "user") {
			return { rank: 0, group: `User MCPs (${shorten(server.source)})`, configLocation: shorten(server.source), scope: "user" };
		}
		if (file?.scope === "local") {
			return { rank: 2, group: `Project MCPs (${file.shown})`, configLocation: shorten(server.source), scope: "project" };
		}
		if (server.piOrigin === "extension") {
			return { rank: 3, group: "Extension MCPs", configLocation: shorten(server.source), scope: "user" };
		}
		if (server.piOrigin === "project") {
			return { rank: 1, group: `Project MCPs (${join(CONFIG_DIR_NAME, "mcp.json")})`, configLocation: shorten(server.source), scope: "project" };
		}
		return { rank: 1, group: `Project MCPs (${shorten(server.source)})`, configLocation: shorten(server.source), scope: "project" };
	};

	const buildEntries = (): McpEntry[] =>
		servers
			.map((server) => {
				const { status, detail, toolCount } = deriveStatus(server);
				const { rank, group, configLocation } = classify(server);
				const canAuthenticate = server.kind === "http" && !server.missingEnv?.length;
				// Issue line for hard failures, for an env-missing authNeeded (so the user
				// sees which variable to set), and for a connected-but-warning server; an
				// OAuth authNeeded needs no issue — the Authenticate action speaks for itself.
				const issue =
					status === "failed" || status === "connected" || status === "disabled" || (status === "authNeeded" && !canAuthenticate)
						? detail
						: undefined;
				// Auth line shown on a failed http server (as Claude Code does), read
				// honestly from whether tokens are stored — not just "failed http".
				const authState =
					status === "failed" && server.kind === "http"
						? hasStoredTokens(server)
							? ("authenticated" as const)
							: ("notAuthenticated" as const)
						: undefined;
				const entry: McpEntry = {
					name: server.name,
					group,
					status,
					toolCount,
					issue,
					url: server.kind === "http" ? server.url : undefined,
					configLocation,
					authState,
					canAuthenticate,
				};
				return { entry, rank };
			})
			.sort((a, b) =>
				a.rank !== b.rank
					? a.rank - b.rank
					: a.entry.group === b.entry.group
						? a.entry.name.localeCompare(b.entry.name)
						: a.entry.group.localeCompare(b.entry.group),
			)
			.map((e) => e.entry);

	/** Bounded dock like /skills and /plugins — keeps the transcript visible above. */
	const MCP_PANEL_MAX_HEIGHT = 22;

	const openMcpPanel = async (ctx: ExtensionContext): Promise<void> => {
		await panelUi(pi.events, ctx.ui).custom<null>((tui, theme, _keybindings, done) => {
			const paint: McpPaint = { fg: safeThemePaint(theme), bold: safeThemeBold(theme) };
			const state = initialMcpState();
			let notices: string[] = [];
			const busy = new Set<string>();
			let cache: { width: number; lines: string[] } | undefined;
			// The entry list is derived from live connection state; build it once and
			// rebuild only when that state changes (an action lands, or the ticker
			// sees connects still settling) — never per render frame or per keystroke.
			let entries = buildEntries();
			const repaint = () => {
				cache = undefined;
				tui.requestRender();
			};
			const syncRepaint = () => {
				entries = buildEntries();
				repaint();
			};
			// Animate while connecting or an action is in flight; real changes repaint explicitly.
			const ticker = setInterval(() => {
				if (busy.size > 0 || !connectSettled) syncRepaint();
			}, 500);
			ticker.unref?.();

			// Message after a (re)connect attempt: silent on success, else name the
			// reason from the freshly derived status (auth vs a hard failure).
			const outcomeNotice = (server: McpServer): string[] => {
				const status = deriveStatus(server).status;
				if (status === "connected") return [];
				if (status === "authNeeded") return [`"${server.name}" needs authentication.`];
				return [`"${server.name}" could not connect.`];
			};

			const runReconnect = async (entry: McpEntry) => {
				const server = servers.find((s) => s.name === entry.name);
				if (!server || busy.has(entry.name)) return;
				const refusal = reconnectRefusal(server);
				if (refusal) {
					notices = [refusal];
					syncRepaint();
					return;
				}
				busy.add(entry.name);
				// Reconnect spawns the command again, so a project server needs the
				// same consent startup asked for (a stored or session approval
				// passes without a prompt).
				const consent = await approveMcpServers([server], pluginConfigPaths, ctx.cwd, home, consentDeps(ctx));
				if (consent.approved.length === 0) {
					busy.delete(entry.name);
					if (!alive()) return;
					notices = [`"${entry.name}" was not approved, so it was not reconnected.`];
					syncRepaint();
					return;
				}
				notices = [`Reconnecting to "${entry.name}"…`];
				syncRepaint();
				const existing = connections.get(entry.name);
				if (existing) {
					connections.delete(entry.name);
					await close(existing);
				}
				await connectOne(server);
				busy.delete(entry.name);
				// The session may have been replaced during the connect (an RPC
				// new_session while the panel was open): every pi.* call throws
				// then, and from a void'ed continuation that is an unhandled
				// rejection (LIFECYCLE-REVIEW-2026-09-06 L2).
				if (!alive()) return;
				emitInstructions();
				notices = outcomeNotice(server);
				syncRepaint();
			};

			const runDisable = async (entry: McpEntry) => {
				const server = servers.find((s) => s.name === entry.name);
				const cancelSignIn = signIns.get(entry.name);
				if (!server || (busy.has(entry.name) && !cancelSignIn)) return;
				setMcpServerDisabled(entry.name, true, classify(server).scope, ctx.cwd, home);
				disabledNames.add(entry.name);
				const existing = connections.get(entry.name);
				connections.delete(entry.name);
				const stopping = Promise.all([cancelSignIn?.(), existing && close(existing)]);
				state.detail = undefined;
				emitInstructions(); // drops the disabled server's instructions reminder
				notices = [`Disabled "${entry.name}". Its tools stay unavailable until re-enabled.`];
				syncRepaint();
				await stopping;
			};

			const runEnable = async (entry: McpEntry) => {
				const server = servers.find((s) => s.name === entry.name);
				if (!server || busy.has(entry.name)) return;
				setMcpServerDisabled(entry.name, false, classify(server).scope, ctx.cwd, home);
				disabledNames.delete(entry.name);
				// Enabling a withheld project .mcp.json server by hand IS the consent.
				if (withheldNames.delete(entry.name)) persistApproval(projectRootOf(server), server);
				busy.add(entry.name);
				notices = [`Enabling "${entry.name}"…`];
				syncRepaint();
				await connectOne(server);
				busy.delete(entry.name);
				if (!alive()) return; // see runReconnect
				emitInstructions();
				notices = outcomeNotice(server);
				syncRepaint();
			};

			const runAuthenticate = async (entry: McpEntry, signal: AbortSignal) => {
				const server = servers.find((s) => s.name === entry.name);
				if (!alive() || !server || disabledNames.has(entry.name) || busy.has(entry.name)) return;
				if (server.kind !== "http") {
					notices = [`"${entry.name}" is not an http server; OAuth is unavailable.`];
					repaint();
					return;
				}
				busy.add(entry.name);
				notices = [`Starting authorization for "${entry.name}"…`];
				syncRepaint();
				try {
					const connection = await runOAuthFlow({
						server,
						home,
						signal,
						onPrompt: (message) => {
							notices = message.split("\n");
							repaint();
						},
					});
					if (!alive() || signal.aborted) {
						await close(connection); // see runReconnect
						return;
					}
					adoptConnection(server, connection);
					emitInstructions();
					notices = [`Authenticated "${entry.name}".`];
				} catch (error) {
					if (!signal.aborted) notices = [`Authentication failed: ${mcpResultText.failure(failureOf(error))}`];
				} finally {
					busy.delete(entry.name);
					if (alive() && !signal.aborted) syncRepaint();
				}
			};

			// Each action is a void'ed promise. A throw after the session was
			// replaced is expected (every pi.* call throws then) and dropped; any
			// other failure is shown in the panel, never an unhandled rejection.
			const guarded = (work: Promise<void>) =>
				work.catch((error) => {
					if (!alive()) return;
					notices = [`Action failed: ${(error as Error).message}`];
					syncRepaint();
				});

			const runEffect = (effect: McpEffect) => {
				switch (effect.kind) {
					case "close":
						clearInterval(ticker);
						done(null);
						return;
					case "reconnect":
						void guarded(runReconnect(effect.entry));
						return;
					case "disable":
						void guarded(runDisable(effect.entry));
						return;
					case "enable":
						void guarded(runEnable(effect.entry));
						return;
					case "authenticate": {
						const name = effect.entry.name;
						if (signIns.has(name)) return;
						const controller = new AbortController();
						const work = guarded(runAuthenticate(effect.entry, controller.signal));
						const cancel = () => {
							controller.abort();
							return work;
						};
						signIns.set(name, cancel);
						const forget = () => signIns.delete(name);
						void work.then(forget, forget);
						return;
					}
				}
			};

			return {
				render: (width: number) => {
					if (cache?.width === width) return cache.lines;
					const termRows = (tui as { terminal: { rows: number } }).terminal.rows;
					const height = boundedDockHeight(termRows, MCP_PANEL_MAX_HEIGHT);
					const lines = renderMcpPanel(
						{ state, entries, width, height, notices, configNotes, settled: connectSettled, where: mcpConfigWhere(openSources(os.homedir()).mcpWhere) },
						paint,
					).map((line) => truncateLine(line, width));
					cache = { width, lines };
					return lines;
				},
				handleInput: (data: string) => {
					const key = decodeMcpKey(data);
					if (!key) return;
					// Navigation reads the cached entries; effects (which change the
					// underlying state) rebuild them via syncRepaint inside their handlers.
					const effect = applyMcpKey(state, key, entries);
					if (effect) runEffect(effect);
					repaint();
				},
				invalidate: () => {
					cache = undefined;
				},
				dispose: () => {
					clearInterval(ticker);
				},
			};
		});
	};

	registerLocalCommand(pi, "mcp", {
		reportsResult: true,
		description: "Manage MCP servers (status, reconnect, authenticate, enable/disable)",
		handler: async (args, ctx) => {
			if (servers.length === 0) {
				const stdout = [noMcpServersMessage(openSources(home).mcpWhere), ...configNotes].join("\n");
				ctx.ui.notify(stdout, "info");
				return stdout;
			}
			if (canShowCustomUi(ctx)) {
				await openMcpPanel(ctx);
				return "MCP dialog dismissed";
			}
			const readOnly = notifyRpcReadOnly(ctx, "/mcp", "reconnect, authenticate, enable or disable servers");
			// Non-interactive fallback: a flat status listing, with tool/resource
			// counts and any warning for connected servers.
			const lines = servers.map((server) => {
				const { status, detail } = deriveStatus(server);
				const connection = connections.get(server.name);
				let suffix = "";
				if (connection) {
					suffix = ` — ${connection.tools.length} tools, ${connection.resources.length} resources`;
					if (detail) suffix += ` — WARNING: ${detail}`;
				} else if (detail) {
					suffix = ` — ${detail}`;
				}
				return `${status.padEnd(12)} ${server.name}${suffix} (${server.source})`;
			});
			lines.push(...configNotes);
			ctx.ui.notify(lines.join("\n"), "info");
			return [readOnly, ...lines].filter(Boolean).join("\n");
		},
	});
}

export default feature("mcp", mcpExtension);
