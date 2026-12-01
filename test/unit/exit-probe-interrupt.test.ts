import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { exited, until } from "./helpers/process-alive.ts";

it.each([false, true])("honors keep=%s when fixture setup fails before launch", (keep) => {
	const root = mkdtempSync(join(tmpdir(), "exit-setup-"));
	try {
		const preload = join(root, "fail-setup.mjs");
		writeFileSync(preload, `
			import fs from "node:fs";
			import { basename } from "node:path";
			import { syncBuiltinESMExports } from "node:module";
			const write = fs.writeFileSync;
			fs.writeFileSync = (file, ...args) => {
				if (basename(file) === "README.md") throw new Error("fixture write failed");
				return write(file, ...args);
			};
			syncBuiltinESMExports();
		`);
		const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, resolve("test/e2e/exit-probe.mjs"), "--only", "rpc-stdin", ...(keep ? ["--keep"] : [])], {
			env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root }, encoding: "utf8", timeout: 10_000,
		});
		expect(result.status).toBe(1);
		expect(result.stdout + result.stderr).toContain("fixture write failed");
		expect(readdirSync(root).filter((entry) => entry.startsWith("exit-probe-"))).toHaveLength(keep ? 1 : 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === "win32").each([
	["SIGINT", false, 130], ["SIGTERM", true, 143],
] as const)("cleans the interrupted exit probe on %s, keep=%s", async (signal, keep, code) => {
	const root = mkdtempSync(join(tmpdir(), "exit-interrupt-"));
	// This fixture stops before it opens a session. An enclosing project keeps
	// the probe from reserving scratch outside the directory this test owns.
	mkdirSync(join(root, ".git"));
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
		// Leave time for fixture cleanup before the test's 20-second timeout.
		timeout: 15_000,
		killSignal: "SIGKILL",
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
		try {
			await done;
		} finally {
			if (existsSync(marker)) {
				const [pi, worker] = JSON.parse(readFileSync(marker, "utf8")) as [number, number, string];
				for (const pid of [pi, worker]) if (!exited(pid)) process.kill(pid, "SIGKILL");
			}
			rmSync(root, { recursive: true, force: true });
		}
	}
}, 20_000);
