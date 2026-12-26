/**
 * The `/effort` slider (pure): choices, key decoding, and layout.
 *
 * Claude Code presents reasoning effort as a Faster→Smarter track with
 * `ultracode` sitting past the top, separated by a divider because it is not
 * simply "more thinking" — it is the top reasoning level plus standing workflow
 * orchestration.
 *
 * The plain stops are pi's own thinking ladder, deliberately *all* of it: pi
 * reserves shift+tab for `app.thinking.cycle` and refuses to let an extension
 * rebind it, so that key keeps cycling the full ladder no matter what we do.
 * A slider offering a different set would mean two dials disagreeing about the
 * same number, so this one covers the same stops and adds ultracode. Everything
 * user-facing calls it "effort"; "thinking level" is pi's internal name for it.
 *
 * Rendering and key handling live here so the layout is unit-testable without a
 * terminal; `index.ts` only wires it to pi.
 */

import { brandedId } from "../profile/brand.mjs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { THINKING_LEVEL_NAMES } from "../profile/thinking-defaults.ts";
import { keyId, keyText } from "./key-input.ts";
import { sanitizeTitle } from "./terminal-text.ts";
import { sliceColumns, visibleWidth } from "./text-width.ts";
import { wrapHints } from "./tui-render.ts";

/** The final stop on the track: top reasoning + workflows armed every turn. */
export const ULTRACODE = "ultracode";

/** UI status key the effort extension sets while ultracode is armed; the footer
 * reads it to show "✦ ultracode" in place of the effort level. Shared via this
 * pure module so both extensions reference one constant, not a bare string. */
export const ULTRACODE_STATUS_KEY = "ultracode";

/**
 * Event-bus channel the effort extension emits `{ active: boolean }` on when
 * ultracode mode switches. The workflow extension listens so the keyword
 * one-shot ("the user included ultracode") is skipped while the standing block
 * already says so — two instructions for one fact, the weaker one on top,
 * steered worse than one. Emitted on change only (the bus does not replay);
 * the mode starts off, so a listener registered at load is never behind.
 */
export const ULTRACODE_MODE_CHANNEL = brandedId("ultracode-mode");

/** The reasoning level ultracode pins, when the model can reach it. */
export const ULTRACODE_LEVEL: ThinkingLevel = "xhigh";

/** Track stops: pi's ladder (Faster→Smarter, the stops shift+tab cycles), then ultracode past the divider. */
export const EFFORT_CHOICES = [...THINKING_LEVEL_NAMES, ULTRACODE] as const;
export type EffortChoice = (typeof EFFORT_CHOICES)[number];

export function isEffortChoice(value: string): value is EffortChoice {
	return (EFFORT_CHOICES as readonly string[]).includes(value);
}

/** Parse a typed argument (`/effort xhigh`). Returns undefined if unrecognised. */
export function parseEffortArg(arg: string): EffortChoice | undefined {
	const value = arg.trim().toLowerCase();
	return value && isEffortChoice(value) ? value : undefined;
}

export function acceptedEffortArgs(): string[] {
	return [...EFFORT_CHOICES];
}

/** The thinking level a choice maps to; ultracode pins the top plus a mode. */
export function thinkingLevelFor(choice: EffortChoice): ThinkingLevel {
	return choice === ULTRACODE ? ULTRACODE_LEVEL : (choice as ThinkingLevel);
}

/** Which choice a current thinking level should preselect on the track. */
export function choiceForState(level: ThinkingLevel | undefined, ultracodeActive: boolean): EffortChoice {
	if (ultracodeActive) return ULTRACODE;
	if (level && isEffortChoice(level)) return level;
	return "medium";
}

export type SliderKey = "left" | "right" | "first" | "last" | "confirm" | "session" | "cancel";

/**
 * Decode a raw terminal chunk. `Component.handleInput` hands over bytes, not key
 * names; `lib/ui/key-input.ts` names them, so every terminal encoding of a key
 * (legacy, kitty, modifyOtherKeys) decodes alike.
 */
export function decodeKey(data: string): SliderKey | undefined {
	switch (keyId(data)) {
		case "right":
			return "right";
		case "left":
			return "left";
		case "home":
			return "first";
		case "end":
			return "last";
		case "enter":
			return "confirm";
		case "escape":
		case "ctrl+c": // same intent as escape while a picker is focused
			return "cancel";
		default:
			break;
	}
	switch (keyText(data)) {
		case "s":
			return "session";
		case "l":
			return "right";
		case "h":
			return "left";
		default:
			return undefined;
	}
}

/**
 * Step the marker to the next *enabled* stop in a direction, skipping levels the
 * current model can't reach so the marker can only ever land on a selectable
 * stop. `first`/`last` jump to the first/last enabled stop.
 */
export function moveIndex(index: number, key: SliderKey, enabled: boolean[]): number {
	switch (key) {
		case "left":
			for (let i = index - 1; i >= 0; i--) if (enabled[i]) return i;
			return index;
		case "right":
			for (let i = index + 1; i < enabled.length; i++) if (enabled[i]) return i;
			return index;
		case "first": {
			const first = enabled.indexOf(true);
			return first >= 0 ? first : index;
		}
		case "last": {
			const last = enabled.lastIndexOf(true);
			return last >= 0 ? last : index;
		}
		default:
			return index;
	}
}

/**
 * Which track stops the active model can reach, aligned to `EFFORT_CHOICES`. A
 * plain level is enabled when the model lists it as supported; `ultracode` is
 * enabled whenever the model can reason at all (its pinned level clamps to the
 * model's ceiling). Unsupported stops stay on the track — dimmed and skipped by
 * navigation — rather than being hidden: shift+tab (pi's own dial, which we
 * can't rebind) still cycles the supported plain levels, so a slider that
 * dropped stops would just disagree with it. We show the whole ladder and grey
 * out what this model can't do.
 */
export function enabledStops(supported: readonly ThinkingLevel[]): boolean[] {
	const set = new Set(supported);
	const canReason = supported.some((level) => level !== "off");
	return EFFORT_CHOICES.map((choice) => (choice === ULTRACODE ? canReason : set.has(choice as ThinkingLevel)));
}

/** Snap an index onto the nearest enabled stop, preferring the higher side on a tie. */
export function nearestEnabled(index: number, enabled: boolean[]): number {
	if (enabled[index]) return index;
	for (let d = 1; d < enabled.length; d++) {
		if (index + d < enabled.length && enabled[index + d]) return index + d;
		if (index - d >= 0 && enabled[index - d]) return index - d;
	}
	const first = enabled.indexOf(true);
	return first >= 0 ? first : index;
}

/** Rank of a plain level on the ladder (off=0 … max), or -1 if not a plain level. */
export function levelRank(level: ThinkingLevel): number {
	return (THINKING_LEVEL_NAMES as readonly string[]).indexOf(level);
}

export type Paint = (color: string, text: string) => string;

export interface SliderView {
	index: number;
	/** Which stops the active model can reach, aligned to `EFFORT_CHOICES`. */
	enabled: boolean[];
	/** Terminal width, so a narrow pane degrades instead of wrapping. */
	width: number;
	/** Model name for the "unsupported" note; omitted falls back to "this model". */
	modelLabel?: string;
	/**
	 * A line the profile words for the highlighted stop (`EffortText.sliderNote`),
	 * drawn dim under the track. One line: only the text up to its first newline,
	 * trimmed, is shown; nothing is drawn for an empty one.
	 */
	note?: string;
}

const TITLE = "Effort";
const HINTS = "←/→ or h/l adjust · Enter confirm · s for this session only · Esc cancel · shift+tab cycles the plain levels";
/** Anthropic's cache hierarchy: a thinking/effort change invalidates the message cache once (CACHE-REVIEW-2026-09-04 M4). */
const CACHE_NOTE = "changing effort re-caches the conversation (one uncached request)";
const SHORT_HINTS = "←/→ h/l · Enter · s · Esc";
const ULTRACODE_SUBTITLE = `${ULTRACODE_LEVEL} + workflows`;

/**
 * A memoized reader of the profile's note: its function is called once per
 * stop for the life of the reader (one slider opening), and a throw counts as
 * no note, so it never breaks the slider. `onError` hears the first throw only.
 */
export function sliderNoteReader(
	note: ((choice: EffortChoice) => string | undefined) | undefined,
	onError: (error: unknown) => void,
): (choice: EffortChoice) => string | undefined {
	const known = new Map<EffortChoice, string | undefined>();
	let reported = false;
	return (choice) => {
		if (!known.has(choice)) {
			let text: unknown;
			try {
				text = note?.(choice);
			} catch (error) {
				if (!reported) onError(error);
				reported = true;
			}
			known.set(choice, typeof text === "string" ? text : undefined);
		}
		return known.get(choice);
	};
}

/**
 * The first line of a profile's note, safe to draw: cut at the first line
 * break (NEL, vertical tab and form feed count), then stripped of escape
 * sequences and control characters with whitespace collapsed, since the text
 * is the profile's and an escape in it would act on the terminal. Empty when
 * there is nothing to draw.
 */
function noteLine(note: string | undefined): string {
	return sanitizeTitle((note ?? "").split(/[\r\n\v\f\u0085\u2028\u2029]/, 1)[0]);
}

/**
 * One label cell per stop, padded so the marker row lines up under the label
 * it belongs to. The divider before `ultracode` is what tells the user it is a
 * different kind of thing rather than one more notch of thinking.
 */
function cells(): { label: string; divider: boolean }[] {
	return EFFORT_CHOICES.map((choice) => ({ label: choice, divider: choice === ULTRACODE }));
}

export function renderEffortSlider(view: SliderView, paint: Paint): string[] {
	const stops = cells();
	const gap = 2;
	const divider = " │ ";

	// Lay the label row out first, recording where each label starts, so the
	// track and marker rows can be built against real column positions.
	let labels = "";
	const positions: number[] = [];
	for (const [i, stop] of stops.entries()) {
		if (i > 0) labels += stop.divider ? divider : " ".repeat(gap);
		positions.push([...labels].length);
		labels += stop.label;
	}
	const plainWidth = [...labels].length;

	const selected = stops[view.index];
	const markerColumn = positions[view.index] + Math.floor([...selected.label].length / 2);

	const trackRow = Array.from({ length: plainWidth }, () => "─");
	// Keep the divider visible on the track itself, not just under the labels.
	const dividerIndex = stops.findIndex((s) => s.divider);
	if (dividerIndex > 0) {
		const at = positions[dividerIndex] - 2;
		if (at >= 0 && at < trackRow.length) trackRow[at] = "│";
	}

	const styledLabels = stops
		.map((stop, i) => {
			// Disabled stops are dimmed even when unselected, so an unsupported level
			// reads as greyed-out rather than merely inactive.
			const color = i === view.index ? "accent" : view.enabled[i] ? "muted" : "dim";
			return { text: paint(color, stop.label), divider: stop.divider };
		})
		.reduce((acc, cur, i) => acc + (i > 0 ? (cur.divider ? paint("dim", divider) : " ".repeat(gap)) : "") + cur.text, "");

	const endsRow = `${paint("dim", "Faster")}${" ".repeat(Math.max(1, plainWidth - "Faster".length - "Smarter".length))}${paint("dim", "Smarter")}`;
	const markerRow = `${" ".repeat(markerColumn)}${paint("accent", "▲")}`;
	const subtitleRow =
		selected.label === ULTRACODE
			? `${" ".repeat(Math.max(0, positions[stops.length - 1]))}${paint("dim", ULTRACODE_SUBTITLE)}`
			: "";

	// Rows are (plain content, styled content) pairs: nothing wraps for us, and a
	// wrapped line would shift the marker out from under its label, so widths are
	// measured in terminal columns on the unstyled text — escape codes would inflate the count.
	const rows: [plain: string, styled: string][] = [
		[TITLE, paint("accent", TITLE)],
		["", ""],
		[`Faster${" ".repeat(Math.max(1, plainWidth - 13))}Smarter`, endsRow],
		[trackRow.join(""), paint("muted", trackRow.join(""))],
		[`${" ".repeat(markerColumn)}▲`, markerRow],
		[labels, styledLabels],
	];
	if (subtitleRow) rows.push([`${" ".repeat(Math.max(0, positions[stops.length - 1]))}${ULTRACODE_SUBTITLE}`, subtitleRow]);
	// The profile's line for the highlighted stop sits right under the track
	// rows. It is clipped to the view and never decides the layout: a long note
	// must not collapse a track that fits.
	const clip = (text: string) => sliceColumns(text, view.width).text;
	const profileNote = clip(noteLine(view.note));
	const noteAt = rows.length;
	// When the model can't reach every stop, say so — the dimming alone doesn't
	// explain itself, and it points at shift+tab for the ones we grey out.
	const anyDisabled = stops.some((_, i) => !view.enabled[i]);
	const note = anyDisabled ? `dimmed = unsupported by ${view.modelLabel ?? "this model"}` : "";
	if (note) rows.push([note, paint("dim", note)]);
	rows.push([CACHE_NOTE, paint("dim", CACHE_NOTE)]);

	// The hint row wraps at its separators, so it never decides the layout either.
	const fits = rows.every(([plainRow]) => visibleWidth(plainRow) <= view.width);
	if (fits) {
		const styled = rows.map(([, row]) => row);
		if (profileNote) styled.splice(noteAt, 0, paint("dim", profileNote));
		return [...styled, "", ...wrapHints(HINTS, view.width).map((line) => paint("dim", line))];
	}

	// Too narrow for the track (or a note under it): drop to one stop list and
	// the shortest usable hint, both clipped, rather than let anything wrap.
	const list = stops.map((s) => s.label);
	return [
		paint("accent", clip(TITLE)),
		clip(list.join(" · ")).replace(list[view.index], (m) => paint("accent", m)),
		...(profileNote ? [paint("dim", profileNote)] : []),
		paint("dim", clip(SHORT_HINTS)),
	];
}

/**
 * Claude Code's effort-changed note ("● high · /effort"), shown transiently
 * right-aligned above the input after the level changes. Symbols are CC's
 * (constants/figures.ts: ○ low, ◐ medium, ● high, ◉ max); pi's extra rungs
 * map onto the nearest CC level, and ultracode keeps its own ✦ badge.
 */
export function effortNoteText(level: ThinkingLevel, ultracode: boolean): string {
	if (ultracode) return "✦ ultracode · /effort";
	const symbol =
		level === "medium" ? "◐" : level === "high" ? "●" : level === "xhigh" || level === "max" ? "◉" : "○";
	return `${symbol} ${level} · /effort`;
}
