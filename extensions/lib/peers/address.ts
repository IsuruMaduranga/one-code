/**
 * A peer's address and name (pure). A peer is another running session of this
 * product on the same machine, or a command-line caller that registered a
 * label. Its address is `peer:<name>`: `list_agents` prints it, an incoming
 * message carries it as `from`, and `SendMessage` routes on the prefix alone.
 * The permission gate reads the same prefix from the same bytes
 * (`isPeerSend`), so the router and the gate can never disagree on whether a
 * call leaves the session.
 *
 * A name is only ever compared with the names in the registry; it is never
 * joined into a path, so its characters do not matter for safety. The rule
 * below keeps a name readable and safe inside the frame's `from` attribute.
 */

export const PEER_PREFIX = "peer:";

/** Letters, digits, dot, underscore and hyphen, starting with a letter or digit, at most 64. */
const PEER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isPeerName(value: unknown): value is string {
	return typeof value === "string" && PEER_NAME.test(value);
}

/** Whether a `SendMessage` recipient addresses a peer: the literal prefix, nothing looser. */
export function isPeerAddress(to: unknown): to is string {
	return typeof to === "string" && to.startsWith(PEER_PREFIX);
}

/** The name an address carries (everything after the prefix, as written). */
export function peerNameOf(address: string): string {
	return address.slice(PEER_PREFIX.length);
}

export function peerAddress(name: string): string {
	return `${PEER_PREFIX}${name}`;
}

/**
 * Whether a tool call sends to a peer: a `SendMessage` whose own `to` starts
 * with the prefix. `tool` is the normalized tool name. The gate calls this on
 * the call's input, the tool on its parameters: the same field of the same
 * object.
 */
export function isPeerSend(tool: string, input: unknown): boolean {
	return tool === "SendMessage" && typeof input === "object" && input !== null && isPeerAddress((input as { to?: unknown }).to);
}

/** A folder name as the start of a peer name: other characters become hyphens, at most 40. */
function nameStem(folder: string): string {
	const stem = folder
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^[^A-Za-z0-9]+/, "")
		.replace(/-+$/, "")
		.slice(0, 40);
	return stem || "session";
}

/**
 * A session's name: its folder's name, a hyphen, and the last two hex digits
 * of its session id, with more digits (leftwards) while `taken` says a live
 * peer holds the name. The last digits, not the first: pi's session ids are
 * time-ordered, so every id of the same years starts with the same digits
 * and only the tail tells two sessions apart. `fallbackDigits` supplies
 * digits when the id runs out (or has none): it must return fresh hex on
 * each call.
 */
export function sessionPeerName(folder: string, sessionId: string, taken: (name: string) => boolean, fallbackDigits: () => string): string {
	const stem = nameStem(folder);
	const digits = sessionId.toLowerCase().replace(/[^a-f0-9]/g, "");
	for (let length = 2; length <= digits.length && length <= 16; length++) {
		const name = `${stem}-${digits.slice(-length)}`;
		if (!taken(name)) return name;
	}
	for (let attempt = 0; attempt < 32; attempt++) {
		const name = `${stem}-${fallbackDigits().replace(/[^a-f0-9]/g, "").slice(0, 8) || "0"}`;
		if (!taken(name)) return name;
	}
	throw new Error(`No free peer name for "${stem}" after 32 attempts.`);
}
