/**
 * One Code's session-naming wording (profile/text/session-title/). The base's
 * naming behavior is in test/unit/session-title.test.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sessionTitleInput as titleInput } from "../../extensions/agents/session-title/title.ts";
import { requireText } from "../../extensions/lib/profile/profile.ts";
import { SESSION_TITLE_LANGUAGE_NOTE } from "../text/session-title/index.ts";
import { sha } from "./helpers/sha.ts";

const sessionTitle = requireText("sessionTitle");

/** The naming request's user message in One Code's words. */
const sessionTitleInput = (text: string) => titleInput(sessionTitle, text);

describe("session title prompt (CC 2.1.278 capture)", () => {
	it("matches the system and user messages of the captured naming request", () => {
		const user = sessionTitleInput("what do you think of one code. pincer-agent project in ~/ml/");
		// The digests come from the capture, which is private to the development checkout.
		expect(sha(sessionTitle.system)).toBe("765b5ba2fa0a315a");
		expect(sha(user)).toBe("b3ff4eaa9b86c382");

		const path = new URL("../../captures/session_name.json", import.meta.url);
		if (existsSync(path)) {
			const capture = JSON.parse(readFileSync(path, "utf8"));
			expect(sessionTitle.system).toBe(capture.system[2].text);
			expect(user).toBe(capture.messages[0].content[0].text);
		}
	});

	it("frames the text in <session> tags followed by the language note", () => {
		expect(sessionTitleInput("  fix the footer  ")).toBe(`<session>\nfix the footer\n</session>\n\n${SESSION_TITLE_LANGUAGE_NOTE}`);
	});
});
