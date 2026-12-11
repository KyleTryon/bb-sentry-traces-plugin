/**
 * Keeping text to a size, with a visible marker where it was cut. The `scrub`
 * functions scrub a text first (see `secrets.ts`), so a cut cannot hide a
 * secret's shape.
 */
import { head, oneLine, tail } from "../text.js";
import { needsFullScrub, scrubSecrets } from "./secrets.js";

/** Room for the marker a cut adds, so text already cut to a cap is not cut again. */
const MARKER_ROOM = 64;

// Leave room beyond 4 KiB values and multiline assignments, even after redaction.
const SCRUB_MARGIN = 32_768;
const EDGE_ROOM = SCRUB_MARGIN / 4;

/** Prefer a nearby line boundary so secret detection sees the whole line at the cut. */
function scrubWindow(value: string, max: number, keepEnd: boolean): { clean: string; omitted: number } {
  if (value.length > max + SCRUB_MARGIN) {
    const window = keepEnd ? tail(value, max + SCRUB_MARGIN) : head(value, max + SCRUB_MARGIN);
    const newline = keepEnd ? window.indexOf("\n") : window.lastIndexOf("\n");
    const nearEdge = newline >= 0 && (keepEnd ? newline : window.length - newline - 1) < EDGE_ROOM;
    const kept = nearEdge ? (keepEnd ? window.slice(newline + 1) : window.slice(0, newline + 1)) : window;
    const edge = keepEnd ? value.length - kept.length : kept.length;
    if (!needsFullScrub(value, edge)) {
      const clean = scrubSecrets(kept);
      // A redaction can bring text near the artificial boundary into view.
      if (clean.length >= max + SCRUB_MARGIN / 2) return { clean, omitted: value.length - kept.length };
    }
  }
  return { clean: scrubSecrets(value), omitted: 0 };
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
  const { clean, omitted } = scrubWindow(value, max, false);
  if (clean.length <= max) return clean;
  const kept = head(clean, max);
  return `${kept}${endMarker(omitted + clean.length - kept.length)}`;
}

/** Scrubs, then keeps the last `max` characters, with a visible marker when cut. */
export function scrubTail(value: string, max: number): string {
  const { clean, omitted } = scrubWindow(value, max, true);
  if (clean.length <= max) return clean;
  const kept = tail(clean, max);
  return `${startMarker(omitted + clean.length - kept.length)}${kept}`;
}

/** Scrubs, then makes one line of at most `max` characters, ending in "…" when cut. */
export function scrubLine(value: string, max: number): string {
  const { clean, omitted } = scrubWindow(value, max, false);
  if (omitted === 0) return oneLine(clean, max);
  // Collapsing whitespace must leave a guard past the part the label can keep.
  const room = max + EDGE_ROOM;
  const line = oneLine(clean, room);
  return oneLine(line.length < room ? scrubSecrets(value) : line, max);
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
  const marked = (keep === "end" ? CUT_AT_START : CUT_AT_END).test(value);
  if (value.length <= max || (marked && value.length <= max + MARKER_ROOM)) return scrubSecrets(value);
  return keep === "end" ? scrubTail(value, max) : scrub(value, max);
}

/** Text that was scrubbed already, capped. Text `scrub` cut to `max` keeps its cut and marker. */
export function recap(value: string, max: number): string {
  if (value.length <= max || (CUT_AT_END.test(value) && value.length <= max + MARKER_ROOM)) return value;
  return `${head(value, max)}${endMarker(value.length - max)}`;
}

