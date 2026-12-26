/**
 * Path deny and ask rules through the whole permission gate: they hold through
 * an in-project symlink, whichever tool or shell line reaches the file. Also
 * what the gate judges when a path is a link or is spelled twice, and which
 * refusals it reports as the user's rule.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLASSIFIER_TOOL_META } from "../../extensions/safety/permissions/auto-mode/history.ts";
import { buildGate } from "./helpers/permission-gate-harness.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";
import { decide, parseRules } from "../../extensions/lib/rules/matcher.ts";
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
async function gate(permissions: Record<string, unknown>, model = "claude-opus-5-5") {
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
		model: { provider: "anthropic", id: model, contextWindow: 200_000 },
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "s1", getSessionDir: () => join(root, "session"), getBranch: () => [] },
	});
	await fake.fire("session_start", { reason: "startup" }, ctx);
	let id = 0;
	/** The gate's refusal, or undefined when the call runs. */
	const call = async (mode: string, toolName: string, input: Record<string, unknown>): Promise<string | undefined> => {
		fake.events.emit(MODE_CHANNEL, { mode });
		const result = await fake.fireOne<{ block?: boolean; reason?: string }>("tool_call", { toolName, input, toolCallId: `c${++id}` }, ctx);
		return result?.block ? (result.reason ?? "") : undefined;
	};
	return Object.assign(call, { cwd, entries: fake.appendedEntries });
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

describe("a Read rule with a path", () => {
	it("binds the search and list tools on that path, and on the folder a folder/** rule names", async () => {
		const call = await gate({ deny: ["Read(secrets/**)"] });
		for (const path of ["secrets/key.txt", "secrets", "s", "s/key.txt"]) {
			expect(await call("auto", "grep", { pattern: ".", path })).toContain("Read(secrets/**)");
			expect(await call("auto", "find", { pattern: "*", path })).toContain("Read(secrets/**)");
		}
		expect(await call("auto", "ls", { path: "secrets" })).toContain("Read(secrets/**)");
		expect(await call("auto", "grep", { pattern: ".", path: "docs" })).toBeUndefined();
	});

	const READS = ["cat secrets/key.txt", "cat < secrets/key.txt", "cat s/key.txt", "cd secrets && cat key.txt", "(cd docs && ls) && cd docs/../secrets && cat ./key.txt", "grep -r x secrets", "head -n 1 docs/a.md secrets/key.txt"];

	it.each(["auto", "acceptEdits", "default", "plan"])("keeps a shell line that names the path off the fast path in %s mode", async (mode) => {
		const call = await gate({ deny: ["Read(secrets/**)"], allow: ["Bash(cat:*)"] });
		for (const command of READS) expect(await call(mode, "bash", { command }), command).toBeDefined();
		for (const command of ["cat docs/a.md", "echo secrets/key.txt", "grep secrets/key.txt docs/a.md"]) expect(await call(mode, "bash", { command }), command).toBeUndefined();
	});

	it("asks for the line under an ask rule, in auto mode too", async () => {
		const call = await gate({ ask: ["Read(secrets/**)"] });
		expect(await call("auto", "bash", { command: "cat secrets/key.txt" })).toContain("non-interactive");
	});

	it("leaves the shell alone under a bare Read rule and an Edit rule", async () => {
		const call = await gate({ deny: ["Read", "Edit(secrets/**)"] });
		expect(await call("default", "bash", { command: "cat secrets/key.txt" })).toBeUndefined();
		expect(await call("default", "grep", { pattern: ".", path: "secrets" })).toBeUndefined();
	});
});

describe("a Read rule on a folder named like a subcommand", () => {
	it("leaves a script of that name to the allow rules", () => {
		const verdict = (subject: string) => decide({ toolName: "bash", subject, cwd: process.cwd(), mode: "default", deny: parseRules(["Read(./build/**)", "Read(./build)"]), ask: [], allow: parseRules(["Bash"]) }).decision;
		expect(verdict("npm run build")).toBe("allow");
		for (const command of ["cat build", "node build/x.js", "cp -R build out"]) expect(verdict(command), command).not.toBe("allow");
	});
});

describe("a Read rule and the words of a search", () => {
	const verdict = (subject: string) => decide({ toolName: "bash", subject, cwd: process.cwd(), mode: "default", deny: parseRules(["Read(./key)", "Read(./private/**)"]), ask: [], allow: parseRules(["Bash"]) }).decision;

	it("counts an input redirect for any command", () => {
		expect(verdict("xxd -p < key")).not.toBe("allow");
		expect(verdict("xxd -p < other")).toBe("allow");
	});

	it("knows the pattern from the files, however the pattern is given", () => {
		for (const command of [
			"grep -e. private/x", "grep -ePAT private/x", "grep -e PAT private/x", "grep -rne PAT private/x", "grep --regexp=. private/x", "grep --regexp . private/x",
			"grep -f private/x docs/a.md", "grep -fprivate/x docs/a.md", "grep --file=private/x docs/a.md", "grep -- -x private/x", "rg --files private/x", "grep x private/x",
		]) expect(verdict(command), command).not.toBe("allow");
		for (const command of ["grep private/x docs/a.md", "grep -e private/x docs/a.md", "grep --regexp=private/x docs/a.md", "grep -- private/x docs/a.md"]) expect(verdict(command), command).toBe("allow");
	});
});

describe("a line that changes folder many times", () => {
	it("is judged without the work doubling at every cd", () => {
		const command = Array.from({ length: 40 }, (_, i) => `cd packages/p${i} && npm test && cd ../..`).join("\n");
		const started = performance.now();
		decide({ toolName: "bash", subject: command, cwd: process.cwd(), mode: "default", deny: parseRules(["Read(./.env)"]), ask: [], allow: [] });
		expect(performance.now() - started).toBeLessThan(5000);
	});
});

describe("a write through a symlink on a model without the fast paths", () => {
	it("sends one that lands on a file that runs later to the classifier", async () => {
		const call = await gate({}, "claude-haiku-4-5");
		writeFileSync(join(call.cwd, "Makefile"), "all:\n");
		symlinkSync("Makefile", join(call.cwd, "notes"), "file");
		expect(await call("auto", "write", { path: "docs/b.md", content: "" })).toBeUndefined();
		expect(await call("auto", "write", { path: "Makefile", content: "" })).toBeDefined();
		expect(await call("auto", "write", { path: "notes", content: "" })).toBeDefined();
	});
});

describe("what the classifier is told of a refusal", () => {
	const denied = (call: Awaited<ReturnType<typeof gate>>) => call.entries.filter((entry) => entry.customType === CLASSIFIER_TOOL_META && "deniedSubject" in (entry.data as object)).map((entry) => entry.data);

	it("records a call the user's own deny rule refused", async () => {
		const call = await gate({ deny: ["Read(secrets/**)"] });
		await call("auto", "read", { path: "secrets/key.txt" });
		expect(denied(call)).toMatchObject([{ rule: "Read(secrets/**)" }]);
	});

	it("does not call an outside read under the block setting a deny rule", async () => {
		const call = await gate({ blockReadsOutsideWorkingDirectories: true });
		expect(await call("auto", "read", { path: join(tmpdir(), "elsewhere.txt") })).toBeDefined();
		expect(denied(call)).toEqual([]);
	});
});

describe("a child's own gate, with no bridge to the session's", () => {
	it("refuses a call whose path fields disagree", async () => {
		const { handler, cwd, home } = buildGate({ permissions: { defaultMode: "acceptEdits" } });
		roots.push(cwd, home);
		expect(await handler({ toolName: "write", input: { path: "ok.txt", content: "" } })).toBeUndefined();
		expect(await handler({ toolName: "write", input: { path: "ok.txt", file_path: join(home, "other.txt"), content: "" } })).toMatchObject({ block: true });
	});
});
