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

const MODEL_SLUG = "[A-Za-z0-9][\\w-]*";
const MODEL_PART = String.raw`${MODEL_SLUG}(?:\.${MODEL_SLUG})*`;
// Recognize model vendors under gateway slugs without admitting arbitrary three-part paths.
const MODEL_VENDOR = "(?:openai|anthropic|google|meta-llama|qwen|moonshotai|deepseek-ai|xai|mistralai|cohere)";
const FIREWORKS_NAMESPACE = "fireworks(?:[-_]ai)?";
const MODEL_NAMESPACE = String.raw`(?:${MODEL_VENDOR}|${FIREWORKS_NAMESPACE}|groq|lmstudio|ollama|opencode|openrouter|together[-_]ai|vercel|zai-coding-plan)`;
const MODEL_PREFIX = String.raw`(?:${MODEL_NAMESPACE}/|(?:hf\.co|openrouter)/${MODEL_SLUG}/|${MODEL_SLUG}/${MODEL_VENDOR}/|(?:${FIREWORKS_NAMESPACE}/)?accounts/${MODEL_SLUG}/models/)`;
// A numeric revision lets Vertex-style names through without accepting user@host.
const MODEL_ID = new RegExp(
  String.raw`^${MODEL_PREFIX}?${MODEL_PART}(?::${MODEL_PART})?(?:@(?:\d+|v\d+(?:\.\d+){0,2}))?(?:\[\d+[km]\])?$`,
  "i",
);
const FILE_EXTENSION = /\.(?:gguf|ggml|bin|safetensors|pt|pth|ckpt|onnx|h5|tflite|mlmodel|mlpackage|llamafile|ts|tsx|js|jsx|py|json|yaml|yml|txt|md)(?=[/:@[]|$)/i;
const LOCAL_MODEL_ROOT = /^(?:Users|home|root|mnt|media|Volumes|private|var|tmp|opt|etc|srv|usr|Documents|src)\//i;
const IP_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}(?=[:@[]|$)/;

/** A model id as providers write it, with optional namespace, tag and version. */
export function modelId(value: string | null | undefined): string | null {
  const id = (value ?? "").trim();
  if (id.length > 100 || !MODEL_ID.test(id) || /^[A-Za-z]:/.test(id)) return null;
  if (FILE_EXTENSION.test(id) || LOCAL_MODEL_ROOT.test(id)) return null;
  const model = id.slice(id.lastIndexOf("/") + 1);
  return IP_ADDRESS.test(model) || scrubSecrets(id) !== id ? null : id;
}

/**
 * A model id as pricing tables know it. Claude Code marks a long context
 * window with a suffix such as `[1m]`, which no model name has. Checked
 * wherever a model is sent from: one a trace provider named, a workflow call
 * named, or one kept in storage from before the check, is not sent unless it
 * reads as a model id.
 */
export function modelName(model: string | null | undefined): string | null {
  return modelId(model)?.replace(/\[\d+[km]\]$/i, "") ?? null;
}

/** A provider or MCP tool name. Tools have no script suffix such as `#1`. */
export function toolName(value: string | null | undefined): string | null {
  const name = identifier(value);
  return name?.includes("#") ? null : name;
}

const FIXED_ERROR_CODES = new Set([
  "overloaded",
  "provider",
  ...[...getSystemErrorMap().values()].map(([code]) => code),
]);

/** Free-text errors may pass only in the form of a system or machine error code. */
export function errorCode(value: string | null | undefined): string | null {
  const code = (value ?? "").trim();
  if (FIXED_ERROR_CODES.has(code)) return code;
  if (code.length > 64 || !/^[a-z]+(?:[_-][a-z]+)+$/.test(code)) return null;
  return scrubSecrets(code) === code ? code : null;
}
