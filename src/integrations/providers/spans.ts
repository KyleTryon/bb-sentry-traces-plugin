/**
 * A provider's trace as OpenTelemetry spans: the trace's own ids, its root
 * when it names none, and the spans it sends, checked and attributed.
 */
import { span as otlpSpan, spanIdFor, traceIdFor, type AttributeValue, type OtlpSpan } from "../../core/otlp.js";
import { type ModelPolicy } from "../../core/model.js";
import { scrub } from "../../core/scrub/cut.js";
import { errorCode, identifier, plainId } from "../../core/text.js";
import { MAX_ERROR } from "../../core/trace/types.js";
import {
  resanitizeContent,
  sanitizeAttributes,
  sanitizeSharedAttributes,
  type ProviderSpan,
  type ProviderTrace,
} from "./schema.js";
import { ROOT_KEY, type TraceContext } from "./types.js";

export function providerTraceId(provider: string, traceKey: string): string {
  return traceIdFor(`provider/${provider}/${traceKey}`);
}
export function providerSpanId(provider: string, traceKey: string, spanKey: string): string {
  return spanIdFor(`provider/${provider}/${traceKey}/${spanKey}`);
}

type TraceRef = Pick<TraceContext, "provider" | "traceKey" | "pipeline" | "traceAttributes">;

/**
 * The attributes every span of a provider's trace carries. The provider's own
 * are checked again here, so a context kept from before a check was added
 * cannot put text or token counts on every span. The key and the pipeline are
 * sent only when they read as ids: the contract asks for ids there, and
 * nothing else stops a provider putting a prompt in them.
 */
export function traceAttributes(context: TraceRef, captureContent: boolean): Record<string, AttributeValue> {
  return {
    ...sanitizeSharedAttributes(context.traceAttributes, captureContent),
    "bb.trace.provider": context.provider,
    "bb.trace.key": identifier(context.traceKey),
    // Left out entirely when unknown, so it cannot blank another source's value.
    ...(identifier(context.pipeline) ? { "gen_ai.pipeline.name": identifier(context.pipeline) } : {}),
  };
}

/** The root's name: the pipeline, else the key, when either reads as an id. */
function rootName(provider: string, pipeline: string | null, traceKey: string): string {
  return `${provider}.trace ${identifier(pipeline) ?? identifier(traceKey) ?? "trace"}`;
}

/**
 * A root for a trace whose own spans will never be sent, as its provider no
 * longer has it or they all started too long ago, so the thread turns already
 * sent into it are not left without one.
 */
export function deletedTraceSpans(
  ref: TraceRef,
  seen: { from: number; to: number },
  captureContent = false,
  state: "deleted" | "too_old" = "deleted",
): OtlpSpan[] {
  return [
    otlpSpan({
      traceId: providerTraceId(ref.provider, ref.traceKey),
      spanId: providerSpanId(ref.provider, ref.traceKey, ROOT_KEY),
      name: rootName(ref.provider, ref.pipeline, ref.traceKey),
      start: seen.from,
      end: Math.max(seen.from, seen.to),
      attributes: {
        ...traceAttributes(ref, captureContent),
        "sentry.op": `${ref.provider}.trace`,
        "bb.trace.state": state,
        // The trace's real times went with it; these are when this plugin saw it.
        "bb.inferred": true,
      },
    }),
  ];
}

/** The first span with each key: a repeated key would fork the tree, so only the first counts. */
function firstOfEachKey(trace: ProviderTrace): ProviderSpan[] {
  const seen = new Set<string>();
  return trace.spans.filter((span) => !seen.has(span.key) && Boolean(seen.add(span.key)));
}

/**
 * The keys of the spans to send now, leaving out those already sent. Before
 * the trace ends, only spans its provider says are final; never the root,
 * which covers the whole trace. Once it has ended, all the rest, and the root
 * even when the provider sent none, so one can be made.
 */
export function keysToSend(trace: ProviderTrace, sent: ReadonlySet<string>, ended: boolean): Set<string> {
  const keys = new Set<string>();
  for (const span of firstOfEachKey(trace)) {
    if (sent.has(span.key)) continue;
    if (ended || (span.final === true && span.key !== ROOT_KEY)) keys.add(span.key);
  }
  if (ended && !sent.has(ROOT_KEY)) keys.add(ROOT_KEY);
  return keys;
}

/**
 * Keys whose parent chain loops back on itself (including self-parenting).
 * Only nodes on a cycle are marked; descendants pointing into a cycle keep
 * their parent once the cycle's nodes fall back to `ROOT_KEY`.
 */
function cyclicKeys(spans: readonly ProviderSpan[]): Set<string> {
  const rawParent = new Map<string, string>();
  for (const span of spans) {
    if (span.key !== ROOT_KEY && span.parentKey) rawParent.set(span.key, span.parentKey);
  }
  const state = new Map<string, "visiting" | "done">();
  const cyclic = new Set<string>();
  for (const start of rawParent.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    let cursor: string | undefined = start;
    while (cursor !== undefined) {
      const seen = state.get(cursor);
      if (seen === "visiting") {
        for (const key of path.slice(path.indexOf(cursor))) cyclic.add(key);
        break;
      }
      if (seen === "done") break;
      state.set(cursor, "visiting");
      path.push(cursor);
      cursor = rawParent.get(cursor);
    }
    for (const key of path) state.set(key, "done");
  }
  return cyclic;
}

/**
 * A provider's trace as spans. Exactly one span is the root, with the key
 * `root`; a span whose parent is missing or unknown hangs under it.
 *
 * With `only`, just the spans with those keys, still linked to their parents
 * in the whole trace; the root is made when `only` has it and the trace has none.
 * `attributes` are added to the root. A trace with no spans at all has no
 * times of its own: its root is made only with `seen`, when this plugin saw it.
 */
export function providerSpans(
  ref: TraceRef,
  trace: ProviderTrace,
  captureContent: boolean,
  options: {
    only?: ReadonlySet<string>;
    rootAttributes?: Record<string, AttributeValue>;
    seen?: { from: number; to: number };
    /** What vouches for a span's model besides its name: the `modelIds` setting. */
    models?: ModelPolicy;
  } = {},
): OtlpSpan[] {
  const { only, rootAttributes = {}, seen, models } = options;
  const traceId = providerTraceId(ref.provider, ref.traceKey);
  const id = (spanKey: string) => providerSpanId(ref.provider, ref.traceKey, spanKey);
  const shared = traceAttributes({
    ...ref,
    pipeline: trace.pipeline || ref.pipeline,
    traceAttributes: { ...ref.traceAttributes, ...sanitizeSharedAttributes(trace.attributes, captureContent) },
  }, captureContent);
  const unique = firstOfEachKey(trace);
  const keys = new Set(unique.map((span) => span.key));
  const cyclic = cyclicKeys(unique);
  const spans: OtlpSpan[] = [];
  const empty = unique.length === 0;
  if (!keys.has(ROOT_KEY) && (!empty || seen) && (!only || only.has(ROOT_KEY))) {
    // The contract asks for a root; without one, everything would hang in the
    // air, the thread turns already sent into the trace included.
    const from = empty && seen ? seen.from : Math.min(...unique.map((span) => span.start));
    const to = empty && seen ? Math.max(seen.from, seen.to) : Math.max(...unique.map((span) => span.end));
    spans.push(
      otlpSpan({
        traceId,
        spanId: id(ROOT_KEY),
        name: rootName(ref.provider, trace.pipeline || ref.pipeline, ref.traceKey),
        start: from,
        end: to,
        attributes: { ...shared, ...rootAttributes, "sentry.op": `${ref.provider}.trace`, "bb.inferred": true },
      }),
    );
  }
  for (const span of unique) {
    if (only && !only.has(span.key)) continue;
    const isRoot = span.key === ROOT_KEY;
    const parentKey =
      span.parentKey && keys.has(span.parentKey) && !cyclic.has(span.key) ? span.parentKey : ROOT_KEY;
    const failed = span.status === "error";
    // The contract asks for a short, fixed reason; anything else reads as free text.
    const errorType = errorCode(span.errorType) ?? "error";
    const op = identifier(span.op) ?? `${ref.provider}.span`;
    const attributes = sanitizeAttributes(span.attributes, captureContent, models);
    const content = captureContent
      ? resanitizeContent(
          span.content,
          new Set([...Object.keys(shared), ...Object.keys(attributes)].map((key) => key.toLowerCase())),
        )
      : {};
    spans.push(
      otlpSpan({
        traceId,
        spanId: id(span.key),
        parentSpanId: isRoot ? null : id(parentKey),
        // The contract asks for a small set of names; one that reads as text gives way to the op.
        name: identifier(span.name) ?? op,
        client: span.kind === "client",
        start: span.start,
        end: span.end,
        attributes: {
          ...content,
          ...attributes,
          ...shared,
          ...(isRoot ? rootAttributes : {}),
          "sentry.op": op,
          "bb.workflow.run_id": plainId(span.workflowRunId) ?? undefined,
          "error.type": failed ? errorType : undefined,
        },
        error: failed
          ? {
              // Free text from the provider is content.
              message:
                captureContent && span.errorMessage
                  ? scrub(span.errorMessage, MAX_ERROR)
                  : errorType,
            }
          : null,
      }),
    );
  }
  return spans;
}
