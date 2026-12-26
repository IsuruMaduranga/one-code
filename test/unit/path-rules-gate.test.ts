/**
 * Path deny and ask rules through the whole permission gate: they hold through
 * an in-project symlink, whichever tool or shell line reaches the file.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";
import { MODE_CHANNEL } from "../../extensions/lib/rules/plan-mode-channels.ts";
import permissionsExtension from "../../extensions/safety/permissions/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { useShippedProfileWithAllTools } from "./helpers/profile.ts";
import { writeUserSettings } from "./helpers/settings-files.ts";

useShippedProfileWithAllTools();
const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A headless session over a small project: `s` links to `secrets`, `link.yaml` to `config/prod.yaml`. */
async function gate(permissions: Record<string, string[]>) {
	// Mixed case on purpose: where the file system folds case, resolved paths are folded and the cwd is not.
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "Path-Rules-")));
	roots.push(root);
	const cwd = join(root, "project");
	for (const dir of ["secrets", "config", "docs"]) mkdirSync(join(cwd, dir), { recursive: true });
	for (const file of ["secrets/key.txt", "config/prod.yaml", "docs/a.md"]) writeFileSync(join(cwd, file), "x\n");
	symlinkSync("secrets", join(cwd, "s"), "junction");
	symlinkSync("config/prod.yaml", join(cwd, "link.yaml"), "file");
	vi.stubEnv(envName("STATE_DIR"), join(root, brand.stateDir));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "cfg"));
	vi.stubEnv("HOME", root);
	writeUserSettings(cwd, root, { permissions });
	const fake = createFakePi();
	permissionsExtension(fake.pi as never);
	const ctx = createFakeCtx({
		cwd,
		hasUI: false,
		model: { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 200_000 },
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "s1", getSessionDir: () => join(root, "session"), getBranch: () => [] },
	});
	await fake.fire("session_start", { reason: "startup" }, ctx);
	let id = 0;
	/** The gate's refusal, or undefined when the call runs. */
	return async (mode: string, toolName: string, input: Record<string, unknown>): Promise<string | undefined> => {
		fake.events.emit(MODE_CHANNEL, { mode });
		const result = await fake.fireOne<{ block?: boolean; reason?: string }>("tool_call", { toolName, input, toolCallId: `c${++id}` }, ctx);
		return result?.block ? (result.reason ?? "") : undefined;
	};
}

describe("a path deny rule through an in-project symlink", () => {
	it.each(["auto", "acceptEdits", "default"])("refuses the read, the write and the redirect in %s mode", async (mode) => {
		const call = await gate({ deny: ["Read(secrets/**)", "Edit(config/prod.yaml)"] });
		expect(await call(mode, "read", { path: "s/key.txt" })).toContain("Read(secrets/**)");
		expect(await call(mode, "write", { path: "link.yaml", content: "" })).toContain("Edit(config/prod.yaml)");
		expect(await call(mode, "edit", { path: "link.yaml", edits: [] })).toContain("Edit(config/prod.yaml)");
		expect(await call(mode, "bash", { command: "echo x > link.yaml" })).toContain("Edit(config/prod.yaml)");
		expect(await call(mode, "read", { path: "docs/a.md" })).toBeUndefined();
	});

	it("does not let an allow rule for the target cover the link's spelling", async () => {
		const call = await gate({ allow: ["Edit(config/**)"] });
		expect(await call("dontAsk", "edit", { path: "config/prod.yaml", edits: [] })).toBeUndefined();
		expect(await call("dontAsk", "edit", { path: "link.yaml", edits: [] })).toBeDefined();
	});
});
