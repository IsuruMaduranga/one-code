/**
 * User messages without pi's blank row above and below the text. pi has a
 * setting for the horizontal padding (`outputPad`) and none for the vertical
 * one, and no extension hook reaches the component, so the app changes the two
 * methods that decide it. The blank row between messages is a spacer of the
 * chat and stays.
 */

/** pi's prompt marks as a one-row message gets them: the end marks land before the start mark. */
const MISORDERED_MARKS = "\x1b]133;B\x07\x1b]133;C\x07\x1b]133;A\x07";
const ORDERED_MARKS = "\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07";

/** Patch the component class; false when pi's internals are not the ones this knows (stock look). */
export function compactUserMessages(UserMessageComponent) {
	const prototype = UserMessageComponent?.prototype;
	const { rebuild, render } = prototype ?? {};
	if (typeof rebuild !== "function" || typeof render !== "function") return false;
	prototype.rebuild = function rebuildWithoutVerticalPadding() {
		rebuild.call(this);
		for (const child of this.children ?? []) if (child.paddingY === 1) child.paddingY = 0;
	};
	// Jumping between messages looks for a row that begins with the start mark.
	// The result is kept per source, as pi keeps its own: a frame with no change returns the same array.
	prototype.render = function renderWithOrderedMarks(width) {
		const lines = render.call(this, width);
		if (lines.length !== 1 || !lines[0].startsWith(MISORDERED_MARKS)) return lines;
		if (this.orderedMarks?.source !== lines) this.orderedMarks = { source: lines, lines: [ORDERED_MARKS + lines[0].slice(MISORDERED_MARKS.length)] };
		return this.orderedMarks.lines;
	};
	return true;
}
