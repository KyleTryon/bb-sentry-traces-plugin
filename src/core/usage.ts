/**
 * Token usage. bb keeps one running total per thread, so a turn's usage is the
 * difference between the total now and the total at the last export.
 *
 * Sentry wants `input_tokens` to include cached tokens and `output_tokens` to
 * include reasoning tokens. Providers disagree on both (Claude Code reports
 * input without its cache reads and writes; Codex includes them), so the
 * convention comes from what cannot be otherwise (a cache larger than the
 * input), then from the bb provider where its convention is known, then from
 * the numbers themselves: `totalTokens` says which parts were already counted.
 *
 * Newer bb records the tokens ACP agents send (OpenCode's recent threads have
 * them) as the same `thread/tokenUsage/updated` total, read here like any
 * other provider's. On older threads, or for an agent that sends none (Grok,
 * Antigravity), there is no total: OpenCode's running cost in USD, from its
 * context window usage, stands in as `gen_ai.cost.total_tokens`, and an agent
 * with neither has no usage at all.
 */
import { modelText, safeModel } from "./model.js";
import { record, text, type Json } from "./text.js";

/** bb's `tokenUsage.total` (or `.last`), as stored. */
export interface RawUsage {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number;
  reasoningOutputTokens: number;
  /**
   * The size of the provider's latest report (`tokenUsage.last`), which the
   * total already counts. Tells a total that started over from one that grew.
   */
  latest?: number;
}

/** Usage in Sentry's convention: the cache and reasoning counts are subsets. */
export interface SentryUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Reads `tokenUsage.total` from a `thread/tokenUsage/updated` event's data. */
export function readTotal(data: unknown): RawUsage | null {
  const tokenUsage = record(record(data)['tokenUsage']);
  const total = parseRawUsage(record(tokenUsage['total']));
  const last = parseRawUsage(record(tokenUsage['last']));
  return total && last ? { ...total, latest: sizeOf(last) } : total;
}

/** Every token a usage counts, the same way whatever the provider's convention. */
function sizeOf(usage: RawUsage): number {
  return usage.inputTokens + cacheOf(usage) + usage.outputTokens;
}

export function parseRawUsage(value: Json): RawUsage | null {
  const inputTokens = count(value['inputTokens']);
  const outputTokens = count(value['outputTokens']);
  if (inputTokens === null || outputTokens === null) return null;
  const cachedInputTokens = count(value['cachedInputTokens']) ?? 0;
  return {
    totalTokens: count(value['totalTokens']) ?? 0,
    inputTokens,
    cachedInputTokens,
    cacheReadInputTokens: count(value['cacheReadInputTokens']),
    cacheWriteInputTokens: count(value['cacheWriteInputTokens']),
    outputTokens,
    reasoningOutputTokens: count(value['reasoningOutputTokens']) ?? 0,
  };
}

/**
 * What was used between two totals. A provider's total can start over: bb
 * keeps Claude Code's in memory per session, so it starts again at 0 when bb
 * or the session restarts. A total that went backwards, or grew by less than
 * the latest report it counts, started over after `previous` was read, so all
 * of it is new; what was used between that read and the restart is lost.
 */
export function usageDelta(current: RawUsage, previous: RawUsage | null): RawUsage {
  const { latest: _latest, ...now } = current;
  if (!previous) return now;
  const sub = (a: number, b: number) => Math.max(0, a - b);
  // A split the earlier total did not have is unknown for this stretch.
  const optional = (a: number | null, b: number | null) =>
    a === null || b === null ? null : sub(a, b);
  const delta: RawUsage = {
    totalTokens: sub(current.totalTokens, previous.totalTokens),
    inputTokens: sub(current.inputTokens, previous.inputTokens),
    cachedInputTokens: sub(current.cachedInputTokens, previous.cachedInputTokens),
    cacheReadInputTokens: optional(current.cacheReadInputTokens, previous.cacheReadInputTokens),
    cacheWriteInputTokens: optional(current.cacheWriteInputTokens, previous.cacheWriteInputTokens),
    outputTokens: sub(current.outputTokens, previous.outputTokens),
    reasoningOutputTokens: sub(current.reasoningOutputTokens, previous.reasoningOutputTokens),
  };
  const sameSplit =
    (current.cacheReadInputTokens === null) === (previous.cacheReadInputTokens === null) &&
    (current.cacheWriteInputTokens === null) === (previous.cacheWriteInputTokens === null);
  // The reported total takes precedence. Without it, a rollback needs
  // corroboration unless the provider only reports one nonzero counter.
  const counters = [
    [current.inputTokens, previous.inputTokens],
    [cacheOf(current), cacheOf(previous)],
    [current.outputTokens, previous.outputTokens],
  ] as const;
  const fell = counters.filter(([after, before]) => after < before).length;
  const active = counters.filter(([, before]) => before > 0).length;
  const wentBack = current.totalTokens > 0 && previous.totalTokens > 0
    ? current.totalTokens < previous.totalTokens
    : sameSplit && (fell > 1 || (fell === 1 && active === 1)) && sizeOf(current) < sizeOf(previous);
  // When the reports are comparable, growth smaller than the latest report
  // suggests a restart. A provider whose
  // "latest report" is the whole total cannot tell that apart, and must never
  // be charged the whole total again: an earlier total that was all one
  // report does not count as evidence, and neither does one stored without
  // its latest report (by a version of this plugin that did not keep it).
  const earlierSummed = previous.latest !== undefined && previous.latest < sizeOf(previous);
  const growth = sizeOf(delta);
  const grewTooLittle =
    sameSplit && fell !== 1 && earlierSummed && current.latest !== undefined &&
    growth > 0 && growth < current.latest;
  return wentBack || grewTooLittle ? now : delta;
}

export function isEmptyUsage(usage: RawUsage): boolean {
  return sizeOf(usage) === 0;
}

/**
 * How bb's providers count input, where it is known: Claude Code reports its
 * input without cache reads and writes, Codex with them.
 */
const INPUT_EXCLUDES_CACHE: Readonly<Record<string, boolean>> = {
  "claude-code": true,
  codex: false,
};

/**
 * Whether the input leaves its cached tokens out, when that is settled
 * before looking at `totalTokens`: a cache larger than the input cannot be
 * part of it, whatever else the numbers say; else the bb provider decides
 * when its convention is known. Null when neither says.
 */
function settledInputConvention(raw: RawUsage, providerId: string | null | undefined): boolean | null {
  if (cacheOf(raw) > raw.inputTokens) return true;
  return (providerId ? INPUT_EXCLUDES_CACHE[providerId] : undefined) ?? null;
}

/**
 * All cached input: bb's cached count, or its reads and writes together when
 * they add up to more (a provider that fills in only the split).
 */
function cacheOf(raw: RawUsage): number {
  const split = (raw.cacheReadInputTokens ?? 0) + (raw.cacheWriteInputTokens ?? 0);
  return Math.max(raw.cachedInputTokens, split);
}

/** Each way of counting: [input leaves out its cache, output leaves out its reasoning]. */
const CONVENTIONS: readonly (readonly [boolean, boolean])[] = [
  [true, false],
  [false, false],
  [true, true],
  [false, true],
];

/**
 * Converts bb's counts to Sentry's convention. `providerId` is the thread's
 * bb provider, when known; it settles how the input was counted.
 */
export function toSentryUsage(raw: RawUsage, providerId?: string | null): SentryUsage {
  const { inputTokens: input, outputTokens: output } = raw;
  const cached = cacheOf(raw);
  const reasoning = raw.reasoningOutputTokens;
  const total = raw.totalTokens;

  // Which parts does `total` already count? Try each convention against it,
  // keeping to the input convention when that is already settled. With
  // nothing to go by, the input includes its cache, as Sentry's does.
  const settled = settledInputConvention(raw, providerId);
  const match = CONVENTIONS.find(
    ([excludesCached, excludesReasoning]) =>
      (settled === null || settled === excludesCached) &&
      (!excludesCached || cached > 0) &&
      (!excludesReasoning || reasoning > 0) &&
      total === input + (excludesCached ? cached : 0) + output + (excludesReasoning ? reasoning : 0),
  );
  const inputExcludesCached = settled ?? match?.[0] ?? false;
  // A total that leaves the cache out, as some ACP agents send (Antigravity
  // counts neither its cache in its input nor its thinking in its output),
  // matches none of those; it still says whether the reasoning is outside the
  // output.
  const outputExcludesReasoning =
    match?.[1] ?? (inputExcludesCached && cached > 0 && reasoning > 0 && total === input + output + reasoning);

  const inputTokens = input + (inputExcludesCached ? cached : 0);
  const outputTokens = output + (outputExcludesReasoning ? reasoning : 0);
  const cacheWriteTokens = raw.cacheWriteInputTokens ?? 0;
  // Without a read/write split, bb's cached count is all reads.
  const cacheReadTokens = raw.cacheReadInputTokens ?? Math.max(0, cached - cacheWriteTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens: Math.min(cacheReadTokens, inputTokens),
    cacheWriteTokens: Math.min(cacheWriteTokens, inputTokens),
    reasoningTokens: Math.min(reasoning, outputTokens),
  };
}

/** The span attributes for a usage, in Sentry's names. */
export function usageAttributes(usage: SentryUsage): Record<string, number | undefined> {
  return {
    "gen_ai.usage.input_tokens": usage.inputTokens,
    "gen_ai.usage.output_tokens": usage.outputTokens,
    "gen_ai.usage.total_tokens": usage.totalTokens,
    "gen_ai.usage.cache_read.input_tokens": usage.cacheReadTokens || undefined,
    "gen_ai.usage.cache_creation.input_tokens": usage.cacheWriteTokens || undefined,
    "gen_ai.usage.reasoning.output_tokens": usage.reasoningTokens || undefined,
  };
}

/**
 * The running cost in USD that a `thread/contextWindowUsage/updated` event's
 * data reports, as ACP agents such as OpenCode do. Null when there is none,
 * or when it is in another currency: Sentry takes costs in USD only.
 */
export function readCost(data: unknown): number | null {
  const cost = record(record(record(data)['contextWindowUsage'])['cost']);
  if (text(cost['currency']).toUpperCase() !== "USD") return null;
  return count(cost['amount']);
}

/** How full the model's context window is, in tokens. */
export interface ContextWindow {
  usedTokens: number | null;
  windowTokens: number | null;
}

/**
 * The context window reading of a `thread/contextWindowUsage/updated` event's
 * data. ACP agents put it at the top (`usedTokens`, `modelContextWindow`),
 * Claude Code in a `snapshot` (`usedTokens`, `contextWindowTokens`). Null when
 * it has neither number.
 */
export function readContextWindow(data: unknown): ContextWindow | null {
  const usage = record(record(data)['contextWindowUsage']);
  const snapshot = record(usage['snapshot']);
  const usedTokens = count(usage['usedTokens']) ?? count(snapshot['usedTokens']);
  const windowTokens = positive(usage['modelContextWindow']) ?? positive(snapshot['contextWindowTokens']);
  return usedTokens === null && windowTokens === null ? null : { usedTokens, windowTokens };
}

/**
 * The model a context window reading names, as Claude Code's snapshot does.
 * Free text does not count as a report (the thread's model stays); whether
 * the name may be sent is decided at export.
 */
export function readContextModel(data: unknown): string | null {
  const snapshot = record(record(record(data)['contextWindowUsage'])['snapshot']);
  const model = modelText(snapshot['model']);
  return model && safeModel(model) ? model : null;
}

/** A newer reading over an older one; a number the newer one lacks stays. */
export function mergeContext(previous: ContextWindow | null, next: ContextWindow | null): ContextWindow | null {
  if (!next) return previous;
  return {
    usedTokens: next.usedTokens ?? previous?.usedTokens ?? null,
    windowTokens: next.windowTokens ?? previous?.windowTokens ?? null,
  };
}

function positive(value: unknown): number | null {
  const n = count(value);
  return n !== null && n > 0 ? n : null;
}

/**
 * A context window reading in Sentry's names, which its default data
 * scrubbing leaves alone. A key with `token` in it that is not one of
 * Sentry's own is dropped by it, so the tokens in use go as `bb.context.used`.
 * The utilization is a fraction, 1 when the window is full.
 *
 * A context cannot hold more than its window. Grok over ACP sends the input
 * it billed for the turn (every model call added up, cache included) as the
 * tokens in use, which grows past the window after a few tool calls. Such a
 * reading says nothing about how full the context is, so only the window goes.
 */
export function contextAttributes(context: ContextWindow | null): Record<string, number | undefined> {
  if (!context) return {};
  const { windowTokens } = context;
  const usedTokens =
    context.usedTokens !== null && windowTokens !== null && context.usedTokens > windowTokens
      ? null
      : context.usedTokens;
  return {
    "bb.context.used": usedTokens ?? undefined,
    "gen_ai.context.window_size": windowTokens ?? undefined,
    "gen_ai.context.utilization":
      usedTokens !== null && windowTokens !== null
        ? Math.round((usedTokens / windowTokens) * 10_000) / 10_000
        : undefined,
  };
}

/**
 * What a thread's agent reports of its usage: token counts, only a running
 * cost (as OpenCode does), or neither (as Grok and Antigravity over ACP do).
 * Sent on each turn, so a dashboard can tell a turn that cost nothing from
 * one whose cost Sentry never learned.
 */
export type UsageReported = "tokens" | "cost" | "none";

export function usageReported(total: RawUsage | null, cost: number | null): UsageReported {
  if (total && !isEmptyUsage(total)) return "tokens";
  return cost !== null ? "cost" : "none";
}

/**
 * The cost between two running costs. One that went backwards started over
 * (the agent started a new session) after `previous` was read, so all of it
 * is new.
 */
export function costDelta(current: number, previous: number | null): number {
  if (previous === null) return current;
  return current >= previous ? current - previous : current;
}

/**
 * A provider's own cost, in Sentry's name. Sentry keeps a numeric
 * `gen_ai.cost.total_tokens` instead of estimating one from tokens
 * (https://docs.sentry.io/product/agents/costs/#send-custom-costs), so it is
 * only sent where there are no tokens to estimate from.
 */
export function costAttributes(costUsd: number): Record<string, number> {
  return { "gen_ai.cost.total_tokens": costUsd };
}
