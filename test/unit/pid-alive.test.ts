import { afterEach, describe, expect, it, vi } from "vitest";
import { pidAlive } from "../../extensions/lib/core/pid-alive.ts";

function killThrows(code: string) {
	return vi.spyOn(process, "kill").mockImplementation(() => {
		throw Object.assign(new Error(code), { code });
	});
}

describe("pidAlive", () => {
	afterEach(() => vi.restoreAllMocks());

	it("finds this process", () => {
		expect(pidAlive(process.pid)).toBe(true);
	});

	it("answers no for a pid that cannot be one, without signalling", () => {
		const kill = vi.spyOn(process, "kill");
		for (const pid of [0, -1, 1.5, Number.NaN]) expect(pidAlive(pid)).toBe(false);
		expect(kill).not.toHaveBeenCalled();
	});

	it("counts a process it may not signal (EPERM) as alive", () => {
		killThrows("EPERM");
		expect(pidAlive(4242)).toBe(true);
	});

	it("counts a missing process (ESRCH) as gone", () => {
		killThrows("ESRCH");
		expect(pidAlive(4242)).toBe(false);
	});
});
