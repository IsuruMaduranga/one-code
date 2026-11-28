/**
 * peers extension: this session's place among the sessions running on the
 * machine.
 *
 * At session start it registers the session in the peer registry
 * (lib/peers/, files under the product's state folder) and starts one
 * unref'd timer that keeps the record fresh and takes mail out of the
 * session's inbox. A message is delivered through the task notifier as a
 * `<peer-message>` frame (lib/notify/peer-message.ts): steered into a running
 * turn, or opening a turn when the session is idle, held after an interrupt
 * like every notification. It is appended as a custom message, so nothing
 * above the append point changes.
 *
 * Sending is the subagents extension's `SendMessage` (`to: "peer:<name>"`)
 * and listing its `list_agents`; both reach this session's registry over the
 * event bus (lib/peers/channel.ts), since extensions share no module state.
 *
 * Main session only, and only one that outlives its turn: a child session
 * never loads this entry (lib/agents/child-extensions.ts), and a one-shot
 * run neither registers nor receives. The logic is peer-session.ts (pure);
 * this file is the wiring.
 */

import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { feature } from "../../lib/profile/feature.ts";
import { productStateDir } from "../../lib/profile/paths.ts";
import { processState } from "../../lib/profile/process-state.ts";
import { unrefEvery } from "../../lib/core/timer-ops.ts";
import { createTaskNotifier, NOTIFICATION_BATCH_KEY, sessionOutlivesTurn } from "../../lib/notify/notifications.ts";
import { runOutcome } from "../../lib/notify/interrupt.ts";
import { peerMessage } from "../../lib/notify/peer-message.ts";
import { persistIfLarge, sessionResultsDir } from "../../lib/request/persisted-output.ts";
import { isUserRun } from "../../lib/ui/prompt-options.ts";
import { ClickToggles, clickToExpand, customMessageText, expandHintFor, liveUiCtx } from "../../lib/ui/tui-render.ts";
import { PEER_LIST_CHANNEL, PEER_SEND_CHANNEL, type PeerListQuery, type PeerSendRequest } from "../../lib/peers/channel.ts";
import { isPeerSend, peerAddress, peerNameOf } from "../../lib/peers/address.ts";
import { peersDir, removeRecord } from "../../lib/peers/registry.ts";
import { decide, extractSubject, normalizeToolName, parseRules, type PermissionMode } from "../../lib/rules/matcher.ts";
import { PERMISSION_STATUS_CHANNEL, type PermissionStatus } from "../../lib/rules/modes.ts";
import { loadPermissionSettings } from "../../lib/rules/settings.ts";
import { heldMailNotice, peerRow } from "../../lib/peers/text.ts";
import { PeerSession, RUNAWAY_LIMIT } from "./peer-session.ts";
import { peerMessageComponent } from "./render.ts";

/** The custom message type of a delivered peer message. */
export const PEER_MESSAGE_TYPE = "peer-message";

/** How often the inbox is read. The record is refreshed on the same timer, less often (lib/peers/registry.ts). */
const SCAN_MS = 1_000;

/** A peer's text past this size is saved to a file and the frame carries a preview and the path. */
const BODY_CAP_BYTES = 10_000;

/**
 * The process's registration: one record and one name for as long as the
 * process lives, whatever conversation it holds. `/clear`, `/new`, a resume
 * and `/reload` replace the session and run this factory again; the new
 * session takes the record over, so a peer that knows the name keeps
 * reaching the process, and mail in flight lands in the new conversation.
 * The record is removed when the process exits.
 */
interface ProcessPeer {
	dir?: string;
	id?: string;
	name?: string;
	exitHook: boolean;
}

/** The text of the last assistant message of a run, when the run completed. */
function finalText(messages: ReadonlyArray<{ role: string; stopReason?: string; content?: unknown }> | undefined, aborted: boolean): string | undefined {
	if (!messages || runOutcome(messages, aborted) !== "ok") return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") return customMessageText(messages[i].content).trim() || undefined;
	}
	return undefined;
}

/** The `replyId`s a delivered notification carried: its own, or those of every message merged into it. */
export function deliveredReplyIds(details: Record<string, unknown>): string[] {
	const batch = details[NOTIFICATION_BATCH_KEY];
	const all = Array.isArray(batch) ? batch.map((item) => (item as { details?: Record<string, unknown> }).details ?? {}) : [details];
	return all.map((item) => item.replyId).filter((replyId): replyId is string => typeof replyId === "string");
}

function peersExtension(pi: ExtensionAPI) {
	const own = processState<ProcessPeer>("peers:registration", () => ({ exitHook: false }));
	let session: PeerSession | undefined;
	let stopTimer: (() => void) | undefined;
	let lastCtx: ExtensionContext | undefined;
	/** The last completed run's final text, carried from `agent_end` to `agent_settled`. */
	let lastReply: string | undefined;

	const notify = createTaskNotifier(pi, { onDelivered: (_type, details) => session?.delivered(deliveredReplyIds(details)) });

	/** Stop receiving. `remove`: the process is ending, so the record and the inbox go too (PeerSession.close). */
	const stop = (remove = false) => {
		stopTimer?.();
		stopTimer = undefined;
		session?.close(remove);
		session = undefined;
	};

	const start = (ctx: ExtensionContext) => {
		stop();
		lastCtx = ctx;
		// A one-shot run ends with its turn: a reply could never reach it.
		if (!sessionOutlivesTurn(ctx.mode)) return;
		const dir = peersDir(productStateDir());
		try {
			session = new PeerSession(
				dir,
				{ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), pid: process.pid, ...(own.dir === dir && own.id ? { id: own.id, name: own.name } : {}) },
				{
					deliver: (message, busy) => {
						const body = persistIfLarge(message.text, { dir: sessionResultsDir(lastCtx), id: `peer-${message.id}`, maxBytes: BODY_CAP_BYTES });
						notify(PEER_MESSAGE_TYPE, peerMessage({ from: message.from, body, midTurn: busy, awaitsReply: message.replyId !== undefined }), {
							peer: message.from,
							messageId: message.id,
							...(message.replyId ? { replyId: message.replyId } : {}),
						});
					},
					held: (waiting, latest) => liveUiCtx(lastCtx)?.ui.notify(heldMailNotice({ waiting, limit: RUNAWAY_LIMIT, latest }), "warning"),
				},
			);
		} catch (error) {
			// An unwritable state folder: the session runs without peers, and says why once.
			liveUiCtx(ctx)?.ui.notify(`Peer messaging is off for this session: ${error instanceof Error ? error.message : String(error)}`, "warning");
			return;
		}
		Object.assign(own, { dir, id: session.id, name: session.name });
		if (!own.exitHook) {
			own.exitHook = true;
			process.on("exit", () => {
				// Never a throw from here: it would change the exit code and skip the exit listeners after this one. A record left behind is dead, and the next session's sweep removes it.
				try {
					if (own.dir && own.id) removeRecord(own.dir, own.id);
				} catch {}
			});
		}
		stopTimer = unrefEvery(SCAN_MS, () => {
			try {
				session?.tick();
			} catch {
				// A throw from a timer would end the process: a failed round is skipped and the next one tries again.
			}
		});
	};

	pi.on("session_start", (_event, ctx) => start(ctx));
	pi.on("session_shutdown", (event) => {
		// A quit ends the process: the record goes now, and at exit as a second line.
		stop((event as { reason?: string } | undefined)?.reason === "quit");
		lastCtx = undefined;
	});

	/** The permission mode in force, as the gate announces it. */
	let mode: PermissionMode = "default";
	pi.events.on(PERMISSION_STATUS_CHANNEL, (data) => {
		const next = (data as Partial<PermissionStatus> | undefined)?.mode;
		if (typeof next === "string") mode = next as PermissionMode;
	});
	/**
	 * Whether the automatic answer to a blocked sender may go out. It passes no
	 * prompt and no classifier, so it must not go where the gate would refuse a
	 * peer send outright: the gate's own decision (lib/rules/matcher.ts decide)
	 * on the deny rules and the mode in force, which asks nobody. Where the gate
	 * would ask or classify, the answer goes.
	 */
	const mayReply = (to: string, text: string): boolean => {
		if (!lastCtx) return false;
		try {
			const input = { to: peerAddress(to), message: text };
			const deny = parseRules(loadPermissionSettings(lastCtx.cwd, homedir()).deny);
			return decide({ toolName: "SendMessage", subject: extractSubject("SendMessage", input), cwd: lastCtx.cwd, mode, deny, ask: [], allow: [], peerSend: true }).decision !== "deny";
		} catch {
			return false;
		}
	};
	/** The peer each running `SendMessage` addresses, by call id: a refused call's end event carries no arguments. */
	const peerSends = new Map<string, string>();
	pi.on("tool_execution_start", (event) => {
		if (isPeerSend(normalizeToolName(event.toolName), event.args)) peerSends.set(event.toolCallId, peerNameOf((event.args as { to: string }).to));
	});
	pi.on("tool_execution_end", (event) => {
		const to = peerSends.get(event.toolCallId);
		peerSends.delete(event.toolCallId);
		// The gate refused the model's reply, or it failed: the turn's final text must not go out in its place.
		if (to !== undefined && event.isError) session?.sendRefused(to);
	});

	pi.on("before_agent_start", (event) => {
		if (isUserRun(event)) session?.userInput();
	});
	pi.on("agent_start", () => {
		lastReply = undefined;
		session?.setBusy(true);
	});
	pi.on("agent_end", (event, ctx) => {
		lastReply = finalText(event.messages as never, ctx.signal?.aborted === true);
	});
	pi.on("agent_settled", () => {
		// The answers go out before the record says idle: a blocked sender reads the two in that order.
		session?.turnEnded(lastReply, mayReply);
		lastReply = undefined;
		session?.setBusy(false);
	});

	pi.events.on(PEER_SEND_CHANNEL, (data) => {
		if (!session) return;
		const request = data as PeerSendRequest;
		const outcome = session.send(request.to, request.text);
		request.outcome = outcome.ok
			? { ok: true, name: outcome.recipient.name, kind: outcome.recipient.kind, status: outcome.recipient.status, answered: outcome.answered }
			: outcome;
	});
	pi.events.on(PEER_LIST_CHANNEL, (data) => {
		if (!session) return;
		const { self, peers } = session.list();
		(data as PeerListQuery).listing = { self, peers: peers.map(peerRow) };
	});

	const clicked = new ClickToggles();
	pi.registerMessageRenderer(PEER_MESSAGE_TYPE, (message, options, theme) =>
		clickToExpand(clicked, message, options.expanded, (expanded) => peerMessageComponent(theme, customMessageText(message.content), expanded, expandHintFor(options))),
	);
}

export default feature("peers", peersExtension);
