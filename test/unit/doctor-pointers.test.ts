/**
 * Notices outside the doctor that send the user to /doctor: they name it only
 * while the profile has the feature.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeProfile, setActiveProfileForTest } from "../../extensions/lib/profile/profile.ts";
import { noMcpServersMessage } from "../../extensions/tools/mcp/config.ts";
import { handleCompactionKeep } from "../../extensions/ui/branding/compaction-keep.ts";
import { handleReplacedBuiltins } from "../../extensions/ui/branding/replaced-builtins.ts";
import { createFakeCtx } from "./helpers/fake-pi.ts";
import { tempHome } from "./helpers/temp-home.ts";

afterEach(() => {
	setActiveProfileForTest(undefined);
	vi.unstubAllEnvs();
});

/** Every notice at once: the two startup questions fail to open, and /mcp has no servers. */
async function notices(doctor: boolean): Promise<string[]> {
	const { home, cwd } = tempHome("doctor-pointers-");
	mkdirSync(join(home, "agent"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "agent"));
	const shipped = activeProfile();
	setActiveProfileForTest({ ...shipped, features: new Set([...shipped.features, "compaction", "doctor"].filter((id) => doctor || id !== "doctor")) as typeof shipped.features });
	const ctx = createFakeCtx({ cwd, hasUI: true, mode: "tui" }) as { ui: { select: () => Promise<string> }; _notified: { message: string }[] };
	ctx.ui.select = async () => {
		throw new Error("no dialog");
	};
	await handleCompactionKeep(ctx as never);
	await handleReplacedBuiltins(ctx as never);
	return [...ctx._notified.map((notice) => notice.message), noMcpServersMessage(undefined)];
}

describe("pointers to /doctor outside the doctor", () => {
	it("send the user there while the profile has it", async () => {
		const texts = await notices(true);
		expect(texts).toHaveLength(3);
		for (const text of texts) expect(text).toContain("Run /doctor");
	});

	it("name no /doctor on a profile without it", async () => {
		const texts = await notices(false);
		expect(texts).toHaveLength(3);
		for (const text of texts) expect(text).not.toContain("/doctor");
		expect(texts[2]).toMatch(/^No MCP servers configured\. Add servers to /);
	});
});
