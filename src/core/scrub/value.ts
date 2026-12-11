/**
 * Scrubbing structured values: a tool's arguments or result, or a provider's
 * message content that may be JSON. Strings are scrubbed one by one, so a
 * credential-named field is redacted even when its value is not a known shape.
 */
import { record } from "../text.js";
import { recap, rescrub, scrub } from "./cut.js";
import { CREDENTIAL_KEY, REDACTED, scrubSecrets } from "./secrets.js";

const MAX_DEPTH = 64;

/** Scrubs keys as text and replaces the entire value of a credential field. */
function scrubStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, depth + 1));
  const fields = record(value);
  const name = fields["name"];
  const credentialEntry = typeof name === "string" && CREDENTIAL_KEY.test(name.trim());
  return Object.fromEntries(
    Object.entries(fields).map(([key, item]) => [
      scrubSecrets(key),
      CREDENTIAL_KEY.test(key) || (credentialEntry && key === "value") ? REDACTED : scrubStrings(item, depth + 1),
    ]),
  );
}

/**
 * Scrubs a value a tool was called with or returned, then caps it like
 * `scrub`. Text is scrubbed as text. Anything structured has each of its
 * strings scrubbed before it is written as JSON: in the JSON, the quotes of
 * the format and the quotes inside a command cannot be told apart.
 */
export function scrubValue(value: unknown, max: number): string {
  if (typeof value === "string") return scrub(value, max);
  if (value === undefined || value === null) return "";
  try {
    const clean = JSON.stringify(scrubStrings(value));
    return clean === undefined ? "" : recap(clean, max);
  } catch {
    return "";
  }
}

function scrubJsonText(value: string, max: number): string | null {
  const first = value.trimStart()[0];
  if (first === "{" || first === "[") {
    try {
      return scrubValue(JSON.parse(value), max);
    } catch {
      // Not JSON after all.
    }
  }
  return null;
}

/** Scrubs text that may itself be JSON, as a provider's message content is: then as `scrubValue` does. */
export function scrubText(value: string, max: number): string {
  return scrubJsonText(value, max) ?? scrub(value, max);
}

/**
 * Scrubs text that may itself be JSON on its way out: text already cut to `max`
 * keeps its cut and marker, while fresh text or valid JSON is scrubbed as
 * `scrubText` does.
 */
export function rescrubText(value: string, max: number): string {
  return scrubJsonText(value, max) ?? rescrub(value, max);
}

