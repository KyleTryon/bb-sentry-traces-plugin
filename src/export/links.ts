/**
 * Places related turns in a request's trace, with span links between traces.
 * Causality comes from bb's prompt and turn events. Workflows and provider
 * claims take precedence. The exporter's decision to send a turn is separate.
 */
import { type SpanLink } from "../core/otlp.js";
import { errorMessage, record, text } from "../core/text.js";
import { TraceBuilder } from "../core/trace/builder.js";
import { promptOrigin, sentBy, startedByBb, threadId, type TurnCause } from "../core/trace/cause.js";
import { type CallAt, callAt } from "../core/trace/links.js";
import { TRACE_EVENT_TYPES, type TraceEvent, type Turn } from "../core/trace/types.js";
import { contextForTurn } from "../integrations/providers/placement.js";
import { NOT_NOW } from "../integrations/workflows/client.js";
import { threadGone, type ThreadInfo, toThreadInfo } from "../thread.js";
import { CHILD_START_WAIT_MS, MAX_PAGES_LONG_TURN, MAX_TRACE_HOPS, MAX_TRACE_MS, PAGE_SIZE, PLACEMENT_ROOT_PREFIX, PLACE_WAIT_MS } from "./constants.js";
import { placeThread, type ThreadPlacement } from "./location.js";
import { type TurnLinks, type TurnPlace, turnSpanId, turnTraceId } from "./spans.js";
import { kv } from "./store.js";
import type { ExportContext, WorkflowRequest } from "./types.js";

/** How Sentry labels the span on the other end of a link. */
type LinkType = "spawned_thread" | "spawn_origin" | "messaged_thread" | "message_origin";

/** Recent children whose prompts are checked for messages. */
const MAX_TARGETS = 20;
/** Total span links attached by one export, excluding duplicate links. */
const MAX_LINKS = 50;
const MAX_HEAD_PAGES = 10;
const THREAD_PAGE_SIZE = 200;
const HEAD_EVENTS = ["client/turn/requested", "turn/started", "turn/input/accepted", "turn/completed"] as const;

/** The same recorded start and first prompt whether folded locally or read elsewhere. */
type TurnHead = Pick<Turn, "id" | "startedAt" | "firstSeq" | "requestSeq" | "requestedAt" | "sender" | "initiator" | "source">;

type TurnStart = Pick<TurnHead, "id" | "startedAt" | "firstSeq">;

type RequestTurn = TurnPlace & { rootStartedAt: number };

/** A null cause ends request ancestry at a workflow or provider turn. */
type Where = RequestTurn | { traceId: string; cause: null };

interface Origin {
  sender: ThreadInfo;
  found: CallAt;
  cause: "spawn" | "message";
}

interface TurnParent {
  thread: ThreadInfo;
  turn: TurnHead;
  spanId: string;
  cause: TurnCause;
}

type Step = Where | TurnParent;

interface ListedThread {
  info: ThreadInfo;
  createdAt: number;
  updatedAt: number;
}

const keyOf = (thread: ThreadInfo, turn: TurnHead) => `${thread.id}/${turn.id}`;
const turnOf = (row: TraceEvent) => row.scope.turnId ?? null;
const rootPrefix = (threadId: string) => `${PLACEMENT_ROOT_PREFIX}${threadId}/`;

/** A root chosen at a timeout must still be the root when the sender can be read again. */
export async function forgetPlacementRoots(ctx: ExportContext, threadId: string): Promise<void> {
  const store = kv(ctx);
  for (const key of await store.list(rootPrefix(threadId))) await store.delete(key);
}

function startOf(row: TraceEvent): TurnStart | null {
  const id = turnOf(row);
  if (!id || row.type !== "turn/started" || text(record(row.data)["parentToolCallId"])) return null;
  return { id, startedAt: row.createdAt, firstSeq: row.seq };
}

function ownTrace(thread: ThreadInfo, turn: TurnHead, cause: TurnCause): RequestTurn {
  return { traceId: turnTraceId(thread.id, turn.id, null, null), parentSpanId: null, cause, rootThreadId: thread.id, rootStartedAt: turn.startedAt };
}

function promptless({ id, firstSeq, startedAt }: TurnStart): TurnHead {
  return { id, firstSeq, startedAt, requestSeq: null, requestedAt: null, sender: null, initiator: null, source: null };
}

/** These rows may omit tool events, which do not determine a turn's first prompt. */
function foldHeads(rows: readonly TraceEvent[]): TurnHead[] {
  const builder = new TraceBuilder({ content: false });
  builder.apply(rows);
  return builder.snapshot();
}

/** One export's reads of thread records, prompt history and causal edges. */
class Lookup {
  private readonly infos = new Map<string, Promise<ThreadInfo | null>>();
  private readonly places = new Map<string, Promise<ThreadPlacement | typeof NOT_NOW>>();
  private readonly wheres = new Map<string, Promise<Where | null>>();
  private readonly steps = new Map<string, Promise<Step | null>>();
  private readonly heads = new Map<string, Promise<TurnHead>>();
  private readonly origins = new Map<string, Promise<Origin | null>>();
  private readonly around = new Map<string, Promise<Turn | undefined>>();
  private readonly headPages = new Map<string, Promise<TraceEvent[]>>();
  private readonly startPages = new Map<string, Promise<TraceEvent[]>>();
  private readonly savedRoots = new Map<string, Promise<Set<string>>>();

  constructor(readonly ctx: ExportContext, thread?: ThreadInfo, place?: ThreadPlacement) {
    if (thread && place) {
      this.infos.set(thread.id, Promise.resolve(thread));
      this.places.set(thread.id, Promise.resolve(place));
    }
  }

  info(threadId: string): Promise<ThreadInfo | null> {
    let info = this.infos.get(threadId);
    if (!info) {
      info = this.ctx.bb.sdk.threads.get({ threadId }).then(toThreadInfo).catch((cause) => {
        if (threadGone(cause)) return null;
        throw cause;
      });
      this.infos.set(threadId, info);
    }
    return info;
  }

  private placed(thread: ThreadInfo) {
    let placed = this.places.get(thread.id);
    if (!placed) {
      placed = placeThread(this.ctx, thread);
      this.places.set(thread.id, placed);
    }
    return placed;
  }

  /** A link to a span in a different trace. Eligibility to send its turn is decided by the exporter. */
  async ref(thread: ThreadInfo, turn: TurnHead, key: string, type: LinkType, traceId: string): Promise<SpanLink | null> {
    const where = await this.where(thread, turn);
    if (!where || where.traceId === traceId) return null;
    return {
      traceId: where.traceId,
      spanId: turnSpanId(thread.id, turn.id, key),
      attributes: { "sentry.link.type": type },
    };
  }

  /** The call of another thread that sent the first prompt, when it can be found. */
  origin(thread: ThreadInfo, given: TurnHead): Promise<Origin | null> {
    const key = keyOf(thread, given);
    let origin = this.origins.get(key);
    if (!origin) {
      origin = (async () => {
        const turn = await this.head(thread.id, given);
        const by = sentBy(thread, turn);
        if (!by || turn.requestedAt === null) return null;
        const sender = await this.info(by.from);
        if (!sender) return null;
        const at = turn.requestedAt;
        const running = await this.turnAround(sender.id, at);
        const found = running && callAt([running], at);
        return found ? { sender, found, cause: by.cause } : null;
      })();
      this.origins.set(key, origin);
    }
    return origin;
  }

  /** Resolves the turn at its own depth, or returns null while placement is unavailable. */
  where(thread: ThreadInfo, turn: TurnHead): Promise<Where | null> {
    const key = keyOf(thread, turn);
    let where = this.wheres.get(key);
    if (!where) {
      where = this.locate(thread, turn);
      this.wheres.set(key, where);
    }
    return where;
  }

  private step(thread: ThreadInfo, given: TurnHead): Promise<Step | null> {
    const key = keyOf(thread, given);
    let step = this.steps.get(key);
    if (!step) {
      step = this.readStep(thread, given);
      this.steps.set(key, step);
    }
    return step;
  }

  private async readStep(thread: ThreadInfo, given: TurnHead): Promise<Step | null> {
    const place = await this.placed(thread);
    if (place === NOT_NOW) return null;
    const trace = contextForTurn(given, place.trace);
    if (trace || place.workflow) {
      return { traceId: turnTraceId(thread.id, given.id, trace, place.workflow), cause: null };
    }
    const savedRoot = await this.savedRoot(thread.id, given.id);
    if (savedRoot) return ownTrace(thread, given, savedRoot);
    const turn = await this.head(thread.id, given);
    const origin = await this.origin(thread, turn);
    if (origin) {
      const { sender, found, cause } = origin;
      return { thread: sender, turn: promptless(found.turn), spanId: turnSpanId(sender.id, found.turn.id, found.span?.id ?? "turn"), cause };
    }
    if (!startedByBb(turn) && turn.requestSeq !== null) return ownTrace(thread, turn, "user");
    const before = await this.turnBefore(thread.id, turn);
    if (before && turn.startedAt - before.startedAt <= MAX_TRACE_MS) {
      return { thread, turn: before, spanId: turnSpanId(thread.id, before.id, "turn"), cause: "system" };
    }
    return ownTrace(thread, turn, "system");
  }

  private async savedRoot(threadId: string, turnId: string): Promise<TurnCause | undefined> {
    const prefix = rootPrefix(threadId);
    const store = kv(this.ctx);
    let keys = this.savedRoots.get(threadId);
    if (!keys) {
      keys = store.list(prefix).then((list) => new Set(list));
      this.savedRoots.set(threadId, keys);
    }
    const key = prefix + turnId;
    return (await keys).has(key) ? store.get<TurnCause>(key) : undefined;
  }

  async timedOut(thread: ThreadInfo, turn: TurnHead, persist: boolean): Promise<RequestTurn> {
    const cause = sentBy(thread, turn)?.cause ?? (turn.requestSeq === null || startedByBb(turn) ? "system" : "user");
    const key = keyOf(thread, turn);
    if (persist) await kv(this.ctx).set(rootPrefix(thread.id) + turn.id, cause);
    const root = ownTrace(thread, turn, cause);
    this.steps.set(key, Promise.resolve(root));
    this.wheres.set(key, Promise.resolve(root));
    return root;
  }

  private async locate(thread: ThreadInfo, turn: TurnHead): Promise<Where | null> {
    let current = { thread, turn };
    let first: TurnParent | undefined;
    let previous: { thread: ThreadInfo; turn: TurnHead; edge: TurnParent } | undefined;
    const seen = new Set<string>();
    for (let depth = 0; depth <= MAX_TRACE_HOPS + 1; depth++) {
      const key = keyOf(current.thread, current.turn);
      if (seen.has(key) && first) return ownTrace(thread, turn, first.cause);
      seen.add(key);
      const step = await this.step(current.thread, current.turn);
      if (!step) return null;
      if ("traceId" in step) {
        if (!first) return step;
        // An external trace ends the chain. Its immediate follower starts a request trace.
        if (step.cause === null && previous) {
          const root = ownTrace(previous.thread, previous.turn, previous.edge.cause);
          return depth === 1 ? root : { ...root, parentSpanId: first.spanId, cause: first.cause };
        }
        if (step.cause !== null && depth <= MAX_TRACE_HOPS) return { ...step, parentSpanId: first.spanId, cause: first.cause };
        return ownTrace(thread, turn, first.cause);
      }
      first ??= step;
      previous = { ...current, edge: step };
      current = step;
    }
    // Only the turn being placed can start its own trace at the depth limit.
    return ownTrace(thread, turn, first?.cause ?? "system");
  }

  private head(threadId: string, turn: TurnHead): Promise<TurnHead> {
    if (turn.requestSeq !== null) return Promise.resolve(turn);
    const key = `${threadId}/${turn.id}`;
    let head = this.heads.get(key);
    if (!head) {
      head = this.readHead(threadId, turn);
      this.heads.set(key, head);
    }
    return head;
  }

  /** Use the same fold as export, including accepts before the turn starts. */
  private async readHead(threadId: string, turn: TurnStart): Promise<TurnHead> {
    const recent = await this.recent(threadId);
    if (recent.length < PAGE_SIZE) {
      return foldHeads([...recent].reverse()).find((head) => head.id === turn.id) ?? promptless(turn);
    }
    const { events } = this.ctx.bb.sdk.threads;
    const preceding = await this.recent(threadId, turn.firstSeq + 1);
    const rows = [...preceding].reverse();
    const earliest = rows[0]?.seq ?? turn.firstSeq;
    let afterSeq = turn.firstSeq;
    for (let page = 0; page < MAX_HEAD_PAGES; page++) {
      const next = await events.list({
        threadId, order: "asc", afterSeq: String(afterSeq), limit: String(PAGE_SIZE), types: HEAD_EVENTS,
      });
      const finished = next.findIndex((row) => startOf(row) || (row.type === "turn/completed" && turnOf(row) === turn.id));
      rows.push(...(finished === -1 ? next : next.slice(0, finished)));
      const last = next.at(-1);
      if (finished !== -1 || !last || next.length < PAGE_SIZE) break;
      afterSeq = last.seq;
    }
    if (preceding.length === PAGE_SIZE && !preceding.some((row) => row.seq < turn.firstSeq && startOf(row))) {
      // A thread-scoped accept can belong to a turn that began before this read.
      const prior = await this.findStart(threadId, () => true, earliest);
      if (prior) rows.push({ type: "turn/started", seq: prior.firstSeq, createdAt: prior.startedAt, scope: { kind: "turn", turnId: prior.id }, data: {} });
    }
    await this.queuedRequests(threadId, rows, earliest, turn.id);
    return foldHeads(rows.sort((a, b) => a.seq - b.seq)).find((head) => head.id === turn.id) ?? promptless(turn);
  }

  /** Restore requests queued before the window when it contains their accepts. */
  private async queuedRequests(threadId: string, rows: TraceEvent[], beforeSeq: number, turnId: string): Promise<void> {
    const requests = new Set(rows.flatMap((row) => row.type === "client/turn/requested" ? [text(record(row.data)["requestId"])] : []));
    const missing = new Set(rows.flatMap((row) => {
      if (row.type !== "turn/input/accepted" || (turnOf(row) !== null && turnOf(row) !== turnId)) return [];
      const id = text(record(row.data)["clientRequestId"]);
      return id && !requests.has(id) ? [id] : [];
    }));
    for (let page = 0; page < MAX_HEAD_PAGES && missing.size > 0; page++) {
      const older = await this.ctx.bb.sdk.threads.events.list({
        threadId, order: "desc", beforeSeq: String(beforeSeq), limit: String(PAGE_SIZE), types: ["client/turn/requested"],
      });
      rows.push(...older.filter((row) => missing.delete(text(record(row.data)["requestId"]))));
      const last = older.at(-1);
      if (!last || older.length < PAGE_SIZE) break;
      beforeSeq = last.seq;
    }
  }

  /** The latest earlier top-level turn that had a prompt bb did not send. */
  private async turnBefore(threadId: string, turn: TurnHead): Promise<TurnHead | null> {
    let beforeSeq = turn.firstSeq;
    for (let page = 0; page < MAX_HEAD_PAGES; page++) {
      const rows = await this.recent(threadId, beforeSeq);
      if (rows.length < PAGE_SIZE && page === 0) {
        return foldHeads([...rows].reverse()).filter((head) => head.id !== turn.id && head.requestSeq !== null && !startedByBb(head)).at(-1) ?? null;
      }
      for (const row of rows) {
        const start = startOf(row);
        if (!start || start.id === turn.id) continue;
        if (turn.startedAt - start.startedAt > MAX_TRACE_MS) return null;
        const head = await this.head(threadId, promptless(start));
        if (head.requestSeq !== null && !startedByBb(head)) return head;
      }
      const last = rows.at(-1);
      if (!last || rows.length < PAGE_SIZE) break;
      beforeSeq = last.seq;
    }
    return null;
  }

  recent(threadId: string, beforeSeq?: number): Promise<TraceEvent[]> {
    const key = `${threadId}/${beforeSeq ?? ""}`;
    let rows = this.headPages.get(key);
    if (!rows) {
      rows = this.ctx.bb.sdk.threads.events.list({
        threadId, order: "desc", types: HEAD_EVENTS, limit: String(PAGE_SIZE),
        ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }),
      });
      this.headPages.set(key, rows);
    }
    return rows;
  }

  private startRows(threadId: string, beforeSeq?: number): Promise<TraceEvent[]> {
    const key = `${threadId}/${beforeSeq ?? ""}`;
    let rows = this.startPages.get(key);
    if (!rows) {
      rows = this.ctx.bb.sdk.threads.events.list({
        threadId, order: "desc", types: ["turn/started"], limit: String(PAGE_SIZE),
        ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }),
      });
      this.startPages.set(key, rows);
    }
    return rows;
  }

  private async findStart(threadId: string, matches: (start: TurnStart) => boolean, beforeSeq?: number) {
    for (let page = 0; page < MAX_HEAD_PAGES; page++) {
      const rows = await this.startRows(threadId, beforeSeq);
      for (const row of rows) {
        const start = startOf(row);
        if (start && matches(start)) return start;
      }
      const last = rows.at(-1);
      if (!last || rows.length < PAGE_SIZE) break;
      beforeSeq = last.seq;
    }
    return null;
  }

  turnAround(threadId: string, at: number): Promise<Turn | undefined> {
    const key = `${threadId}@${at}`;
    let turn = this.around.get(key);
    if (!turn) {
      turn = this.readAround(threadId, at);
      this.around.set(key, turn);
    }
    return turn;
  }

  private async readAround(threadId: string, at: number): Promise<Turn | undefined> {
    const start = await this.findStart(threadId, (turn) => turn.startedAt <= at);
    if (!start) return undefined;
    const builder = new TraceBuilder({ content: false });
    let afterSeq = start.firstSeq - 1;
    for (let page = 0; page < MAX_PAGES_LONG_TURN; page++) {
      const rows = await this.ctx.bb.sdk.threads.events.list({
        threadId, afterSeq: String(afterSeq), limit: String(PAGE_SIZE), types: TRACE_EVENT_TYPES,
      });
      builder.apply(rows.filter((row) => row.createdAt <= at));
      const last = rows.at(-1);
      if (!last || last.createdAt > at || rows.length < PAGE_SIZE || !builder.isRunning(start.id)) break;
      afterSeq = last.seq;
    }
    return builder.snapshot().find((turn) => turn.id === start.id);
  }

  /** The first turn and whether the spawn request is already recorded. */
  async firstTurn(threadId: string, recent: readonly TraceEvent[], heads: readonly TurnHead[]) {
    const requested = recent.some((row) => row.type === "client/turn/requested");
    if (recent.length < PAGE_SIZE) {
      return { turn: heads[0], requested };
    }
    const { events } = this.ctx.bb.sdk.threads;
    let afterSeq = 0;
    for (let page = 0; page < MAX_HEAD_PAGES; page++) {
      const rows = await events.list({
        threadId, order: "asc", afterSeq: String(afterSeq), limit: String(PAGE_SIZE), types: ["turn/started"],
      });
      const start = rows.map(startOf).find((row) => row !== null);
      if (start) return { turn: await this.head(threadId, promptless(start)), requested };
      const last = rows.at(-1);
      if (!last || rows.length < PAGE_SIZE) break;
      afterSeq = last.seq;
    }
    const hasRequest = requested || (await events.list({ threadId, limit: "1", types: ["client/turn/requested"] })).length > 0;
    return { turn: undefined, requested: hasRequest };
  }

  /** Only first prompts from the sender count, even at the edge of a page. */
  async sentTo(target: ThreadInfo, from: string, rows: readonly TraceEvent[], heads: readonly TurnHead[]): Promise<readonly TurnHead[]> {
    const sent = (origin: TurnHead) => {
      const by = sentBy(target, origin);
      return by?.cause === "message" && by.from === from;
    };
    if (rows.length < PAGE_SIZE) return heads.filter(sent);
    const requests = new Map(rows.flatMap((row) => row.type === "client/turn/requested" && promptOrigin(row.data).sender === from
      ? [[text(record(row.data)["requestId"]), row.seq] as const] : []));
    if (requests.size === 0) return [];
    const starts = rows.flatMap((row) => {
      const start = startOf(row);
      return start ? [start] : [];
    });
    const candidates = new Map<string, TurnStart>();
    for (const row of rows) {
      if (row.type !== "turn/input/accepted" || !requests.has(text(record(row.data)["clientRequestId"]))) continue;
      const id = turnOf(row);
      if (id) {
        if (candidates.has(id)) continue;
        const start = starts.find((turn) => turn.id === id) ?? await this.findStart(target.id, (turn) => turn.id === id, row.seq);
        if (start) candidates.set(id, start);
        continue;
      }
      // An unscoped accept can belong to the active turn or the next one.
      const earlier = starts.find((turn) => turn.firstSeq < row.seq) ?? await this.findStart(target.id, () => true, rows.at(-1)?.seq);
      const later = starts.filter((turn) => turn.firstSeq > row.seq).at(-1);
      if (earlier) candidates.set(earlier.id, earlier);
      if (later) candidates.set(later.id, later);
    }
    const requestedSeqs = new Set(requests.values());
    const found: TurnHead[] = [];
    for (const start of candidates.values()) {
      const head = await this.head(target.id, promptless(start));
      if (head.requestSeq !== null && requestedSeqs.has(head.requestSeq) && sent(head)) found.push(head);
    }
    return found;
  }

  /** Page active and archived children separately because the SDK filters on archived status. */
  async children(parentThreadId: string): Promise<ListedThread[]> {
    const all = async (archived: boolean) => {
      const children: ListedThread[] = [];
      for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
        const rows = await this.ctx.bb.sdk.threads.list({ parentThreadId, includeHidden: true, archived, limit: THREAD_PAGE_SIZE, offset });
        for (const row of rows) {
          if (row.id === parentThreadId) continue;
          const info = toThreadInfo(row);
          children.push({ info, createdAt: row.createdAt, updatedAt: row.updatedAt });
          if (!this.infos.has(info.id)) this.infos.set(info.id, Promise.resolve(info));
        }
        if (rows.length < THREAD_PAGE_SIZE) return children;
      }
    };
    const children = (await Promise.all([all(false), all(true)])).flat();
    return [...new Map(children.map((child) => [child.info.id, child])).values()];
  }
}

/** Finds a workflow's origin turn and any identifiable launch using thread event history. */
export async function workflowRequest(
  ctx: ExportContext,
  originThreadId: string,
  at: number,
): Promise<WorkflowRequest | null | typeof NOT_NOW> {
  if (!originThreadId || ctx.now() - at > MAX_TRACE_MS) return null;
  const lookup = new Lookup(ctx);
  try {
    const origin = await lookup.info(originThreadId);
    if (!origin) return NOT_NOW;
    const turn = await lookup.turnAround(origin.id, at);
    const found = turn && callAt([turn], at, "workflow");
    if (!found) return null;
    const where = await lookup.where(origin, found.turn);
    if (!where) return NOT_NOW;
    if (where.cause === null || at - where.rootStartedAt > MAX_TRACE_MS) return null;
    return {
      traceId: where.traceId,
      parentSpanId: turnSpanId(origin.id, found.turn.id, found.span?.id ?? "turn"),
      rootThreadId: where.rootThreadId,
    };
  } catch (cause) {
    ctx.bb.log.debug(`Could not place a workflow from ${originThreadId}: ${errorMessage(cause)}`);
    return NOT_NOW;
  }
}

/** What is worked out for a thread's turns: where each goes, its links, and which wait. */
class Links {
  readonly byTurn = new Map<string, { turn: SpanLink[]; calls: Map<string, SpanLink[]> }>();
  readonly traces = new Map<string, string>();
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

/** Places each turn and links back to its origin when it is in another trace. */
async function inbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links, persistTimeouts: boolean) {
  const { ctx } = lookup;
  for (const turn of turns) {
    let where: Where | null = null;
    try {
      where = await lookup.where(thread, turn);
    } catch (cause) {
      ctx.bb.log.debug(`Could not place turn ${turn.id} of ${thread.id}: ${errorMessage(cause)}`);
    }
    if (!where) {
      const until = (turn.end ?? ctx.now()) + PLACE_WAIT_MS;
      if (until > ctx.now()) {
        links.hold(turn.id, until);
        continue;
      }
      try {
        where = await lookup.timedOut(thread, turn, persistTimeouts);
      } catch (cause) {
        ctx.bb.log.debug(`Could not save placement of turn ${turn.id} of ${thread.id}: ${errorMessage(cause)}`);
        links.hold(turn.id, ctx.now());
        continue;
      }
    }
    links.traces.set(turn.id, where.traceId);
    if (where.cause) links.places.set(turn.id, where);
    try {
      const origin = await lookup.origin(thread, turn);
      if (!origin) continue;
      const { sender, found } = origin;
      const type = origin.cause === "spawn" ? "spawn_origin" : "message_origin";
      links.add(turn.id, null, await lookup.ref(sender, promptless(found.turn), found.span?.id ?? "turn", type, where.traceId));
    } catch (cause) {
      ctx.bb.log.debug(`Could not link turn ${turn.id} of ${thread.id} to who started it: ${errorMessage(cause)}`);
    }
  }
}

/** Links calls to the turns they started when those turns are in other traces. */
async function outbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links) {
  if (turns.length === 0) return;
  const now = lookup.ctx.now();
  const from = Math.min(...turns.map((turn) => turn.startedAt));
  const link = async (found: CallAt, target: ThreadInfo, head: TurnHead, type: LinkType) => {
    const traceId = links.traces.get(found.turn.id);
    if (!traceId) return;
    links.add(found.turn.id, found.span?.id ?? null, await lookup.ref(target, head, "turn", type, traceId));
  };
  const children = await lookup.children(thread.id);
  const targets = new Set(children.filter((child) => child.updatedAt >= from)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TARGETS).map((child) => child.info.id));
  const parentId = threadId(thread.parentThreadId);
  if (parentId && parentId !== thread.id) targets.add(parentId);
  const candidates = children.flatMap((child) => {
    const found = callAt(turns, child.createdAt);
    return found || targets.has(child.info.id) ? [{ child: child.info, found, createdAt: child.createdAt }] : [];
  });
  if (parentId && targets.has(parentId) && !candidates.some(({ child }) => child.id === parentId)) {
    const parent = await lookup.info(parentId);
    if (parent) candidates.push({ child: parent, found: null, createdAt: 0 });
  }

  // Keep the work bounded per batch and reuse one prompt page for both kinds of link.
  for (let offset = 0; offset < candidates.length && !links.full; offset += MAX_TARGETS) {
    const batch = await Promise.allSettled(candidates.slice(offset, offset + MAX_TARGETS).map(async (candidate) => {
      const rows = await lookup.recent(candidate.child.id);
      const heads = rows.length < PAGE_SIZE ? foldHeads([...rows].reverse()) : [];
      return { ...candidate, rows, heads };
    }));
    for (const result of batch) {
      if (links.full) return;
      if (result.status === "rejected") {
        lookup.ctx.bb.log.debug(`Could not read prompts of a thread related to ${thread.id}: ${errorMessage(result.reason)}`);
        continue;
      }
      const { child, found, createdAt, rows, heads } = result.value;
      try {
        if (found) {
          const first = await lookup.firstTurn(child.id, rows, heads);
          if (first.turn) {
            await link(found, child, first.turn, "spawned_thread");
          } else if (!links.places.has(found.turn.id) || !first.requested) {
            const until = createdAt + CHILD_START_WAIT_MS;
            if (until > now) links.hold(found.turn.id, until);
          }
        }
        if (!targets.has(child.id)) continue;
        for (const head of await lookup.sentTo(child, thread.id, rows, heads)) {
          const call = head.requestedAt === null ? null : callAt(turns, head.requestedAt);
          if (call) await link(call, child, head, "messaged_thread");
        }
      } catch (cause) {
        lookup.ctx.bb.log.debug(`Could not link the calls of ${thread.id} to ${child.id}: ${errorMessage(cause)}`);
      }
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

/** Resolve placements and best-effort links without throwing into the export. */
export async function turnLinks(
  ctx: ExportContext,
  thread: ThreadInfo,
  turns: readonly Turn[],
  place: ThreadPlacement,
  persistTimeouts = false,
): Promise<ResolvedLinks> {
  const links = new Links();
  if (turns.length === 0) return links;
  const lookup = new Lookup(ctx, thread, place);
  await inbound(lookup, thread, turns, links, persistTimeouts);
  try {
    await outbound(lookup, thread, turns.filter((turn) => links.traces.has(turn.id)), links);
  } catch (cause) {
    ctx.bb.log.debug(`Could not link the calls of ${thread.id} to the threads they started: ${errorMessage(cause)}`);
  }
  return links;
}
