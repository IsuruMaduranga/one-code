#!/usr/bin/env node
/**
 * E2E: subagents run IN-PROCESS (Claude Code's Agent/SendMessage architecture),
 * not as nested `pi` processes — the claim from the 2026-08-17 in-process rewrite
 * (working-docs/decisions/subagents-workflows.md). Drives one persisted `--mode rpc`
 * main session through every subagent path and asserts, out-of-band, that:
 *
 *   1. NO nested `pi` process ever spawns — the main pi's descendant tree is
 *      sampled throughout; a `pi`-named descendant appearing means the runner
 *      regressed to spawning a child process. (The pre-rewrite design spawned
 *      one `pi` per run — the SIGKILL-OOM footprint the rewrite removed.)
 *   2. A subagent REUSES the parent's MCP connection — the count of MCP-server
 *      descendants never grows while subagents run (a reconnecting child would
 *      spawn its own server). No-op/graceful when no MCP server is configured.
 *
 * Functionally it exercises: a plain Agent run, `fork`, `isolation:"worktree"`,
 * a named run + SendMessage to the resident child. Every run is a background
 * resident (CC parity): the spawn turn settles immediately and the marker
 * arrives later in the completion notification, which the harness waits for
 * in the main session's stream.
 *
 * Real model calls — run it manually (like the other rpc-*.mjs harnesses), not
 * in CI. From a sandboxed assistant shell, wrap in tmux (findings §10):
 *   tmux new-session -d "node test/e2e/rpc-subagent-test.mjs"
 *
 * Usage: node rpc-subagent-test.mjs [scratch-dir]
 * Env:   MODEL (default anthropic/claude-haiku-4-5)
 */

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const scratch = process.argv[2] ?? mkdtempSync(join(tmpdir(), "cc-subagent-e2e-"));
const MODEL = process.env.MODEL ?? "anthropic/claude-haiku-4-5";

const workdir = join(scratch, "work");
const sessionDir = join(scratch, "sessions");
mkdirSync(workdir, { recursive: true });
mkdirSync(sessionDir, { recursive: true });

// worktree isolation needs a git repo with at least one commit (a HEAD to branch from).
const git = (args) => execFileSync("git", args, { cwd: workdir, stdio: "ignore" });
git(["init", "-q"]);
git(["config", "user.email", "e2e@example.com"]);
git(["config", "user.name", "e2e"]);
writeFileSync(join(workdir, "seed.txt"), "seed\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "seed"]);

// ---------------------------------------------------------------------------
// Out-of-band process sampler: walk the main pi's descendant tree and flag any
// nested `pi` process, and watch MCP-server descendant count for growth.
// ---------------------------------------------------------------------------
const supportsSampling = process.platform === "darwin" || process.platform === "linux";
const descendants = (rootPid) => {
	// Map every pid -> ppid once, then walk down from rootPid.
	let out;
	try {
		out = execFileSync("ps", ["-Ao", "pid=,ppid=,comm=,args="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		return undefined;
	}
	const rows = [];
	for (const line of out.split("\n")) {
		const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/);
		if (!m) continue;
		rows.push({ pid: +m[1], ppid: +m[2], comm: m[3], args: m[4] });
	}
	if (!rows.some((row) => row.pid === rootPid)) return undefined;
	const byParent = new Map();
	for (const r of rows) {
		if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
		byParent.get(r.ppid).push(r);
	}
	const acc = [];
	const stack = [rootPid];
	const seen = new Set();
	while (stack.length) {
		const pid = stack.pop();
		for (const child of byParent.get(pid) ?? []) {
			if (seen.has(child.pid)) continue;
			seen.add(child.pid);
			acc.push(child);
			stack.push(child.pid);
		}
	}
	return acc;
};

const piEntry = /(?:^|\/)(?:pi(?:\.m?js)?|pi-coding-agent\/dist\/(?:bundle\/)?(?:cli|rpc-entry)\.js)$/;
const isPi = ({ comm, args }) => {
	const title = basename(comm);
	if (title === "pi" || title === "pi-rpc" || args === "pi" || args === "pi-rpc") return true;
	// Before pi sets its process title, a Node or shell launcher names its entry point.
	const [executable, ...argv] = args.trim().split(/\s+/);
	if (!["node", "nodejs", "sh", "bash", "zsh"].includes(basename(executable))) return false;
	const script = argv.find((arg) => !arg.startsWith("-"));
	return script !== undefined && piEntry.test(script);
};
const isMcp = (r) => /(mcp|context7|modelcontextprotocol|deepwiki)/i.test(r.args);

const sampler = {
	mainPid: null,
	nestedPiSeen: [], // { pid, args } for any pi-named descendant ever seen
	mcpBaseline: undefined,
	mcpMax: 0,
	timer: null,
	observations: 0,
	start(mainPid) {
		if (!supportsSampling) return;
		this.mainPid = mainPid;
		this.timer = setInterval(() => this.tick(), 500);
	},
	tick() {
		if (!this.mainPid) return;
		const kids = descendants(this.mainPid);
		if (!kids) return;
		this.observations++;
		for (const r of kids) {
			if (isPi(r) && !this.nestedPiSeen.some((n) => n.pid === r.pid)) {
				this.nestedPiSeen.push({ pid: r.pid, args: r.args.slice(0, 120) });
			}
		}
		const mcpCount = kids.filter(isMcp).length;
		this.mcpMax = Math.max(this.mcpMax, mcpCount);
		return mcpCount;
	},
	takeBaseline() {
		// After MCP servers have had time to connect, freeze the parent's count.
		this.mcpBaseline = this.tick();
		this.mcpMax = this.mcpBaseline ?? 0;
		this.observations = 0;
	},
	stop() {
		if (this.timer) clearInterval(this.timer);
	},
};

// ---------------------------------------------------------------------------
// RPC driver
// ---------------------------------------------------------------------------
const child = spawn("pi", ["--mode", "rpc", "--session-dir", sessionDir, "--model", MODEL, "--dangerously-skip-permissions"], {
	cwd: workdir,
	stdio: ["pipe", "pipe", "inherit"],
	env: { ...process.env },
});
sampler.start(child.pid);

const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

// What the agents handed back: the text of the notifications the harness
// delivered. The raw stream is no evidence of a marker, since pi prints every
// prompt (and the model's Agent call) on it, and each prompt names its marker.
let handedBack = "";
/** Everything pi printed, saved beside the scratch dir when a run fails. */
let rawStdout = "";
let buffer = "";
const seenMarkers = new Set();
const MARKERS = ["FG-MARK-42", "FORK-MARK-5", "WT-MARK-3", "BG-MARK-7", "MSG-MARK-9", "STEER-MARK-11"];

const waiters = []; // { needle, resolve }
const noteMarkers = () => {
	for (const m of MARKERS) if (handedBack.includes(m)) seenMarkers.add(m);
	for (let i = waiters.length - 1; i >= 0; i--) {
		if (handedBack.includes(waiters[i].needle)) {
			waiters[i].resolve();
			waiters.splice(i, 1);
		}
	}
};

// Turn boundaries are agent_settled, NOT agent_end: a provider retry or
// auto-compaction emits extra agent_end events inside one logical turn
// (findings §3), which would resolve promptTurn() early and fail a scenario
// spuriously even though production behavior is correct.
let turnEnds = 0; // count of agent_settled events (top-level turns and follow-up turns)
const turnWaiters = [];
// A completion notification starts a turn of its own (the model answers it),
// and pi refuses a prompt sent while one runs: the next prompt waits for idle.
let turnRunning = false;
const idleWaiters = [];
const whenIdle = () => new Promise((resolve) => (turnRunning ? idleWaiters.push(resolve) : resolve()));
/** Prompt id → what to call when pi refuses it. */
const refusals = new Map();

child.stdout.on("data", (chunk) => {
	rawStdout += chunk.toString();
	buffer += chunk.toString();
	let idx;
	while ((idx = buffer.indexOf("\n")) !== -1) {
		const line = buffer.slice(0, idx);
		buffer = buffer.slice(idx + 1);
		if (!line.trim()) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		// Auto-answer any UI request (skip-permissions should prevent these, but be safe).
		if (event.type === "extension_ui_request") {
			send({ type: "extension_ui_response", id: event.id, cancelled: true, confirmed: false });
		} else if (event.type === "agent_start") {
			turnRunning = true;
			sampler.tick();
		} else if (event.type === "agent_settled") {
			turnRunning = false;
			turnEnds += 1;
			for (const w of turnWaiters.splice(0)) w();
			for (const w of idleWaiters.splice(0)) w();
		} else if (event.type === "response" && event.command === "prompt" && event.success === false) {
			refusals.get(event.id)?.(new Error(`pi refused the prompt: ${event.error}`));
		} else if (event.type === "message_end" && event.message?.role === "custom") {
			// A report rides the task notification's <result> (its summary can
			// quote the task), or, in auto mode, an agent message ahead of it.
			// Other extensions' custom messages can carry a plain string.
			const { content, customType } = event.message;
			const text = Array.isArray(content) ? content.map((block) => block.text ?? "").join("\n") : String(content ?? "");
			if (customType === "subagent-result") handedBack += `${text.split("<result>")[1] ?? ""}\n`;
			else if (customType === "subagent-message") handedBack += `${text}\n`;
		}
	}
	noteMarkers();
});

const waitFor = (needle, ms, label) =>
	new Promise((resolve, reject) => {
		if (handedBack.includes(needle)) return resolve();
		const w = { needle, resolve };
		waiters.push(w);
		setTimeout(() => {
			const i = waiters.indexOf(w);
			if (i !== -1) waiters.splice(i, 1);
			reject(new Error(`timeout waiting for "${needle}"${label ? ` (${label})` : ""}`));
		}, ms);
	});

let reqN = 0;
// Send a prompt and resolve when THIS turn settles (the next agent_settled). Rejects
// on timeout so a wedged turn fails its own scenario rather than the whole run.
const promptTurn = (message, ms, label) =>
	new Promise((resolve, reject) => {
		// The limit covers the wait for idle too: a wedged notification turn fails this scenario, not the run.
		let expired = false;
		const to = setTimeout(() => {
			expired = true; // a prompt still waiting for idle is not sent after its scenario failed
			reject(new Error(`turn did not settle${label ? ` (${label})` : ""}`));
		}, ms);
		const id = `req-${++reqN}`;
		refusals.set(id, (error) => {
			clearTimeout(to);
			reject(error);
		});
		void whenIdle().then(() => {
			if (expired) return;
			const before = turnEnds;
			turnWaiters.push(function settle() {
				if (turnEnds <= before) {
					turnWaiters.push(settle); // an earlier turn's end; keep waiting for ours
					return;
				}
				clearTimeout(to);
				resolve();
			});
			send({ id, type: "prompt", message });
		});
	});

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------
const results = [];
const unobserved = [];
const check = (name, passed, detail = "") => {
	results.push({ name, passed });
	console.log(`${passed ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const overall = setTimeout(() => {
	console.error("OVERALL TIMEOUT");
	sampler.stop();
	try { child.kill(); } catch {}
	process.exit(1);
}, 480_000);

// Run one scenario in isolation: a timeout or error fails just this check and
// the run continues to the next scenario (they are independent top-level turns).
const step = async (name, fn) => {
	const before = sampler.observations;
	try {
		await fn();
		check(name, true);
	} catch (e) {
		check(name, false, e.message);
	}
	if (supportsSampling && sampler.observations === before) unobserved.push(name);
};

const run = async () => {
	// Give the session (and any MCP servers) time to boot, then freeze the MCP baseline.
	await new Promise((r) => setTimeout(r, 8000));
	sampler.takeBaseline();
	if (supportsSampling) console.log(`MCP baseline (parent's servers): ${sampler.mcpBaseline ?? "unavailable"}`);

	// 1. Plain Agent run: dispatch returns immediately; the marker arrives in
	// the completion notification (a steered message / its own turn).
	await step("agent run: completion marker relayed", async () => {
		await promptTurn(
			"Use the Agent tool with subagent_type 'general-purpose' and task: \"Reply with exactly the single token FG-MARK-42 and nothing else.\" Do NOT do the work yourself. Then tell me you started it.",
			120_000,
			"agent dispatch",
		);
		await waitFor("FG-MARK-42", 150_000, "agent completion notification");
	});

	// 2. fork (inherits this conversation; needs a persisted session).
	await step("fork: completion marker relayed", async () => {
		await promptTurn(
			"Use the Agent tool with subagent_type 'fork' and task: \"Reply with exactly the single token FORK-MARK-5 and nothing else.\" Then tell me you started it.",
			120_000,
			"fork dispatch",
		);
		await waitFor("FORK-MARK-5", 150_000, "fork completion notification");
	});

	// 3. worktree isolation.
	await step("worktree: completion marker relayed", async () => {
		await promptTurn(
			"Use the Agent tool with subagent_type 'general-purpose', isolation 'worktree', and task: \"Reply with exactly the single token WT-MARK-3 and nothing else.\" Then tell me you started it.",
			120_000,
			"worktree dispatch",
		);
		await waitFor("WT-MARK-3", 150_000, "worktree completion notification");
	});

	// 4. Named run staying resident for SendMessage below.
	await step("named run: resident completion relayed", async () => {
		await promptTurn(
			"Use the Agent tool with subagent_type 'general-purpose', name 'bg1', and task: \"Reply with exactly the single token BG-MARK-7 and nothing else.\" Then tell me you started it.",
			120_000,
			"named dispatch",
		);
		await waitFor("BG-MARK-7", 150_000, "named-run completion notification");
	});

	// 5. SendMessage to the resident child.
	await step("SendMessage: resident reply relayed", async () => {
		await promptTurn(
			"Use the SendMessage tool with to 'bg1' and message: \"Reply with exactly the single token MSG-MARK-9 and nothing else.\" Then tell me you sent it.",
			120_000,
			"SendMessage dispatch",
		);
		await waitFor("MSG-MARK-9", 150_000, "SendMessage reply notification");
	});

	// 6. Mid-turn steer: an agent completing while the main turn is busy on a
	// slow tool call must be attended INSIDE that same turn (the notification
	// is steered in after the tool batch), so the marker is present by the
	// time this turn settles — a followUp regression would deliver it in a
	// later turn and fail the check.
	await step("steer: completion attended mid-turn", async () => {
		await promptTurn(
			"Do these in order, in this one reply: (1) Use the Agent tool with subagent_type 'general-purpose' and task: \"Reply with exactly the single token STEER-MARK-11 and nothing else.\" (2) Immediately after starting it, run the Bash command `ping -c 25 127.0.0.1` and wait for it to finish. (3) Then, if the agent's completion notification has arrived, end your reply with the agent's token.",
			240_000,
			"steer turn",
		);
		if (!seenMarkers.has("STEER-MARK-11")) throw new Error("STEER-MARK-11 not delivered within the busy turn");
	});
};

run()
	.catch((e) => {
		console.error(`SCENARIO ERROR: ${e.message}`);
	})
	.finally(async () => {
		// Let the sampler catch any late process, then assert the architectural claims.
		await new Promise((r) => setTimeout(r, 1000));
		sampler.stop();
		clearTimeout(overall);

		let skipped = 0;
		if (!supportsSampling) {
			skipped = 2;
			console.log(`SKIP nested pi and MCP reuse checks: process sampling is unsupported on ${process.platform}`);
		} else if (unobserved.length) {
			check("architecture: process sampling", false, `no valid process-table observations during: ${unobserved.join(", ")}`);
		} else {
			check(
				"architecture: no nested pi process ever spawned",
				sampler.nestedPiSeen.length === 0,
				sampler.nestedPiSeen.length ? sampler.nestedPiSeen.map((n) => `${n.pid}:${n.args}`).join(" | ") : "descendant tree stayed pi-free",
			);
			if (sampler.mcpBaseline === 0 && sampler.mcpMax === 0) {
				skipped = 1;
				console.log("SKIP MCP connection reuse: no server process was observed");
			} else {
				check(
					"architecture: MCP server process count stayed within the baseline",
					sampler.mcpBaseline !== undefined && sampler.mcpMax <= sampler.mcpBaseline,
					`baseline=${sampler.mcpBaseline ?? "unavailable"} max=${sampler.mcpMax}`,
				);
			}
		}

		try { child.kill(); } catch {}
		// Raw stream kept for diagnosis when a marker/turn assertion fails.
		try {
			writeFileSync(join(scratch, "raw-stdout.txt"), rawStdout);
		} catch {}
		const ok = results.every((r) => r.passed);
		const summary = ok ? (skipped ? "PASS" : "ALL PASS") : "SOME FAILED";
		const skippedText = skipped ? `; ${skipped} architecture check${skipped === 1 ? "" : "s"} skipped` : "";
		console.log(`\n${summary} (${results.filter((r) => r.passed).length}/${results.length})${skippedText}`);
		console.log(`scratch: ${scratch}`);
		process.exit(ok ? 0 : 2);
	});
