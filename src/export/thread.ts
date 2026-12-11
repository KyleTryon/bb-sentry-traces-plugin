/**
 * Exports one thread: the turns that finished since the last export, sent one
 * at a time, with a turn held back while its background agent still works.
 */

import type { OtlpSpan, ResourceInfo } from "../core/otlp.js";
import { type CatalogEntry, checkModel, type ModelPolicy } from "../core/model.js";
import { withheldIn } from "../core/scrub/cut.js";
import { errorMessage } from "../core/text.js";
import type { Turn } from "../core/trace/types.js";
import { costDelta, isEmptyUsage, type RawUsage, toSentryUsage, usageDelta, usageReported, type UsageReported } from "../core/usage.js";
import {
  BACKGROUND_AGENT_WAIT_MS,
  MAX_CATCH_UP_READS,
  MAX_PARTIAL_IDS,
  MAX_PREVIEW_READS,
  MAX_TURNS_PER_EXPORT,
  MAX_WAITING_TURNS,
  THREAD_KEY,
  WAIT_CHECK_MAX_MS,
  WAIT_CHECK_MIN_MS,
} from "./constants.js";
import { turnLinks, workflowRequest } from "./links.js";
import { placeNow, placeThread, type PlacedWorkflow } from "./location.js";
import { modelPolicy, savedCatalog, vouchedBy } from "./models.js";
import { awaitLateContext, fold, readCostTotal, readUsage, readsOn, resumePoint } from "./read.js";
import { clearRetry, scheduleCheck, scheduleRetry, throttled } from "./retries.js";
import { noteTrace, prepareWorkflow } from "./runs.js";
import { excludes, resourceOf, stillSending, targetOf } from "./settings.js";
import { type TurnLinks, type TurnPlace, type TurnUsage, turnSpans } from "./spans.js";
import { acceptedSpans, fromBeforeGap, kv, readThreadState, recordFailure, recordSuccess, saveThreadProgress, threadSendingSince } from "./store.js";
import type { ExportContext, ExportOutcome, Folded, PartialTurn, ThreadState } from "./types.js";
import { contextForTurn } from "../integrations/providers/placement.js";
import type { TraceContext } from "../integrations/providers/types.js";
import { NOT_NOW } from "../integrations/workflows/client.js";
import { SEND_TIMEOUT_MS, type SendResult, type SentryTarget, sendSpans } from "../sentry.js";
import type { ThreadInfo } from "../thread.js";

const NO_TURNS: ReadonlySet<number> = new Set();

/** A subagent of the turn whose agent is still working in the background. */
function hasRunningAgent(turn: Turn): boolean {
  return turn.spans.some((span) => span.kind === "subagent" && span.end === null);
}

/** The model strings of `turns`, as recorded, and of the provider trace they belong to. */
function modelStrings(turns: readonly Turn[], trace: TraceContext | null): Array<string | null> {
  return [...turns.flatMap((turn) => [turn.model, ...turn.reports.map((report) => report.model), turn.fallback?.model ?? null]), trace?.model ?? null];
}

/** What vouches for the models of the thread's turns: bb's catalog for its provider, and the setting. */
async function threadModels(ctx: ExportContext, thread: ThreadInfo, turns: readonly Turn[], trace: TraceContext | null) {
  const { modelIds } = await ctx.settings();
  return modelPolicy(ctx.models, thread, modelStrings(turns, trace), modelIds);
}

/** Whether a turn's spans went without the model it named. */
function modelWithheld(spans: readonly OtlpSpan[]): boolean {
  return spans[0]?.attributes.some((attribute) => attribute.key === "bb.model.withheld") ?? false;
}

/**
 * The spans for a thread's turns, without sending anything or changing what
 * is remembered. `turns` picks how many of the newest turns; `includeRunning`
 * also takes the turn in progress, ended at the current time.
 *
 * A turn's token usage is only known when it is exported, so it is left out,
 * except when every turn of the thread is picked: then the thread's whole
 * total goes on the last one.
 */
export async function previewThread(
  ctx: ExportContext,
  thread: ThreadInfo,
  options: { captureContent: boolean; turns: number | "all"; includeRunning?: boolean },
): Promise<{
  spans: OtlpSpan[];
  turns: number;
  trace: TraceContext | null;
  workflow: PlacedWorkflow | null;
  /** The usage shown is the thread's total on the last turn, not what each turn sent. */
  usageIsTotal: boolean;
  /** The thread has more events than a preview reads: its newest turns may be missing. */
  incomplete: boolean;
  /** Model strings not sent, as recorded. Only for showing on this machine: never send them. */
  withheld: string[];
}> {
  const { turns, whole } = await foldAll(ctx, thread.id, options.captureContent);
  const eligible = options.includeRunning ? turns : turns.filter((turn) => turn.end !== null);
  const picked = options.turns === "all" ? eligible : eligible.slice(-options.turns);
  const usage = new Map<string, TurnUsage>();
  const newest = picked.at(-1);
  const total = newest ? await readUsage(ctx, thread.id) : null;
  const cost = newest && (!total || isEmptyUsage(total)) ? await readCostTotal(ctx, thread.id) : null;
  // The total is the whole thread's: it only fits turns that are the whole thread.
  if (newest && whole && picked.length === turns.length) {
    if (total && !isEmptyUsage(total)) {
      usage.set(newest.id, {
        usage: toSentryUsage(total, thread.providerId),
        turns: picked.length,
      });
    } else if (cost) {
      usage.set(newest.id, { usage: null, turns: picked.length, costUsd: cost });
    }
  }
  let placement = await placeNow(ctx, thread);
  if (placement.workflow && placement.workflow.request === undefined) {
    const { workflow } = placement;
    const active = contextForTurn({ startedAt: workflow.createdAt }, placement.trace);
    const request = active ? null : await workflowRequest(ctx, workflow.originThreadId, workflow.createdAt);
    placement = {
      workflow: { ...workflow, request: request === NOT_NOW ? null : request },
      trace: active && { ...active, endedAt: null },
    };
  }
  const { workflow, trace } = placement;
  // A preview shows what is known now: it does not wait for a spawned thread to start.
  const { byTurn: links, places } = await turnLinks(ctx, thread, picked, placement);
  const now = ctx.now();
  const models = await threadModels(ctx, thread, picked, trace);
  const withheld = [...new Set(modelStrings(picked, trace))].filter(
    (model): model is string => checkModel(model, models) === "withheld",
  );
  const spans = picked.flatMap((turn) =>
    turnSpans(turn, {
      thread,
      trace: contextForTurn(turn, trace),
      workflow,
      captureContent: options.captureContent,
      now,
      usage,
      usageReported: usageReported(total, cost),
      links,
      places,
      models,
    }),
  );
  return {
    spans,
    turns: picked.length,
    trace,
    workflow,
    usageIsTotal: usage.size > 0 && picked.length > 1,
    incomplete: !whole,
    withheld,
  };
}

/**
 * Every turn of a thread, for a preview: one read after another, each starting
 * where the one before it could stop without losing a turn, as an export's do.
 * `whole` is false when the reads ran out before the thread's newest event.
 */
async function foldAll(
  ctx: ExportContext,
  threadId: string,
  captureContent: boolean,
): Promise<{ turns: Turn[]; whole: boolean }> {
  const turns: Turn[] = [];
  let state: ThreadState | undefined;
  for (let reads = 1; ; reads++) {
    const folded = await fold(ctx, threadId, state, captureContent);
    if (!folded.truncated) return { turns: [...turns, ...folded.turns], whole: true };
    const now = ctx.now();
    const finished = folded.turns.filter((turn) => turn.end !== null);
    // A turn whose background agent still works is read again, with what it did since.
    const waiting = new Set(
      finished
        .filter((turn) => hasRunningAgent(turn) && now - (turn.end ?? now) < BACKGROUND_AGENT_WAIT_MS)
        .map((turn) => turn.index),
    );
    const point = resumePoint(ctx, folded, state, finished.at(-1)?.index ?? null, waiting);
    // Held back by a turn or prompt it cannot read past, or too long a history.
    if (point.resumeSeq <= (state?.resumeSeq ?? 0) || reads >= MAX_PREVIEW_READS) {
      return { turns: [...turns, ...folded.turns], whole: false };
    }
    // The next read starts after these turns; the others it reads again.
    turns.push(...folded.turns.filter((turn) => turn.firstSeq <= point.resumeSeq));
    state = { sentTurn: null, ...point, usage: null, usageKnown: false, updatedAt: now };
  }
}

/** The read a thread's export starts from, once its first reads are done. */
interface Read {
  state: ThreadState | undefined;
  folded: Folded;
}

/**
 * Turns held back for a background agent, then the finished turns after the
 * last one sent. After a long gap only the newest go; `skipped` counts the
 * others, whose tokens are still in the thread's total.
 */
function dueTurns(
  finished: Turn[],
  sentTurn: number | null,
  waitedBefore: ReadonlySet<number>,
): { due: Turn[]; skipped: number } {
  const held = finished.filter(
    (turn) => sentTurn !== null && turn.index <= sentTurn && waitedBefore.has(turn.index),
  );
  const after = sentTurn !== null ? finished.filter((turn) => turn.index > sentTurn) : finished.slice(-1);
  const fresh = after.slice(-MAX_TURNS_PER_EXPORT);
  return { due: [...held, ...fresh], skipped: after.length - fresh.length };
}

/**
 * A state from before sending was last turned on is read as a thread never
 * sent, still reading on from where it got to.
 */
function afterGap(stored: ThreadState | undefined, since: number | null): ThreadState | undefined {
  if (!stored) return stored;
  // Sent again: what it was kept from is past.
  const { excluded: _excluded, ...state } = stored;
  if (!fromBeforeGap(state, since)) return state;
  return { ...state, sentTurn: null, usage: null, cost: null, usageKnown: false, usageTurns: 0, waiting: null, partial: null };
}

/**
 * For a thread nothing of which was sent: the newest turn that finished
 * before sending was last turned on. It and the turns before it are not owed.
 */
function finishedBefore(finished: Turn[], since: number | null): number | null {
  if (since === null) return null;
  return finished.filter((turn) => turn.end !== null && turn.end < since).at(-1)?.index ?? null;
}

/**
 * Whether the thread's token total is known from here on. Without a noted
 * starting total, it is known when these turns are all the thread has. That is
 * decided once and remembered: a later export sees more turns and could not tell.
 */
function knowsTotal(state: ThreadState | undefined, folded: Folded, due: Turn[]): boolean {
  const whole =
    !folded.truncated && folded.turns.length === due.length && (folded.turns[0]?.index ?? 1) === 1;
  // A stored state that never read a total, never moved and never sent a
  // turn says no more than no state does.
  const untouched =
    !!state && state.usage === null && state.resumeSeq === 0 && (state.usageTurns ?? 0) === 0;
  return state ? state.usageKnown || (untouched && whole) : whole;
}

/**
 * A turn whose background subagent still works waits for it; the turns after
 * it go on without it. Gives whether a turn waits, and when the soonest
 * waiting turn is looked at again.
 */
function waitingOn(due: readonly Turn[], now: number) {
  const waits = (turn: Turn) =>
    hasRunningAgent(turn) && now - (turn.end ?? now) < BACKGROUND_AGENT_WAIT_MS;
  const waitUntil = due.filter(waits).reduce<number | null>((soonest, turn) => {
    const ended = turn.end ?? now;
    const step = Math.min(WAIT_CHECK_MAX_MS, Math.max(WAIT_CHECK_MIN_MS, now - ended));
    const at = Math.min(ended + BACKGROUND_AGENT_WAIT_MS + 1_000, now + step);
    return soonest === null ? at : Math.min(soonest, at);
  }, null);
  return { waits, waitUntil };
}

/**
 * Turning the plugin on sends what finishes from now on, not the whole
 * history: a thread never sent before reads on to its newest turns. Each
 * read stops short of the newest finished turn it saw, so the next read
 * still has that turn when no later one has finished.
 */
async function catchUp(
  ctx: ExportContext,
  thread: ThreadInfo,
  captureContent: boolean,
  start: ThreadState | undefined,
  first: Folded,
): Promise<Read | ExportOutcome> {
  const key = THREAD_KEY + thread.id;
  let state = start;
  let folded = first;
  for (let reads = 0; folded.truncated && (state?.sentTurn ?? null) === null; reads++) {
    const newest = folded.turns.filter((turn) => turn.end !== null).at(-1);
    let point = resumePoint(ctx, folded, state, newest ? newest.index - 1 : null, NO_TURNS);
    // The read began with that turn, and there are more events than it took
    // in: a later turn may have finished in them, so try reading on past it.
    let past = false;
    if (newest && point.resumeSeq <= (state?.resumeSeq ?? 0)) {
      point = resumePoint(ctx, folded, state, newest.index, NO_TURNS);
      past = true;
    }
    const next: ThreadState = {
      sentTurn: null,
      ...point,
      lastSentAt: state?.lastSentAt ?? null,
      usage: state?.usage ?? null,
      // The starting cost goes with the starting total: without it, the first
      // turn sent would carry the cost of the whole history.
      cost: state?.cost ?? null,
      usageKnown: state?.usageKnown ?? false,
      partial: null,
      updatedAt: ctx.now(),
    };
    // Held back by a turn or prompt it cannot read past: export from what was read.
    if (next.resumeSeq <= (state?.resumeSeq ?? 0)) break;
    if (reads >= MAX_CATCH_UP_READS) {
      // Past a turn that may still be the newest finished one, nothing is
      // saved: the next export starts at this read and looks ahead first.
      if (!past) await kv(ctx).set(key, next);
      ctx.bb.log.debug(`Thread ${thread.id} has a long history; the next export reads on.`);
      return { kind: "nothing" };
    }
    const ahead = await fold(ctx, thread.id, next, captureContent);
    // No later turn has finished, so the turn read past is still the newest
    // finished one: export it from this read, which still has it.
    if (past && !ahead.turns.some((turn) => turn.end !== null)) break;
    await kv(ctx).set(key, next);
    state = next;
    folded = ahead;
  }
  return { state, folded };
}

/** Nothing is due: remember where the read got to, and check again only when there is more to read. */
async function settleIdle(
  ctx: ExportContext,
  thread: ThreadInfo,
  state: ThreadState | undefined,
  folded: Folded,
  sentTurn: number | null,
): Promise<ExportOutcome> {
  const key = THREAD_KEY + thread.id;
  const point = resumePoint(ctx, folded, state, sentTurn, NO_TURNS);
  if (state) {
    await kv(ctx).set(key, {
      ...state,
      sentTurn,
      waiting: null,
      ...point,
      updatedAt: ctx.now(),
    } satisfies ThreadState);
  }
  // A retry that finds nothing left to send is done, unless there is more to read.
  if (state && readsOn(folded, state, point)) await scheduleCheck(ctx, thread.id, ctx.now());
  else await clearRetry(ctx, thread.id);
  return { kind: "nothing" };
}

/** What one export sends. */
interface Plan {
  thread: ThreadInfo;
  captureContent: boolean;
  target: SentryTarget;
  resource: ResourceInfo;
  due: Turn[];
  waits: (turn: Turn) => boolean;
  workflow: PlacedWorkflow | null;
  trace: TraceContext | null;
  usage: ReadonlyMap<string, TurnUsage>;
  usageReported: UsageReported;
  partial: PartialTurn | null;
  links: ReadonlyMap<string, TurnLinks>;
  places: ReadonlyMap<string, TurnPlace>;
  models: ModelPolicy;
  baseline: number;
  now: number;
}

/** What sending the due turns came to. */
interface Sending {
  done: Set<number>;
  lastDone: number;
  cut: PartialTurn | null;
  failure: SendResult | null;
  refused: SendResult | null;
  /** Sending was turned off, moved to another DSN or the plugin unloaded part way. */
  stopped: boolean;
  usageSent: boolean;
  turnsSent: number;
  spansSent: number;
  /** Turns sent whose model was withheld. */
  modelsWithheld: number;
  /** Values among the spans sent that were withheld as unsafe to cut. */
  textWithheld: number;
  traceIds: Set<string>;
}

type Progress = Pick<Sending, "done" | "lastDone" | "usageSent" | "spansSent" | "cut">;

/**
 * Sends the due turns one at a time, so a failure leaves the turns before it
 * sent and the spans Sentry already took are never sent again. The settings
 * are read again before each turn: sending stops, with nothing counted as
 * failed, once they no longer send to the same place.
 */
async function sendTurns(
  ctx: ExportContext,
  plan: Plan,
  checkpoint: (progress: Progress) => Promise<void>,
): Promise<Sending> {
  const { thread, due, waits, workflow, trace, usage, partial, baseline, now } = plan;
  let lastDone = baseline;
  const done = new Set<number>();
  let cut: PartialTurn | null = null;
  let failure: SendResult | null = null;
  let refused: SendResult | null = null;
  let stopped = false;
  let usageSent = false;
  let turnsSent = 0;
  let spansSent = 0;
  let modelsWithheld = 0;
  let textWithheld = 0;
  const traceIds = new Set<string>();
  for (const [index, turn] of due.entries()) {
    if (waits(turn)) {
      // Passed over for now; it is remembered as waiting.
      lastDone = Math.max(lastDone, turn.index);
      continue;
    }
    if (!(await stillSending(ctx, plan.target).catch(() => null)) || ctx.disposed) {
      stopped = true;
      break;
    }
    // The models bb's catalog vouches for in this turn. A retry of a turn
    // sent part way falls back on those it vouched for then.
    const earlier = vouchedBy(partial?.turnId === turn.id ? partial.catalog : undefined);
    const vouched = new Map<string, CatalogEntry>();
    const lookup = plan.models.catalog;
    const models: ModelPolicy = {
      ...plan.models,
      catalog: (id) => {
        const entry = lookup?.(id) ?? earlier(id);
        if (entry) vouched.set(id, entry);
        return entry;
      },
    };
    let all: OtlpSpan[];
    try {
      all = turnSpans(turn, {
        thread,
        trace: contextForTurn(turn, trace),
        workflow,
        captureContent: plan.captureContent,
        now,
        usage,
        usageReported: plan.usageReported,
        links: plan.links,
        places: plan.places,
        models,
      });
    } catch (cause) {
      // The same turn would fail the same way every time: give it up so the turns after it still go.
      const message = `Could not build turn ${turn.index} of ${thread.id}, which is skipped: ${errorMessage(cause)}`;
      ctx.bb.log.warn(message);
      await recordFailure(ctx, message).catch(() => undefined);
      refused = { ok: false, status: null, message, retryable: false, payloadRejected: true, spans: 0 };
      done.add(turn.index);
      lastDone = Math.max(lastDone, turn.index);
      continue;
    }
    const already = partial?.turnId === turn.id ? new Set(partial.spanIds) : null;
    const spans = already ? all.filter((span) => !already.has(span.spanId)) : all;
    const deadline = AbortSignal.timeout(SEND_TIMEOUT_MS);
    const result = await sendSpans(plan.target, spans, plan.resource, ctx.fetch, deadline, ctx.now);
    spansSent += result.spans;
    textWithheld += withheldIn(acceptedSpans(spans, result));
    // Every span of the turn shares its trace id. A partial success gives a count only.
    const first = spans[0];
    if (result.spans > 0 && first) traceIds.add(first.traceId);
    const checkpointFull = !result.ok && !result.payloadRejected && (already?.size ?? 0) + result.spans > MAX_PARTIAL_IDS;
    if (result.ok || result.payloadRejected || checkpointFull) {
      if (result.ok) {
        turnsSent++;
        if (modelWithheld(all)) modelsWithheld++;
        if (usage.has(turn.id)) usageSent = true;
      } else {
        // Give up the rest of this turn if it cannot be retried safely.
        const dropped = spans.length - result.spans;
        const reason = checkpointFull ? "The span checkpoint is full. " : "";
        const message = `${reason}${dropped} spans dropped. ${result.message}`;
        ctx.bb.log.warn(`Could not finish sending turn ${turn.index} of ${thread.id}: ${message}`);
        await recordFailure(ctx, message, dropped).catch(() => undefined);
        refused = { ...result, message };
      }
      done.add(turn.index);
      lastDone = Math.max(lastDone, turn.index);
      if (index + 1 < due.length && (result.ok || result.spans > 0)) {
        // The last turn is saved as part of settling the export.
        try {
          await checkpoint({ done, lastDone, usageSent, spansSent, cut });
        } catch {
          // Settle tries the save again without sending any more turns.
          stopped = true;
          break;
        }
      }
      if (result.retryable) break;
      continue;
    }
    failure = result;
    const accepted = spans.slice(0, result.spans);
    cut = {
      turnId: turn.id,
      spanIds: [...(already ?? []), ...accepted.map((span) => span.spanId)],
      ...(vouched.size > 0 ? { catalog: savedCatalog(vouched) } : {}),
    };
    break;
  }
  return { done, lastDone, cut, failure, refused, stopped, usageSent, turnsSent, spansSent, modelsWithheld, textWithheld, traceIds };
}

/** The usage one export sends, and the thread's totals it was worked out from. */
interface UsageToSend {
  /** At most one entry: the newest turn sent carries the usage of every turn it covers. */
  usage: Map<string, TurnUsage>;
  current: RawUsage | null;
  currentCost: number | null;
  /**
   * A due turn waits: its tokens so far are in the thread's total too, and the
   * total cannot be split by turn, so the usage waits with it.
   */
  usageWaitsForTurn: boolean;
}

/**
 * The tokens used since the last usage sent, put on the newest turn this
 * export sends. Without tokens, an agent's own running cost stands in for
 * them. Nothing goes while a turn waits or the starting total is unknown.
 */
async function usageToSend(
  ctx: ExportContext,
  turns: {
    thread: ThreadInfo;
    state: ThreadState | undefined;
    due: readonly Turn[];
    pending: readonly Turn[];
    /** How many turns the usage covers: these, and earlier ones sent without theirs. */
    covered: number;
    knownTotal: boolean;
  },
): Promise<UsageToSend> {
  const { thread, state, due, pending, covered, knownTotal } = turns;
  const usageWaitsForTurn = pending.length < due.length;
  const current = pending.length > 0 ? await readUsage(ctx, thread.id) : null;
  const currentCost = pending.length > 0 && !current ? await readCostTotal(ctx, thread.id) : null;
  const usage = new Map<string, TurnUsage>();
  const newestPending = pending.at(-1);
  if (newestPending && !usageWaitsForTurn && current && knownTotal) {
    const delta = usageDelta(current, state?.usage ?? null);
    if (delta && !isEmptyUsage(delta)) {
      // One span of one turn carries it, so cost is never counted twice.
      usage.set(newestPending.id, { usage: toSentryUsage(delta, thread.providerId), turns: covered });
    }
  } else if (newestPending && !usageWaitsForTurn && currentCost !== null && knownTotal) {
    const delta = costDelta(currentCost, state?.cost ?? null);
    if (delta) usage.set(newestPending.id, { usage: null, turns: covered, costUsd: delta });
  }
  return { usage, current, currentCost, usageWaitsForTurn };
}

/**
 * A thread whose project is not sent: nothing is read or sent, and the thread
 * is marked, so that when its project is sent again the turns that finished
 * in between are not owed.
 */
async function exclude(ctx: ExportContext, thread: ThreadInfo, stored: ThreadState | undefined): Promise<ExportOutcome> {
  if (!stored?.excluded) {
    const base: ThreadState = stored ?? { sentTurn: null, resumeSeq: 0, turnsBefore: 0, usage: null, usageKnown: false, updatedAt: 0 };
    await kv(ctx).set(THREAD_KEY + thread.id, { ...base, excluded: true, updatedAt: ctx.now() } satisfies ThreadState);
  }
  await clearRetry(ctx, thread.id);
  return { kind: "excluded" };
}

export async function exportThread(ctx: ExportContext, thread: ThreadInfo): Promise<ExportOutcome> {
  const settings = await ctx.settings();
  if (!settings.enabled) return { kind: "disabled" };
  const resolved = targetOf(settings);
  if ("reason" in resolved) return { kind: "not-configured" };

  const key = THREAD_KEY + thread.id;
  const stored = await readThreadState(ctx, key);
  if (excludes(settings, thread.projectId)) return exclude(ctx, thread, stored);
  if (await throttled(ctx, thread.id)) return { kind: "nothing" };
  const since = await threadSendingSince(ctx, stored);
  const start = afterGap(stored, since);
  const caught = await catchUp(
    ctx,
    thread,
    settings.captureContent,
    start,
    await fold(ctx, thread.id, start, settings.captureContent),
  );
  if ("kind" in caught) return caught;
  const { state, folded } = caught;
  if (folded.truncated) {
    ctx.bb.log.warn(`Thread ${thread.id} has more events than one export reads; its newest turns may wait.`);
  }

  const finished = folded.turns.filter((turn) => turn.end !== null);
  // Turning the plugin on sends the turns that finish from then on.
  const sentTurn = state?.sentTurn ?? finishedBefore(finished, since);
  const waitedBefore = new Set(state?.waiting ?? []);
  const { due, skipped } = dueTurns(finished, sentTurn, waitedBefore);
  const [oldestDue] = due;
  if (oldestDue === undefined) return settleIdle(ctx, thread, state, folded, sentTurn);

  const now = ctx.now();
  // A thread never sent before starts at its newest turn: the turns before
  // it count as done, so a first export that fails or waits keeps that turn.
  const baseline = sentTurn ?? oldestDue.index - 1;
  const knownTotal = knowsTotal(state, folded, due);
  const background = waitingOn(due, now);
  const ready = due.filter((turn) => !background.waits(turn));
  let placement = ready.length > 0 ? await placeThread(ctx, thread) : { workflow: null, trace: null };
  if (placement !== NOT_NOW && placement.workflow) {
    placement = await prepareWorkflow(ctx, placement);
  }
  // Wait for Workflows or the origin before placing the worker's turns for good.
  if (placement === NOT_NOW) {
    await scheduleCheck(ctx, thread.id, now + WAIT_CHECK_MIN_MS);
    return { kind: "nothing" };
  }
  const { workflow, trace } = placement;
  const links = await turnLinks(ctx, thread, ready, placement, true);
  const waits = (turn: Turn) => background.waits(turn) || links.holds.has(turn.id);
  const waitUntil = [...links.holds.values()].reduce<number | null>(
    (soonest, until) => Math.min(soonest ?? Number.POSITIVE_INFINITY, until + 1_000, now + WAIT_CHECK_MIN_MS),
    background.waitUntil,
  );
  const pending = due.filter((turn) => !waits(turn));
  const newest = pending.at(-1);
  if (newest) await awaitLateContext(ctx, thread.id, newest, folded.builder.lastSeq);

  const usageTurns = state?.usageTurns ?? 0;
  const { usage, current, currentCost, usageWaitsForTurn } = await usageToSend(ctx, {
    thread,
    state,
    due,
    pending,
    covered: pending.length + usageTurns + skipped,
    knownTotal,
  });

  // Turns passed over or previously held still need a send.
  const waitingFor = ({ done, lastDone }: Progress) => due
    .filter((turn) => turn.index <= lastDone && !done.has(turn.index))
    .map((turn) => turn.index)
    .slice(-MAX_WAITING_TURNS);
  const progressOf = (
    { done, lastDone, cut, usageSent, spansSent }: Progress,
    waiting: number[],
  ): ThreadState => {
    // Keep the read cursor until the export settles. A retry can reread this
    // fold and skip the checkpointed turns without recomputing it for each save.
    const usageStays = !usageSent && (usageWaitsForTurn || knownTotal || done.size === 0);
    const skippedDone = lastDone > baseline ? skipped : 0;
    const previousPartial = state?.partial;
    const partial = cut ?? (previousPartial && !due.some((turn) => turn.id === previousPartial.turnId && done.has(turn.index))
      ? previousPartial : null);
    return {
      sentTurn: lastDone,
      waiting: waiting.length > 0 ? waiting : null,
      resumeSeq: state?.resumeSeq ?? 0,
      turnsBefore: state?.turnsBefore ?? 0,
      model: state?.model ?? null,
      usage: usageStays ? (state?.usage ?? null) : (current ?? state?.usage ?? null),
      cost: usageStays ? (state?.cost ?? null) : (currentCost ?? state?.cost ?? null),
      usageKnown: usageStays ? knownTotal : true,
      usageTurns: usageStays ? (knownTotal ? usageTurns + done.size + skippedDone : usageTurns) : 0,
      partial: partial && partial.spanIds.length > 0 ? partial : null,
      lastSentAt: spansSent > 0 ? now : (state?.lastSentAt ?? null),
      updatedAt: now,
    };
  };

  const sending = await sendTurns(ctx, {
    thread,
    captureContent: settings.captureContent,
    target: resolved.target,
    resource: resourceOf(settings, await ctx.host.get()),
    due,
    waits,
    workflow,
    trace,
    usage,
    usageReported: usageReported(current, currentCost),
    partial: state?.partial ?? null,
    links: links.byTurn,
    places: links.places,
    models: await threadModels(ctx, thread, pending, trace),
    baseline,
    now,
  }, (progress) => saveThreadProgress(ctx, key, progressOf(progress, waitingFor(progress))));
  const { lastDone, failure, refused, stopped, turnsSent, spansSent, modelsWithheld, textWithheld, traceIds } = sending;

  const waiting = waitingFor(sending);
  const point = resumePoint(ctx, folded, state, lastDone, new Set(waiting));
  const final = { ...progressOf(sending, waiting), ...point };
  try {
    await saveThreadProgress(ctx, key, final);
  } finally {
    if (spansSent > 0) {
      await recordSuccess(ctx, { turns: turnsSent, spans: spansSent, modelsWithheld, textWithheld });
      // Turns that started after the trace ended are the thread's own.
      const inTrace = pending.some((turn) => contextForTurn(turn, trace) !== null);
      if (trace && inTrace) await noteTrace(ctx, trace);
    }
  }
  if (failure) return failed(ctx, thread.id, failure, waitUntil);
  if (refused?.retryable) {
    // The dropped spans were counted before saving progress. Back off the remaining turns.
    await scheduleRetry(ctx, thread.id, { waitUntil, retryAfterMs: refused.retryAfterMs ?? 0 });
    return { kind: "failed", message: refused.message, retryable: true };
  }
  // Finished turns may sit in the events this read did not take in, and
  // turns a stop left unsent go once sending is on again.
  const checkAt = stopped || readsOn(folded, state, point) ? now : waitUntil;
  if (checkAt !== null) await scheduleCheck(ctx, thread.id, checkAt, turnsSent > 0);
  else await clearRetry(ctx, thread.id);
  if (turnsSent === 0 && refused) {
    return { kind: "failed", message: refused.message, retryable: false };
  }
  if (pending.length === 0 || (stopped && turnsSent === 0)) return { kind: "nothing" };
  return { kind: "sent", turns: turnsSent, spans: spansSent, traceIds: [...traceIds] };
}

/**
 * A failed send: retried later, backing off. A rejected key fails the same
 * way again, so it is not retried, and the next turn tries anyway; turns
 * waiting on a background agent are still looked at by `waitUntil`.
 */
async function failed(
  ctx: ExportContext,
  threadId: string,
  result: SendResult,
  waitUntil: number | null,
): Promise<ExportOutcome> {
  ctx.bb.log.warn(`Could not send the trace of ${threadId}: ${result.message}`);
  await recordFailure(ctx, result.message);
  if (result.retryable) {
    await scheduleRetry(ctx, threadId, { waitUntil, retryAfterMs: result.retryAfterMs ?? 0 });
  } else if (waitUntil !== null) {
    await scheduleCheck(ctx, threadId, waitUntil);
  } else {
    await clearRetry(ctx, threadId);
  }
  return { kind: "failed", message: result.message, retryable: result.retryable };
}
