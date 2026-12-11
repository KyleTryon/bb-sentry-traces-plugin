/**
 * Where a thread's turns go among the traces of the threads around it, and
 * the span links between them.
 *
 * A turn a person starts is the root of a trace, and what that turn causes
 * joins it: a turn that a `bb thread spawn` or `bb thread tell` started hangs
 * under the call that sent it, and a turn bb itself started, as when a child
 * thread finishes, under the thread's latest turn that bb did not start. So
 * one request and all the threads it set to work are one trace.
 *
 * Where the two sides are in different traces, as when one is in a workflow
 * run or a provider's trace, they link to each other instead. Each side works
 * the other's ids out from the other thread's events, which never change
 * once written, so a turn gets the same trace, parent and links whichever
 * thread is sent first, after a restart or on a retry.
 *
 * Only ids and times are read, and nothing of a prompt or command line: the
 * sender comes from bb's record of the prompt, the call from when it ran and
 * the fixed program and subcommand names. A link is left out when it cannot
 * be worked out, or would point at a turn that is not sent: one of a project
 * that is not sent, or that ended before sending was turned on.
 */
import { traceIdFor, type SpanLink } from "../core/otlp.js";
import { record, text } from "../core/text.js";
import { TraceBuilder } from "../core/trace/builder.js";
import { type PromptOrigin, promptOrigin, sentBy, startedByBb, threadId, type TurnCause } from "../core/trace/cause.js";
import { type CallAt, callAt } from "../core/trace/links.js";
import { programTable } from "../core/trace/programs.js";
import { TRACE_EVENT_TYPES, type Turn } from "../core/trace/types.js";
import { errorMessage } from "../core/text.js";
import { placeThread } from "./location.js";
import { CHILD_START_WAIT_MS, MAX_TRACE_HOPS, MAX_TRACE_MS, PLACE_WAIT_MS } from "./constants.js";
import { excludes } from "./settings.js";
import { type TurnLinks, type TurnPlace, turnSpanId, turnTraceId } from "./spans.js";
import { sendingSince } from "./store.js";
import type { ExportContext, ExportSettings } from "./types.js";
import { contextForTurn } from "../integrations/providers/placement.js";
import { NOT_NOW } from "../integrations/workflows/client.js";
import { type ThreadInfo, toThreadInfo } from "../thread.js";

/**
 * What the linked span is to the span that carries the link, as
 * `sentry.link.type`: the only link attribute Sentry keeps, and the name its
 * trace view gives the link. `message_origin` is Sentry's own word for the
 * span that sent the message this one handles.
 */
type LinkType = "spawned_thread" | "spawn_origin" | "messaged_thread" | "message_origin";

/** Threads a turn may have messaged, and turns read for one export: enough for an orchestrator, bounded. */
const MAX_TARGETS = 20;
const MAX_LINKS = 50;
/**
 * Pages read back through another thread for the turn that was running at a
 * time, and on through that turn. bb refuses a read of more than 100 events.
 */
const MAX_START_PAGES = 10;
const START_PAGE = 100;
const MAX_FOLD_PAGES = 20;
const FOLD_PAGE = 100;
/** Prompts read back through a thread for those another thread sent it. */
const RECENT_PROMPTS = 100;

/** What is read of a turn to place it: its ids and times, and who sent its prompt. */
interface TurnHead extends PromptOrigin {
  id: string;
  start: number;
  end: number | null;
  requestedAt: number | null;
  /** Null for a turn bb started with no prompt of its own. */
  requestSeq: number | null;
  /** Where the turn's own events begin; null when that is not known, and nothing before it is read. */
  firstSeq: number | null;
}

/**
 * Where a turn is: its trace and the span it hangs under. `cause` and
 * `rootThreadId` are null for a turn in a workflow run or a provider's trace,
 * which no other thread's turn joins.
 */
interface Where {
  traceId: string;
  parentSpanId: string | null;
  cause: TurnCause | null;
  rootThreadId: string | null;
}

/** The call of another thread that sent a turn's prompt. */
interface Origin {
  sender: ThreadInfo;
  found: CallAt;
  cause: "spawn" | "message";
}

/** A thread record as `threads.list` gives it: only what is read here. */
interface ListedThread {
  id: string;
  createdAt: number;
  updatedAt: number;
}

/** One export's reads of other threads, each made at most once. */
class Lookup {
  private readonly infos = new Map<string, Promise<ThreadInfo | null>>();
  private readonly places = new Map<string, Promise<Awaited<ReturnType<typeof placeThread>> | null>>();
  private readonly wheres = new Map<string, Promise<Where | null>>();
  private readonly heads = new Map<string, Promise<TurnHead>>();
  private readonly origins = new Map<string, Promise<Origin | null>>();
  private readonly around = new Map<string, Promise<Turn[]>>();
  private since: Promise<number | null> | null = null;

  constructor(
    readonly ctx: ExportContext,
    readonly settings: ExportSettings,
    /** The thread being sent and its turns as already read: they are not read again. */
    private readonly own: { threadId: string; turns: readonly Turn[] },
  ) {}

  info(threadId: string): Promise<ThreadInfo | null> {
    let info = this.infos.get(threadId);
    if (!info) {
      info = this.ctx.bb.sdk.threads
        .get({ threadId })
        .then((thread) => toThreadInfo(thread))
        .catch(() => null);
      this.infos.set(threadId, info);
    }
    return info;
  }

  /** Whether a turn of a thread is sent at all: not one of a project that is not sent, or that ended before sending was turned on. */
  private async sent(thread: ThreadInfo, turn: { end: number | null }): Promise<boolean> {
    if (excludes(this.settings, thread.projectId)) return false;
    this.since ??= sendingSince(this.ctx);
    const since = await this.since;
    return !(since !== null && turn.end !== null && turn.end < since);
  }

  private placed(thread: ThreadInfo) {
    let placed = this.places.get(thread.id);
    if (!placed) {
      placed = placeThread(this.ctx, thread).catch(() => null);
      this.places.set(thread.id, placed);
    }
    return placed;
  }

  /** A link to a span of another thread's turn, or null when that turn is not sent. */
  async ref(thread: ThreadInfo, turn: TurnHead, key: string, type: LinkType): Promise<SpanLink | null> {
    if (!(await this.sent(thread, turn))) return null;
    const where = await this.where(thread, turn);
    // Workflows failed for a moment: where the turn goes is not known.
    if (!where) return null;
    return {
      traceId: where.traceId,
      spanId: turnSpanId(thread.id, turn.id, key),
      attributes: { "sentry.link.type": type },
    };
  }

  /** The call of another thread that sent a turn's prompt, when one did and it can be found. */
  origin(thread: ThreadInfo, given: TurnHead): Promise<Origin | null> {
    const key = `${thread.id}/${given.id}`;
    let origin = this.origins.get(key);
    if (!origin) {
      origin = (async () => {
        const turn = await this.head(thread.id, given);
        const by = sentBy(thread, turn);
        if (!by) return null;
        const at = turn.requestedAt ?? turn.start;
        const sender = await this.info(by.from);
        const found = sender ? callAt(await this.turnsAround(sender.id, at), at) : null;
        return sender && found ? { sender, found, cause: by.cause } : null;
      })();
      this.origins.set(key, origin);
    }
    return origin;
  }

  /**
   * Where a turn goes, or null while Workflows cannot say. Read from events
   * alone, so every thread that asks about the same turn gets the same answer.
   */
  where(thread: ThreadInfo, turn: TurnHead, hops = MAX_TRACE_HOPS): Promise<Where | null> {
    const key = `${thread.id}/${turn.id}`;
    let where = this.wheres.get(key);
    if (!where) {
      where = this.locate(thread, turn, hops);
      this.wheres.set(key, where);
    }
    return where;
  }

  /**
   * A turn with its prompt. A read that began at the turn's start has not
   * seen the prompt, which came before it: it is looked up, so the turn is
   * placed the same from wherever it was read.
   */
  private head(threadId: string, turn: TurnHead): Promise<TurnHead> {
    if (turn.requestSeq !== null || turn.firstSeq === null) return Promise.resolve(turn);
    const key = `${threadId}/${turn.id}`;
    let head = this.heads.get(key);
    if (!head) {
      head = this.readHead(threadId, turn, turn.firstSeq);
      this.heads.set(key, head);
    }
    return head;
  }

  private async readHead(threadId: string, turn: TurnHead, firstSeq: number): Promise<TurnHead> {
    const { events } = this.ctx.bb.sdk.threads;
    const accepted = await events.list({ threadId, afterSeq: String(firstSeq - 1), limit: "50", types: ["turn/input/accepted"] });
    const taken = accepted.find((row) => turnOf(row) === turn.id);
    const requestId = taken ? text(record(taken.data)["clientRequestId"]) : "";
    if (!taken || !requestId) return turn;
    const requests = await events.list({
      threadId,
      order: "desc",
      beforeSeq: String(taken.seq),
      limit: String(RECENT_PROMPTS),
      types: ["client/turn/requested"],
    });
    const request = requests.find((row) => text(record(row.data)["requestId"]) === requestId);
    if (!request) return turn;
    return { ...turn, ...promptOrigin(request.data), requestSeq: request.seq, requestedAt: request.createdAt };
  }

  private async locate(thread: ThreadInfo, given: TurnHead, hops: number): Promise<Where | null> {
    const place = await this.placed(thread);
    if (place === null || place === NOT_NOW) return null;
    const turn = await this.head(thread.id, given);
    const trace = contextForTurn({ start: turn.start }, place.trace);
    if (trace || place.workflow) {
      const traceId = turnTraceId(thread.id, turn.id, trace, place.workflow);
      return { traceId, parentSpanId: null, cause: null, rootThreadId: null };
    }
    const root = (cause: TurnCause): Where => ({
      traceId: traceIdFor(`thread/${thread.id}/turn/${turn.id}`),
      parentSpanId: null,
      cause,
      rootThreadId: thread.id,
    });
    const origin = await this.origin(thread, turn);
    if (origin) {
      const { sender, found, cause } = origin;
      if (hops > 0 && (await this.sent(sender, found.turn))) {
        const up = await this.where(sender, found.turn, hops - 1);
        if (up?.cause) {
          const parentSpanId = turnSpanId(sender.id, found.turn.id, found.span?.id ?? "turn");
          return { traceId: up.traceId, parentSpanId, cause, rootThreadId: up.rootThreadId };
        }
      }
      return root(cause);
    }
    // A turn with no prompt is one bb started too, as when a background agent finishes.
    if (!startedByBb(turn) && turn.requestSeq !== null) return root("user");
    const before = turn.firstSeq === null ? null : await this.turnBefore(thread.id, turn.firstSeq, turn.id);
    if (hops > 0 && before && turn.start - before.start <= MAX_TRACE_MS && (await this.sent(thread, before))) {
      const up = await this.where(thread, before, hops - 1);
      if (up?.cause) {
        const parentSpanId = turnSpanId(thread.id, before.id, "turn");
        return { traceId: up.traceId, parentSpanId, cause: "system", rootThreadId: up.rootThreadId };
      }
    }
    return root("system");
  }

  /** The latest turn of a thread before `seq` that bb did not start itself. */
  private async turnBefore(threadId: string, seq: number, not: string): Promise<TurnHead | null> {
    const { events } = this.ctx.bb.sdk.threads;
    const page = { threadId, order: "desc", limit: String(RECENT_PROMPTS), beforeSeq: String(seq) } as const;
    const [requests, accepted, completed] = await Promise.all([
      events.list({ ...page, types: ["client/turn/requested"] }),
      events.list({ ...page, types: ["turn/input/accepted"] }),
      events.list({ ...page, types: ["turn/completed"] }),
    ]);
    // A turn is the one its first prompt started; a prompt it took in later did not start it.
    const first = new Map<string, { request: string; seq: number; at: number }>();
    for (const row of accepted) {
      const turnId = turnOf(row);
      const request = text(record(row.data)["clientRequestId"]);
      const other = turnId ? first.get(turnId) : undefined;
      if (turnId && request && (!other || row.seq < other.seq)) first.set(turnId, { request, seq: row.seq, at: row.createdAt });
    }
    const started = new Map([...first].map(([turnId, row]) => [row.request, { turnId, ...row }]));
    const ended = new Map(completed.flatMap((row) => (turnOf(row) ? [[turnOf(row), row.createdAt] as const] : [])));
    for (const row of [...requests].sort((a, b) => b.seq - a.seq)) {
      const turn = started.get(text(record(row.data)["requestId"]));
      const origin = promptOrigin(row.data);
      if (!turn || turn.turnId === not || startedByBb(origin)) continue;
      return {
        id: turn.turnId,
        start: turn.at,
        end: ended.get(turn.turnId) ?? null,
        requestedAt: row.createdAt,
        requestSeq: row.seq,
        firstSeq: turn.seq,
        ...origin,
      };
    }
    return null;
  }

  /** The top-level turn of a thread that was running at `at`, read with no content. */
  turnsAround(threadId: string, at: number): Promise<Turn[]> {
    if (threadId === this.own.threadId) {
      const now = this.ctx.now();
      const running = this.own.turns.filter((turn) => turn.start <= at && at <= (turn.end ?? now));
      if (running.length > 0) return Promise.resolve(running);
    }
    const key = `${threadId}@${at}`;
    let turns = this.around.get(key);
    if (!turns) {
      turns = this.readAround(threadId, at);
      this.around.set(key, turns);
    }
    return turns;
  }

  private async readAround(threadId: string, at: number): Promise<Turn[]> {
    const { sdk } = this.ctx.bb;
    let start: { seq: number; turnId: string } | null = null;
    let before: string | undefined;
    for (let page = 0; page < MAX_START_PAGES && !start; page++) {
      const rows = await sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: String(START_PAGE),
        types: ["turn/started"],
        ...(before ? { beforeSeq: before } : {}),
      });
      for (const row of rows) {
        const turnId = turnOf(row);
        // A subagent's turn points at the call that started it.
        if (row.createdAt <= at && turnId && !text(record(row.data)["parentToolCallId"])) {
          start = { seq: row.seq, turnId };
          break;
        }
      }
      const last = rows.at(-1);
      if (!last || rows.length < START_PAGE) break;
      before = String(last.seq);
    }
    if (!start) return [];
    const builder = new TraceBuilder({ content: false, programs: programTable(this.settings.commandPrograms) });
    let after = start.seq - 1;
    for (let page = 0; page < MAX_FOLD_PAGES; page++) {
      const rows = await sdk.threads.events.list({
        threadId,
        afterSeq: String(after),
        limit: String(FOLD_PAGE),
        types: TRACE_EVENT_TYPES,
      });
      builder.apply(rows);
      const last = rows.at(-1);
      if (!last || rows.length < FOLD_PAGE || !builder.isRunning(start.turnId)) break;
      after = last.seq;
    }
    return builder.snapshot(this.ctx.now()).filter((turn) => turn.id === start.turnId);
  }

  /** The children of a thread, archived or not. */
  async children(threadId: string): Promise<ListedThread[]> {
    const { threads } = this.ctx.bb.sdk;
    const lists = await Promise.all([
      threads.list({ parentThreadId: threadId, includeHidden: true, limit: 200 }),
      threads.list({ parentThreadId: threadId, includeHidden: true, archived: true, limit: 200 }),
    ]);
    const seen = new Map<string, ListedThread>();
    for (const row of lists.flatMap((list) => (Array.isArray(list) ? (list as unknown[]) : []))) {
      const thread = record(row);
      const id = text(thread["id"]);
      const createdAt = thread["createdAt"];
      if (!id || typeof createdAt !== "number") continue;
      const updatedAt = typeof thread["updatedAt"] === "number" ? thread["updatedAt"] : createdAt;
      seen.set(id, { id, createdAt, updatedAt });
    }
    return [...seen.values()];
  }
}

/** What is worked out for a thread's turns: where each goes, its links, and which wait. */
class Links {
  readonly byTurn = new Map<string, { turn: SpanLink[]; calls: Map<string, SpanLink[]> }>();
  /** Where each turn goes that is not in a workflow run or a provider's trace. */
  readonly places = new Map<string, TurnPlace>();
  /**
   * Turns to send later, by when to stop waiting: one that spawned a thread
   * that has not started yet, or whose place could not be read just now.
   */
  readonly holds = new Map<string, number>();
  private count = 0;

  get full(): boolean {
    return this.count >= MAX_LINKS;
  }

  hold(turnId: string, until: number): void {
    this.holds.set(turnId, Math.max(this.holds.get(turnId) ?? 0, until));
  }

  add(turnId: string, callId: string | null, link: SpanLink | null): void {
    if (!link || this.full) return;
    let links = this.byTurn.get(turnId);
    if (!links) {
      links = { turn: [], calls: new Map() };
      this.byTurn.set(turnId, links);
    }
    const list = callId === null ? links.turn : (links.calls.get(callId) ?? []);
    if (list.some((other) => other.traceId === link.traceId && other.spanId === link.spanId)) return;
    list.push(link);
    if (callId !== null) links.calls.set(callId, list);
    this.count++;
  }
}

/** The turn an event row is scoped to, if any. */
function turnOf(row: { scope: { kind: string } }): string | null {
  return text(record(row.scope)["turnId"]) || null;
}

/**
 * Places each turn, and links each turn whose prompt another thread sent to
 * the call that sent it, unless the turn hangs under that call already. A
 * turn whose place cannot be read just now waits a while: sent on its own, it
 * would be outside its trace for good.
 */
async function inbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links) {
  const { ctx } = lookup;
  for (const turn of turns) {
    let where: Where | null;
    try {
      where = await lookup.where(thread, turn);
    } catch (cause) {
      const until = (turn.end ?? ctx.now()) + PLACE_WAIT_MS;
      if (until > ctx.now()) links.hold(turn.id, until);
      ctx.bb.log.debug(`Could not place turn ${turn.id} of ${thread.id}: ${errorMessage(cause)}`);
      continue;
    }
    if (where?.cause && where.rootThreadId) {
      const { traceId, parentSpanId, cause, rootThreadId } = where;
      links.places.set(turn.id, { traceId, parentSpanId, cause, rootThreadId });
    }
    try {
      const origin = await lookup.origin(thread, turn);
      if (!origin) continue;
      const { sender, found } = origin;
      const type = origin.cause === "spawn" ? "spawn_origin" : "message_origin";
      const link = await lookup.ref(sender, found.turn, found.span?.id ?? "turn", type);
      // The turn hangs under that span: the link would say the same again.
      if (link && where && link.traceId === where.traceId && link.spanId === where.parentSpanId) continue;
      links.add(turn.id, null, link);
    } catch (cause) {
      ctx.bb.log.debug(`Could not link turn ${turn.id} of ${thread.id} to who started it: ${errorMessage(cause)}`);
    }
  }
}

/** A turn of a thread, from the events of its prompt and of its start. */
function headOf(
  request: { seq: number; createdAt: number; data: unknown },
  started: { turnId: string; seq: number; at: number },
): TurnHead {
  return {
    id: started.turnId,
    start: started.at,
    end: null,
    requestedAt: request.createdAt,
    requestSeq: request.seq,
    firstSeq: started.seq,
    ...promptOrigin(request.data),
  };
}

/** The first turn a thread ran, which its spawn prompt started. */
async function firstTurn(lookup: Lookup, threadId: string): Promise<TurnHead | null> {
  const { events } = lookup.ctx.bb.sdk.threads;
  const [starts, requests, accepted] = await Promise.all([
    events.list({ threadId, limit: "20", types: ["turn/started"] }),
    events.list({ threadId, limit: "20", types: ["client/turn/requested"] }),
    events.list({ threadId, limit: "20", types: ["turn/input/accepted"] }),
  ]);
  const row = starts.find((event) => turnOf(event) && !text(record(event.data)["parentToolCallId"]));
  const turnId = row ? turnOf(row) : null;
  if (!row || !turnId) return null;
  const started = { turnId, seq: row.seq, at: row.createdAt };
  const taken = accepted.find((event) => turnOf(event) === turnId);
  const request = taken && requests.find((event) => text(record(event.data)["requestId"]) === text(record(taken.data)["clientRequestId"]));
  if (request) return headOf(request, started);
  // Started with no prompt that can be read: placed as a turn of its own.
  return { id: turnId, start: row.createdAt, end: null, requestedAt: null, requestSeq: row.seq, firstSeq: row.seq, sender: null, initiator: null, source: null };
}

/** The prompts this thread sent `target` while one of `turns` ran, and the turns of `target` they started. */
async function sentTo(lookup: Lookup, from: string, target: string, turns: readonly Turn[], now: number) {
  const { sdk } = lookup.ctx.bb;
  const [requests, accepted] = await Promise.all([
    sdk.threads.events.list({ threadId: target, order: "desc", limit: String(RECENT_PROMPTS), types: ["client/turn/requested"] }),
    sdk.threads.events.list({ threadId: target, order: "desc", limit: String(RECENT_PROMPTS), types: ["turn/input/accepted"] }),
  ]);
  const started = new Map<string, { turnId: string; seq: number; at: number }>();
  for (const row of accepted) {
    const request = text(record(row.data)["clientRequestId"]);
    const turnId = turnOf(row);
    if (request && turnId) started.set(request, { turnId, seq: row.seq, at: row.createdAt });
  }
  const within = (at: number) => turns.some((turn) => turn.start <= at && at <= (turn.end ?? now));
  return requests.flatMap((row) => {
    const data = record(row.data);
    const turn = started.get(text(data["requestId"]));
    if (text(data["senderThreadId"]) !== from || !turn || !within(row.createdAt)) return [];
    return [{ at: row.createdAt, head: headOf(row, turn) }];
  });
}

/**
 * Links the calls of these turns that spawned a thread or messaged one to the
 * turns they started, unless that turn is in the call's own trace, where it
 * hangs under the call.
 */
async function outbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links) {
  const now = lookup.ctx.now();
  const first = turns[0];
  if (!first) return;
  const from = first.start;
  const to = Math.max(...turns.map((turn) => turn.end ?? now));
  const link = async (found: CallAt, target: ThreadInfo, head: TurnHead, type: LinkType) => {
    const ref = await lookup.ref(target, head, "turn", type);
    const mine = links.places.get(found.turn.id);
    if (ref && mine && ref.traceId === mine.traceId) return;
    links.add(found.turn.id, found.span?.id ?? null, ref);
  };
  const children = (await lookup.children(thread.id)).filter((child) => child.id !== thread.id);
  // A child created while a turn ran was spawned by it.
  for (const child of children) {
    if (links.full) return;
    const found = child.createdAt >= from && child.createdAt <= to ? callAt(turns, child.createdAt) : null;
    if (!found) continue;
    const [info, started] = await Promise.all([lookup.info(child.id), firstTurn(lookup, child.id)]);
    if (!info) continue;
    if (!started) {
      // Not started yet, as in a worktree still being made or a queue: the
      // turn waits for it a while, so its call can link to the turn it starts.
      const until = child.createdAt + CHILD_START_WAIT_MS;
      if (until > now) links.hold(found.turn.id, until);
      continue;
    }
    await link(found, info, started, "spawned_thread");
  }
  // A message goes to a child, or back to the parent. The children busy
  // since the first of these turns began are the ones it may have gone to.
  const targets = children
    .filter((child) => child.updatedAt >= from)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_TARGETS)
    .map((child) => child.id);
  const parent = threadId(thread.parentThreadId);
  if (parent && parent !== thread.id) targets.push(parent);
  for (const target of targets) {
    if (links.full) return;
    const prompts = await sentTo(lookup, thread.id, target, turns, now);
    if (prompts.length === 0) continue;
    const info = await lookup.info(target);
    if (!info) continue;
    for (const prompt of prompts) {
      const found = callAt(turns, prompt.at);
      if (found) await link(found, info, prompt.head, "messaged_thread");
    }
  }
}

/** Where some turns go, their links, and the turns that should wait. */
export interface ResolvedLinks {
  byTurn: ReadonlyMap<string, TurnLinks>;
  /** By turn id: the trace and parent of each turn that is not in a workflow run or a provider's trace. */
  places: ReadonlyMap<string, TurnPlace>;
  /** Turn ids, by when to stop waiting and send the turn as it is. */
  holds: ReadonlyMap<string, number>;
}

/**
 * Where these turns of a thread go, and their links. Never throws: a link
 * that cannot be worked out is left out, and a turn that cannot be placed
 * waits a while and is then sent as a trace of its own.
 */
export async function turnLinks(
  ctx: ExportContext,
  settings: ExportSettings,
  thread: ThreadInfo,
  turns: readonly Turn[],
): Promise<ResolvedLinks> {
  const links = new Links();
  if (turns.length === 0) return links;
  const lookup = new Lookup(ctx, settings, { threadId: thread.id, turns });
  await inbound(lookup, thread, turns, links);
  try {
    await outbound(lookup, thread, turns, links);
  } catch (cause) {
    ctx.bb.log.debug(`Could not link the calls of ${thread.id} to the threads they started: ${errorMessage(cause)}`);
  }
  return links;
}
