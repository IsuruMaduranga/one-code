/**
 * What the automatic answer to a blocked sender depends on
 * (agents/peers/reply.ts): the questions a delivered notification carried,
 * and whether the permission gate would refuse a peer send outright. The
 * wiring is covered end to end in peers-wiring.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PEER_MESSAGE_TYPE } from "../../extensions/agents/peers/index.ts";
import { deliveredReplyIds, mayReply } from "../../extensions/agents/peers/reply.ts";
import { NOTIFICATION_BATCH_KEY, NOTIFICATION_ID_KEY } from "../../extensions/lib/notify/notifications.ts";
import { stubHome } from "./helpers/home.ts";
import { writeUserSettings } from "./helpers/settings-files.ts";

describe("deliveredReplyIds", () => {
	it("reads the questions of a merged notification too", () => {
		expect(deliveredReplyIds({ replyId: "r1", [NOTIFICATION_ID_KEY]: "n1" })).toEqual(["r1"]);
		expect(deliveredReplyIds({ [NOTIFICATION_BATCH_KEY]: [{ customType: PEER_MESSAGE_TYPE, details: { replyId: "r1" } }, { customType: PEER_MESSAGE_TYPE, details: { peer: "x" } }, { customType: PEER_MESSAGE_TYPE, details: { replyId: "r2" } }] })).toEqual(["r1", "r2"]);
		expect(deliveredReplyIds({})).toEqual([]);
	});
});

describe("mayReply", () => {
	let root: string;
	let cwd: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "peer-reply-"));
		cwd = join(root, "alpha");
		// The gate's rules are read from the user's settings files.
		stubHome(root);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it.each(["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const)("lets the answer go in %s mode, where the gate would ask, classify or allow", (mode) => {
		expect(mayReply("claude", "2+2 is 4.", cwd, mode)).toBe(true);
	});

	it("withholds it where the gate would refuse the send outright: a mode that refuses what it would ask about, or a deny rule", () => {
		expect(mayReply("claude", "2+2 is 4.", cwd, "dontAsk")).toBe(false);
		writeUserSettings(cwd, root, { permissions: { deny: ["SendMessage"] } });
		expect(mayReply("claude", "2+2 is 4.", cwd, "default")).toBe(false);
	});
});
