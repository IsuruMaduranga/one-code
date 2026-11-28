/**
 * A peer message's transcript row: `› Message from @peer:<name>` with the
 * body one key away (the same heading collapsed and expanded), the look of an agent's message. The opener, the guard
 * and the hints are for the model only and never drawn.
 */

import { parsePeerMessages } from "../../lib/notify/peer-message.ts";
import { sanitizeDisplayText } from "../../lib/ui/terminal-text.ts";
import { hintSuffix, linesComponent, type ThemeLike, type TuiComponent, wrapPlainText } from "../../lib/ui/tui-render.ts";

/** The row's lines at a width, as plain parts: the component and its test share them. */
export function peerMessageLines(text: string, expanded: boolean, hint: string | null): Array<{ head: string; body: string[] }> {
	// A peer's text is another process's output: its control characters never reach the terminal.
	return parsePeerMessages(sanitizeDisplayText(text)).map((frame) => {
		if (frame.kind === "text") {
			const [first = "", ...rest] = frame.text.split("\n");
			return expanded ? { head: first, body: rest } : { head: `${first}${rest.length > 0 ? ` (+${rest.length} lines${hintSuffix(hint, "comma")})` : ""}`, body: [] };
		}
		const lines = frame.body.split("\n");
		return expanded ? { head: `› Message from @${frame.from}`, body: lines } : { head: `› Message from @${frame.from} (+${lines.length} lines${hintSuffix(hint, "comma")})`, body: [] };
	});
}

export function peerMessageComponent(theme: ThemeLike, text: string, expanded: boolean, hint: string | null): TuiComponent {
	const rows = peerMessageLines(text, expanded, hint);
	return linesComponent((width) =>
		rows.flatMap((row) => [theme.fg("dim", row.head), ...row.body.flatMap((line) => wrapPlainText(`  ${line}`, width).map((wrapped) => theme.fg("muted", wrapped)))]),
	);
}
