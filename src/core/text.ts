/**
 * Small helpers for reading untyped event data, and for checking names that are
 * safe to send without content capture.
 *
 * Adapted from bb-plugin-agent-traces (https://github.com/charpeni/bb-plugins,
 * plugins/agent-traces/util.ts), MIT License, Copyright (c) 2026 Nicolas
 * Charpentier. See THIRD_PARTY_NOTICES.md.
 */

import { getSystemErrorMap } from "node:util";
import { scrubSecrets } from "./scrub/secrets.js";

export type Json = Record<string, unknown>;

export function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The first `max` UTF-16 units of `value`, one fewer when the cut would split
 * an emoji or another character outside the BMP: half of one is not valid
 * Unicode, and Sentry may refuse the request that carries it.
 */
export function head(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 0) return "";
  return value.slice(0, isHighSurrogate(value.charCodeAt(max - 1)) ? max - 1 : max);
}

/** The last `max` UTF-16 units of `value`, one fewer when the cut would split a character. */
export function tail(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 0) return "";
  const start = value.length - max;
  return value.slice(isLowSurrogate(value.charCodeAt(start)) ? start + 1 : start);
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `value` with any half of a split character replaced by U+FFFD, so it is valid Unicode. */
export function wellFormed(value: string): string {
  return value.replace(LONE_SURROGATE, "�");
}

/** One line of at most `max` characters, ending in "…" when cut. */
export function oneLine(value: string, max = 90): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${head(line, max - 1)}…` : line;
}

/** An operation or workflow name, with optional namespace parts and script suffix. */
export function identifier(value: string | null | undefined): string | null {
  const name = (value ?? "").trim();
  if (name.length > 80 || !/^[A-Za-z0-9_][\w.#-]*(?::[A-Za-z_][\w.#-]*)*$/.test(name)) return null;
  return scrubSecrets(name) === name ? name : null;
}

/**
 * One of bb's own ids or fixed words as sent without content capture: a
 * thread id, a permission mode, an environment provider. Stricter than
 * `identifier`: no `@`, `.`, `:` or `#`, so an address or a host cannot pass
 * for one.
 */
export function plainId(value: string | null | undefined): string | null {
  const id = (value ?? "").trim();
  return /^[A-Za-z0-9][\w-]{0,79}$/.test(id) ? id : null;
}

/** A provider or MCP tool name. Tools have no script suffix such as `#1`. */
export function toolName(value: string | null | undefined): string | null {
  const name = identifier(value);
  return name?.includes("#") ? null : name;
}

/**
 * Codes that bb and agent providers declare, sent as they are. bb's own are
 * read from its SDK's types: a test checks this list against them.
 */
const DECLARED_ERROR_CODES = new Set([
  "overloaded",
  "provider",
  // bb: provider error categories.
  "active-turn-not-steerable", "bad-request", "connection-failed", "context-window-exceeded", "billing",
  "budget-exceeded", "internal", "max-output-tokens", "max-turns", "policy", "rate-limit", "sandbox",
  "stream-disconnected", "structured-output-retries", "thread-rollback-failed", "too-many-failed-attempts",
  "unauthorized", "unknown",
  // bb: why a thread was interrupted, and why an interaction was cancelled.
  "host-connection-lost", "host-daemon-restarted", "host-removed", "manual-stop", "provider-turn-idle",
  "plugin-disposed", "request-aborted", "server-restarted", "thread-deleted", "thread-stopped", "timeout", "user",
  // Claude Code: the subtypes of a failed result.
  "error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries",
  // Codex: its error kinds.
  "response_too_many_failed_attempts", "response_stream_connection_failed", "response_stream_disconnected",
  // OpenAI: its API error codes.
  "invalid_api_key", "invalid_prompt", "invalid_organization", "invalid_project", "invalid_value", "invalid_type",
  "invalid_image", "invalid_image_url", "missing_required_parameter", "unknown_parameter", "unsupported_parameter",
  "unsupported_value", "string_above_max_length", "content_policy_violation", "unsupported_country_region_territory",
  "server_error",
  // gRPC status codes, as Gemini and others send them.
  "cancelled", "aborted", "unimplemented", "unavailable", "unauthenticated", "data_loss", "out_of_range",
  ...[...getSystemErrorMap().values()].map(([code]) => code),
]);

/**
 * Words that say how something failed. A code that is not declared ends in
 * one: `overloaded_error`, `verify_failed`, `context_length_exceeded`.
 */
const ERROR_OUTCOMES = new Set(
  `error errors failed failure fail exceeded exhausted timeout denied refused rejected invalid overloaded
  stop stopped aborted interrupted cancelled canceled unavailable unauthorized forbidden expired missing
  unsupported unknown reached lost limit limited idle large found exists crashed killed disconnected
  restarted deleted disposed insufficient quota request argument precondition interrupt`.split(/\s+/),
);
/**
 * The other words such codes are made of: what failed, in the words of
 * providers, APIs and tools. Every word of a code must be one of these or an
 * outcome, so no word of a phrase can pass: `cancer_found` and `stop_bob` do not.
 */
const ERROR_WORDS = new Set(
  `api auth authentication permission request response too many not already rate budget context window
  length child connection host daemon queued thread rollback provider tool handler transport command manual
  turn turns attempts usage quota server service network internal billing model input output tokens max
  upstream gateway process plugin stream sandbox login profile code bad http resource deadline execution
  during structured retries data out of range key session file schema format content policy safety prompt
  verify decide parse validate validation build compile test lint fetch load save write read send connect
  render deploy install upload download invalid unknown insufficient failed stop unread`.split(/\s+/),
);
const MAX_CODE_PARTS = 4;

/**
 * Free-text errors may pass only in the form of a system or machine error
 * code: one that bb or a provider declares, or one made only of known error
 * words, at most four of them split by `_` or `-`, that ends in a word for
 * how it failed. A phrase is not a code, however short.
 */
export function errorCode(value: string | null | undefined): string | null {
  const code = (value ?? "").trim();
  if (DECLARED_ERROR_CODES.has(code)) return code;
  if (code.length > 64 || !/^[a-z]+(?:[_-][a-z]+)+$/.test(code)) return null;
  const words = code.split(/[_-]/);
  if (words.length > MAX_CODE_PARTS || !ERROR_OUTCOMES.has(words.at(-1) ?? "")) return null;
  if (!words.every((word) => ERROR_OUTCOMES.has(word) || ERROR_WORDS.has(word))) return null;
  return scrubSecrets(code) === code ? code : null;
}
