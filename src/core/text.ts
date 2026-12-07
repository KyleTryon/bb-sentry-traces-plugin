/**
 * Small helpers for reading untyped event data, and for checking names that are
 * safe to send without content capture.
 *
 * Adapted from bb-plugin-agent-traces (https://github.com/charpeni/bb-plugins,
 * plugins/agent-traces/util.ts), MIT License, Copyright (c) 2026 Nicolas
 * Charpentier. See THIRD_PARTY_NOTICES.md.
 */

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

/**
 * A name as sent without content capture: workflow names and agent kinds are
 * written by whoever wrote the script, so only a plain identifier passes. A
 * `/` is refused, so a path cannot pass for a name.
 */
export function identifier(value: string | null | undefined): string | null {
  const name = (value ?? "").trim();
  return /^[\w.:@#-]{1,80}$/.test(name) ? name : null;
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

/**
 * A model id as providers write one: `claude-opus-5-5[1m]`,
 * `zai-coding-plan/glm-5.4`, `hf.co/acme/coder:q4`. Anything else may be free
 * text or a path to a local model file, so it is not a model: each part
 * between slashes starts with a letter or digit, which refuses `/abs/path`,
 * `./rel`, `../up` and `~/home`; a drive, a home or system folder at the
 * start, a model file's extension, or more than four parts is a path too.
 */
export function modelId(value: string | null | undefined): string | null {
  const id = (value ?? "").trim();
  if (id.length > 100 || !/^[A-Za-z0-9][\w.:@[\]-]*(?:\/[A-Za-z0-9][\w.:@[\]-]*)*$/.test(id)) return null;
  // A path that starts at a drive (`C:/…`) or a home or system folder
  // (`home/me/…`), or that names a model file (`…/coder.gguf`), is a path.
  if (/^[A-Za-z]:/.test(id) || MODEL_FILE.test(id) || PATH_ROOT.test(id)) return null;
  return id.split("/").length <= 4 ? id : null;
}

const MODEL_FILE = /\.(?:gguf|ggml|bin|safetensors|pt|pth|ckpt|onnx|h5|tflite|mlmodel|mlpackage|llamafile)$/i;
const PATH_ROOT = /^(?:Users|home|root|mnt|media|Volumes|private|var|tmp|opt|etc|srv|usr)\//i;

/**
 * A model id as pricing tables know it. Claude Code marks a long context
 * window with a suffix such as `[1m]`, which no model name has. Checked
 * wherever a model is sent from: one a trace provider named, a workflow call
 * named, or one kept in storage from before the check, is not sent unless it
 * reads as a model id.
 */
export function modelName(model: string | null | undefined): string | null {
  return modelId((model ?? "").replace(/\[[^\]]*\]\s*$/, ""));
}

/**
 * A span name another plugin chose, such as `example.step develop#1` or
 * `decide example/decider-1`: at most three words of id characters and no
 * secret. Longer text reads as a sentence, which is content.
 */
export function spanLabel(value: string | null | undefined): string | null {
  const name = (value ?? "").trim();
  if (name.length > 120) return null;
  const words = name.split(" ");
  if (words.length > 3 || !words.every((word) => /^[\w.:@#/-]{1,80}$/.test(word))) return null;
  return scrubSecrets(name) === name ? name : null;
}

/**
 * A tool's name as sent without content capture: `shell`, `Read`,
 * `mcp__docs__search`. Tool names come from providers and MCP servers, which
 * could put anything in one, so only a plain identifier passes: no `/`, no
 * spaces, and not long.
 */
export function toolName(value: string | null | undefined): string | null {
  const name = (value ?? "").trim();
  return /^[\w.:@-]{1,80}$/.test(name) ? name : null;
}

/**
 * An error message as sent without content capture: only one that reads as a
 * code, such as `overloaded_error`, `rate_limit_error` or `manual-stop`. Any
 * other message may hold a path, a command line or a credential, so it is
 * content.
 */
export function errorCode(value: string | null | undefined): string | null {
  const code = (value ?? "").trim();
  // No dots: a host name (`db01.prod.acme.com`) or a file name reads as one word too.
  if (!/^[A-Za-z][\w-]{0,63}$/.test(code)) return null;
  // Nor a token, a key or a random id: a known token shape, or a long run of
  // letters and digits with no separator, which no error code has.
  if (scrubSecrets(code) !== code) return null;
  return code.split(/[_-]/).some((part) => part.length >= 16 && /\d/.test(part)) ? null : code;
}
