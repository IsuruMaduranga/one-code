import { expect, it } from "vitest";
import { GOLDEN_SIDE_QUESTION, goldenSideCallKind } from "../e2e/golden-fixture.ts";

it("recognizes the fixture's final side question and compaction prompt", () => {
	const content = [{ type: "text", text: `<system-reminder>Context</system-reminder>\n\n${GOLDEN_SIDE_QUESTION}` }];
	expect(goldenSideCallKind({ content })).toBe("side question");
	expect(goldenSideCallKind({ content: "<system-reminder>\n## Compact Instructions\nGolden compaction instructions.\n</system-reminder>" })).toBe("compaction");
	expect(goldenSideCallKind({ content: `Earlier: ${GOLDEN_SIDE_QUESTION}\nNow reply OK.` })).toBeUndefined();
	expect(goldenSideCallKind(undefined)).toBeUndefined();
});
