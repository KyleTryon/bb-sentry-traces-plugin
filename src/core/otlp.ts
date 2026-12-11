/**
 * The OTLP/JSON trace encoding, and ids derived from stable keys so the same
 * turn always produces the same trace and span ids, across restarts too.
 */
import { createHash } from "node:crypto";
import { head, wellFormed } from "./text.js";

type AnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

export interface Attribute {
  key: string;
  value: AnyValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attribute[];
  status: { code: number; message?: string };
  /** Spans of other traces this one is related to, such as the thread that spawned this one. */
  links?: OtlpLink[];
}

interface OtlpLink {
  traceId: string;
  spanId: string;
  attributes: Attribute[];
  /** W3C trace flags and OTLP's is-remote bits. */
  flags: number;
}

/**
 * The linked span was sampled (W3C's sampled bit), and is known not to be
 * remote (OTLP's has-is-remote bit set, is-remote not): this exporter made
 * it. Sentry reads the sampled bit and shows a link without it as `sampled: false`.
 */
const LINK_FLAGS = 0x1 | 0x100;

export interface OtlpTraces {
  resourceSpans: Array<{
    resource: { attributes: Attribute[] };
    scopeSpans: Array<{ scope: { name: string; version: string }; spans: OtlpSpan[] }>;
  }>;
}

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const STATUS_OK = 1;
const STATUS_ERROR = 2;

/** Sentry stores long attribute values, but one runaway value should not sink a request. */
export const MAX_ATTRIBUTE_CHARS = 32_000;

export type AttributeValue = string | number | boolean | null | undefined;

/** A stable, never-all-zero hex id: 16 bytes for traces, 8 for spans. */
export function hexId(input: string, bytes: 8 | 16): string {
  const id = createHash("sha256")
    .update(input)
    .digest("hex")
    .slice(0, bytes * 2);
  return /^0+$/.test(id) ? `${id.slice(0, -1)}1` : id;
}

export function traceIdFor(key: string): string {
  return hexId(`trace:${key}`, 16);
}

export function spanIdFor(key: string): string {
  return hexId(`span:${key}`, 8);
}

/**
 * The latest time written, in milliseconds: the year 2286. Past it a number
 * prints in exponent form (`1e+300`), which is not a nanosecond string and
 * makes Sentry refuse the whole request.
 */
export const MAX_TIME_MS = 1e13;

/** Milliseconds since the epoch as OTLP's nanosecond string, kept to digits whatever comes in. */
export function nanos(ms: number): string {
  const clamped = Number.isFinite(ms) ? Math.min(MAX_TIME_MS, Math.max(0, Math.round(ms))) : 0;
  return `${clamped}000000`;
}

/** Drops empty values; safe integers become ints, the rest doubles. */
export function attributes(values: Record<string, AttributeValue>): Attribute[] {
  return Object.entries(values).flatMap(([key, value]): Attribute[] => {
    if (value === null || value === undefined || value === "") return [];
    if (typeof value === "boolean") return [{ key, value: { boolValue: value } }];
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return [];
      return Number.isSafeInteger(value)
        ? [{ key, value: { intValue: String(value) } }]
        : [{ key, value: { doubleValue: value } }];
    }
    // Every string sent goes through here; half of a split character would not be valid JSON for Sentry.
    return [{ key, value: { stringValue: wellFormed(head(value, MAX_ATTRIBUTE_CHARS)) } }];
  });
}

export interface SpanInput {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  name: string;
  /** Model requests are client spans; agent runs and tool calls are internal. */
  client?: boolean;
  start: number;
  end: number;
  attributes: Record<string, AttributeValue>;
  /** Set for a failed span; the message is optional. */
  error?: { message?: string | null } | null;
  links?: readonly SpanLink[] | null | undefined;
}

/** A span of another trace, by its ids, and what it is to this one. */
export interface SpanLink {
  traceId: string;
  spanId: string;
  attributes: Record<string, AttributeValue>;
}

/** The operations Sentry was seen to describe on its own. */
const SELF_DESCRIBED = new Set(["invoke_agent", "chat", "execute_tool"]);

export function span(input: SpanInput): OtlpSpan {
  const start = Number.isFinite(input.start) ? input.start : 0;
  const end = Number.isFinite(input.end) ? Math.max(start, input.end) : start;
  const name = wellFormed(head(input.name, 200));
  // Sentry derives a description for agent, model and tool spans only; any
  // other span shows "(no description)" unless it is given one.
  const operation = input.attributes["gen_ai.operation.name"];
  const described =
    (typeof operation === "string" && SELF_DESCRIBED.has(operation)) ||
    input.attributes["sentry.description"]
      ? input.attributes
      : { ...input.attributes, "sentry.description": name };
  return {
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    name,
    kind: input.client ? SPAN_KIND_CLIENT : SPAN_KIND_INTERNAL,
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(end),
    attributes: attributes(described),
    status: input.error
      ? {
          code: STATUS_ERROR,
          ...(input.error.message ? { message: wellFormed(head(input.error.message, 500)) } : {}),
        }
      : { code: STATUS_OK },
    ...(input.links && input.links.length > 0
      ? {
          links: input.links.map((link) => ({
            traceId: link.traceId,
            spanId: link.spanId,
            attributes: attributes(link.attributes),
            flags: LINK_FLAGS,
          })),
        }
      : {}),
  };
}

export interface ResourceInfo {
  pluginVersion: string;
  bbVersion?: string | null;
  /** How bb was installed: `desktop`, `npm` or `source`. */
  installKind?: string | null;
  environment?: string | null;
}

const SCOPE_NAME = "bb-plugin-sentry-traces";

/** One OTLP/JSON request body holding `spans`. */
export function envelope(spans: OtlpSpan[], resource: ResourceInfo): OtlpTraces {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: attributes({
            "service.name": "bb",
            "service.version": resource.bbVersion,
            "bb.install_kind": resource.installKind,
            "deployment.environment.name": resource.environment,
            "deployment.environment": resource.environment,
            "sentry.environment": resource.environment,
          }),
        },
        scopeSpans: [{ scope: { name: SCOPE_NAME, version: resource.pluginVersion }, spans }],
      },
    ],
  };
}
