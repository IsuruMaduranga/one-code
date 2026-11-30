import { homedir, tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it("resolves pi's configuration inside the test file's temporary home", () => {
	const home = homedir();
	expect(dirname(home)).toBe(resolve(tmpdir()));
	expect(getAgentDir().startsWith(home + sep)).toBe(true);
});
