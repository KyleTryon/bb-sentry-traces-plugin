/**
 * Turns a thread's raw bb events into a trace: one entry per top-level turn,
 * each holding the commands, tool calls, subagents, waits, and errors that
 * happened inside it, plus when its agents were visibly thinking or writing.
 *
 * Subagents run as turns of their own whose `turn/started` points at the
 * delegating tool call, or as items and agent tasks that point at it, so
 * their work folds back into the turn that spawned them. A call is a
 * subagent by that shape, whatever its provider names the tool.
 *
 * Adapted from bb-plugin-agent-traces (https://github.com/charpeni/bb-plugins,
 * plugins/agent-traces/trace.ts), MIT License, Copyright (c) 2026 Nicolas
 * Charpentier. See THIRD_PARTY_NOTICES.md.
 *
 * Changes from the original:
 * - Each turn keeps the model, reasoning level and service tier it was
 *   requested with.
 * - A `content` switch. When it is off the builder keeps no prompt, reply,
 *   command line, tool argument, tool output, file name or model-written
 *   label: only tool names, timing, status and exit codes. When it is on it
 *   keeps the prompt, the replies, and each call's arguments and result.
 * - Every span has a `toolName` that is safe to send without content: a tool
 *   or agent name that is not a plain identifier becomes `tool` or
 *   `subagent` then. Provider and bb error text is kept without content only
 *   when it reads as a code, such as `overloaded_error`.
 * - A subagent keeps the tool that started it, the kind of agent it is, and
 *   when that tool call returned, so it can be reported as a tool call that
 *   hands work to another agent.
 * - Each turn keeps who started it, its permission mode, a model fallback,
 *   the provider's rate limit status and how full the context window got.
 * - A turn index offset and the unmatched-request cursor, so a thread can be
 *   folded from where the last export stopped instead of from its start.
 * - Child-thread spans and chat links are gone; this plugin does not use them.
 * - Captured text is scrubbed for secrets before it is cut.
 * - A turn remembers when the turn before it ended even when that turn began
 *   before this fold did, so a queued prompt's wait is not counted as startup.
 * - Subagents are found by what runs under a call rather than by tool name,
 *   and `delegation` rows' own progress and completion events are read.
 */
import {
  agentKindIn,
  describe,
  describeInteraction,
  errorMessageOf,
  errorOf,
  errorText,
  SUBAGENT,
} from "./describe.js";
import {
  MAX_INPUT,
  MAX_REPLY,
  MAX_RESULT,
  type Activity,
  type ActivityKind,
  type Reply,
  type Span,
  type SpanKind,
  type Status,
  type Turn,
  type TraceBuilderOptions,
  type TraceEvent,
  reportModel,
} from "./types.js";
import { exitOneIsAnswer, programTable, type ProgramTable } from "./programs.js";
import { unwrapCommand } from "./shell.js";
import { promptOrigin } from "./cause.js";
import { recap, scrub, scrubTail } from "../scrub/cut.js";
import { scrubValue } from "../scrub/value.js";
import { modelText } from "../model.js";
import { record, text, type Json } from "../text.js";
import { readRateLimit } from "../rate-limit.js";
import { mergeContext, readContextModel, readContextWindow } from "../usage.js";

// Shorter startups are just the provider's own latency.
const MIN_STARTUP_MS = 300;
// After this long without a single event, nothing in the thread is still
// running; a turn without one of its own for this long is over too.
const STALE_MS = 6 * 60 * 60 * 1_000;
const SKIPPED_ITEMS = new Set(["userMessage", "plan", "planSteps"]);
const ACTIVITY_ITEMS: Record<string, ActivityKind> = {
  reasoning: "thinking",
  agentMessage: "writing",
};
/** Background task types that are a subagent's own run, as bb's `isBackgroundAgentTaskType` says. */
const AGENT_TASK_TYPES = new Set(["local_agent", "local_subagent"]);
/** Span kinds a later event can turn into a subagent: calls, not commands or edits. */
const DELEGATING_KINDS = new Set<SpanKind>(["tool"]);

/**
 * What a `reasoning` item shows of the model's thinking: its `content`, or
 * else its `summary`, both lists of strings. `content` is one text in
 * pieces; each `summary` entry is a section of its own, often a heading and
 * a paragraph, so they keep a blank line between them.
 */
function thoughtText(item: Record<string, unknown>): string {
  const read = (value: unknown, separator: string): string =>
    (Array.isArray(value) ? value : [])
      .filter((part: unknown): part is string => typeof part === "string")
      .map((part) => (separator ? part.trim() : part))
      .filter(Boolean)
      .join(separator)
      .trim();
  return read(item['content'], "") || read(item['summary'], "\n\n");
}

interface Request {
  input: string | null;
  sender: string | null;
  model: string | null;
  reasoningLevel: string | null;
  serviceTier: string | null;
  permissionMode: string | null;
  initiator: string | null;
  source: string | null;
  seq: number;
  at: number;
  matched: boolean;
}
interface AcceptedInput {
  request: Request;
  seq: number;
  /** When the turn accepted it. */
  at: number;
}
type TurnState = Omit<Turn, "spans" | "activity" | "replies" | "thoughts"> & {
  replies: Map<string, Reply>;
  thoughts: Map<string, Reply>;
  spanKeys: string[];
  activityKeys: string[];
  /** The earliest request event needed to rebuild the turn's input. */
  inputStart: number | null;
  /** When the turn last had an event, for turns that never finished. */
  lastAt: number;
  /**
   * When the latest turn that ended before this one started ended, including
   * a turn that began before this fold did and so is not in it.
   */
  previousEnd: number | null;
};
type SpanState = Omit<Span, "parentId"> & {
  /** The task has its own outcome when it outlives the call. */
  taskStatus: Status | null;
};

/** An event that closes an item takes precedence over a stale pending status. */
function completedStatus(row: Json): Exclude<Status, "running"> {
  const status = row['status'];
  if (status === "failed" || status === "interrupted") return status;
  return "completed";
}

/** Item lookup is local to a turn, while the raw id stays stable in the trace. */
function itemKey(turn: TurnState, id: string): string {
  return JSON.stringify([turn.id, id]);
}

/** Why a call with this status failed, or its earlier reason when it did not. */
function errorTypeFor(status: Status, earlier: Span["errorType"]): Span["errorType"] {
  if (status === "failed") return "tool_error";
  if (status === "interrupted") return "interrupted";
  // A call that failed and then completed after all did not fail.
  return earlier === "tool_error" ? null : earlier;
}


/**
 * Folds thread events into turns. Events at or below the last folded `seq`
 * are ignored, so re-applying an overlapping page is harmless.
 */
export class TraceBuilder {
  lastSeq = 0;
  private readonly content: boolean;
  private readonly indexOffset: number;
  private readonly programs: ProgramTable;
  /** When the thread's latest event happened. */
  private lastEventAt = 0;
  private readonly turns = new Map<string, TurnState>();
  /** Any turn id, including subagent turns, to the top-level turn it belongs to. */
  private readonly rootTurn = new Map<string, string>();
  /** A subagent turn to the tool call that started it. */
  private readonly turnParent = new Map<string, string>();
  private readonly spans = new Map<string, SpanState>();
  /** Latest owner of a raw item id, for events with no turn scope. */
  private readonly itemTurn = new Map<string, TurnState>();
  private readonly activities = new Map<string, Omit<Activity, "lane">>();
  private readonly requests = new Map<string, Request>();
  /** Accepted before their turn started. Null is an accept with thread scope. */
  private readonly pendingInput = new Map<string | null, AcceptedInput[]>();
  /** Subagent tokens that arrived before their span. */
  private readonly pendingTokens = new Map<string, number>();
  /** An agent background task's item id to the subagent tool call it belongs to. */
  private readonly agentTaskParent = new Map<string, string>();
  /**
   * Calls that something ran under: a subagent turn, an agent task, or items
   * of their own. Whatever the tool is called, such a call handed work to
   * another agent. Kept by id, since the pointer can come before the call.
   */
  private readonly delegators = new Set<string>();
  /** Commands whose line ends in a program that answers with exit code 1. */
  private readonly answersWithOne = new Set<string>();
  /** The agent kind a tool call's arguments name, for when it turns out to be a subagent. */
  private readonly kindHints = new Map<string, string>();
  /**
   * A span or activity to the tool call it ran under. Its subagent is looked
   * up when the trace is read, so a call recorded before its subagent's own
   * tool call still nests under it.
   */
  private readonly via = new Map<string, string>();
  /** The top-level turn that is running, for events bb records outside any turn. */
  private activeTurn: string | null = null;
  /**
   * When the latest top-level turn ended, as far as this fold can tell. A turn
   * that began before the fold is unknown here, but its end still counts.
   */
  private lastTurnEnd: number | null = null;
  /**
   * The model the thread last ran: a turn bb starts without a prompt (an
   * agent woken by its background work finishing) runs on it, and its usage
   * is only priced with a model.
   */
  private lastModel: string | null;

  constructor(options: TraceBuilderOptions) {
    this.content = options.content;
    this.indexOffset = options.indexOffset ?? 0;
    this.programs = options.programs ?? programTable(null);
    this.lastModel = modelText(options.model);
  }

  /** The top-level turn that is running as of the last event applied, if any. */
  get runningTurn(): string | null {
    return this.activeTurn;
  }

  /** Whether a top-level turn has started and not ended, as of the last event applied. */
  isRunning(turnId: string): boolean {
    return this.turns.get(turnId)?.end === null;
  }

  apply(events: readonly TraceEvent[]): void {
    for (const event of events) {
      if (event.seq <= this.lastSeq) continue;
      this.lastSeq = event.seq;
      this.lastEventAt = Math.max(this.lastEventAt, event.createdAt);
      this.fold(event);
    }
  }

  /**
   * The earliest recent prompt still waiting for its accept or its turn
   * start. The next fold needs the request to recover its text and model.
   */
  earliestRequestToResume(since: number): number | null {
    let earliest: number | null = null;
    const consider = (request: Request) => {
      if (request.at >= since && (earliest === null || request.seq < earliest)) earliest = request.seq;
    };
    for (const request of this.requests.values()) {
      if (!request.matched) consider(request);
    }
    for (const pending of this.pendingInput.values()) {
      for (const { request } of pending) consider(request);
    }
    return earliest;
  }

  inputStart(turnId: string): number | null {
    return this.turns.get(turnId)?.inputStart ?? null;
  }

  /**
   * Top-level turns, oldest first. A call cannot outlive its finished turn
   * without saying so, and after hours of silence nothing is still running:
   * those close as interrupted instead of growing with the clock. So does a
   * turn with no event of its own for hours, though other events, such as a
   * background agent of an earlier turn reporting, keep the thread busy.
   */
  snapshot(now?: number): Turn[] {
    const quiet = now !== undefined && now - this.lastEventAt > STALE_MS;
    return [...this.turns.values()].map(({ spanKeys, activityKeys, lastAt, inputStart: _inputStart, previousEnd: _previousEnd, ...turn }) => {
      const stale = quiet || (now !== undefined && turn.end === null && now - lastAt > STALE_MS);
      const end = turn.end ?? (stale ? lastAt : null);
      const close = <T extends { start: number; end: number | null }>(
        item: T,
        background: boolean,
      ): T =>
        item.end !== null || end === null || (background && !stale)
          ? item
          : { ...item, end: Math.max(item.start, end) };
      return {
        ...turn,
        prompts: turn.prompts.map((prompt) => ({ ...prompt })),
        replies: [...turn.replies.values()].map((reply) => ({ ...reply })),
        thoughts: [...turn.thoughts.values()].map((thought) => ({ ...thought })),
        end,
        status: turn.end === null && stale ? "interrupted" : turn.status,
        spans: spanKeys.flatMap((id) => {
          const stored = this.spans.get(id);
          if (!stored) return [];
          const closedSpan = close(stored, stored.background);
          const closed = closedSpan !== stored;
          const { taskStatus, ...span } = closedSpan;
          const status = span.status === "failed" || span.status === "interrupted"
            ? span.status
            : (taskStatus ?? span.status);
          const errorType = taskStatus === null ? span.errorType : errorTypeFor(status, span.errorType);
          return [
            {
              ...span,
              parentId: this.subagentLane(this.via.get(id) ?? ""),
              status: closed && status !== "failed" ? "interrupted" : status,
              errorType: closed ? (errorType ?? "never_finished") : errorType,
            },
          ];
        }),
        activity: activityKeys.flatMap((id) => {
          const activity = this.activities.get(id);
          if (!activity) return [];
          return [close({ ...activity, lane: this.subagentLane(this.via.get(id) ?? "") }, false)];
        }),
      };
    });
  }

  private fold(event: TraceEvent): void {
    const data = record(event.data);
    const turnId = event.scope.turnId;
    switch (event.type) {
      case "client/turn/requested": {
        const requestId = text(data['requestId']);
        if (!requestId) return;
        const input = Array.isArray(data['input']) ? data['input'] : [];
        const parts = input.map((part) => text(record(part)['text'])).filter(Boolean);
        const origin = promptOrigin(data);
        const execution = record(data['execution']);
        this.requests.set(requestId, {
          input: this.content ? scrub(parts.join("\n\n"), MAX_INPUT) : null,
          sender: origin.sender,
          // As recorded: the export decides whether it may be sent, since a
          // custom agent's model can be a path to a local file.
          model: modelText(execution['model']),
          reasoningLevel: text(execution['reasoningLevel']) || null,
          serviceTier: text(execution['serviceTier']) || null,
          permissionMode: text(execution['permissionMode']) || null,
          initiator: origin.initiator,
          source: origin.source,
          seq: event.seq,
          at: event.createdAt,
          matched: false,
        });
        return;
      }
      case "turn/started":
        if (turnId) this.startTurn(turnId, text(data['parentToolCallId']), event);
        return;
      case "turn/input/accepted": {
        const request = this.requests.get(text(data['clientRequestId']));
        if (!request || request.matched) return;
        request.matched = true;
        if (this.isSubagentTurn(turnId)) return;
        const target = turnId ?? this.activeTurn;
        const turn = target ? this.turns.get(target) : undefined;
        const input = { request, seq: event.seq, at: event.createdAt };
        if (turn) this.acceptRequest(turn, input);
        else {
          const pending = this.pendingInput.get(target);
          if (pending) pending.push(input);
          else this.pendingInput.set(target, [input]);
        }
        return;
      }
      case "turn/completed": {
        if (!turnId || this.isSubagentTurn(turnId)) return;
        this.pendingInput.delete(turnId);
        const turn = this.turns.get(turnId);
        this.lastTurnEnd = Math.max(this.lastTurnEnd ?? event.createdAt, event.createdAt);
        // An unseen turn can be a subagent that started before this read.
        if (!turn) return;
        this.touch(turn, event.seq, event.createdAt);
        turn.end = event.createdAt;
        turn.status = completedStatus(data);
        const message = errorMessageOf(data);
        turn.error = errorText(message, [message], this.content);
        if (this.activeTurn === turn.id) this.activeTurn = null;
        return;
      }
      case "item/started":
      case "item/completed":
      case "item/backgroundTask/progress":
      case "item/backgroundTask/completed":
      case "item/delegation/progress":
      case "item/delegation/completed":
        this.foldItem(turnId, record(data['item']), event);
        return;
      case "system/interaction/lifecycle":
        this.foldInteraction(turnId, record(data['interaction']), event);
        return;
      case "provider/error": {
        const parts = [text(data['message']), text(data['detail'])];
        this.addMarker(turnId, event, {
          toolName: "Provider error",
          errorType: "provider_error",
          error: errorText(parts.filter(Boolean).join(": "), parts, this.content),
          status: "failed",
        });
        return;
      }
      case "system/error": {
        const parts = [text(data['message']), text(data['code'])];
        this.addMarker(turnId, event, {
          toolName: "bb error",
          errorType: "bb_error",
          error: errorText(parts[0] || parts[1] || "", parts, this.content),
          status: "failed",
        });
        return;
      }
      case "system/thread/interrupted": {
        const reason = text(data['reason']);
        this.addMarker(turnId, event, {
          toolName: "Stopped",
          errorType: "interrupted",
          error: errorText(reason, [reason], this.content),
          status: "interrupted",
        });
        return;
      }
      case "provider/modelFallback": {
        // A subagent's model is its own: it says nothing of the turn that started it.
        if (this.isSubagentTurn(turnId)) return;
        const turn = this.turnFor(turnId);
        const model = modelText(data['fallbackModel']);
        if (turn && model) {
          // Without content, only a reason that reads as a code: free text may quote the prompt.
          const reason = text(data['reason']);
          turn.fallback = { model, reason: errorText(reason, [reason], this.content), at: event.createdAt };
        }
        return;
      }
      case "provider/rateLimits/updated": {
        const turn = this.turnFor(turnId);
        const rateLimit = readRateLimit(data, event.createdAt);
        if (turn && rateLimit) turn.rateLimit = rateLimit;
        return;
      }
      case "thread/contextWindowUsage/updated": {
        // A subagent runs in a context window of its own, on a model of its own.
        if (this.isSubagentTurn(turnId)) return;
        const turn = this.turnFor(turnId);
        if (!turn) return;
        turn.context = mergeContext(turn.context, readContextWindow(data));
        // Claude Code names the model it ran in its context snapshot.
        const model = readContextModel(data);
        if (reportModel(turn, model, event.createdAt)) this.lastModel = model;
        return;
      }
    }
  }

  private touch(turn: TurnState, seq: number, at: number): void {
    // Background work reporting after the turn ended does not stretch it.
    if (turn.end === null) turn.lastSeq = Math.max(turn.lastSeq, seq);
    turn.lastAt = Math.max(turn.lastAt, at);
  }

  /** Whether `turnId` is a subagent's turn inside another, rather than a turn of its own. */
  private isSubagentTurn(turnId: string | undefined): boolean {
    return turnId !== undefined && this.turnParent.has(turnId);
  }

  /** The top-level turn an event belongs to, by its scope or by what was running. */
  private turnFor(turnId: string | undefined): TurnState | undefined {
    const root = turnId ? this.rootTurn.get(turnId) : this.activeTurn;
    return root ? this.turns.get(root) : undefined;
  }

  private startTurn(turnId: string, parentToolCallId: string, event: TraceEvent): void {
    if (parentToolCallId) {
      this.turnParent.set(turnId, parentToolCallId);
      this.pendingInput.delete(turnId);
      // The call may arrive later, or be outside a resumed read entirely.
      const parent = this.itemTurn.get(parentToolCallId) ?? this.turnFor(undefined);
      if (parent) {
        this.rootTurn.set(turnId, parent.id);
        this.noteDelegator(itemKey(parent, parentToolCallId));
      }
      return;
    }
    if (this.turns.has(turnId)) return;
    this.interruptRunning();
    this.activeTurn = turnId;
    this.rootTurn.set(turnId, turnId);
    const turn: TurnState = {
      id: turnId,
      index: this.indexOffset + this.turns.size + 1,
      sender: null,
      model: this.lastModel,
      modelSource: this.lastModel ? "inherited" : null,
      reasoningLevel: null,
      serviceTier: null,
      permissionMode: null,
      initiator: null,
      source: null,
      reports: [],
      fallback: null,
      rateLimit: null,
      context: null,
      input: null,
      prompts: [],
      replies: new Map(),
      thoughts: new Map(),
      start: event.createdAt,
      startedAt: event.createdAt,
      end: null,
      status: "running",
      error: null,
      requestSeq: null,
      requestedAt: null,
      firstSeq: event.seq,
      lastSeq: event.seq,
      spanKeys: [],
      activityKeys: [],
      inputStart: null,
      lastAt: event.createdAt,
      previousEnd: this.lastTurnEnd,
    };
    this.turns.set(turnId, turn);
    const inputs = [...(this.pendingInput.get(turnId) ?? []), ...(this.pendingInput.get(null) ?? [])];
    this.pendingInput.delete(turnId);
    this.pendingInput.delete(null);
    for (const input of inputs.sort((a, b) => a.seq - b.seq)) this.acceptRequest(turn, input);
  }

  /**
   * bb runs one top-level turn of a thread at a time, so a turn that starts
   * ends the one before it. One still running then never said it ended (bb
   * stopped, or its provider was killed): it ends as interrupted at its last
   * event, instead of running forever and holding every later read back.
   */
  private interruptRunning(): void {
    const running = this.activeTurn ? this.turns.get(this.activeTurn) : undefined;
    if (!running || running.end !== null) return;
    running.end = running.lastAt;
    running.status = "interrupted";
    this.lastTurnEnd = Math.max(this.lastTurnEnd ?? running.lastAt, running.lastAt);
  }

  /**
   * Links the prompt to its turn, and counts the wait between sending it and
   * the agent starting as part of the turn, unless an earlier turn held it up.
   */
  private acceptRequest(turn: TurnState, { request, seq, at }: AcceptedInput): void {
    turn.inputStart = Math.min(turn.inputStart ?? request.seq, request.seq);
    if (request.input) {
      turn.input = recap([turn.input, request.input].filter(Boolean).join("\n\n"), MAX_INPUT);
      turn.prompts.push({ at, text: request.input });
    }
    if (turn.requestSeq !== null) return;
    turn.sender = request.sender;
    if (request.model) {
      turn.model = request.model;
      turn.modelSource = "request";
      this.lastModel = request.model;
    }
    turn.reasoningLevel = request.reasoningLevel;
    turn.serviceTier = request.serviceTier;
    turn.permissionMode = request.permissionMode;
    turn.initiator = request.initiator;
    turn.source = request.source;
    turn.requestSeq = request.seq;
    turn.requestedAt = request.at;
    const previous = [...this.turns.values()]
      .filter((other) => other.index < turn.index)
      .at(-1);
    const from = Math.max(request.at, previous?.end ?? -Infinity, turn.previousEnd ?? -Infinity);
    if (turn.start - from < MIN_STARTUP_MS) return;
    const id = `startup:${turn.id}`;
    const key = itemKey(turn, id);
    this.spans.set(key, {
      ...this.blankSpan(id, request.seq),
      kind: "startup",
      toolName: "Starting",
      start: from,
      end: turn.start,
      status: "completed",
      endSeq: seq,
    });
    turn.spanKeys.unshift(key);
    turn.start = from;
  }

  private blankSpan(id: string, seq: number): SpanState {
    return {
      id,
      kind: "tool",
      toolName: "",
      detail: "",
      start: 0,
      end: null,
      status: "running",
      taskStatus: null,
      background: false,
      tokens: null,
      agent: null,
      callEnd: null,
      exitCode: null,
      program: null,
      subcommand: null,
      chain: null,
      errorType: null,
      error: null,
      args: null,
      result: null,
      seq,
      endSeq: null,
    };
  }

  private addSpan(turn: TurnState, key: string, span: SpanState): void {
    this.spans.set(key, span);
    turn.spanKeys.push(key);
  }

  private rememberItem(turn: TurnState, id: string): void {
    if ((this.itemTurn.get(id)?.index ?? 0) <= turn.index) this.itemTurn.set(id, turn);
  }

  private addMarker(
    turnId: string | undefined,
    event: TraceEvent,
    marker: Pick<Span, "toolName" | "errorType" | "error" | "status">,
  ): void {
    const turn = this.turnFor(turnId);
    if (!turn) return;
    this.touch(turn, event.seq, event.createdAt);
    const id = `marker:${event.seq}`;
    this.addSpan(turn, itemKey(turn, id), {
      ...this.blankSpan(id, event.seq),
      kind: "error",
      ...marker,
      start: event.createdAt,
      end: event.createdAt,
      endSeq: event.seq,
    });
  }

  /** Approvals, questions, and other forms that wait on the user. */
  private foldInteraction(turnId: string | undefined, interaction: Json, event: TraceEvent): void {
    const interactionId = text(interaction['id']);
    if (!interactionId) return;
    const id = `interaction:${interactionId}`;
    const turn = this.itemTurn.get(id) ?? this.turnFor(turnId);
    if (!turn) return;
    const key = itemKey(turn, id);
    const status = text(interaction['status']);
    // Still waiting: asked, or answered and on its way to the agent.
    const waiting = status === "pending" || status === "resolving";
    const existing = this.spans.get(key);
    if (existing) {
      if (waiting || existing.end !== null) return;
      this.touch(turn, event.seq, event.createdAt);
      existing.end = Math.max(event.createdAt, existing.start);
      existing.endSeq = event.seq;
      existing.status = status === "resolved" ? "completed" : "interrupted";
      existing.errorType = status === "resolved" ? null : "interrupted";
      return;
    }
    if (status !== "pending") return;
    this.touch(turn, event.seq, event.createdAt);
    this.rememberItem(turn, id);
    this.addSpan(turn, key, {
      ...this.blankSpan(id, event.seq),
      kind: "waiting",
      ...describeInteraction(record(interaction['payload']), this.content),
      start: event.createdAt,
    });
  }

  private foldItem(turnId: string | undefined, item: Json, event: TraceEvent): void {
    const id = text(item['id']);
    const type = text(item['type']);
    if (!id || SKIPPED_ITEMS.has(type)) return;
    const explicitParent = text(item['parentToolCallId']) || (turnId && this.turnParent.get(turnId)) || "";
    // Background tasks report completion outside any turn; find their turn
    // through the span itself or the tool call that started it.
    const turn = turnId ? this.turnFor(turnId) : (this.itemTurn.get(id) ?? this.itemTurn.get(explicitParent));
    if (!turn) return;
    this.touch(turn, event.seq, event.createdAt);

    const key = itemKey(turn, id);
    const knownAgentParent = type === "backgroundTask" ? this.agentTaskParent.get(key) : undefined;
    const parent = explicitParent ? itemKey(turn, explicitParent) : knownAgentParent;
    const agentTask =
      type === "backgroundTask" &&
      (AGENT_TASK_TYPES.has(text(item['taskType'])) || knownAgentParent !== undefined);
    if (agentTask && parent) {
      this.rememberItem(turn, id);
      this.agentTaskParent.set(key, parent);
    }
    // A command's own background task, such as a dev server, is not the work
    // of another agent; anything else that ran under a call is.
    if (parent && (type !== "backgroundTask" || agentTask)) {
      this.noteDelegator(parent);
    }

    const activity = Object.hasOwn(ACTIVITY_ITEMS, type) ? ACTIVITY_ITEMS[type] : undefined;
    if (activity !== undefined) {
      this.foldActivity(turn, key, id, activity, parent, event);
      // Only the turn's own agent writes the replies the user reads, and
      // only its thinking is the turn's.
      if (this.content && event.type === "item/completed" && !parent) {
        const written = type === "agentMessage" ? text(item['text']).trim() : thoughtText(item);
        if (written) {
          const kept = { at: event.createdAt, text: scrubTail(written, MAX_REPLY) };
          (type === "agentMessage" ? turn.replies : turn.thoughts).set(id, kept);
        }
      }
      return;
    }
    if (agentTask) {
      if (parent) this.foldSubagentTask(parent, item, event);
      return;
    }
    // Only completions of other background tasks matter; their progress does not.
    if (event.type === "item/backgroundTask/progress") return;

    // A delegation's progress says it is still running, as bb's own timeline reads it.
    const finished = event.type !== "item/started" && event.type !== "item/delegation/progress";
    const existing = this.spans.get(key);
    if (existing) {
      if (type === "commandExecution" && existing.kind === "command") this.renameCommand(key, existing, item);
      if (!finished) return;
      this.finish(key, existing, item, event);
      return;
    }
    const description = describe(item, this.content, this.programs);
    if (description.kind === "command") this.noteCommandLine(key, item);
    if (parent) this.via.set(key, parent);
    const span: SpanState = {
      ...this.blankSpan(id, event.seq),
      ...description,
      start: event.createdAt,
      tokens: this.pendingTokens.get(key) ?? null,
    };
    this.pendingTokens.delete(key);
    if (type === "toolCall") {
      const hint = agentKindIn(record(item['arguments']), this.content);
      if (hint) this.kindHints.set(key, hint);
    }
    this.rememberItem(turn, id);
    this.addSpan(turn, key, span);
    if (this.delegators.has(key)) this.promote(key, span);
    if (finished) this.finish(key, span, item, event);
  }

  /**
   * Takes a command's line from a later event of its row. Some agents, such as
   * OpenCode over ACP, start a command with a placeholder and send its command
   * line once it is known.
   */
  private renameCommand(key: string, span: SpanState, item: Json): void {
    const command = item['command'];
    if (Array.isArray(command) ? command.length === 0 : !text(command).trim()) return;
    const { program, subcommand, chain, detail, args } = describe(item, this.content, this.programs);
    this.noteCommandLine(key, item);
    span.program = program;
    span.subcommand = subcommand;
    span.chain = chain;
    if (!this.content) return;
    span.detail = detail;
    span.args = args;
  }

  /** Something ran under this call, so the call handed work to another agent. */
  private noteDelegator(key: string): void {
    this.delegators.add(key);
    const span = this.spans.get(key);
    if (span) this.promote(key, span);
  }

  /**
   * Turns a tool call into a subagent once something is seen running under
   * it, whatever the provider calls the tool: a forked Skill, OpenCode's
   * `task`, a tool this plugin has never heard of. Its kind comes from its
   * arguments, else it is a plain `subagent`.
   */
  private promote(key: string, span: SpanState): void {
    if (!DELEGATING_KINDS.has(span.kind)) return;
    span.kind = "subagent";
    span.agent = this.kindHints.get(key) ?? SUBAGENT;
    // Its call already returned: that is when the handoff ended.
    if (span.end !== null) span.callEnd = span.end;
  }

  /** Keeps what a command's line says about its exit code, for an event of its row without the line. */
  private noteCommandLine(id: string, item: Json): void {
    const command = item['command'];
    if (Array.isArray(command) ? command.length === 0 : !text(command).trim()) return;
    if (exitOneIsAnswer(unwrapCommand(command), this.programs)) this.answersWithOne.add(id);
    else this.answersWithOne.delete(id);
  }

  /**
   * Whether a command its agent called completed did fail: it exited with a
   * code above 0. Some agents (Grok over ACP) report every command that ran
   * as completed, whatever it exited with; others mark it failed themselves.
   * Exit code 1 from a program that answers with it is no failure.
   */
  private exitedWithFailure(key: string, span: SpanState, item: Json): boolean {
    if (span.kind !== "command" || span.exitCode === null || span.exitCode <= 0) return false;
    this.noteCommandLine(key, item);
    return !(span.exitCode === 1 && this.answersWithOne.has(key));
  }

  private finish(key: string, span: SpanState, item: Json, event: TraceEvent): void {
    const end = Math.max(event.createdAt, span.start);
    if (span.kind === "subagent") span.callEnd ??= end;
    if (span.taskStatus === "running") span.background = true;
    if (span.taskStatus !== "running") {
      span.end = Math.max(span.end ?? end, end);
      span.endSeq = event.seq;
    }
    span.status = completedStatus(item);
    if (typeof item['exitCode'] === "number") span.exitCode = item['exitCode'];
    if (span.status === "completed" && this.exitedWithFailure(key, span, item)) span.status = "failed";
    span.errorType = errorTypeFor(span.status, span.errorType);
    if (!this.content) return;
    // A tool's error text and output are tool output.
    span.error = errorOf(item) ?? span.error;
    const result = scrubValue(item['aggregatedOutput'] ?? item['result'], MAX_RESULT);
    if (result) span.result = result;
  }

  private foldActivity(
    turn: TurnState,
    key: string,
    id: string,
    kind: ActivityKind,
    parent: string | undefined,
    event: TraceEvent,
  ): void {
    const existing = this.activities.get(key);
    const finished = event.type === "item/completed";
    if (parent) this.via.set(key, parent);
    if (existing) {
      if (finished) existing.end = Math.max(event.createdAt, existing.start);
    } else {
      this.activities.set(key, {
        id,
        kind,
        start: event.createdAt,
        end: finished ? event.createdAt : null,
      });
      turn.activityKeys.push(key);
    }
  }

  /** The nearest enclosing subagent, so spans nest only under subagents. */
  private subagentLane(parentToolCallId: string): string | null {
    let cursor = parentToolCallId;
    for (let depth = 0; cursor && depth < 32; depth++) {
      const span = this.spans.get(cursor);
      if (span?.kind === "subagent") return span.id;
      cursor = this.via.get(cursor) ?? "";
    }
    return null;
  }

  /**
   * A subagent's agent task: its tool call can return at once while the agent
   * keeps working in the background, so the task says when it really ends.
   */
  private foldSubagentTask(key: string, item: Json, event: TraceEvent): void {
    const span = this.spans.get(key);
    const completed = event.type === "item/backgroundTask/completed";
    if (span?.taskStatus && span.taskStatus !== "running" && !completed) return;
    this.recordSubagentUsage(key, record(item['usage']));
    if (!span) return;
    if (item['status'] === "pending" && !completed) {
      // Its call already returned, so the agent runs in the background.
      if (span.callEnd !== null) span.background = true;
      span.end = null;
      span.taskStatus = "running";
      return;
    }
    span.end = Math.max(event.createdAt, span.end ?? span.start);
    span.endSeq = event.seq;
    span.taskStatus = completedStatus(item);
  }

  private recordSubagentUsage(spanId: string, usage: Json): void {
    const tokens = usage['totalTokens'];
    if (!spanId || typeof tokens !== "number") return;
    const span = this.spans.get(spanId);
    if (span) span.tokens = tokens;
    else this.pendingTokens.set(spanId, tokens);
  }
}
