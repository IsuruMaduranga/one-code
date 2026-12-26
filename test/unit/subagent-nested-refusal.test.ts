/**
 * A nested Agent call the permission bridge refuses leaves nothing behind: an
 * agent that never ran is not listed, cannot be messaged and holds no name.
 */
import { describe, expect, it, vi } from "vitest";
import { createNestedAgentTool } from "../../extensions/agents/subagents/nested-agent-tool.ts";
import { type AgentRunRecord, RunRegistry } from "../../extensions/agents/subagents/runs.ts";
import { profileText } from "../../extensions/lib/profile/profile.ts";

const parent = { name: "lead", agent: "worker", taskId: "parent", cwd: "/work", depth: 0 } as AgentRunRecord;

function nestedAgent(bridge: unknown) {
	const registry = new RunRegistry();
	const parentTaskOf = new Map<string, string>();
	const executeRun = vi.fn();
	const { spawnToolsFor } = createNestedAgentTool({
		pi: { events: { on: () => () => {}, emit: () => {} } },
		shared: { lastCtx: { sessionManager: { getSessionId: () => "main", getSessionFile: () => undefined, getSessionDir: () => "/sessions" } } },
		words: profileText().subagents,
		registry,
		residents: new Map(),
		parentTaskOf,
		getPermissionBridge: () => bridge,
		mainCallOf: () => undefined,
		usableModels: () => [],
		loadAgents: () => [{ name: "worker", description: "Works." }],
		catalogLines: () => [],
		childCatalog: () => [],
		notifyModelOnce: () => {},
		bounded: (text: string) => text,
		executeRun,
	} as never);
	const [tool] = spawnToolsFor(parent);
	const call = () => tool.execute("call", { subagent_type: "worker", prompt: "Do it", name: "helper" } as never, undefined, undefined, undefined as never);
	return { registry, parentTaskOf, executeRun, call };
}

describe("a refused nested spawn", () => {
	it.each([
		["the bridge denies it", async () => ({ block: true, reason: "No." })],
		["no bridge answers", undefined],
		["the bridge fails", async () => { throw new Error("gone"); }],
	])("is forgotten when %s", async (_case, bridge) => {
		const { registry, parentTaskOf, executeRun, call } = nestedAgent(bridge);
		await call();
		expect(executeRun).not.toHaveBeenCalled();
		expect(registry.resolve("helper")).toBeUndefined();
		expect(parentTaskOf.size).toBe(0);
	});
});
