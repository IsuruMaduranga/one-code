import { expect, it } from "vitest";
import { goldenPlanFile } from "../e2e/golden-fixture.ts";

it("reads the full plan path from the matching tool result in both wire formats", () => {
	const path = 'C:\\work dir\\plans\\a "quoted" plan.md';
	const text = `Your plan file is ${path}, the one file you may write: build your plan there.`;
	const content = [{ type: "text", text }];
	const id = "toolu_golden_plan_enter";
	expect(goldenPlanFile([{ role: "tool", tool_call_id: id, content }])).toBe(path);
	expect(goldenPlanFile([{ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }])).toBe(path);
	expect(() => goldenPlanFile([{ role: "tool", tool_call_id: "another-call", content }])).toThrow("plan path");
});
