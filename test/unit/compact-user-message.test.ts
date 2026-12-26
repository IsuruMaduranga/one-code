/**
 * The app draws a user message without blank rows above and below its text.
 * Runs against the installed pi's component, so a pi release that renames what
 * the patch reaches fails here rather than bringing the rows back silently.
 */
import { initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JS module of the launcher
import { compactUserMessages } from "../../extensions/lib/app/compact-user-message.mjs";

const START = "\x1b]133;A\x07";
/** The rows without colours, marks or trailing blanks. */
const text = (lines: readonly string[]) => lines.map((line) => line.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;]*m/g, "").trim());

describe("compactUserMessages", () => {
	class Patched extends UserMessageComponent {}
	beforeAll(() => {
		initTheme("dark");
		// A subclass takes the patch, so the shared class stays pi's own for other tests.
		expect(compactUserMessages(Patched)).toBe(true);
	});

	it("drops the blank rows pi draws around the text", () => {
		expect(text(new UserMessageComponent("hello").render(40))).toEqual(["", "hello", ""]);
		expect(text(new Patched("hello").render(40))).toEqual(["hello"]);
		expect(text(new Patched("one\n\ntwo").render(40))).toEqual(["one", "", "two"]);
	});

	it("keeps them dropped when the horizontal padding changes", () => {
		const message = new Patched("hello");
		message.setOutputPad(0);
		expect(text(message.render(40))).toEqual(["hello"]);
	});

	it("starts the first row with the mark the jump between messages looks for", () => {
		for (const message of ["hello", "one\n\ntwo"]) expect(new Patched(message).render(40)[0].startsWith(START), message).toBe(true);
	});

	it("returns the same rows for a frame with no change", () => {
		const message = new Patched("hello");
		expect(message.render(40)).toBe(message.render(40));
	});

	it("leaves an unknown component alone", () => {
		expect(compactUserMessages(undefined)).toBe(false);
		expect(compactUserMessages(class {})).toBe(false);
	});
});
