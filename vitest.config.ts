import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Locate the optional test shell before each file receives its own home.
		provide: { portablePwshDir: join(homedir(), ".cache", "cc-windows-mode", "pwsh") },
		// A git worktree left under .claude/worktrees (live probes, agent
		// isolation) holds a whole copy of the suite: collected too, it ran the
		// suite three times over and hung it (2026-11-18).
		exclude: [...configDefaults.exclude, ".claude/worktrees/**"],
		// Unit tests run with an EMPTY model catalog so a fake row is never
		// classified by the real catalog entry behind the same id (and the suite
		// does not drift when the bundled catalogs are regenerated). The
		// catalog-wide snapshot test opts back into the bundled copy itself.
		// The profile in force adds its own setup (One Code's: the source
		// provider and its config mode); the base suite runs without it.
		setupFiles: ["test/setup.ts", ...(existsSync(join(import.meta.dirname, "profile/test/setup.ts")) ? ["profile/test/setup.ts"] : [])],
	},
});
