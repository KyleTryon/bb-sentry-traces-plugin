/**
 * Reads a thread's events from where the last export stopped, folds them into
 * turns, and works out where the next export can resume.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorMessage } from "../core/text.js";
import { TraceBuilder } from "../core/trace/builder.js";
import { programTable } from "../core/trace/programs.js";
import { reportModel, TRACE_EVENT_TYPES, type Turn } from "../core/trace/types.js";
import { type RawUsage, readContextModel, readContextWindow, readCost, readTotal } from "../core/usage.js";
import {
  LATE_CONTEXT_FRESH_MS,
  LATE_CONTEXT_WAIT_MS,
  MAX_PAGES,
  MAX_PAGES_LONG_TURN,
  PAGE_SIZE,
  REQUEST_WINDOW_MS,
} from "./constants.js";
import { type ExportContext, type Folded, type ThreadState } from "./types.js";

type ThreadEventTypes = NonNullable<
  Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>[0]["types"]
>;
// Checked by the compiler: every trace event type must be one the SDK lists.
const EVENT_TYPES: ThreadEventTypes = TRACE_EVENT_TYPES;

async function readEvents(ctx: ExportContext, threadId: string, afterSeq: number, builder: TraceBuilder) {
  let cursor = afterSeq;
  // The turn a full read ended inside, which the read goes on to the end of.
  let inside: string | null = null;
  for (let page = 0; page < MAX_PAGES_LONG_TURN; page++) {
    if (page === MAX_PAGES) inside = builder.runningTurn;
    if (page >= MAX_PAGES && (inside === null || !builder.isRunning(inside))) return true;
    const rows = await ctx.bb.sdk.threads.events.list({
      threadId,
      afterSeq: String(cursor),
      limit: String(PAGE_SIZE),
      types: EVENT_TYPES,
    });
    const last = rows.at(-1);
    if (last === undefined) return false;
    builder.apply(rows);
    cursor = last.seq;
    if (rows.length < PAGE_SIZE) return false;
  }
  return true;
}

export async function fold(ctx: ExportContext, threadId: string, state: ThreadState | undefined, content: boolean) {
  const { commandPrograms } = await ctx.settings();
  const builder = new TraceBuilder({
    content,
    indexOffset: state?.turnsBefore ?? 0,
    programs: programTable(commandPrograms),
    model: state?.model ?? null,
  });
  const truncated = await readEvents(ctx, threadId, state?.resumeSeq ?? 0, builder);
  return { turns: builder.snapshot(ctx.now()), builder, truncated } satisfies Folded;
}

/** bb keeps only the latest usage event per thread: a running total. */
export async function readUsage(ctx: ExportContext, threadId: string): Promise<RawUsage | null> {
  const rows = await ctx.bb.sdk.threads.events.list({
    threadId,
    order: "desc",
    limit: "1",
    types: ["thread/tokenUsage/updated"],
  });
  const [latest] = rows;
  return latest ? readTotal(latest.data) : null;
}

/**
 * The thread's running cost in USD, for agents that report a cost but no
 * tokens (ACP agents such as OpenCode put it on the context window event).
 */
export async function readCostTotal(ctx: ExportContext, threadId: string): Promise<number | null> {
  const rows = await ctx.bb.sdk.threads.events.list({
    threadId,
    order: "desc",
    limit: "1",
    types: ["thread/contextWindowUsage/updated"],
  });
  const [latest] = rows;
  return latest ? readCost(latest.data) : null;
}

/**
 * Gives a turn that just ended without a context window reading the one that
 * comes in after it: Claude Code reports it once the turn has ended, past the
 * read that the turn's end started. bb answers as soon as it arrives, or after
 * a short wait. A reading for another turn, or none, leaves the turn as it is.
 */
export async function awaitLateContext(ctx: ExportContext, threadId: string, turn: Turn, afterSeq: number) {
  if (turn.context !== null || turn.end === null || ctx.now() - turn.end > LATE_CONTEXT_FRESH_MS) return;
  try {
    const row = await ctx.bb.sdk.threads.events.wait({
      threadId,
      type: "thread/contextWindowUsage/updated",
      afterSeq: String(afterSeq),
      waitMs: String(LATE_CONTEXT_WAIT_MS),
    });
    if (row?.scope.kind === "turn" && row.scope.turnId === turn.id) {
      turn.context = readContextWindow(row.data);
      // The model it names prices a turn that had none of its own.
      reportModel(turn, readContextModel(row.data), row.createdAt);
    }
  } catch (cause) {
    // An older bb without the wait, or a wait cut short: the turn goes without.
    ctx.bb.log.debug(`Could not wait for the context window of ${threadId}: ${errorMessage(cause)}`);
  }
}

/**
 * Where the next export can start reading without losing a turn's prompt or
 * start: before every turn that is not done, including those still waiting.
 */
export function resumePoint(
  ctx: ExportContext,
  folded: Folded,
  state: ThreadState | undefined,
  sentTurn: number | null,
  waiting: ReadonlySet<number>,
) {
  const previous = state?.resumeSeq ?? 0;
  const candidates = [Math.max(previous, folded.builder.lastSeq)];
  for (const turn of folded.turns) {
    if (turn.end !== null && sentTurn !== null && turn.index <= sentTurn && !waiting.has(turn.index)) {
      continue;
    }
    candidates.push(Math.min(turn.firstSeq, folded.builder.inputStart(turn.id) ?? turn.firstSeq) - 1);
  }
  const unanswered = folded.builder.earliestRequestToResume(ctx.now() - REQUEST_WINDOW_MS);
  if (unanswered !== null) candidates.push(unanswered - 1);
  const resumeSeq = Math.max(previous, Math.min(...candidates));
  const before = folded.turns.filter((turn) => turn.firstSeq <= resumeSeq);
  const turnsBefore = (state?.turnsBefore ?? 0) + before.length;
  // The model the next read starts with, for a turn there without a prompt of its own.
  const model = before.filter((turn) => turn.model !== null).at(-1)?.model ?? state?.model ?? null;
  return { resumeSeq, turnsBefore, model };
}

/**
 * Whether an export should be followed by another without waiting for the
 * thread's next event: its read left events unread and got somewhere, so the
 * next read starts further on. A read that got nowhere would only repeat.
 */
export function readsOn(folded: Folded, state: ThreadState | undefined, point: { resumeSeq: number }): boolean {
  return folded.truncated && point.resumeSeq > (state?.resumeSeq ?? 0);
}
