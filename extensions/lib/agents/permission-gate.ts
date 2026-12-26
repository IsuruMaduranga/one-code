/**
 * Permission gate for in-process agent sessions (pure), shared by the workflow
 * and subagent runners.
 *
 * In-process agent sessions are built with `noExtensions: true`, so One Code's
 * own permissions extension never loads inside them — without this gate every
 * subagent bash/edit/write would run unchecked. `DefaultResourceLoader` always
 * loads explicitly passed `extensionFactories` (even under noExtensions),
 * which is where this inline factory attaches.
 *
 * Primary path: every tool call is routed through the parent's permission
 * BRIDGE (`lib/agents/subagent-gate.ts`) — the parent's live mode, rules,
 * auto-mode classifier and interactive prompts, exactly as the main agent's
 * calls are judged (Claude Code parity, findings §17.1). Resolving or invoking
 * the bridge fails CLOSED.
 *
 * Local fallback (no bridge — workflow/headless runs, or a parent without the
 * permissions extension): deny rules always win; explicit allow rules allow;
 * the mode is the parent session's live mode (published as *_PERMISSION_MODE,
 * read per call), else the settings' defaultMode, else acceptEdits (Claude Code
 * runs these agents in acceptEdits); ask rules are honoured; anything that
 * would normally *ask* is denied — there is no interactive prompt inside an
 * in-process agent, and fail-closed beats silently trusting the model. Auto
 * mode has no classifier here, so it degrades to acceptEdits, which decide()
 * confines to the cwd (as it does reads); the rest is denied. Project-scope
 * allow rules apply only with a stored consent (project-trust.ts).
 *
 * `neverGate` names tools the runtime itself injects (e.g. `structured_output`,
 * the child-only `SendMessage`-to-main tool) that must never be gated.
 */

import { envName } from "../profile/brand.mjs";
import { getAgentDir, type InlineExtension, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { withKeepAlive } from "../core/keep-alive.ts";
import { bashParserReady } from "../shell/bash-parser.ts";
import { findProjectRoot } from "../context/git.ts";
import { SUBAGENT_HANDBACK } from "./subagent-handback.ts";
import { autoMemoryEnabled } from "../context/auto-memory.ts";
import { memoryDir } from "../context/memory.ts";
import type { PowerShellParse } from "../shell/powershell-parser.ts";
import { usesClaudeCodeFastPaths } from "../models/model-tier.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeConfigDir, claudeJsonPath, productStateDir } from "../profile/paths.ts";
import { gateControlFiles } from "../profile/settings-files.ts";
import { sessionResultsDir } from "../request/persisted-output.ts";
import { powerShellParser } from "../shell-run/shell-spawn.ts";
import { sandboxGateFacts } from "../shell-run/sandbox.ts";
import { isPrivateScratchpad, sessionScratchpadDir } from "../core/scratchpad.ts";
import { isPeerSend } from "../peers/address.ts";
import { decide, extractSubject, isPathSubjectTool, normalizeToolName, type PermissionMode, parseRules } from "../rules/matcher.ts";
import { projectAllowApproved } from "../consent/project-trust.ts";
import { loadPermissionSettings, normalizePermissionMode } from "../rules/settings.ts";
import { readToolPathsAsPi } from "../rules/tool-path.ts";
import type { PermissionBridge } from "./subagent-gate.ts";
import { refusalText, unansweredAskReason } from "../rules/permission-text.ts";
import { conflictingPathArguments, resolveForContainment, toAbsolute } from "../shell/paths.ts";

/** A directory's realpath for containment, or the path itself when nothing about it resolves. */
export const resolvedOrSelf = (dir: string) => resolveForContainment(dir) ?? dir;

/**
 * Directories protected at runtime, beyond protected-paths.ts's static list:
 * pi's own agent directory (`getAgentDir()` — `~/.pi/agent` for stock pi,
 * `~/.onecode/agent` bundled), whose extensions, settings and auth are code
 * and credentials the harness loads; Claude Code's config dir and One Code's
 * state dir, which hold the permission settings the gate is made of. The
 * segment list in protected-paths.ts already catches literal `.claude` /
 * `.onecode`; these absolute roots also catch them when `CLAUDE_CONFIG_DIR` /
 * `ONECODE_STATE_DIR` relocated the dir (distribution review 2026-09-09, L2).
 * The memory dir (under the config dir) and the plan file (under the state dir)
 * are cleared as harness working space *before* the protected check in
 * `decide()`, so protecting these roots does not block them. Literal and
 * resolved spelling, so both the raw and the realpath'd subject match. One
 * definition for both gates (PERMISSIONS-REVIEW-2026-09-05 M7).
 */
export function runtimeProtectedDirs(): string[] {
	const roots = [getAgentDir(), claudeConfigDir(), productStateDir()];
	return [...new Set(roots.flatMap((dir) => [dir, resolvedOrSelf(dir)]))];
}

/**
 * The files that configure the gate for a session in `cwd`: every file of
 * the settings ladder and the source provider's state files. The static
 * list knows One Code's and Claude Code's by name; a product's provider may
 * add a file under any name (`<cwd>/.acme/settings.json`), and a write to it
 * must be judged like a protected path in every mode, as the auto-mode floor
 * already judges it. Literal and resolved spelling. They ride
 * `DecideInput.protectedDirs`, which matches a path at or under an entry.
 */
export function runtimeProtectedFiles(cwd: string, home: string): string[] {
	return [...new Set(gateControlFiles(cwd, home).flatMap((file) => [file, resolvedOrSelf(file)]))];
}

/**
 * `DecideInput.protectedDirs` for a call in `cwd`: the runtime roots plus the
 * gate's control files for that directory, kept per directory. A call's own
 * cwd matters: an entered worktree or an isolated child has its own copy of
 * the project's settings files.
 */
export function protectedPathsByCwd(home: string): (cwd: string) => string[] {
	const roots = runtimeProtectedDirs();
	const byCwd = new Map<string, string[]>();
	return (cwd) => {
		let paths = byCwd.get(cwd);
		if (!paths) byCwd.set(cwd, (paths = [...roots, ...runtimeProtectedFiles(cwd, home)]));
		return paths;
	};
}

/**
 * The harness's own secret stores, files and directories, which a read tool
 * outside the working space must not read unclassified: One Code's settings
 * (web search API keys, the model tiers) and MCP OAuth token store, pi's
 * `models.json` (custom-provider `apiKey` values) and `auth.json`, Claude
 * Code's user settings (`env` keys, `apiKeyHelper`) and `.claude.json`. The
 * basename denylist (`lib/shell/sensitive.ts`) cannot name these without
 * flagging every project's `settings.json`. Literal and resolved spelling, as
 * for `runtimeProtectedDirs`; `DecideInput.secretPaths` is the consumer.
 */
export function runtimeSecretPaths(home: string = homedir()): string[] {
	const stateDir = productStateDir(process.env, home);
	const agentDir = getAgentDir();
	const paths = [
		join(stateDir, "settings.json"),
		join(stateDir, "mcp-auth"),
		join(agentDir, "models.json"),
		join(agentDir, "auth.json"),
		join(claudeConfigDir(), "settings.json"),
		join(claudeConfigDir(), ".credentials.json"),
		claudeJsonPath(home),
	];
	return [...new Set(paths.flatMap((path) => [path, resolvedOrSelf(path)]))];
}

/** Tools the runtime itself injects; never gate them. */
const DEFAULT_INTERNAL_TOOLS = new Set(["structured_output", SUBAGENT_HANDBACK]);

/** The parent permissions extension publishes its live mode here (in-process children read it). */
export const MODE_ENV = envName("PERMISSION_MODE");

/**
 * The mode the local gate judges under: the parent's published live mode, else
 * the settings' defaultMode, else Claude Code's subagent default. Pure, for tests.
 */
export function localGateMode(envValue: string | undefined, defaultMode: PermissionMode | undefined): PermissionMode {
	return normalizePermissionMode(envValue) ?? defaultMode ?? "acceptEdits";
}

/**
 * PowerShell's own parse of a `powershell` call's command line, for decide(),
 * from the process-wide parse server on the tool's own executable
 * (lib/shell/powershell-parser.ts). Undefined for another tool, in
 * bypassPermissions (nothing is judged), or when the parser cannot answer (no
 * PowerShell, a timeout, a crash, Constrained Language Mode): the gate then
 * clears nothing and the line is classified, prompted or denied. The server's
 * child is unref'd, so the await holds the event loop open itself (a one-shot
 * run would otherwise exit mid-parse).
 */
export async function parsePowerShell(tool: string, command: string | undefined, mode: PermissionMode): Promise<PowerShellParse | undefined> {
	if (tool !== "powershell" || !command || mode === "bypassPermissions") return undefined;
	const parser = powerShellParser();
	if (!parser) return undefined;
	const outcome = await withKeepAlive(() => parser.parse(command));
	return outcome.ok ? outcome.parse : undefined;
}

export function permissionGateFactory(
	cwd: string,
	home: string,
	neverGate: Set<string> = DEFAULT_INTERNAL_TOOLS,
	/**
	 * The parent permissions extension's decision closure. When present, a child's
	 * tool calls are gated through the REAL parent pipeline (mode inheritance,
	 * auto-mode classifier, prompts bubbled to the user — Claude Code parity,
	 * findings §17.1) rather than the fail-closed local rules below. A getter so it
	 * can be read at call time (the bridge may be published after the loader builds);
	 * absent only for headless runs with no publishing parent, which keep the local gate.
	 */
	getBridge?: () => PermissionBridge | undefined,
): InlineExtension {
	const settings = loadPermissionSettings(cwd, home);
	const deny = parseRules(settings.deny);
	const ask = parseRules(settings.ask);
	// The repository the run belongs to: an isolation worktree shares its main
	// checkout's consent and memory (findProjectRoot), not a throwaway slug.
	const projectRoot = findProjectRoot(cwd) ?? cwd;
	// Repo-shipped allow rules count only once the user has consented to exactly
	// this list (the parent session's dialog); there is no one to ask here.
	const allow = parseRules(
		projectAllowApproved(projectRoot, settings.projectAllow) ? [...settings.allow, ...settings.projectAllow] : settings.allow,
	);
	// Memory writes work inside agent sessions too — otherwise the protected
	// `.claude` check turns them into "needs interactive approval" and the
	// harness blocks its own feature (same rationale as in decide()). With
	// auto-memory off the folder gets no grant, as in the parent's gate.
	const memoryDirPath = autoMemoryEnabled(projectRoot) ? memoryDir(home, projectRoot) : undefined;
	const protectedFor = protectedPathsByCwd(home);
	const secretPaths = runtimeSecretPaths(home);

	return {
		name: "agent-permission-gate",
		hidden: true,
		factory: (pi) => {
			// A child in its own process has no permissions extension to set this.
			readToolPathsAsPi(PI_VERSION);
			// The scratchpad embeds the *child's* session id, which does not exist
			// until the session runs — derived on first tool call, then pinned.
			let scratchpadDirPath: string | undefined;
			pi.on("tool_call", async (event, ctx) => {
				await bashParserReady();
				if (neverGate.has(event.toolName)) return undefined;
				const runCwd = ctx?.cwd ?? cwd;
				const sessionId = ctx?.sessionManager?.getSessionId?.();

				// Preferred path: route the call through the parent's real permission
				// pipeline. Everything here — resolving the bridge AND invoking it — fails
				// CLOSED (deny); a broken bridge or getter must never silently open the gate.
				// The child's own signal rides along so an aborted child turn cancels any
				// classifier call the bridge makes and dismisses a prompt it bubbled; the
				// session id lets the runner name the asking agent in that prompt.
				try {
					const bridge = getBridge?.();
					if (bridge) {
						const input = (event.input ?? {}) as Record<string, unknown>;
						return await bridge({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							input,
							cwd: runCwd,
							signal: ctx?.signal,
							sessionId,
							model: ctx?.model,
							resultsDirPath: resolvedOrSelf(sessionResultsDir(ctx)),
						});
					}
				} catch (error) {
					return { block: true, reason: refusalText({ kind: "bridgeFailed", osMessage: (error as Error).message }) };
				}

				if (!scratchpadDirPath && sessionId) {
					const candidate = sessionScratchpadDir(runCwd, sessionId);
					if (isPrivateScratchpad(candidate)) scratchpadDirPath = candidate;
				}
				const tool = normalizeToolName(event.toolName);
				// As in the parent's gate: two path fields that disagree would have one judged and the other opened.
				const conflict = isPathSubjectTool(tool) ? conflictingPathArguments(event.input as Record<string, unknown>) : undefined;
				if (conflict) return { block: true, reason: refusalText({ kind: "conflictingPaths", fields: conflict }) };
				const subject = extractSubject(tool, event.input as Record<string, unknown>, runCwd);
				// Path tools (writers and the read tier) are judged by where the path
				// resolves; both sides resolved (macOS /var → /private/var) so a real
				// in-cwd path is not misjudged as an escape.
				const resolvedSubject =
					isPathSubjectTool(tool) && subject ? resolveForContainment(toAbsolute(runCwd, subject, home)) : undefined;
				// Read per call: the parent may cycle modes while a child runs.
				const liveMode = localGateMode(process.env[MODE_ENV], settings.defaultMode);
				// No classifier is reachable without the bridge, so auto mode is judged
				// as acceptEdits — which decide() confines to the working directory.
				const mode = liveMode === "auto" ? "acceptEdits" : liveMode;
				// PowerShell is judged from its own parse, as in the parent's gate;
				// without one it clears nothing and the call is denied here.
				const powershellParse = await parsePowerShell(tool, subject, mode);
				// Never auto here, so the call's own hosts do not count (`sandboxGateFacts`).
				const { unsandboxed, sandboxed } = sandboxGateFacts(tool, event.input as Record<string, unknown>, subject, mode);
				const result = decide({
					toolName: event.toolName,
					subject,
					cwd: runCwd,
					mode,
					deny,
					ask,
					allow,
					resolvedSubject,
					resolvedCwd: resolveForContainment(runCwd),
					memoryDirPath,
					scratchpadDirPath,
					// The agent's own persisted-output dir: a read of a result it was
					// handed a path to must not be judged an outside read. Resolved like
					// the subject (the tmpdir fallback sits under a symlinked /var on macOS).
					resultsDirPath: resolvedOrSelf(sessionResultsDir(ctx)),
					protectedDirs: protectedFor(runCwd),
					secretPaths,
					claudeCodeFastPaths: usesClaudeCodeFastPaths(ctx?.model),
					peerSend: isPeerSend(tool, event.input),
					blockReadsOutsideWorkingDirectories: settings.blockReadsOutsideWorkingDirectories,
					powershellParse,
					unsandboxed,
					sandboxed,
				});
				if (result.decision === "allow") return undefined;
				const outsideWorkingDir = result.cause === "working-dir";
				return {
					block: true,
					reason:
						result.decision === "deny"
							? refusalText({ kind: "childDenied", rule: result.rule?.raw })
							: unansweredAskReason(result.cause, liveMode === "auto" ? { kind: "childNoClassifier", outsideWorkingDir } : { kind: "childNeedsApproval", outsideWorkingDir }),
				};
			});
		},
	};
}
