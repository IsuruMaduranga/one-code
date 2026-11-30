import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { PORTABLE_PWSH_DIR } from "./helpers/local-pwsh.ts";

it("resolves pi's configuration inside the test file's temporary home", () => {
	const home = homedir();
	expect(dirname(home)).toBe(resolve(tmpdir()));
	expect(getAgentDir().startsWith(home + sep)).toBe(true);
});

it("looks for the portable PowerShell installation outside the isolated home", () => {
	expect(isAbsolute(PORTABLE_PWSH_DIR)).toBe(true);
	expect(PORTABLE_PWSH_DIR.startsWith(homedir() + sep)).toBe(false);
});
