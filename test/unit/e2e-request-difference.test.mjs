import { expect, it } from "vitest";
import { firstJsonDifference, piSessionDirectoryName } from "../e2e/lib/harness.mjs";

it("recognizes pi's encoded session folder under a temporary path with punctuation", () => {
	expect(piSessionDirectoryName("/tmp/probe.1/my project")).toBe("--tmp-probe.1-my project--");
	expect(piSessionDirectoryName("C:\\Temp\\probe.1\\my project")).toBe("--C--Temp-probe.1-my project--");
});

it("distinguishes reordered fields in otherwise identical captured requests", () => {
	const body = { messages: [], tools: [] };
	expect(firstJsonDifference({ body }, { body: structuredClone(body) })).toBeUndefined();
	expect(firstJsonDifference({ body }, { body: { tools: [], messages: [] } })).toEqual({
		path: "$.body (key 1)", expected: "tools", actual: "messages",
	});
});

it("reports the differing value for a missing field, a changed item or a null body", () => {
	expect(firstJsonDifference({ tools: [] }, {})).toEqual({ path: "$.tools", expected: undefined, actual: [] });
	expect(firstJsonDifference([1, 2], [1, 3])).toEqual({ path: "$.1", expected: 3, actual: 2 });
	expect(firstJsonDifference({}, null)).toEqual({ path: "$", expected: null, actual: {} });
});
