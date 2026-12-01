import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { exited, until } from "./helpers/process-alive.ts";

it.skipIf(process.platform === "win32").each([
	["SIGINT", false, 130], ["SIGTERM", true, 143],
] as const)("cleans the interrupted exit probe on %s, keep=%s", async (signal, keep, code) => {
	const root = mkdtempSync(join(tmpdir(), "exit-interrupt-"));
	const marker = join(root, "ready");
	const preload = join(root, "pi.mjs");
	// Hold pi's startup after it spawns a detached, tagged worker that a group kill cannot reach.
	writeFileSync(preload, `
		import { spawn } from "node:child_process";
		import { writeFileSync } from "node:fs";
		if (process.env.EXIT_PROBE_TAG) {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", process.env.EXIT_PROBE_TAG + ":hook"], {
				detached: true, stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" }
			});
			writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, child.pid, process.env.HOME]));
			setInterval(() => {}, 1000);
			await new Promise(() => {});
		}
	`);
	const probe = spawn(process.execPath, [resolve("test/e2e/exit-probe.mjs"), "--only", "rpc-stdin", ...(keep ? ["--keep"] : [])], {
		env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
		stdio: "ignore",
	});
	const done = once(probe, "exit");
	try {
		expect(await until(() => existsSync(marker), 200)).toBe(true);
		const [pi, worker, home] = JSON.parse(readFileSync(marker, "utf8")) as [number, number, string];
		probe.kill(signal);
		expect(await done).toEqual([code, null]);
		expect(await until(() => exited(pi) && exited(worker))).toBe(true);
		expect(existsSync(home)).toBe(keep);
	} finally {
		probe.kill("SIGTERM");
		const forceExit = setTimeout(() => probe.kill("SIGKILL"), 5_000);
		try { await done; }
		finally { clearTimeout(forceExit); }
		if (existsSync(marker)) {
			const [pi, worker] = JSON.parse(readFileSync(marker, "utf8")) as [number, number, string];
			for (const pid of [pi, worker]) if (!exited(pid)) process.kill(pid, "SIGKILL");
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 20_000);
