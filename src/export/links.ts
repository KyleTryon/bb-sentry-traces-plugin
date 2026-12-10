/**
 * Span links between threads: a turn that a `bb thread spawn` or `bb thread
 * tell` started links to the call that sent it, and that call links to the
 * turn it started. Each side works the other's ids out from the other
 * thread's events, which never change once written, so a turn gets the same
 * links whichever thread is sent first, after a restart or on a retry.
 *
 * Only ids and times are read, and nothing of a prompt or command line: the
 * sender comes from bb's record of the prompt, the call from when it ran and
 * the fixed program and subcommand names. A link is left out when it cannot
 * be worked out, or would point at a turn that is not sent: one of a project
 * that is not sent, or that ended before sending was turned on.
 */
import type { SpanLink } from "../core/otlp.js";
import { plainId, record, text } from "../core/text.js";
import { TraceBuilder } from "../core/trace/builder.js";
import { callAt } from "../core/trace/links.js";
import { programTable } from "../core/trace/programs.js";
import { TRACE_EVENT_TYPES, type Turn } from "../core/trace/types.js";
import { errorMessage } from "../core/text.js";
import { placeThread } from "./location.js";
import { CHILD_START_WAIT_MS } from "./constants.js";
import { excludes } from "./settings.js";
import { type TurnLinks, turnSpanId, turnTraceId } from "./spans.js";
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
/** Pages read back through another thread for the turn that was running at a time. */
const MAX_START_PAGES = 5;
const START_PAGE = 200;
/** Pages read on through that turn. */
const MAX_FOLD_PAGES = 4;
const FOLD_PAGE = 500;
/** Prompts read back through a thread for those another thread sent it. */
const RECENT_PROMPTS = 100;

/** A turn of another thread, by what its span ids are made from. */
interface TurnRef {
  thread: ThreadInfo;
  turnId: string;
  /** When it started, as far as is known: places it in a provider trace or out of it. */
  start: number;
  end: number | null;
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
  private since: Promise<number | null> | null = null;

  constructor(
    readonly ctx: ExportContext,
    readonly settings: ExportSettings,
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

  /** The span ids of another thread's turn, or null when that turn is not sent. */
  async ref(turn: TurnRef, key: string, type: LinkType): Promise<SpanLink | null> {
    const { thread } = turn;
    if (excludes(this.settings, thread.projectId)) return null;
    this.since ??= sendingSince(this.ctx);
    const since = await this.since;
    if (since !== null && turn.end !== null && turn.end < since) return null;
    let placed = this.places.get(thread.id);
    if (!placed) {
      placed = placeThread(this.ctx, thread).catch(() => null);
      this.places.set(thread.id, placed);
    }
    const place = await placed;
    // Workflows failed for a moment: where the turn goes is not known.
    if (place === null || place === NOT_NOW) return null;
    const trace = contextForTurn({ start: turn.start }, place.trace);
    return {
      traceId: turnTraceId(thread.id, turn.turnId, trace, place.workflow),
      spanId: turnSpanId(thread.id, turn.turnId, key),
      attributes: { "sentry.link.type": type },
    };
  }

  /** The top-level turn of a thread that was running at `at`, read with no content. */
  async turnsAround(threadId: string, at: number): Promise<Turn[]> {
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

/** Adds a link to a turn's spans, at most `MAX_LINKS` for one export. */
class Links {
  readonly byTurn = new Map<string, { turn: SpanLink[]; calls: Map<string, SpanLink[]> }>();
  /** Turns that spawned a thread that has not started yet, by when to stop waiting for it. */
  readonly holds = new Map<string, number>();
  private count = 0;

  get full(): boolean {
    return this.count >= MAX_LINKS;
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

/** A thread id, as bb writes one: a sender read from a prompt that is not one is not looked up. */
function threadId(value: string | null | undefined): string | null {
  const id = plainId(value);
  return id && /^thr_[A-Za-z0-9]+$/.test(id) ? id : null;
}

/**
 * Who sent each turn's prompt, if another thread did: its sender, or, for the
 * prompt a thread was spawned with, its parent. bb records no sender for a
 * spawn, even when an agent ran it.
 */
function promptFrom(thread: ThreadInfo, turn: Turn): { from: string; type: LinkType } | null {
  const sender = threadId(turn.sender);
  if (sender && sender !== thread.id) return { from: sender, type: "message_origin" };
  const parent = threadId(thread.parentThreadId);
  if (turn.source === "spawn" && !turn.sender && parent && parent !== thread.id) {
    return { from: parent, type: "spawn_origin" };
  }
  return null;
}

/** Links each turn whose prompt another thread sent to the call in that thread that sent it. */
async function inbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links) {
  for (const turn of turns) {
    if (links.full) return;
    const prompt = promptFrom(thread, turn);
    if (!prompt) continue;
    const at = turn.requestedAt ?? turn.start;
    const sender = await lookup.info(prompt.from);
    if (!sender) continue;
    const found = callAt(await lookup.turnsAround(sender.id, at), at);
    if (!found) continue;
    const ref = { thread: sender, turnId: found.turn.id, start: found.turn.start, end: found.turn.end };
    links.add(turn.id, null, await lookup.ref(ref, found.span?.id ?? "turn", prompt.type));
  }
}

/** The first turn a thread ran, which its spawn prompt started. */
async function firstTurn(lookup: Lookup, threadId: string): Promise<{ turnId: string; at: number } | null> {
  const rows = await lookup.ctx.bb.sdk.threads.events.list({
    threadId,
    limit: "20",
    types: ["turn/started"],
  });
  const row = rows.find((event) => turnOf(event) && !text(record(event.data)["parentToolCallId"]));
  const turnId = row ? turnOf(row) : null;
  return row && turnId ? { turnId, at: row.createdAt } : null;
}

/** The prompts this thread sent `target` while one of `turns` ran, and the turns of `target` they started. */
async function sentTo(lookup: Lookup, from: string, target: string, turns: readonly Turn[], now: number) {
  const { sdk } = lookup.ctx.bb;
  const [requests, accepted] = await Promise.all([
    sdk.threads.events.list({ threadId: target, order: "desc", limit: String(RECENT_PROMPTS), types: ["client/turn/requested"] }),
    sdk.threads.events.list({ threadId: target, order: "desc", limit: String(RECENT_PROMPTS), types: ["turn/input/accepted"] }),
  ]);
  const started = new Map<string, { turnId: string; startedAt: number }>();
  for (const row of accepted) {
    const request = text(record(row.data)["clientRequestId"]);
    const turnId = turnOf(row);
    if (request && turnId) started.set(request, { turnId, startedAt: row.createdAt });
  }
  const within = (at: number) => turns.some((turn) => turn.start <= at && at <= (turn.end ?? now));
  return requests.flatMap((row) => {
    const data = record(row.data);
    const turn = started.get(text(data["requestId"]));
    if (text(data["senderThreadId"]) !== from || !turn || !within(row.createdAt)) return [];
    return [{ at: row.createdAt, ...turn }];
  });
}

/** Links the calls of these turns that spawned a thread or messaged one to the turns they started. */
async function outbound(lookup: Lookup, thread: ThreadInfo, turns: readonly Turn[], links: Links) {
  const now = lookup.ctx.now();
  const first = turns[0];
  if (!first) return;
  const from = first.start;
  const to = Math.max(...turns.map((turn) => turn.end ?? now));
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
      if (until > now) links.holds.set(found.turn.id, Math.max(links.holds.get(found.turn.id) ?? 0, until));
      continue;
    }
    const ref = { thread: info, turnId: started.turnId, start: started.at, end: null };
    links.add(found.turn.id, found.span?.id ?? null, await lookup.ref(ref, "turn", "spawned_thread"));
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
      if (!found) continue;
      const ref = { thread: info, turnId: prompt.turnId, start: prompt.startedAt, end: null };
      links.add(found.turn.id, found.span?.id ?? null, await lookup.ref(ref, "turn", "messaged_thread"));
    }
  }
}

/** The links of some turns, and the turns that should wait for a thread they spawned to start. */
export interface ResolvedLinks {
  byTurn: ReadonlyMap<string, TurnLinks>;
  /** Turn ids, by when to stop waiting and send the turn without the link. */
  holds: ReadonlyMap<string, number>;
}

/**
 * The links of these turns of a thread. Never throws: a link that cannot be
 * worked out is left out, and the turn is sent without it.
 */
export async function turnLinks(
  ctx: ExportContext,
  settings: ExportSettings,
  thread: ThreadInfo,
  turns: readonly Turn[],
): Promise<ResolvedLinks> {
  const links = new Links();
  if (turns.length === 0) return links;
  const lookup = new Lookup(ctx, settings);
  try {
    await inbound(lookup, thread, turns, links);
  } catch (cause) {
    ctx.bb.log.debug(`Could not link the turns of ${thread.id} to who started them: ${errorMessage(cause)}`);
  }
  try {
    await outbound(lookup, thread, turns, links);
  } catch (cause) {
    ctx.bb.log.debug(`Could not link the calls of ${thread.id} to the threads they started: ${errorMessage(cause)}`);
  }
  return links;
}
