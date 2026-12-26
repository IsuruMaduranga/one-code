/**
 * search-tools extension — tier-aware activation of pi's built-in search tools.
 *
 * pi registers seven built-in tools but activates only read/bash/edit/write
 * (findings §2); grep/find/ls sit in the registry and are never activated.
 * This extension activates the three on the `tiny` tier, for small models
 * that search better with dedicated tools, and keeps them out of the other
 * tiers, where the shell covers search. The three are one unit
 * (`searchToolsEnabled`, lib/models/model-tier.ts): a profile that turns any
 * of them off (`tools: { grep: { enabled: false }, … }`) leaves search to the
 * shell on every tier, and the bash description is told the same answer.
 * The tier is frozen at session_start/model_select and shared over the event
 * bus, so capability refreshes cannot separate prompt text from the active
 * tool surface.
 *
 * A search of a folder leaves out the files a `Read` deny rule names
 * (denied-rows.ts); a search of the file itself is the permission gate's.
 */

import { homedir } from "node:os";

import { feature } from "../../lib/profile/feature.ts";
import { followWorkCwd } from "../../lib/agents/worktree-channel.ts";
import { findProjectRoot } from "../../lib/context/git.ts";
import { sessionView } from "../../lib/agents/child-extensions.ts";
import { searchToolsEnabled } from "../../lib/models/model-tier.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionModelTier } from "../../lib/models/session-model-tier.ts";
import { loadPermissionSettings } from "../../lib/rules/settings.ts";
import { openedToolPath } from "../../lib/rules/tool-path.ts";
import { deniedRead, withoutDeniedRows } from "./denied-rows.ts";
import { mergeGrepWindows } from "./grep-merge.ts";
import { withSearchTools } from "./tools.ts";

function searchToolsExtension(pi: ExtensionAPI) {
	const requestTier = sessionModelTier(pi);
	// The session's own tools: a child's answer is not the main session's
	// (pi's tool flags never reach a child), and the bash description is told
	// from the same view.
	const view = sessionView(pi);
	const workCwd = followWorkCwd(pi.events);
	const apply = () => {
		const tier = requestTier();
		const active = pi.getActiveTools();
		const next = withSearchTools(active, searchToolsEnabled(tier, (tool) => view.live.has(tool)));
		if (next.join("\0") !== active.join("\0")) pi.setActiveTools(next);
	};

	pi.on("session_start", apply);
	pi.on("model_select", apply);
	// pi restores the selected branch's tool loadout at a /tree switch.
	pi.on("session_tree", apply);

	// Overlapping context windows repeat lines (grep-merge.ts); without context
	// lines there are no windows to overlap.
	pi.on("tool_result", (event, ctx) => {
		if ((event.toolName !== "grep" && event.toolName !== "find") || event.isError) return undefined;
		const first = event.content?.[0];
		if (first?.type !== "text" || typeof first.text !== "string") return undefined;
		const input = event.input as { context?: unknown; path?: unknown } | undefined;
		const cwd = workCwd(ctx.cwd);
		const folder = typeof input?.path === "string" && input.path ? openedToolPath(input.path, cwd, { tool: event.toolName }) : cwd;
		// A subagent's own worktree has no copy of the main checkout's untracked settings.
		const roots = new Set([ctx.cwd, findProjectRoot(ctx.cwd) ?? ctx.cwd]);
		const denied = deniedRead([...roots].flatMap((root) => loadPermissionSettings(root, homedir()).deny), folder, cwd);
		const allowed = denied ? withoutDeniedRows(event.toolName, first.text, denied) : first.text;
		const text = event.toolName === "grep" && Number(input?.context) > 0 ? mergeGrepWindows(allowed) : allowed;
		return text === first.text ? undefined : { content: [{ ...first, text }, ...event.content.slice(1)] };
	});
}

export default feature("search-tools", searchToolsExtension);
