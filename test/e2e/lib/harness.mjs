/**
 * What the e2e harnesses that run pi share: an environment with nothing that
 * steers pi or One Code, a fresh HOME with this repo as pi's only package, a
 * JSONL client for pi's RPC mode, and a kill that cannot be refused.
 * golden-requests.mjs and exit-probe.mjs run pi offline through all four;
 * live-smoke.mjs uses killHard.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withCompactionKeepBackfilled } from "../../../extensions/lib/app/compaction-keep.mjs";
import { withReplacedBuiltinsOff } from "../../../extensions/lib/app/replaced-builtins.mjs";
import { findGitRoot } from "../../../extensions/lib/context/git.ts";
import { ownerDirProblem, sessionScratchpadDir } from "../../../extensions/lib/core/scratchpad.ts";

/** This repository's root. */
export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Reserve only the fresh project's own scratch tree. An existing or replaced tree belongs to someone else. */
export function claimGateScratch(project) {
	const gitRoot = findGitRoot(project);
	if (gitRoot && gitRoot !== project) return;
	const path = dirname(dirname(sessionScratchpadDir(project, "gate")));
	const owner = dirname(path);
	mkdirSync(owner, { recursive: true, mode: 0o700 });
	const stat = lstatSync(owner);
	if (!stat.isDirectory() || (process.getuid && ownerDirProblem({
		isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink(), uid: stat.uid, mode: stat.mode,
	}, process.getuid()))) return;
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if (error.code === "EEXIST") return;
		throw error;
	}
	const original = lstatSync(path, { bigint: true });
	const marker = join(path, `.gate-${randomUUID()}`);
	writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
	return () => {
		const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino && lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
			rmSync(path, { recursive: true });
		}
	};
}

/** pi encodes a project's path under sessions/ by replacing separators and colons. */
export function piSessionDirectoryName(project) {
	return `--${project.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Select a gate's named cases in declaration order. A typo must not skip a requested check. */
export function selectCases(cases, only, nameOf) {
	if (only === undefined) return cases;
	const requested = new Set(only.split(","));
	const available = cases.map(nameOf);
	for (const name of requested) {
		if (!available.includes(name)) {
			console.error(`Unknown --only name ${JSON.stringify(name)}. Choose from ${available.join(", ")}.`);
			process.exit(2);
		}
	}
	return cases.filter((entry) => requested.has(nameOf(entry)));
}

/** The first differing field in two serialized JSON values, including a change in key order. */
export function firstJsonDifference(actual, expected, path = "$") {
	if (actual === expected) return undefined;
	if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object" || Array.isArray(actual) !== Array.isArray(expected)) {
		return { path, expected, actual };
	}
	const keys = Object.keys(actual);
	const expectedKeys = Object.keys(expected);
	for (const key of new Set([...keys, ...expectedKeys])) {
		const diff = firstJsonDifference(actual[key], expected[key], `${path}.${key}`);
		if (diff) return diff;
	}
	const index = keys.findIndex((key, i) => key !== expectedKeys[i]);
	return index < 0 ? undefined : { path: `${path} (key ${index + 1})`, expected: expectedKeys[index], actual: keys[index] };
}

const STEERING_PREFIXES = ["PI_", "CC_", "ONECODE_", "ONE_CODE_", "CLAUDE_", "ANTHROPIC_", "OPENAI_", "OPENROUTER_", "OPEN_ROUTER_", "BRAVE_", "TAVILY_", "EXA_"];

/** The parent's environment without anything that steers pi or One Code, nor any variable starting with one of `extraPrefixes`. */
export function cleanEnv(extraPrefixes = []) {
	const prefixes = [...STEERING_PREFIXES, ...extraPrefixes];
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
		env[key] = value;
	}
	return env;
}

/**
 * Lay out one offline run under `root`: a HOME with pi's agent dir (this repo
 * as the only package, the app's settings: pi's replaced built-ins off and the
 * compaction keep window) and One Code's state folder forcing `model` onto
 * `tier`, and an empty project directory. Returns the paths and the run's base
 * environment (`cleanEnv(extraPrefixes)` with HOME, the request dump path the
 * golden fixture writes to, no update check and UTC); callers add their keys.
 */
export function writeFreshHome(root, { model, tier, extraPrefixes = [] }) {
	const home = join(root, "home");
	const agentDir = join(home, ".pi", "agent");
	const project = join(root, "project");
	const dump = join(root, "requests.jsonl");
	for (const dir of [agentDir, join(home, ".onecode"), project]) mkdirSync(dir, { recursive: true });
	const settings = withCompactionKeepBackfilled({ quietStartup: true, packages: [repo], extensions: withReplacedBuiltinsOff(undefined).extensions }).settings;
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
	writeFileSync(join(home, ".onecode", "settings.json"), `${JSON.stringify({ modelTiers: { [model]: tier } }, null, 2)}\n`);
	const env = {
		...cleanEnv(extraPrefixes),
		HOME: home,
		...(process.platform === "win32" ? { USERPROFILE: home } : {}),
		GOLDEN_DUMP: dump,
		ONECODE_NO_UPDATE_CHECK: "1",
		TZ: "UTC",
	};
	return { home, agentDir, project, dump, env };
}

const DIALOG_METHODS = ["select", "confirm", "input", "editor"];

/**
 * A JSONL client for pi's RPC mode over the child's stdio. Every dialog
 * (`extension_ui_request` select, confirm, input or editor) is answered with
 * what `onDialog(event)` returns (`{ value }`), or cancelled when it returns
 * nothing; then every event goes to the `onEvent` listeners. `send(command)`
 * resolves with its response, `waitFor(match, ms)` with the first matching
 * event, and `write(command)` sends a line with no wait.
 */
export function rpcClient(child, onDialog = () => undefined) {
	const listeners = new Set();
	let buffer = "";
	let next = 0;
	const write = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);
	// Decode as a stream: a UTF-8 character split across two chunks stays whole.
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let at;
		while ((at = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, at);
			buffer = buffer.slice(at + 1);
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			if (event.type === "extension_ui_request" && DIALOG_METHODS.includes(event.method)) {
				write({ type: "extension_ui_response", id: event.id, ...(onDialog(event) ?? { cancelled: true }) });
			}
			for (const listener of [...listeners]) listener(event);
		}
	});
	const onEvent = (listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	const waitFor = (match, ms = 60_000) =>
		new Promise((resolveWait, reject) => {
			const off = onEvent((event) => {
				if (!match(event)) return;
				off();
				clearTimeout(timer);
				resolveWait(event);
			});
			const timer = setTimeout(() => {
				off();
				reject(new Error("timed out waiting for an RPC event"));
			}, ms);
		});
	const send = (command) => {
		const id = `rpc-${next++}`;
		const response = waitFor((event) => event.type === "response" && event.id === id);
		write({ id, ...command });
		return response;
	};
	return { send, write, waitFor, onEvent };
}

/** SIGKILL `pid`; on Windows `taskkill /F /T` from System32 (the tree), then the process itself. Never throws. */
export function killHard(pid) {
	if (process.platform === "win32") {
		try {
			execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
		} catch {
			// Gone, or taskkill failed: the direct kill below still runs.
		}
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}
