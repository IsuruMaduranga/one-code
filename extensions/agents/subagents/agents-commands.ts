/**
 * The agents this session started, for the model and for the user:
 * `list_agents`' answer (each run with its status) and `/agents`, which opens
 * the newest live agent's view in the TUI and lists the runs or the catalog
 * elsewhere.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentRunRecord, RunRegistry } from "./runs.ts";
import type { SubagentWidget } from "./panel-widget.ts";
import { registerLocalCommand } from "../../lib/ui/local-command.ts";
import { type RunStatus, subagentResultText } from "../../lib/agents/subagent-text.ts";
import type { Resident } from "./run-shapes.ts";
import type { createAgentCatalog } from "./catalog.ts";
import { type createViewHost, taskToolsHint } from "./view-host.ts";
import { queryPeers } from "../../lib/peers/channel.ts";
import { peerResultText } from "../../lib/peers/text.ts";

export function createAgentsCommands(
	deps: {
		pi: ExtensionAPI;
		registry: RunRegistry;
		residents: Map<string, Resident>;
		runningIds: Set<string>;
		panel: SubagentWidget;
	} & Pick<ReturnType<typeof createViewHost>, "openView"> &
		Pick<ReturnType<typeof createAgentCatalog>, "describeAgents">,
) {
	const { pi, registry, residents, runningIds, panel, openView, describeAgents } = deps;
	// Same precedence as SendMessage's own dispatch (a live resident is reachable
	// even while a blocking run of the same name is in flight): resident-live
	// first, then running, then a finished run resumable from its session.
	const agentStatus = (record: AgentRunRecord): RunStatus => {
		const resident = residents.get(record.taskId);
		// A resident mid-turn is running; between turns it is idle, waiting for a message.
		if (resident && !resident.handle.exited()) return resident.handle.busy() ? "running" : "resident";
		if (runningIds.has(record.taskId)) return "running";
		return record.inline ? "finishedInline" : "finished";
	};

	/**
	 * `list_agents`: every run of this session, with its status, then the other
	 * sessions on the machine as peer rows, where this session has a peer
	 * registry (the peers extension answers; none in a session without it).
	 */
	const listAgents = async (): Promise<AgentToolResult<{ agents: unknown[]; peers?: unknown[] }>> => {
		const runs = registry.list();
		const agents = runs.map((r) => ({ name: r.name, agent: r.agent, taskId: r.taskId, status: agentStatus(r) }));
		const own = runs.length === 0 ? subagentResultText().noAgents : subagentResultText().agentList({ rows: agents.map((a) => subagentResultText().agentRow(a)) });
		const listing = queryPeers(pi.events);
		return {
			content: [{ type: "text", text: listing ? `${own}\n\n${peerResultText().list(listing)}` : own }],
			details: listing ? { agents, peers: listing.peers } : { agents },
		};
	};

	registerLocalCommand(pi, "agents", {
		description: "Open the live subagent panel, or list available agents",
		handler: async (_args, ctx) => {
			// With live children, focus the strip on the newest and open its view
			// (Claude Code's agent panel); otherwise there is nothing running, so
			// list the catalog the way the tool's action:"list" does.
			if (ctx.hasUI && ctx.mode === "tui" && panel.rowCount() > 1) {
				panel.setFocus(1); // row 0 is `main`; 1 is the newest live child
				const run = panel.selectedRun();
				if (run) {
					openView(ctx, run.taskId);
					return;
				}
			}
			if (ctx.mode === "rpc" && registry.list().length) {
				ctx.ui.notify([
					"The live subagent panel requires TUI mode; showing spawned agents instead.",
					...registry.list().map((run) => subagentResultText().agentRow({ name: run.name, agent: run.agent, taskId: run.taskId, status: agentStatus(run) })),
					`Use /tasks for task status; ${taskToolsHint()}`,
				].join("\n"), "info");
				return;
			}
			ctx.ui.notify(subagentResultText().catalogList({ rows: describeAgents(ctx.cwd) }), "info");
		},
	});

	return { listAgents };
}
