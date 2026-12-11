/**
 * Keeping text to a size, with a visible marker where it was cut. The `scrub`
 * functions scrub a text first (see `secrets.ts`), so a cut cannot hide a
 * secret's shape.
 */
import type { OtlpSpan } from "../otlp.js";
import { head, oneLine, tail } from "../text.js";
import { hasTailFence, needsWiderScrub, REDACTED, safeSingleLineTail, scrubSecrets } from "./secrets.js";

/** Room for the marker a cut adds, so text already cut to a cap is not cut again. */
const MARKER_ROOM = 64;
const WITHHELD = "[… content withheld: unsafe to cut]";

const HEAD_MARGIN = 32_768;
const TAIL_MARGIN = 65_536;
const WIDE_MARGIN = 1_048_576;
const EDGE_ROOM = 8_192;
const TAIL_FENCE_ROOM = 1_024;
// Allow for a multiline assignment and for redaction markers expanding the guard.
const TAIL_GUARD = (4_096 + TAIL_FENCE_ROOM + 512) * REDACTED.length;

interface Scrubbed {
  clean: string;
  omitted: number;
}

/** Checks a bounded window before allowing its retained end to leave the scrubber. */
function scrubWindow(value: string, max: number, keepEnd: boolean, line = false): Scrubbed | null {
  for (const margin of [keepEnd ? TAIL_MARGIN : HEAD_MARGIN, WIDE_MARGIN]) {
    if (value.length <= max + margin) return { clean: scrubSecrets(value), omitted: 0 };
    const wide = margin === WIDE_MARGIN;
    let window = keepEnd ? tail(value, max + margin) : head(value, max + margin);
    if (keepEnd) {
      // An unfinished line may have an assignment or token prefix outside the window.
      const newline = window.slice(0, wide ? WIDE_MARGIN / 4 : EDGE_ROOM).indexOf("\n");
      const aligned = newline < 0 ? null : window.slice(newline + 1);
      const fence = aligned?.slice(0, TAIL_FENCE_ROOM) ?? "";
      if (aligned !== null && hasTailFence(fence.slice(0, fence.lastIndexOf("\n") + 1))) {
        window = aligned;
      } else if (!wide || !safeSingleLineTail(value, value.length - window.length, window.slice(0, TAIL_FENCE_ROOM))) {
        continue;
      }
      if (!wide && needsWiderScrub(value, value.length - window.length, window)) continue;
    } else {
      const last = window.slice(-EDGE_ROOM);
      const newline = last.lastIndexOf("\n");
      if (newline >= 0) window = window.slice(0, window.length - last.length + newline + 1);
      if (!wide && needsWiderScrub(value, window.length, window)) continue;
      if (/\b(?:Basic|Bearer)\s+$/i.test(window)) continue;
    }
    const clean = scrubSecrets(window, keepEnd ? "start" : "end");
    // A redaction or whitespace collapse can pull the artificial boundary into view.
    const guard = keepEnd ? TAIL_GUARD : HEAD_MARGIN / 2;
    if ((line ? oneLine(clean, max + guard).length : clean.length) >= max + guard) {
      return { clean, omitted: value.length - window.length };
    }
  }
  // The larger window still has too little safe context to keep this text.
  return null;
}

/** How many strings in a JSON value are the marker as a whole. */
function withheldInJson(value: unknown): number {
  if (value === WITHHELD) return 1;
  if (Array.isArray(value)) return value.reduce((total: number, item) => total + withheldInJson(item), 0);
  if (typeof value === "object" && value !== null) return withheldInJson(Object.values(value));
  return 0;
}

/** Withheld strings in one sent value: the value itself, or strings inside a value that is JSON. */
function withheldInValue(value: string | undefined): number {
  if (!value) return 0;
  if (value === WITHHELD) return 1;
  // Plain text that quotes the marker is not JSON, and is not counted.
  if (!value.includes(WITHHELD) || !/^\s*[[{]/.test(value)) return 0;
  try {
    return withheldInJson(JSON.parse(value));
  } catch {
    return 0;
  }
}

/**
 * How many values in `spans` were withheld as unsafe to cut, for `status`:
 * a value that is the marker, or a JSON string in a value that is. Marker
 * text that a prompt or reply quotes is not counted, and no text is read out.
 */
export function withheldIn(spans: readonly OtlpSpan[]): number {
  let total = 0;
  for (const span of spans) {
    total += withheldInValue(span.status.message);
    for (const { value } of span.attributes) if ("stringValue" in value) total += withheldInValue(value.stringValue);
  }
  return total;
}

/** The marker a cut leaves after the text it kept. The one place this format is written. */
function endMarker(cut: number): string {
  return `\n[… ${cut} more characters cut]`;
}

/** The marker a cut leaves before the text it kept, at the start. */
function startMarker(cut: number): string {
  return `[… ${cut} earlier characters cut]\n`;
}

/** Scrubs, then keeps the first `max` characters, with a visible marker when cut. */
export function scrub(value: string, max: number): string {
  const window = scrubWindow(value, max, false);
  if (!window) return WITHHELD;
  const { clean, omitted } = window;
  if (clean.length <= max) return clean;
  const kept = head(clean, max);
  return `${kept}${endMarker(omitted + clean.length - kept.length)}`;
}

/** Scrubs, then keeps the last `max` characters, with a visible marker when cut. */
export function scrubTail(value: string, max: number): string {
  const window = scrubWindow(value, max, true);
  // If the tail depends on missing context, try the original start.
  if (!window) return scrub(value, max);
  const { clean, omitted } = window;
  if (clean.length <= max) return clean;
  const kept = tail(clean, max);
  return `${startMarker(omitted + clean.length - kept.length)}${kept}`;
}

/** Scrubs, then makes one line of at most `max` characters, ending in "…" when cut. */
export function scrubLine(value: string, max: number): string {
  const window = scrubWindow(value, max, false, true);
  return window ? oneLine(window.clean, max) : WITHHELD;
}

// Must match `endMarker` and `startMarker` below.
const CUT_AT_END = /\n\[… \d+ more characters cut\]$/;
const CUT_AT_START = /^\[… \d+ earlier characters cut\]\n/;

/**
 * Scrubs text again on its way out. Text that `scrub` or `scrubTail` already
 * cut to `max` keeps its own cut and marker; anything else over `max` is cut
 * here, keeping its start or, with `keep: "end"`, its end.
 */
export function rescrub(value: string, max: number, keep: "start" | "end" = "start"): string {
  if (value === WITHHELD) return value;
  const cutStart = CUT_AT_START.test(value);
  const cutEnd = CUT_AT_END.test(value);
  if (value.length <= max || ((cutStart || cutEnd) && value.length <= max + MARKER_ROOM)) return scrubSecrets(value);
  return (cutStart || (!cutEnd && keep === "end")) ? scrubTail(value, max) : scrub(value, max);
}

/** Text that was scrubbed already, capped. Text `scrub` cut to `max` keeps its cut and marker. */
export function recap(value: string, max: number): string {
  if (value.length <= max || (CUT_AT_END.test(value) && value.length <= max + MARKER_ROOM)) return value;
  return `${head(value, max)}${endMarker(value.length - max)}`;
}

