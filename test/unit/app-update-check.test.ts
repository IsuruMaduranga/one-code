import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, promises as fs, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CHECK_INTERVAL_MS,
	HOMEBREW_MIN_RELEASE_AGE_MS,
	checkedRecently,
	createUpdateCheck,
	isNewerVersion,
	isOffline,
	pickAvailableVersion,
} from "../../extensions/lib/app/update-check.mjs";

const DAY = 24 * 60 * 60 * 1000;

/** A registry packument whose `time` map dates each version `ageMs` before `now`. */
function packument(latest: string, ages: Record<string, number>, now = Date.now()) {
	const time: Record<string, string> = { created: new Date(now - 365 * DAY).toISOString() };
	for (const [version, ageMs] of Object.entries(ages)) time[version] = new Date(now - ageMs).toISOString();
	return { "dist-tags": { latest }, time };
}

describe("isNewerVersion", () => {
	it("orders plain x.y.z versions", () => {
		expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true);
		expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false);
		expect(isNewerVersion("0.1.0", "0.2.0")).toBe(false);
		expect(isNewerVersion("1.0", "0.99.99")).toBe(true);
	});

	it("treats unparseable versions as not newer", () => {
		expect(isNewerVersion("0.2.0-beta.1", "0.1.0")).toBe(false);
		expect(isNewerVersion("", "0.1.0")).toBe(false);
	});
});

describe("pickAvailableVersion", () => {
	const now = Date.UTC(2026, 8, 22, 12);
	const doc = packument("0.4.0", { "0.3.0": 10 * DAY, "0.3.1": 9 * DAY, "0.4.0": 2 * 60 * 60 * 1000, "0.5.0-beta.1": 30 * DAY }, now);

	it("returns dist-tags.latest when no minimum age is set (the npm route)", () => {
		expect(pickAvailableVersion(doc, { now })).toBe("0.4.0");
		expect(pickAvailableVersion({}, { now })).toBeUndefined();
		expect(pickAvailableVersion(undefined, { now })).toBeUndefined();
	});

	it("skips a version published within the minimum age and falls back to the newest older one", () => {
		expect(pickAvailableVersion(doc, { minReleaseAgeMs: HOMEBREW_MIN_RELEASE_AGE_MS, now })).toBe("0.3.1");
		// A day later the fresh release qualifies.
		expect(pickAvailableVersion(doc, { minReleaseAgeMs: HOMEBREW_MIN_RELEASE_AGE_MS, now: now + DAY })).toBe("0.4.0");
	});

	it("never picks a prerelease and copes with a packument without time", () => {
		const onlyBeta = packument("0.5.0-beta.1", { "0.5.0-beta.1": 30 * DAY }, now);
		expect(pickAvailableVersion(onlyBeta, { minReleaseAgeMs: DAY, now })).toBeUndefined();
		expect(pickAvailableVersion({ "dist-tags": { latest: "0.4.0" } }, { minReleaseAgeMs: DAY, now })).toBeUndefined();
	});
});

type SessionStartHandler = (event: unknown, ctx: unknown) => void;

function harness(mode = "tui") {
	let handler: SessionStartHandler | undefined;
	const pi = {
		on: (event: string, fn: SessionStartHandler) => {
			if (event === "session_start") handler = fn;
		},
	};
	const notify = vi.fn();
	const ctx = { mode, hasUI: true, ui: { notify } };
	return { pi, ctx, notify, fire: () => handler?.({}, ctx) };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A cache hit can finish silently. Wait for its read before checking the outcome. */
async function fireFromCache(tui: ReturnType<typeof harness>) {
	const read = vi.spyOn(fs, "readFile");
	try {
		tui.fire();
		expect(read).toHaveBeenCalledOnce();
		await read.mock.results[0].value;
		await flush();
	} finally {
		read.mockRestore();
	}
}

function stampPath() {
	const dir = mkdtempSync(join(tmpdir(), "onecode-update-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "last-update-check");
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("createUpdateCheck", () => {
	it("keeps invalid registry versions out of notices and the daily stamp", async () => {
		const invalid = `${"9".repeat(260)}.0.0`;
		const stamp = stampPath();
		const fetchMock = vi.fn(async () => ({ ok: true, json: async () => packument(invalid, { [invalid]: 2 * DAY, "0.2.0": 2 * DAY }) }));
		vi.stubGlobal("fetch", fetchMock);
		const brew = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "brew", stampPath: stamp, minReleaseAgeMs: DAY })(brew.pi);
		brew.fire();
		await vi.waitFor(() => expect(brew.notify).toHaveBeenCalledWith(expect.stringContaining("0.2.0"), "info"));
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readFileSync(stamp, "utf8")).not.toContain(invalid);

		const tui = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "upgrade", stampPath: stamp })(tui.pi);
		writeFileSync(stamp, JSON.stringify({ checkedAt: Date.now(), versions: { 0: "01.2.3" } }));
		await fireFromCache(tui);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(tui.notify).not.toHaveBeenCalled();
	});

	it("notifies with the upgrade hint when the registry has a newer version", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => packument("0.9.0", { "0.9.0": 2 * DAY }) })),
		);
		const { pi, notify, fire } = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "brew upgrade one-code" })(pi);
		fire();
		await flush();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("0.9.0"), "info");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("brew upgrade one-code"), "info");
	});

	it("holds the Homebrew hint until the release is a day old, since brew cannot install it before", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => packument("0.4.0", { "0.3.1": 9 * DAY, "0.4.0": 60 * 60 * 1000 }) })),
		);
		const brew = harness();
		createUpdateCheck({ currentVersion: "0.3.1", upgradeHint: "brew upgrade onecode", minReleaseAgeMs: HOMEBREW_MIN_RELEASE_AGE_MS })(brew.pi);
		brew.fire();
		await flush();
		expect(brew.notify).not.toHaveBeenCalled();

		// The npm route announces it at once.
		const npm = harness();
		createUpdateCheck({ currentVersion: "0.3.1", upgradeHint: "npm install -g @one-ai/one-code" })(npm.pi);
		npm.fire();
		await flush();
		expect(npm.notify).toHaveBeenCalledWith(expect.stringContaining("0.4.0"), "info");
	});

	it("stays silent when up to date, on registry errors, and without a UI", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => packument("0.1.0", { "0.1.0": 2 * DAY }) })),
		);
		const same = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x" })(same.pi);
		same.fire();
		await flush();
		expect(same.notify).not.toHaveBeenCalled();

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);
		const offline = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x" })(offline.pi);
		offline.fire();
		await flush();
		expect(offline.notify).not.toHaveBeenCalled();

		const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => packument("9.9.9", { "9.9.9": 2 * DAY }) }));
		vi.stubGlobal("fetch", fetchSpy);
		const headless = harness();
		(headless.ctx as { hasUI: boolean }).hasUI = false;
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x" })(headless.pi);
		headless.fire();
		await flush();
		expect(headless.notify).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("skips the registry check when an RPC client provides a UI", async () => {
		const fetchMock = vi.fn(async () => ({ ok: true, json: async () => packument("9.9.9", {}) }));
		vi.stubGlobal("fetch", fetchMock);
		const rpc = harness("rpc");
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "upgrade" })(rpc.pi);
		rpc.fire();
		await flush();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(rpc.notify).not.toHaveBeenCalled();
	});
});

describe("offline and cadence gating", () => {
	it("returns while the daily stamp is being read and shares that lookup across starts", async () => {
		let finishRead!: (value: string) => void;
		const pendingRead = new Promise<string>((resolve) => { finishRead = resolve; });
		const read = vi.spyOn(fs, "readFile").mockReturnValueOnce(pendingRead);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		try {
			const tui = harness();
			createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x", stampPath: stampPath() })(tui.pi);
			expect(tui.fire()).toBeUndefined();
			tui.fire();
			expect(read).toHaveBeenCalledTimes(1);
			expect(tui.notify).not.toHaveBeenCalled();
			finishRead(JSON.stringify({ checkedAt: Date.now(), versions: { 0: "0.2.0" } }));
			await flush();
			expect(tui.notify).toHaveBeenCalledTimes(2);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it("isOffline reads PI_OFFLINE the way pi does", () => {
		expect(isOffline({ PI_OFFLINE: "1" })).toBe(true);
		expect(isOffline({ PI_OFFLINE: "true" })).toBe(true);
		expect(isOffline({ PI_OFFLINE: "yes" })).toBe(true);
		expect(isOffline({ PI_OFFLINE: "0" })).toBe(false);
		expect(isOffline({})).toBe(false);
	});

	it("checkedRecently is true only for a readable stamp inside the interval", () => {
		const stamp = stampPath();
		expect(checkedRecently(stamp)).toBe(false); // missing
		writeFileSync(stamp, String(Date.now() - 60_000));
		expect(checkedRecently(stamp)).toBe(true);
		writeFileSync(stamp, String(Date.now() - CHECK_INTERVAL_MS - 1));
		expect(checkedRecently(stamp)).toBe(false);
		writeFileSync(stamp, "garbage");
		expect(checkedRecently(stamp)).toBe(false);
		expect(checkedRecently(undefined)).toBe(false);
	});

	it("repeats an available update without a second fetch and stops after upgrading", async () => {
		const fetchMock = vi.fn(async () => ({ ok: true, json: async () => packument("9.9.9", { "9.9.9": 2 * DAY }) }));
		vi.stubGlobal("fetch", fetchMock);
		const stamp = stampPath();

		vi.stubEnv("PI_OFFLINE", "1");
		const offline = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x", stampPath: stamp })(offline.pi);
		offline.fire();
		await flush();
		expect(fetchMock).not.toHaveBeenCalled();
		vi.unstubAllEnvs();

		const first = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x", stampPath: stamp })(first.pi);
		first.fire();
		await vi.waitFor(() => expect(first.notify).toHaveBeenCalledTimes(1));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(checkedRecently(stamp)).toBe(true);

		// Same day, next start (or a /clear): no second request.
		const second = harness();
		createUpdateCheck({ currentVersion: "0.1.0", upgradeHint: "x", stampPath: stamp })(second.pi);
		await fireFromCache(second);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(second.notify.mock.calls).toEqual(first.notify.mock.calls);

		const updated = harness();
		createUpdateCheck({ currentVersion: "9.9.9", upgradeHint: "x", stampPath: stamp })(updated.pi);
		await fireFromCache(updated);
		expect(updated.notify).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("reuses the installable release for each method when npm and Homebrew share an agent directory", async () => {
		const stamp = stampPath();
		const fetchMock = vi.fn(async () => ({ ok: true, json: async () => packument("0.4.0", { "0.3.1": 9 * DAY, "0.4.0": 60 * 60 * 1000 }) }));
		vi.stubGlobal("fetch", fetchMock);
		const npm = harness();
		createUpdateCheck({ currentVersion: "0.3.0", upgradeHint: "npm", stampPath: stamp })(npm.pi);
		npm.fire();
		await vi.waitFor(() => expect(npm.notify).toHaveBeenCalledWith(expect.stringContaining("0.4.0"), "info"));

		const brew = harness();
		createUpdateCheck({ currentVersion: "0.3.0", upgradeHint: "brew", stampPath: stamp, minReleaseAgeMs: DAY })(brew.pi);
		await fireFromCache(brew);
		expect(brew.notify).toHaveBeenCalledWith(expect.stringContaining("0.3.1"), "info");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retains an outstanding update when the next daily fetch fails", async () => {
		const stamp = stampPath();
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, json: async () => packument("0.4.0", {}) })
			.mockRejectedValueOnce(new Error("unavailable"));
		vi.stubGlobal("fetch", fetchMock);
		const { pi, fire, notify } = harness();
		createUpdateCheck({ currentVersion: "0.3.0", upgradeHint: "upgrade", stampPath: stamp })(pi);
		fire();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DAY);
		onTestFinished(() => { clock.mockRestore(); });
		fire();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
		fire();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(3));
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
