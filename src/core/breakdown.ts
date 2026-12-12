/**
 * Where an agent's time went, moment by moment: every stretch of a turn is
 * waiting on the user, starting up, compacting, running tools, waiting on
 * subagents, writing, thinking, or, when nothing else explains it, the model
 * (response latency and writing tool calls, which providers do not stream).
 *
 * Adapted from bb-plugin-agent-traces (https://github.com/charpeni/bb-plugins,
 * plugins/agent-traces/breakdown.ts), MIT License, Copyright (c) 2026 Nicolas
 * Charpentier. See THIRD_PARTY_NOTICES.md. Trimmed to the timing sweep.
 */
import type { Span, SpanKind, Turn } from "./trace/types.js";

/** Most to least specific: when two overlap, the earlier one names the moment. */
const PHASES = [
  "waiting",
  "startup",
  "compaction",
  "tools",
  "subagents",
  "writing",
  "thinking",
  "model",
] as const;
type Phase = (typeof PHASES)[number];

/** The phases that are the model's own time. */
const MODEL_PHASES: ReadonlySet<Phase> = new Set(["writing", "thinking", "model"]);

const SPAN_PHASES: Partial<Record<SpanKind, Phase>> = {
  waiting: "waiting",
  startup: "startup",
  compaction: "compaction",
  subagent: "subagents",
  command: "tools",
  tool: "tools",
  read: "tools",
  edit: "tools",
  search: "tools",
  web: "tools",
};

interface Segment {
  phase: Phase;
  start: number;
  end: number;
}

/** The part of a turn the timing math needs. */
export type TimedTurn = Pick<Turn, "start" | "end" | "spans" | "activity">;

/**
 * The turn's own time, split into phases. Background work runs alongside
 * the agent and takes none of its time.
 */
function turnBreakdown(turn: TimedTurn, now: number): Segment[] {
  const from = turn.start;
  const to = turn.end ?? Math.max(now, from);
  if (to <= from) return [];

  const intervals: Array<{ rank: number; start: number; end: number }> = [];
  const add = (phase: Phase, start: number, end: number | null) => {
    const clippedStart = Math.max(start, from);
    const clippedEnd = Math.min(end ?? to, to);
    if (clippedEnd > clippedStart) {
      intervals.push({ rank: PHASES.indexOf(phase), start: clippedStart, end: clippedEnd });
    }
  };
  const own = turn.spans.filter((span) => span.parentId === null && !span.background);
  // What the turn's own agent did, apart from waiting on the user.
  const busy = [
    ...own.filter((span) => span.kind !== "waiting" && SPAN_PHASES[span.kind]),
    ...turn.activity.filter((activity) => activity.lane === null),
  ];
  for (const span of own) {
    const phase = SPAN_PHASES[span.kind];
    if (!phase) continue;
    add(phase, phase === "waiting" ? blockedFrom(span, busy, to) : span.start, span.end);
  }
  for (const activity of turn.activity) {
    if (activity.lane === null) add(activity.kind, activity.start, activity.end);
  }

  // Sweep the edges, keeping a count of each phase in play.
  const edges = intervals.flatMap(({ rank, start, end }) => [
    { at: start, rank, delta: 1 },
    { at: end, rank, delta: -1 },
  ]);
  edges.sort((a, b) => a.at - b.at);
  const counts = Array.from({ length: PHASES.length }, () => 0);
  const segments: Segment[] = [];
  let cursor = from;
  const emit = (until: number) => {
    if (until <= cursor) return;
    const rank = counts.findIndex((count) => count > 0);
    // Nothing in play is the model's own time.
    const phase = (rank === -1 ? undefined : PHASES[rank]) ?? "model";
    const last = segments.at(-1);
    if (last && last.phase === phase && last.end === cursor) last.end = until;
    else segments.push({ phase, start: cursor, end: until });
    cursor = until;
  };
  // Edges at the same moment are applied together, after the moment is emitted.
  let at: number | undefined;
  for (const edge of edges) {
    if (edge.at !== at) {
      emit(edge.at);
      at = edge.at;
    }
    counts[edge.rank] = (counts[edge.rank] ?? 0) + edge.delta;
  }
  emit(to);
  return segments;
}

/**
 * When a wait on the user started holding the agent up. Some agents ask and
 * carry on: a call it starts or output it writes after asking shows it was
 * not held up, so the wait counts only from when the last of those ended.
 * A call that was already running, such as one waiting on its own permission
 * prompt, does not count.
 */
function blockedFrom(
  wait: Pick<Span, "start" | "end">,
  busy: ReadonlyArray<{ start: number; end: number | null }>,
  to: number,
): number {
  const waitEnd = Math.min(wait.end ?? to, to);
  let from = wait.start;
  for (const item of busy) {
    if (item.start > wait.start && item.start < waitEnd) from = Math.max(from, Math.min(item.end ?? waitEnd, waitEnd));
  }
  return from;
}

/**
 * The turn's own agent's wall-clock time in one phase, in milliseconds. The
 * phases never overlap: where two are in play at once the more specific one
 * (see `PHASES`) has the moment, so parallel calls count once, a tool waiting
 * on a permission prompt counts as waiting, a question the agent keeps working
 * through counts only once it stops (see `blockedFrom`), and background work and the calls
 * a subagent makes inside its own run count for none of the turn's phases.
 */
export function phaseTime(turn: TimedTurn, phase: Phase, now: number): number {
  let total = 0;
  for (const segment of turnBreakdown(turn, now)) {
    if (segment.phase === phase) total += segment.end - segment.start;
  }
  return total;
}

/** A stretch of the model's own time: adjacent thinking, writing and unexplained segments joined. */
export interface ModelStretch {
  start: number;
  end: number;
  phases: Phase[];
}

/**
 * The turn's own agent's model time. Thinking, writing and unexplained
 * stretches that touch are one model request as far as bb can tell, so they
 * join into one stretch.
 */
export function modelStretches(turn: TimedTurn, now: number): ModelStretch[] {
  return joinModelSegments(turn, now).filter(
    // A short unexplained gap between two calls is bookkeeping, not a model request.
    (stretch) =>
      stretch.end - stretch.start >= MIN_UNEXPLAINED_MS ||
      stretch.phases.some((phase) => phase !== "model"),
  );
}

/** Unexplained gaps shorter than this are not reported as model time. */
const MIN_UNEXPLAINED_MS = 250;

function joinModelSegments(turn: TimedTurn, now: number): ModelStretch[] {
  const stretches: ModelStretch[] = [];
  for (const segment of turnBreakdown(turn, now)) {
    if (!MODEL_PHASES.has(segment.phase)) continue;
    const last = stretches.at(-1);
    if (last && last.end === segment.start) {
      last.end = segment.end;
      if (!last.phases.includes(segment.phase)) last.phases.push(segment.phase);
    } else {
      stretches.push({ start: segment.start, end: segment.end, phases: [segment.phase] });
    }
  }
  return stretches;
}

const NOT_TOOL_CALLS = new Set<SpanKind>([
  "subagent",
  "waiting",
  "startup",
  "compaction",
  "error",
]);

/** A command or tool call, as opposed to a subagent, a wait, startup, compaction, or an error marker. */
export function isToolCall(span: Pick<Span, "kind">): boolean {
  return !NOT_TOOL_CALLS.has(span.kind);
}
