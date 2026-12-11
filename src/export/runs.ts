/**
 * Provider traces and workflow runs that outlive one export: remembered when a
 * turn is sent into them, then sent once they have ended. A provider trace is
 * sent from the snapshot its provider last reported.
 */
import { type OtlpSpan } from "../core/otlp.js";
import { withheldIn } from "../core/scrub/cut.js";
import { queue } from "../core/queue.js";
import { modelPatterns, type ModelPolicy } from "../core/model.js";
import { errorMessage, plainId } from "../core/text.js";
import {
  MAX_PARTIAL_IDS,
  MAX_RETRY_ATTEMPTS,
  MAX_RUN_ENTRIES,
  MAX_SENT_KEYS_BYTES,
  MAX_WORKFLOW_RECEIPTS,
  OPEN_RUN_KEEP_MS,
  PLACE_WAIT_MS,
  PROVIDER_SPAN_MAX_AGE_MS,
  PROVIDER_SPAN_MAX_AHEAD_MS,
  SENT_RUN_KEEP_MS,
  TRACE_PREFIX,
  WORKFLOW_PREFIX,
  WORKFLOW_RECEIPT_KEEP_MS,
  WORKFLOW_SENT_FLOOR_KEY,
  WORKFLOW_SENT_PREFIX,
} from "./constants.js";
import { workflowRequest } from "./links.js";
import { placeWorkflow, savedWorkflow, spanOutOfTime, type ThreadPlacement, workflowReceipt } from "./location.js";
import { type CatalogSaid, sayingAgain } from "./models.js";
import { retryDelay } from "./retries.js";
import { resourceOf, stillSending } from "./settings.js";
import { acceptedSpans, entries, kv, recordFailure, recordSuccess, trim } from "./store.js";
import { type ExportContext, type ExportSettings, type RunEntry, type TraceEntry, type TraceRef, type WorkflowEntry, type WorkflowReceipt, type WorkflowRequest } from "./types.js";
import { contextForTurn } from "../integrations/providers/placement.js";
import { deletedTraceSpans, keysToSend, providerSpanId, providerSpans } from "../integrations/providers/spans.js";
import { type ProviderSpan, type ProviderTrace } from "../integrations/providers/schema.js";
import { type TraceContext } from "../integrations/providers/types.js";
import { NOT_NOW } from "../integrations/workflows/client.js";
import { allCalls, type WorkflowRunView, workflowEnded } from "../integrations/workflows/schema.js";
import { deletedWorkflowSpans, workflowSpans } from "../integrations/workflows/spans.js";
import { type SendResult, type SentryTarget, sendSpans } from "../sentry.js";
import { toThreadInfo } from "../thread.js";

/** What one entry of a sweep came to: go on to the next, or stop, as a refused key refuses them all. */
type Swept = "next" | "stop";

/**
 * When there are too many runs, those already sent go first, oldest first,
 * then open ones: a burst of short runs cannot push out one still open.
 */
function dropFirst(a: RunEntry, b: RunEntry): number {
  const aEnd = runFinishedAt(a);
  const bEnd = runFinishedAt(b);
  if ((aEnd === null) !== (bEnd === null)) return aEnd === null ? 1 : -1;
  return (aEnd ?? a.firstSeenAt) - (bEnd ?? b.firstSeenAt);
}

export function runFinishedAt(entry: RunEntry): number | null {
  return entry.abandonedAt ?? entry.sentAt;
}

/**
 * Runs `one` on every entry under `prefix`. The settings are read again before
 * each, and the sweep stops once they no longer send to `target`. An entry
 * that throws is skipped, so it cannot hold back the others every tick.
 */
async function sweep<T extends { failures?: { nextAt: number } | null }>(
  ctx: ExportContext,
  prefix: string,
  target: SentryTarget,
  one: (id: string, entry: T, settings: ExportSettings) => Promise<Swept>,
): Promise<void> {
  for (const [id, entry] of Object.entries(await entries<T>(ctx, prefix))) {
    // Backing off after a failed send.
    if (entry.failures && entry.failures.nextAt > ctx.now()) continue;
    const settings = await stillSending(ctx, target);
    if (!settings) return;
    try {
      if ((await one(id, entry, settings)) === "stop") return;
    } catch (cause) {
      ctx.bb.log.warn(`Could not send ${prefix}${id}: ${errorMessage(cause)}`);
    }
  }
}

/**
 * Saves what an entry came to once its spans were sent. When that cannot be
 * saved, the entry is dropped: kept as it was, the same spans would go out
 * again every tick.
 */
async function settle(ctx: ExportContext, key: string, value: TraceEntry | WorkflowEntry): Promise<void> {
  try {
    await kv(ctx).set(key, value);
  } catch (cause) {
    ctx.bb.log.warn(`Could not save ${key}, which is dropped so it is not sent again: ${errorMessage(cause)}`);
    await kv(ctx).delete(key);
  }
}

/**
 * Keeps accepted spans out of retries. A failed open trace can wait for a new
 * snapshot after exhausting its retries. A run that cannot retry is retired
 * with its unsent spans counted separately, and with them `outOfTime`, the
 * spans that were never sendable.
 */
async function failedRun<T extends TraceEntry | WorkflowEntry>(
  ctx: ExportContext,
  label: string,
  key: string,
  result: SendResult,
  entry: T,
  spans: OtlpSpan[],
  checkpoint: (accepted: Set<string>) => T | null,
  open?: { skipRejected: T; pause: (saved: T) => T },
  outOfTime = 0,
): Promise<Swept> {
  const attempts = (entry.failures?.attempts ?? 0) + 1;
  const exhausted = result.retryable && attempts >= MAX_RETRY_ATTEMPTS;
  // An OTLP partial success gives a count, so the accepted IDs cannot be inferred.
  const saved = !result.payloadRejected && result.spans > 0
    ? checkpoint(new Set(spans.slice(0, result.spans).map((span) => span.spanId)))
    : entry;
  const unsent = spans.length - result.spans;
  const reason = result.payloadRejected ? "Sentry refused the payload"
    : !saved ? "The span checkpoint is full"
    : exhausted ? "The retry limit was reached" : null;
  let dropped = 0;
  let message = result.message;
  if (reason) {
    if (saved && exhausted && open) {
      message = `${reason}. ${unsent} spans still unsent. Waiting for a new snapshot. ${message}`;
      await settle(ctx, key, open.pause(saved));
    } else {
      const skipped = result.payloadRejected ? open?.skipRejected : undefined;
      dropped = unsent + (skipped ? 0 : outOfTime);
      message = `${reason}. ${dropped} spans dropped. ${message}`;
      await settle(ctx, key, skipped ?? { ...entry, abandonedAt: ctx.now(), failures: null });
    }
  } else if (saved && result.retryable) {
    const delay = retryDelay(attempts, result.retryAfterMs);
    await settle(ctx, key, { ...saved, failures: { attempts, nextAt: ctx.now() + delay } });
  } else if (saved && saved !== entry) {
    // A refused key stops the sweep, but the earlier batches still count.
    await settle(ctx, key, saved);
  }
  ctx.bb.log.warn(`Could not send ${label}: ${message}`);
  await recordFailure(ctx, message, dropped);
  if (result.spans > 0) {
    await recordSuccess(ctx, { turns: 0, spans: result.spans, textWithheld: withheldIn(acceptedSpans(spans, result)) });
  }
  return result.payloadRejected ? "next" : "stop";
}

export function traceEntries(ctx: ExportContext): Promise<Record<string, TraceEntry>> {
  return entries<TraceEntry>(ctx, TRACE_PREFIX);
}

function traceRef(trace: TraceContext): TraceRef {
  return {
    provider: trace.provider,
    traceKey: trace.traceKey,
    pipeline: trace.pipeline,
    traceAttributes: trace.traceAttributes,
  };
}

/** Remembers a provider trace whose own spans still have to be sent when it ends. */
export async function noteTrace(ctx: ExportContext, trace: TraceContext): Promise<void> {
  const key = `${TRACE_PREFIX}${trace.provider}/${trace.traceKey}`;
  if ((await kv(ctx).get(key)) !== undefined) return;
  if (await ctx.providers.traceWasSent(trace.provider, trace.traceKey)) return;
  await kv(ctx).set(key, { ...traceRef(trace), firstSeenAt: ctx.now(), sentAt: null } satisfies TraceEntry);
  await trim<TraceEntry>(ctx, TRACE_PREFIX, MAX_RUN_ENTRIES, dropFirst, (entry) =>
    discardSnapshot(ctx, entry),
  );
}

function discardSnapshot(ctx: ExportContext, entry: TraceEntry): Promise<void> {
  const { provider, traceKey } = entry;
  return runFinishedAt(entry) === null
    ? ctx.providers.deleteSnapshot(provider, traceKey)
    : ctx.providers.retireSnapshot(provider, traceKey);
}

/** Retire the snapshot before removing the entry so later turns cannot reopen a sent trace. */
async function dropTrace(ctx: ExportContext, key: string, entry: TraceEntry): Promise<void> {
  await discardSnapshot(ctx, entry);
  await kv(ctx).delete(key);
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * A provider's spans that may be sent: none that started more than
 * `PROVIDER_SPAN_MAX_AGE_MS` before the trace was first seen, or that starts
 * more than `PROVIDER_SPAN_MAX_AHEAD_MS` after now. That bounds when a span
 * of a trace can be sent, so its receipt need not be kept for ever. The age
 * is measured from a stored time, so a clock that jumps ahead cannot make a
 * live trace's spans look old.
 */
function inTime(trace: ProviderTrace, firstSeenAt: number, now: number): { kept: ProviderTrace; tooOld: number; out: ProviderSpan[] } {
  const old = (span: ProviderSpan) => spanOutOfTime(span.start, firstSeenAt, now) === "old";
  const out = trace.spans.filter((span) => spanOutOfTime(span.start, firstSeenAt, now) !== null);
  return { kept: { ...trace, spans: trace.spans.filter((span) => !out.includes(span)) }, tooOld: trace.spans.filter(old).length, out };
}

function outOfTimeMessage(id: string, dropped: number): string {
  return `Provider trace ${id} has spans that start more than ${PROVIDER_SPAN_MAX_AGE_MS / DAY_MS} days before it was first seen ` +
    `or more than ${PROVIDER_SPAN_MAX_AHEAD_MS / DAY_MS} day from now. ${dropped} spans dropped.`;
}

/**
 * The keys of `due` that still fit in what storage keeps of the keys sent.
 * The others wait for the trace's end, when the rest goes out anyway.
 */
function fitting(sent: ReadonlySet<string>, due: ReadonlySet<string>): Set<string> {
  const size = (key: string) => Buffer.byteLength(JSON.stringify(key), "utf8") + 1;
  let bytes = [...sent].reduce((total, key) => total + size(key), 0);
  const kept = new Set<string>();
  for (const key of due) {
    bytes += size(key);
    if (bytes > MAX_SENT_KEYS_BYTES) break;
    kept.add(key);
  }
  return kept;
}

/**
 * Sends what is due of every remembered provider trace: while it is open, the
 * spans its provider says are final and were not sent yet; once it has ended,
 * the rest, its root included. A trace still open after `OPEN_RUN_KEEP_MS` is
 * sent as it stands, its root marked `bb.trace.state: "open"`.
 */
export function sweepTraces(ctx: ExportContext, target: SentryTarget): Promise<void> {
  return sweep<TraceEntry>(ctx, TRACE_PREFIX, target, (id, entry, settings) =>
    sweepTrace(ctx, id, entry, settings, target),
  );
}

async function sweepTrace(
  ctx: ExportContext,
  id: string,
  entry: TraceEntry,
  settings: ExportSettings,
  target: SentryTarget,
): Promise<Swept> {
  const key = TRACE_PREFIX + id;
  const now = ctx.now();
  const finishedAt = runFinishedAt(entry);
  if (finishedAt !== null) {
    if (now - finishedAt > SENT_RUN_KEEP_MS) await dropTrace(ctx, key, entry);
    return "next";
  }
  const expired = now - entry.firstSeenAt > OPEN_RUN_KEEP_MS;
  const head = await ctx.providers.head(entry.provider, entry.traceKey);
  // Nothing new was reported since the last look: what was due then went out.
  if (head && head.version === entry.seenVersion && !expired) return "next";
  const read = head ? await ctx.providers.read(entry.provider, entry.traceKey, head) : undefined;
  if (read === undefined) {
    // Nothing reported yet: wait, unless it has been open too long to wait for.
    if (expired) await dropTrace(ctx, key, entry);
    return "next";
  }
  const sent = new Set(entry.sentKeys ?? []);
  const sentIds = entry.sentKeysAreIds ? sent : new Set<string>();
  const spanId = (spanKey: string) => providerSpanId(entry.provider, entry.traceKey, spanKey);
  const wasSent = (spanKey: string) => (entry.sentKeysAreIds ? sent.has(spanId(spanKey)) : sent.has(spanKey));
  let trace = read.trace;
  // Out-of-time spans that were never sent, counted once the trace is done with.
  let outOfTime = 0;
  if (trace !== null) {
    const { kept, tooOld, out } = inTime(trace, entry.firstSeenAt, now);
    if (sent.size === 0 && trace.spans.length > 0 && tooOld === trace.spans.length) {
      // A report of a trace long over, nothing of it sent here: retired with a
      // receipt, unsent but for a root for the turns already sent into it.
      const root = deletedTraceSpans(entry, { from: entry.firstSeenAt, to: now }, settings.captureContent, "too_old");
      const result = await sendSpans(target, root, resourceOf(settings, await ctx.host.get()), ctx.fetch, undefined, ctx.now);
      // The stand-in root is not one of the trace's spans, so it is not counted among those dropped.
      const dropped = trace.spans.length - root.length;
      if (!result.ok) return failedRun(ctx, `trace ${id}`, key, result, entry, root, () => null, undefined, dropped);
      await dropTrace(ctx, key, { ...entry, abandonedAt: now });
      await recordSuccess(ctx, { turns: 0, spans: result.spans, traces: 1 });
      const message = outOfTimeMessage(id, trace.spans.length);
      ctx.bb.log.warn(message);
      await recordFailure(ctx, message, trace.spans.length);
      return "next";
    }
    outOfTime = new Set(out.map((span) => span.key).filter((spanKey) => !wasSent(spanKey))).size;
    trace = kept;
  }
  const ended = trace === null || trace.ended || expired || entry.sentKeysAreIds === true;
  const due = trace === null
    ? new Set<string>()
    : keysToSend(trace, entry.sentKeysAreIds ? new Set<string>() : sent, ended);
  if (sentIds.size > 0) {
    for (const key of due) if (sentIds.has(spanId(key))) due.delete(key);
  }
  const keys = ended ? due : fitting(sent, due);
  const seenVersion = read.head.version;
  // Nothing new is final yet: the rest waits for the end, or a newer report.
  if (!ended && keys.size === 0) {
    await kv(ctx).set(key, { ...entry, seenVersion } satisfies TraceEntry);
    return "next";
  }
  const spans = (
    trace === null
      ? deletedTraceSpans(entry, { from: entry.firstSeenAt, to: now }, settings.captureContent)
      : providerSpans(entry, trace, settings.captureContent, {
          only: keys,
          rootAttributes: trace.ended ? {} : { "bb.trace.state": "open" },
          seen: { from: entry.firstSeenAt, to: now },
          // A provider's spans name no bb provider, so bb's catalog cannot say.
          models: { allowed: modelPatterns(settings.modelIds) },
        })
  ).filter((span) => !sentIds.has(span.spanId));
  const done: TraceEntry = ended
    ? { ...entry, sentAt: now, sentKeys: null, sentKeysAreIds: null, seenVersion, failures: null }
    : { ...entry, sentKeys: [...sent, ...keys], seenVersion, failures: null };
  const result = await sendSpans(target, spans, resourceOf(settings, await ctx.host.get()), ctx.fetch, undefined, ctx.now);
  if (!result.ok) {
    return failedRun(ctx, `trace ${id}`, key, result, entry, spans, (accepted) => {
      if (!ended) {
        const acceptedKeys = [...keys].filter((key) => accepted.has(spanId(key)));
        return { ...entry, sentKeys: [...sent, ...acceptedKeys] };
      }
      // Ended snapshots may carry more raw keys than fit in an entry.
      const previous = entry.sentKeysAreIds ? sent : [...sent].map(spanId);
      const sentKeys = [...previous, ...accepted];
      return sentKeys.length <= MAX_PARTIAL_IDS ? { ...entry, sentKeys, sentKeysAreIds: true } : null;
    }, ended ? undefined : {
      skipRejected: done,
      pause: (saved) => ({ ...saved, seenVersion, failures: null }),
    }, outOfTime);
  }
  await settle(ctx, key, done);
  await recordSuccess(ctx, { turns: 0, spans: result.spans, traces: ended ? 1 : 0, textWithheld: withheldIn(spans) });
  if (ended && outOfTime > 0) {
    const message = outOfTimeMessage(id, outOfTime);
    ctx.bb.log.warn(message);
    await recordFailure(ctx, message, outOfTime);
  }
  return "next";
}

export function workflowEntries(ctx: ExportContext): Promise<Record<string, WorkflowEntry>> {
  return entries<WorkflowEntry>(ctx, WORKFLOW_PREFIX);
}

function workflowTrace(trace: TraceContext | null, createdAt: number): WorkflowEntry["trace"] {
  const active = contextForTurn({ startedAt: createdAt }, trace);
  return active ? { ...traceRef(active), fallbackParentKey: active.parentKey } : null;
}

/** Saves one placement before any worker can send a turn into the run. */
export async function prepareWorkflow(
  ctx: ExportContext,
  placed: ThreadPlacement,
): Promise<ThreadPlacement | typeof NOT_NOW> {
  const { workflow } = placed;
  if (!workflow || workflow.request !== undefined) return placed;
  const key = WORKFLOW_PREFIX + workflow.runId;
  return queue(ctx.locks, key, async () => {
    const stored = await kv(ctx).get<WorkflowEntry>(key);
    if (stored && stored.request !== "pending") return savedWorkflow(placed, stored);
    // A run already sent keeps its placement and is not sent again.
    const receipt = stored ? undefined : await workflowReceipt(ctx, workflow.runId);
    if (receipt) return savedWorkflow(placed, receipt);

    const trace = workflowTrace(placed.trace, workflow.createdAt);
    const entry: WorkflowEntry = {
      originThreadId: workflow.originThreadId,
      firstSeenAt: stored?.firstSeenAt ?? ctx.now(),
      sentAt: null,
      trace,
      request: null,
    };
    if (!trace) {
      entry.request = await decideRequest(ctx, entry, workflow.createdAt);
    }
    if (!stored || entry.request !== "pending") await kv(ctx).set(key, entry);
    if (!stored) {
      // A finished run pushed out keeps its receipt, as when its entry is dropped in time.
      await trim<WorkflowEntry>(ctx, WORKFLOW_PREFIX, MAX_RUN_ENTRIES, dropFirst, async (dropped, runId) => {
        const finishedAt = runFinishedAt(dropped);
        if (finishedAt !== null) await keepReceipt(ctx, runId, dropped, finishedAt);
      });
    }
    return entry.request === "pending" ? NOT_NOW : savedWorkflow(placed, entry);
  });
}

async function decideRequest(
  ctx: ExportContext,
  entry: WorkflowEntry,
  createdAt: number,
): Promise<WorkflowRequest | "pending" | null> {
  const request = await workflowRequest(ctx, entry.originThreadId, createdAt);
  if (request !== NOT_NOW) return request;
  return ctx.now() - entry.firstSeenAt < PLACE_WAIT_MS ? "pending" : null;
}

/** Sends the structure of every remembered workflow run that has ended, once. */
export function sweepWorkflows(ctx: ExportContext, target: SentryTarget): Promise<void> {
  return sweep<WorkflowEntry>(ctx, WORKFLOW_PREFIX, target, (runId, entry, settings) =>
    sweepWorkflow(ctx, runId, entry, settings, target),
  );
}

async function sweepWorkflow(
  ctx: ExportContext,
  runId: string,
  entry: WorkflowEntry,
  settings: ExportSettings,
  target: SentryTarget,
): Promise<Swept> {
  const key = WORKFLOW_PREFIX + runId;
  const now = ctx.now();
  const finishedAt = runFinishedAt(entry);
  if (finishedAt !== null || now - entry.firstSeenAt > OPEN_RUN_KEEP_MS) {
    if (finishedAt !== null && now - finishedAt > SENT_RUN_KEEP_MS) await keepReceipt(ctx, runId, entry, finishedAt);
    if (finishedAt === null || now - finishedAt > SENT_RUN_KEEP_MS) await kv(ctx).delete(key);
    return "next";
  }
  const view = await ctx.workflows.runView(entry.originThreadId, runId);
  // No answer: ask again later. Still queued or running: its spans wait.
  if (view === undefined || (view !== null && !workflowEnded(view))) return "next";
  if (entry.request === "pending") {
    // The worker may have gone away while waiting, so an ended run can
    // finish placing itself. Recheck under the same lock as the workers.
    entry = await queue(ctx.locks, key, async () => {
      const current = await kv(ctx).get<WorkflowEntry>(key);
      if (!current || current.request !== "pending") return current ?? entry;
      const trace = view ? workflowTrace(await ctx.providers.claim(current.originThreadId), view.createdAt) : null;
      const request = view && !trace ? await decideRequest(ctx, current, view.createdAt) : null;
      const placed = { ...current, trace, request };
      if (request !== "pending") await kv(ctx).set(key, placed);
      return placed;
    });
  }
  const placement = await placeWorkflow(ctx, runId, entry, view, settings.captureContent);
  if (!placement) return "next";
  if (entry.trace && !entry.providerParent && placement.parentSpanId) {
    entry = { ...entry, providerParent: placement.parentSpanId };
    await kv(ctx).set(key, entry);
  }
  const sentIds = new Set(entry.sentSpanIds ?? []);
  const models = await callModels(ctx, view, entry, settings.modelIds);
  const spans = (
    view === null
      ? deletedWorkflowSpans({ runId, originThreadId: entry.originThreadId }, placement, {
          from: entry.firstSeenAt,
          to: now,
        })
      : workflowSpans(
          view,
          entry.originThreadId,
          placement,
          settings.captureContent,
          now,
          models.policy,
        )
  ).filter((span) => !sentIds.has(span.spanId));
  const done: WorkflowEntry = { ...entry, sentAt: now, sentSpanIds: null, catalogs: null, failures: null };
  const result = await sendSpans(target, spans, resourceOf(settings, await ctx.host.get()), ctx.fetch, undefined, ctx.now);
  if (!result.ok) {
    return failedRun(ctx, `workflow run ${runId}`, key, result, entry, spans, (accepted) => {
      const sentSpanIds = [...sentIds, ...accepted];
      return sentSpanIds.length <= MAX_PARTIAL_IDS ? { ...entry, sentSpanIds, catalogs: models.said() } : null;
    });
  }
  await settle(ctx, key, done);
  await recordSuccess(ctx, { turns: 0, spans: result.spans, workflows: 1, textWithheld: withheldIn(spans) });
  return "next";
}

/**
 * Keeps where a finished run went once its entry is dropped, so a worker turn
 * that comes later joins the same trace and does not start the run anew.
 */
async function keepReceipt(ctx: ExportContext, runId: string, entry: WorkflowEntry, sentAt: number): Promise<void> {
  const request = entry.request === "pending" ? null : entry.request ?? null;
  await kv(ctx).set(WORKFLOW_SENT_PREFIX + runId, { request, trace: entry.trace, sentAt } satisfies WorkflowReceipt);
  await trim<WorkflowReceipt>(ctx, WORKFLOW_SENT_PREFIX, MAX_WORKFLOW_RECEIPTS, (a, b) => a.sentAt - b.sentAt, async (dropped) => {
    const floor = (await kv(ctx).get<number>(WORKFLOW_SENT_FLOOR_KEY)) ?? 0;
    if (dropped.sentAt > floor) await kv(ctx).set(WORKFLOW_SENT_FLOOR_KEY, dropped.sentAt);
  });
}

/** Drops receipts of runs that finished longer ago than any worker is still placed in them. */
export async function pruneWorkflowReceipts(ctx: ExportContext, now: number): Promise<void> {
  for (const [runId, receipt] of Object.entries(await entries<WorkflowReceipt>(ctx, WORKFLOW_SENT_PREFIX))) {
    if (now - receipt.sentAt > WORKFLOW_RECEIPT_KEEP_MS) await kv(ctx).delete(WORKFLOW_SENT_PREFIX + runId);
  }
}

/**
 * What vouches for each workflow call's model: bb's catalog for the call's
 * provider, where the launching thread runs (so the list it already read is
 * reused), and the setting. A run sent part way says again what the catalog
 * said then; `said` is what it says now, for the next retry.
 */
async function callModels(
  ctx: ExportContext,
  view: WorkflowRunView | null,
  entry: WorkflowEntry,
  modelIds: string | undefined,
): Promise<{ policy: (provider: string | null) => ModelPolicy; said: () => Record<string, CatalogSaid> }> {
  const allowed = modelPatterns(modelIds);
  const byProvider = new Map<string, { policy: ModelPolicy; said: () => CatalogSaid }>();
  const said = () => Object.fromEntries([...byProvider].map(([provider, one]) => [provider, one.said()]));
  const calls = view ? allCalls(view) : [];
  if (calls.length === 0) return { policy: () => ({ allowed }), said };
  const origin = await ctx.bb.sdk.threads
    .get({ threadId: entry.originThreadId })
    .then(toThreadInfo)
    .catch(() => null);
  const where = { environmentId: origin?.environmentId ?? null, hostId: origin?.hostId ?? null };
  const earlier = entry.catalogs ?? {};
  for (const providerId of new Set(calls.map((call) => plainId(call.provider)))) {
    if (!providerId) continue;
    const models = calls.filter((call) => call.provider === providerId).map((call) => call.model);
    const catalog = sayingAgain(
      await ctx.models.lookup({ providerId, ...where }, models),
      Object.hasOwn(earlier, providerId) ? earlier[providerId] : undefined,
    );
    byProvider.set(providerId, { policy: { catalog: catalog.lookup, allowed }, said: catalog.said });
  }
  return { policy: (provider) => byProvider.get(provider ?? "")?.policy ?? { allowed }, said };
}
