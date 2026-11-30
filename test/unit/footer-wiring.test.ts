import { describe, expect, it, vi } from "vitest";
import footerExtension from "../../extensions/ui/footer/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

describe("the mounted footer", () => {
	it.each([
		["session_compact", "compaction", null, "?/100k"],
		["session_tree", "branch_summary", 20_000, "20k/100k (20%)"],
	] as const)("refreshes context and cost on %s before another reply", async (event, entryType, afterTokens, expectedUsage) => {
		const fake = createFakePi();
		footerExtension(fake.pi as never);
		const entries = [{ type: "compaction", usage: { cost: { total: 0.10 } } }];
		let tokens: number | null = 80_000;
		const setFooter = vi.fn();
		const ctx = createFakeCtx({
			hasUI: true,
			mode: "tui",
			ui: { setFooter },
			sessionManager: { getEntries: () => entries },
			getContextUsage: () => ({ contextWindow: 100_000, tokens, percent: tokens === null ? null : tokens / 1000 }),
		});
		await fake.fire("session_start", {}, ctx);
		const footer = setFooter.mock.calls[0][0]({}, {}, {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			onBranchChange: () => () => {},
		});
		expect(footer.render(120)[0]).toContain("usage: 80k/100k (80%) · cost: $0.100");
		entries.push({ type: entryType, usage: { cost: { total: 0.05 } } });
		tokens = afterTokens;
		await fake.fire(event, {}, ctx);
		expect(footer.render(120)[0]).toContain(`usage: ${expectedUsage} · cost: $0.150`);
		footer.dispose();
	});
});
