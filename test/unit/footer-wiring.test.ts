import { describe, expect, it, vi } from "vitest";
import { ULTRACODE_MODE_CHANNEL, ULTRACODE_STATUS_KEY } from "../../extensions/lib/ui/effort-slider.ts";
import footerExtension from "../../extensions/ui/footer/index.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

async function mountFooter(overrides: Record<string, unknown>) {
	const fake = createFakePi();
	footerExtension(fake.pi as never);
	const setFooter = vi.fn();
	const ctx = createFakeCtx({ hasUI: true, mode: "tui", ui: { setFooter }, ...overrides });
	await fake.fire("session_start", {}, ctx);
	const statuses = new Map<string, string>();
	const footer = setFooter.mock.calls[0][0]({}, {}, {
		getGitBranch: () => null,
		getExtensionStatuses: () => statuses,
		onBranchChange: () => () => {},
	});
	return { fake, ctx, footer, statuses };
}

describe("the mounted footer", () => {
	it.each([
		["session_compact", "compaction", null, "?/100k"],
		["session_tree", "branch_summary", 20_000, "20k/100k (20%)"],
	] as const)("refreshes context and cost on %s before another reply", async (event, entryType, afterTokens, expectedUsage) => {
		const entries = [{ type: "compaction", usage: { cost: { total: 0.10 } } }];
		let tokens: number | null = 80_000;
		const { fake, ctx, footer } = await mountFooter({
			sessionManager: { getEntries: () => entries },
			getContextUsage: () => ({ contextWindow: 100_000, tokens, percent: tokens === null ? null : tokens / 1000 }),
		});
		expect(footer.render(120)[0]).toContain("usage: 80k/100k (80%) · cost: $0.100");
		entries.push({ type: entryType, usage: { cost: { total: 0.05 } } });
		tokens = afterTokens;
		await fake.fire(event, {}, ctx);
		expect(footer.render(120)[0]).toContain(`usage: ${expectedUsage} · cost: $0.150`);
		footer.dispose();
	});

	it("changes the ultracode label when the reasoning level stays the same", async () => {
		const { fake, footer, statuses } = await mountFooter({ thinkingLevel: "xhigh" });
		expect(footer.render(120)[0]).toMatch(/ · xhigh$/);
		fake.events.emit(ULTRACODE_MODE_CHANNEL, { active: true });
		statuses.set(ULTRACODE_STATUS_KEY, "✦ ultracode");
		expect(footer.render(120)[0]).toMatch(/ · ✦ ultracode$/);
		fake.events.emit(ULTRACODE_MODE_CHANNEL, { active: false });
		statuses.delete(ULTRACODE_STATUS_KEY);
		expect(footer.render(120)[0]).toMatch(/ · xhigh$/);
		footer.dispose();
	});
});
