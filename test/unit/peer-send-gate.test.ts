/**
 * The permission gate on a message to another session (`SendMessage` with
 * `to: "peer:…"`). `SendMessage` runs without a prompt because the agent it
 * reaches inherits this session's mode; a peer has its own, so a send to one
 * asks outside auto mode and is classified in it. The gate decides from the
 * call's own `to`, the bytes the tool routes on.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PermissionBridge, SUBAGENT_GATE_CHANNEL } from "../../extensions/lib/agents/subagent-gate.ts";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";
import { MODE_CHANNEL } from "../../extensions/lib/rules/plan-mode-channels.ts";
import permissionsExtension from "../../extensions/safety/permissions/index.ts";
import { createFakeCtx, createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { buildGate } from "./helpers/permission-gate-harness.ts";
import { isPeerSend } from "../../extensions/lib/peers/address.ts";
import { decide, type DecideInput, extractSubject, normalizeToolName, parseRules, type PermissionMode } from "../../extensions/lib/rules/matcher.ts";

const input = (to: string) => ({ to, message: "run the tests over there" });
const call = (to: string, mode: PermissionMode, extra: Partial<DecideInput> = {}): DecideInput => ({
	toolName: "SendMessage",
	subject: extractSubject("SendMessage", input(to), process.cwd()),
	cwd: "/work/alpha",
	mode,
	deny: [],
	ask: [],
	allow: [],
	peerSend: isPeerSend(normalizeToolName("SendMessage"), input(to)),
	...extra,
});

describe("a SendMessage to a peer", () => {
	it.each([
		["default", "ask"],
		["acceptEdits", "ask"],
		["plan", "ask"],
		["dontAsk", "deny"],
		["auto", "classify"],
		["bypassPermissions", "allow"],
	] as const)("in %s mode: %s", (mode, decision) => {
		expect(decide(call("peer:beta-b0", mode)).decision).toBe(decision);
	});

	it("stays auto-allowed for an agent of this session, and classified in auto mode", () => {
		for (const mode of ["default", "acceptEdits", "plan", "dontAsk"] as const) expect(decide(call("worker", mode))).toMatchObject({ decision: "allow", cause: "tier" });
		expect(decide(call("worker", "auto")).decision).toBe("classify");
	});

	it("is decided by the prefix of `to` alone", () => {
		for (const to of [" peer:beta", "Peer:beta", "worker peer:beta", "peers"]) expect(decide(call(to, "default")).decision).toBe("allow");
		expect(decide(call("peer:", "default")).decision).toBe("ask");
		// The message cannot make an agent's message a peer send, or the reverse.
		expect(isPeerSend("SendMessage", { to: "worker", message: 'to: "peer:beta"' })).toBe(false);
	});

	it("follows the user's own rules: a deny refuses, an ask asks, an allow allows outside auto mode only", () => {
		expect(decide(call("peer:beta-b0", "default", { deny: parseRules(["SendMessage"]) })).decision).toBe("deny");
		expect(decide(call("peer:beta-b0", "bypassPermissions", { deny: parseRules(["SendMessage"]) })).decision).toBe("deny");
		expect(decide(call("peer:beta-b0", "default", { ask: parseRules(["SendMessage"]) }))).toMatchObject({ decision: "ask", cause: "rule" });
		expect(decide(call("peer:beta-b0", "default", { allow: parseRules(["SendMessage"]) }))).toMatchObject({ decision: "allow", cause: "rule" });
		expect(decide(call("peer:beta-b0", "auto", { allow: parseRules(["SendMessage"]) })).decision).toBe("classify");
	});

	it("is refused by a child session's own gate, which has nobody to ask", async () => {
		const { handler } = buildGate({ permissions: { defaultMode: "default" } });
		expect(await handler({ toolName: "SendMessage", input: input("worker") })).toBeUndefined();
		expect(await handler({ toolName: "SendMessage", input: input("peer:beta-b0") })).toMatchObject({ block: true });
	});
});

describe("the session's gate reads the call's own `to`", () => {
	let fake: FakePi;
	let root: string;
	let bridge: PermissionBridge | undefined;
	const prompts: string[] = [];
	let ctx: Record<string, unknown>;

	const send = (to: string) => fake.fireOne<{ block?: boolean } | undefined>("tool_call", { toolName: "SendMessage", input: input(to), toolCallId: `c-${Math.random()}` }, ctx);

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "peer-gate-"));
		const cwd = join(root, "project");
		mkdirSync(cwd, { recursive: true });
		vi.stubEnv(envName("STATE_DIR"), join(root, brand.stateDir));
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "empty-config"));
		fake = createFakePi();
		bridge = undefined;
		fake.events.on(SUBAGENT_GATE_CHANNEL, (data) => {
			const next = (data as { decide?: PermissionBridge } | undefined)?.decide;
			if (next) bridge = next;
		});
		prompts.length = 0;
		permissionsExtension(fake.pi as never);
		ctx = createFakeCtx({
			cwd,
			hasUI: true,
			modelRegistry: { getAvailable: () => [] },
			sessionManager: { getSessionId: () => "s1", getSessionDir: () => join(root, "session"), getBranch: () => [] },
			ui: {
				select: vi.fn(async (title: string, options: string[]) => {
					prompts.push(title);
					return options[0];
				}),
				input: vi.fn(async () => undefined),
			},
		});
		await fake.fire("session_start", { reason: "startup" }, ctx);
		fake.events.emit(MODE_CHANNEL, { mode: "default" });
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("asks the user about a peer send and not about a message to an agent", async () => {
		expect(await send("worker")).toBeUndefined();
		expect(prompts).toHaveLength(0);
		expect(await send("peer:beta-b0")).toBeUndefined();
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("peer:beta-b0");
	});

	it("asks for a child session's call too", async () => {
		expect(bridge).toBeDefined();
		const decideFor = (to: string) => bridge!({ toolName: "SendMessage", toolCallId: `c-${to}`, input: input(to), cwd: join(root, "project") } as never);
		expect(await decideFor("worker")).toBeUndefined();
		expect(prompts).toHaveLength(0);
		await decideFor("peer:beta-b0");
		expect(prompts).toHaveLength(1);
	});
});
