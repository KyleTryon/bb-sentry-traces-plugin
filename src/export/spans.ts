/**
 * Maps a thread's turns to the spans Sentry Agent Monitoring reads:
 *
 *   invoke_agent <agent>          one per turn
 *   ├─ chat <model>               the model's own time, inferred from gaps
 *   ├─ execute_tool <tool>        commands, tool calls, file edits, searches
 *   └─ execute_tool Agent         a handoff to a subagent (gen_ai.transfer.*)
 *       └─ invoke_agent <kind>    the subagent's run, with its own tool calls
 *
 * A turn a person starts is the root of a trace, and the turns it causes, in
 * its own thread and in the threads it spawns or messages, join that trace. A
 * workflow's workers share the workflow run's trace, and a thread a trace
 * provider claims puts its turns in that provider's trace.
 */
import type { PlacedWorkflow } from "./location.js";
import { isToolCall, modelStretches, phaseTime, type ModelStretch } from "../core/breakdown.js";
import {
  MAX_ATTRIBUTE_CHARS,
  span as otlpSpan,
  spanIdFor,
  traceIdFor,
  type AttributeValue,
  type OtlpSpan,
  type SpanLink,
} from "../core/otlp.js";
import {
  providerSpanId,
  providerTraceId,
  traceAttributes,
} from "../integrations/providers/spans.js";
import { providerAgent, sanitizeSharedAttributes } from "../integrations/providers/schema.js";
import { type TraceContext } from "../integrations/providers/types.js";
import { recap, rescrub, scrub, scrubLine } from "../core/scrub/cut.js";
import { checkModel, type Model, type ModelPolicy, NAME_CHECK, providerName } from "../core/model.js";
import { errorCode, identifier, plainId } from "../core/text.js";
import { threadId, type TurnCause } from "../core/trace/cause.js";
import { SUBAGENT } from "../core/trace/describe.js";
import {
  MAX_ARGS,
  MAX_ERROR,
  MAX_INPUT,
  MAX_REPLY,
  MAX_RESULT,
  type Reply,
  type Span,
  type Turn,
} from "../core/trace/types.js";
import { contextAttributes, costAttributes, usageAttributes, type SentryUsage, type UsageReported } from "../core/usage.js";
import {
  type WorkflowContext,
  workflowAttributes,
  workflowCallSpanId,
  workflowTraceId,
} from "../integrations/workflows/ids.js";
import type { ThreadInfo } from "../thread.js";

export interface TurnUsage {
  /** Token usage; null when the provider reports a cost but no tokens. */
  usage: SentryUsage | null;
  /** How many turns the usage covers: more than one when earlier turns were never exported. */
  turns: number;
  /**
   * The provider's own cost in USD for the same stretch, when it reports one.
   * Sent only when there are no tokens, which Sentry would price itself.
   */
  costUsd?: number | null;
}

export interface TurnSpanOptions {
  thread: ThreadInfo;
  captureContent: boolean;
  now: number;
  /** The provider trace the turn belongs to, if any. */
  trace: TraceContext | null;
  /** Set for a workflow worker: its turns hang under its call. */
  workflow?: PlacedWorkflow | null;
  /** Usage for the turns that have one, by turn id. */
  usage: ReadonlyMap<string, TurnUsage>;
  /** What the thread's agent reports of its usage, sent on each turn as `bb.usage.reported`. */
  usageReported?: UsageReported;
  /** Spans of other threads' traces the turn's spans link to, by turn id. */
  links?: ReadonlyMap<string, TurnLinks>;
  /** Where each turn goes that is in no workflow run or provider trace, by turn id. A turn without one is its own trace. */
  places?: ReadonlyMap<string, TurnPlace>;
  /** What vouches for the thread's models: bb's catalog and the `modelIds` setting. The name check alone without. */
  models?: ModelPolicy;
}

/** The trace of a turn of a thread on its own, and the span of that trace it hangs under. */
export interface TurnPlace {
  traceId: string;
  /** The call that sent the turn's prompt, or the turn it follows; null for the trace's root. */
  parentSpanId: string | null;
  /** What started the turn. */
  cause: TurnCause;
  /** The thread whose turn is the trace's root. */
  rootThreadId: string;
}

/** What a turn's spans link to: other threads' turns that it started or messaged, or that started or messaged it. */
export interface TurnLinks {
  /** On the turn's own `invoke_agent` span. */
  turn: SpanLink[];
  /** On a call's `execute_tool` span, by the call's id. */
  calls: ReadonlyMap<string, SpanLink[]>;
}

/**
 * A provider or workflow can set the trace of the turn. The default ID
 * is for a turn at the root of its own request.
 */
export function turnTraceId(
  threadId: string,
  turnId: string,
  trace: TraceContext | null,
  workflow: PlacedWorkflow | null = null,
): string {
  if (trace) return providerTraceId(trace.provider, trace.traceKey);
  if (workflow) return workflow.request?.traceId ?? workflowTraceId(workflow.runId);
  return traceIdFor(`thread/${threadId}/turn/${turnId}`);
}

/** The id of a turn's span: `turn` for its `invoke_agent` span, or a call's id. Any trace the turn is in. */
export function turnSpanId(threadId: string, turnId: string, key: string): string {
  return spanIdFor(`thread/${threadId}/turn/${turnId}/${key}`);
}

/**
 * Error text as sent. With content capture it is scrubbed and capped; without
 * it, only a message that reads as a code (`overloaded_error`) is sent, since
 * any other may hold a path, a command line or a credential.
 */
function errorText(message: string | null, captureContent: boolean): string | null {
  if (!message) return null;
  return captureContent ? scrub(message, MAX_ERROR) : errorCode(message);
}

function messages(
  role: "user" | "assistant",
  texts: readonly string[],
  reasoning: readonly string[] = [],
): string | undefined {
  // Thinking comes first: Sentry shows it as its own row above the text.
  const parts = [
    ...reasoning.filter(Boolean).map((content) => ({ type: "reasoning", content })),
    ...texts.filter(Boolean).map((content) => ({ type: "text", content })),
  ];
  return parts.length > 0 ? JSON.stringify([{ role, parts }]) : undefined;
}

/**
 * The replies, or the thoughts, that fit the cap, newest kept first: the last
 * reply is the answer. Each keeps its end, the way the trace already cut it.
 */
function fitReplies(replies: readonly Reply[], room = MAX_REPLY): string[] {
  const kept: string[] = [];
  for (let index = replies.length - 1; index >= 0 && room > 0; index--) {
    const text = replies[index]?.text;
    if (text === undefined) continue;
    const reply = rescrub(text, room, "end");
    kept.unshift(reply);
    room -= reply.length;
  }
  return kept;
}

/**
 * Messages as JSON no longer than an attribute may be: escaping makes the
 * JSON longer than its text, and a message the attribute cap cuts is no
 * longer JSON. `build` makes the JSON from how much text each part may keep;
 * the first part with room gives way first.
 */
function fitJson(rooms: number[], build: (rooms: readonly number[]) => string | undefined): string | undefined {
  for (;;) {
    const json = build(rooms);
    const over = (json?.length ?? 0) - MAX_ATTRIBUTE_CHARS;
    const index = rooms.findIndex((room) => room > 0);
    if (over <= 0 || index < 0) return over <= 0 ? json : undefined;
    // Each pass takes at least one character of room, so this ends.
    rooms[index] = Math.max(0, rooms[index]! - over);
  }
}

/**
 * The assistant message of the replies and thoughts that fit: thinking gives
 * way first, then the oldest replies, so the answer goes last.
 */
function outputMessages(replies: readonly Reply[], thoughts: readonly Reply[] = []): string | undefined {
  return fitJson([MAX_REPLY, MAX_REPLY], ([thoughtRoom, replyRoom]) =>
    messages("assistant", fitReplies(replies, replyRoom), fitReplies(thoughts, thoughtRoom)),
  );
}

/** The user message of the prompt, its start kept. */
function inputMessages(prompt: string): string | undefined {
  return fitJson([MAX_INPUT], ([room]) => messages("user", [rescrub(prompt, room ?? 0)]));
}

/**
 * The replies, or the thoughts, each model stretch wrote: a reply belongs to the last stretch
 * that started before it finished, so text written between two tool calls
 * goes with the model request that wrote it. One from before every stretch
 * goes with the first.
 */
function repliesByStretch(replies: readonly Reply[], stretches: readonly ModelStretch[]): Reply[][] {
  const groups = stretches.map((): Reply[] => []);
  for (const reply of replies) {
    let index = 0;
    for (const [at, stretch] of stretches.entries()) {
      if (stretch.start > reply.at) break;
      index = at;
    }
    groups[index]?.push(reply);
  }
  return groups;
}

/**
 * The prompts each model stretch read: a prompt goes with the stretch running
 * when the turn accepted it, else the next one to begin, so one steered in
 * mid-turn shows where the agent took it in rather than at the turn's start.
 * One accepted after the last stretch ended goes with that one.
 */
function promptsByStretch(prompts: readonly Reply[], stretches: readonly ModelStretch[]): string[][] {
  const groups = stretches.map((): string[] => []);
  for (const prompt of prompts) {
    const index = stretches.findIndex((stretch) => stretch.end > prompt.at);
    groups[index === -1 ? stretches.length - 1 : index]?.push(prompt.text);
  }
  return groups;
}

function toolSpanName(span: Span): string {
  switch (span.kind) {
    case "waiting":
      return `wait ${span.toolName}`;
    case "startup":
    case "compaction":
    case "error":
      return span.toolName;
    case "command":
    case "tool":
    case "read":
    case "edit":
    case "search":
    case "web":
    case "subagent":
    case "background":
      break;
  }
  return `execute_tool ${span.toolName}`;
}

function sentryOp(span: Span): string {
  switch (span.kind) {
    case "waiting":
      return "bb.wait";
    case "startup":
      return "bb.startup";
    case "compaction":
      return "bb.compaction";
    case "error":
      return "bb.error";
    case "command":
    case "tool":
    case "read":
    case "edit":
    case "search":
    case "web":
    case "subagent":
    case "background":
      break;
  }
  return "gen_ai.execute_tool";
}

/**
 * What the turn came to, for the root `invoke_agent` span only, so a widget
 * reading root spans counts each turn once. All are derived from the spans
 * this turn sends:
 *
 * - `bb.turn.tool_calls`: every `execute_tool` span but subagent handoffs,
 *   whoever made it: the turn's agent, a subagent inside its run, or work
 *   left running in the background. `bb.turn.tool_errors` is those that
 *   failed (not those interrupted), `bb.turn.edits` and `bb.turn.commands`
 *   those that edited a file or ran a command.
 * - `bb.turn.subagents`, `bb.turn.compactions`: subagent runs and compactions.
 * - `bb.turn.model_ms`: the sum of the turn's `chat` spans. A turn with no
 *   model time of its own still gets one `chat` span to carry its usage;
 *   that span stands in for no time, and counts none.
 * - `bb.turn.tool_ms`, `bb.turn.wait_ms`: wall-clock time the turn's own agent
 *   spent in tool calls, and waiting on the user. Parallel calls count once,
 *   and time already counted as waiting is not counted as tools. Background
 *   work and a subagent's own calls run alongside the agent and count for
 *   neither; time spent on a subagent is in none of the three, a question a
 *   subagent asks the user included.
 *
 * None of them uses a `gen_ai.usage.*` or `gen_ai.cost.*` name: Sentry adds
 * those up across a trace, which would count the turn's usage twice.
 */
function turnRollups(turn: Turn, stretches: readonly ModelStretch[], now: number): Record<string, number> {
  let toolCalls = 0;
  let toolErrors = 0;
  let edits = 0;
  let commands = 0;
  let subagents = 0;
  let compactions = 0;
  for (const span of turn.spans) {
    if (span.kind === "subagent") subagents++;
    else if (span.kind === "compaction") compactions++;
    if (!isToolCall(span)) continue;
    toolCalls++;
    if (span.status === "failed") toolErrors++;
    if (span.kind === "edit") edits++;
    if (span.kind === "command") commands++;
  }
  const modelMs = stretches.reduce((total, stretch) => total + Math.max(0, stretch.end - stretch.start), 0);
  return {
    "bb.turn.tool_calls": toolCalls,
    "bb.turn.tool_errors": toolErrors,
    "bb.turn.edits": edits,
    "bb.turn.commands": commands,
    "bb.turn.subagents": subagents,
    "bb.turn.compactions": compactions,
    "bb.turn.model_ms": Math.round(modelMs),
    "bb.turn.tool_ms": Math.round(phaseTime(turn, "tools", now)),
    "bb.turn.wait_ms": Math.round(phaseTime(turn, "waiting", now)),
  };
}

/** Whether a worker's turn started while its workflow call was still running. */
function ranForCall(turn: Turn, workflow: WorkflowContext): boolean {
  const finishedAt = workflow.callFinishedAt ?? null;
  return workflow.callId !== null && (finishedAt === null || turn.start <= finishedAt);
}

/** The spans of one finished or running turn. */
export function turnSpans(turn: Turn, options: TurnSpanOptions): OtlpSpan[] {
  const { thread, trace, captureContent, now } = options;
  const workflow = options.workflow ?? null;
  // A workflow run or a provider's trace holds the turn first; else the request that caused it does.
  const place = trace || workflow ? undefined : options.places?.get(turn.id);
  const traceId = place?.traceId ?? turnTraceId(thread.id, turn.id, trace, workflow);
  // A worker's turns hang under its workflow call; other turns of a trace where its provider says.
  const parentSpanId =
    workflow && workflow.callId
      ? workflowCallSpanId(workflow.runId, workflow.callId)
      : trace
        ? providerSpanId(trace.provider, trace.traceKey, trace.parentKey)
        : (place?.parentSpanId ?? null);
  const id = (key: string) => turnSpanId(thread.id, turn.id, key);
  const links = options.links?.get(turn.id);
  const rootId = id("turn");
  const turnEnd = turn.end ?? Math.max(now, turn.start);
  const agent = providerAgent(trace, captureContent);
  const agentName = agent.name ?? agent.id ?? identifier(thread.providerId) ?? "bb-agent";
  const policy = options.models ?? NAME_CHECK;
  // A model the turn only inherited gives way to the provider's when nothing vouches for it.
  const own = checkModel(turn.model, policy);
  const requested =
    own === null || (own === "withheld" && turn.modelSource !== "request" && trace?.model)
      ? checkModel(trace?.model, policy)
      : own;
  const model = requested === "withheld" ? null : requested;
  const provider = providerName(model, thread.providerId);

  const shared: Record<string, AttributeValue> = {
    // A provider's own attributes first, so they cannot replace this plugin's.
    // Checked again for a context kept from before the check: they land on every span here.
    ...(trace
      ? {
          ...sanitizeSharedAttributes(trace.attributes, captureContent),
          ...traceAttributes(trace, captureContent),
          "bb.agent.id": agent.id,
        }
      : {}),
    ...(workflow ? workflowAttributes(workflow, !trace?.pipeline) : {}),
    "gen_ai.conversation.id": thread.id,
    "bb.thread.id": thread.id,
    // On every span, the chat spans with cost too, so a parent's cost can be
    // summed with its children's: bb.thread.id:X OR bb.thread.parent_id:X.
    "bb.thread.parent_id": thread.parentThreadId,
    "bb.project.id": thread.projectId,
    "bb.provider.id": thread.providerId,
    "bb.turn.id": turn.id,
    "bb.turn.index": turn.index,
    "bb.thread.title": captureContent && thread.title ? scrub(thread.title, 200) : undefined,
    // What the turn was, on every span of it: Sentry's widgets read one span
    // at a time, so cost on a chat span can only be split by what that span
    // itself carries. bb writes these as fixed words; anything that is not a
    // plain word is dropped rather than sent.
    "bb.turn.status": turn.status,
    "bb.turn.initiator": plainId(turn.initiator),
    "bb.turn.source": plainId(turn.source),
    // Why the turn is where it is in its trace, and the thread the trace began in.
    // A turn the worker ran for its workflow call; one typed into the worker thread later has no cause.
    "bb.turn.cause": workflow ? (ranForCall(turn, workflow) ? "workflow" : undefined) : place?.cause,
    "bb.trace.root_thread_id": threadId(place?.rootThreadId ?? workflow?.request?.rootThreadId),
    "bb.permission_mode": plainId(turn.permissionMode),
    "bb.service_tier": plainId(turn.serviceTier),
    "bb.thread.origin": plainId(thread.originKind),
    "bb.thread.hidden": thread.visibility === "hidden" ? true : undefined,
    // Ids and enums only: a provider id or workspace kind that is not a
    // plain identifier could be anything, so it is not sent as written.
    "bb.environment.provider": thread.environmentProviderId
      ? (plainId(thread.environmentProviderId) ?? "custom")
      : undefined,
    "bb.environment.workspace_kind": plainId(thread.workspaceKind) ?? undefined,
  };
  // The model the provider switched to mid-turn is the one that answered from
  // then on. Until then it is the one requested, or for an alias such as
  // `opus` the model the provider reported running when that request ended.
  // Sentry prices the response model, by its bare name.
  const fallback = turn.fallback ? checkModel(turn.fallback.model, policy) : null;
  const fellBack = (end: number) => turn.fallback !== null && end >= turn.fallback.at;
  const before = turn.reports.filter((report) => turn.fallback === null || report.at < turn.fallback.at);
  const concrete = (end: number): Model | null => {
    if (!model?.alias) return model;
    const report = before.filter((each) => each.at <= end).at(-1) ?? before[0];
    const reported = report ? checkModel(report.model, policy) : null;
    return reported && reported !== "withheld" && !reported.alias ? reported : model;
  };
  const answeredBy = (end: number) =>
    fellBack(end) ? (fallback === "withheld" ? null : (fallback?.price ?? null)) : (concrete(end)?.price ?? null);
  // A model was named but nothing vouched for it. Only this flag is sent, never the name.
  const withheld = (end: number) =>
    requested === "withheld" || (fellBack(end) && fallback === "withheld") ? true : undefined;
  const input = captureContent && turn.input ? inputMessages(turn.input) : undefined;
  // The level the turn's own agent was asked to reason at: on its span and its
  // chat spans, where the cost is. A subagent may run at a level of its own,
  // and a tool call has none, so neither claims it.
  const reasoningLevel = plainId(turn.reasoningLevel);

  // The model's own time. bb cannot see individual model requests, so each
  // stretch between tool calls stands in for one.
  const stretches = modelStretches(turn, now);
  // Summed before a stand-in stretch is added below, which is not model time.
  const rollups = turnRollups(turn, stretches, now);
  const turnUsage = options.usage.get(turn.id);
  if (stretches.length === 0 && turnUsage) {
    stretches.push({ start: turn.start, end: turnEnd, phases: ["model"] });
  }
  const prompts = captureContent ? promptsByStretch(turn.prompts, stretches) : [];
  const replies = captureContent ? repliesByStretch(turn.replies, stretches) : [];
  const thoughts = captureContent ? repliesByStretch(turn.thoughts, stretches) : [];
  // The run's output is its answer: the last thing its agent wrote. Each
  // message and each thought goes on the model request that wrote it; with
  // none to carry them, the run keeps them all.
  const runOutput = !captureContent
    ? undefined
    : stretches.length > 0
      ? outputMessages(turn.replies.slice(-1))
      : outputMessages(turn.replies, turn.thoughts);

  // How full the context window got by the turn's end: on the agent's run and on its last model request.
  const context = contextAttributes(turn.context);

  const spans: OtlpSpan[] = [];
  spans.push(
    otlpSpan({
      traceId,
      spanId: rootId,
      parentSpanId,
      name: `invoke_agent ${agentName}`,
      start: turn.start,
      end: turnEnd,
      attributes: {
        ...shared,
        "sentry.op": "gen_ai.invoke_agent",
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agentName,
        "bb.agent.role": "turn",
        ...rollups,
        "gen_ai.request.reasoning.level": reasoningLevel,
        "gen_ai.request.model": model?.id,
        "gen_ai.provider.name": provider,
        "gen_ai.response.model": answeredBy(turnEnd),
        "bb.model.withheld": withheld(turnEnd),
        "bb.model_fallback.reason": turn.fallback?.reason
          ? captureContent
            ? scrubLine(turn.fallback.reason, 200)
            : errorCode(turn.fallback.reason)
          : undefined,
        // A provider's word for it, and a sender read from the prompt's own
        // first line: neither is sent unless it reads as an id.
        "bb.rate_limit.status": plainId(turn.rateLimit?.status),
        "bb.rate_limit.kind": plainId(turn.rateLimit?.kind),
        "bb.rate_limit.overage_status": plainId(turn.rateLimit?.overageStatus),
        "bb.rate_limit.window": plainId(turn.rateLimit?.window?.key),
        "bb.rate_limit.window_status": plainId(turn.rateLimit?.window?.status),
        "bb.rate_limit.resets_in_ms": turn.rateLimit?.window?.resetsInMs ?? undefined,
        ...context,
        "bb.usage.reported": options.usageReported,
        "bb.turn.sender": plainId(turn.sender),
        "bb.turn.running": turn.end === null ? true : undefined,
        "bb.thread.owner_id": thread.lifecycleOwnerThreadId,
        "bb.thread.source_id": plainId(thread.sourceThreadId),
        "bb.thread.origin_plugin": thread.originPluginId,
        "bb.environment.id": thread.environmentId,
        "bb.environment.worktree": thread.isWorktree ?? undefined,
        "bb.host.id": thread.hostId,
        // bb names a branch after the thread's title, which comes from the prompt.
        "bb.environment.branch":
          captureContent && thread.branch ? scrub(thread.branch, 200) : undefined,
        "error.type": turn.status === "failed" ? "turn_failed" : undefined,
        "gen_ai.input.messages": input,
        "gen_ai.output.messages": runOutput,
      },
      error:
        turn.status === "failed"
          ? { message: errorText(turn.error, captureContent) ?? "turn failed" }
          : null,
      links: links?.turn,
    }),
  );

  // The span with the usage goes last: a turn sent in several requests that
  // stops part way has then never sent its usage, so it can go with a later turn.
  let usageSpan: OtlpSpan | null = null;
  for (const [index, stretch] of stretches.entries()) {
    // Usage goes on exactly one span per turn, so cost is counted once.
    const last = index === stretches.length - 1;
    const usage = last ? turnUsage : undefined;
    const chat = otlpSpan({
      traceId,
      spanId: id(`chat:${index}`),
      parentSpanId: rootId,
      name: `chat ${model?.id ?? "unknown"}`,
      client: true,
      start: stretch.start,
      end: stretch.end,
      attributes: {
        ...shared,
        "sentry.op": "gen_ai.chat",
        "gen_ai.operation.name": "chat",
        "gen_ai.request.reasoning.level": reasoningLevel,
        "gen_ai.agent.name": agentName,
        "gen_ai.request.model": model?.id,
        "gen_ai.response.model": answeredBy(stretch.end),
        "bb.model.withheld": withheld(stretch.end),
        "gen_ai.provider.name": provider,
        "bb.inferred": true,
        "bb.phases": stretch.phases.join(","),
        ...(usage?.usage
          ? usageAttributes(usage.usage)
          : typeof usage?.costUsd === "number"
            ? costAttributes(usage.costUsd)
            : {}),
        "bb.usage.turns": usage && usage.turns > 1 ? usage.turns : undefined,
        ...(last ? context : {}),
        // Each prompt goes on the model request that read it; Sentry shows
        // it where the span that carries it starts.
        "gen_ai.input.messages": prompts[index]?.length ? inputMessages(prompts[index].join("\n\n")) : undefined,
        "gen_ai.output.messages": outputMessages(replies[index] ?? [], thoughts[index] ?? []),
      },
    });
    if (usage) usageSpan = chat;
    else spans.push(chat);
  }

  const byId = new Map(turn.spans.map((span) => [span.id, span]));
  for (const span of turn.spans) {
    const isAgent = span.kind === "subagent";
    const isTool = isAgent || isToolCall(span);
    // A call inside a subagent belongs to that subagent, not to the turn's agent.
    const lane = span.parentId ? byId.get(span.parentId) : undefined;
    const caller = lane?.agent ?? agentName;
    const failed = span.status === "failed";
    const end = span.end ?? Math.max(turnEnd, span.start);
    const error = failed ? { message: errorText(span.error, captureContent) ?? span.errorType } : null;
    const state: Record<string, AttributeValue> = {
      "error.type": span.errorType,
      "bb.span.kind": span.kind,
      "bb.span.status": span.status,
      "bb.span.background": span.background || undefined,
      "bb.span.running": span.end === null ? true : undefined,
    };
    // A subagent is a tool call that hands work to another agent: the call is
    // the record of the handoff, and the agent's own run nests under it.
    const callId = isAgent ? id(`${span.id}:call`) : id(span.id);
    spans.push(
      otlpSpan({
        traceId,
        spanId: callId,
        parentSpanId: span.parentId ? id(span.parentId) : rootId,
        name: toolSpanName(span),
        start: span.start,
        end: isAgent ? Math.min(end, span.callEnd ?? end) : end,
        attributes: {
          ...shared,
          ...state,
          "sentry.op": sentryOp(span),
          "gen_ai.operation.name": isTool ? "execute_tool" : undefined,
          "gen_ai.tool.name": isTool ? span.toolName : undefined,
          // bb's id for the call; providers' own call ids do not reach bb's events.
          "gen_ai.tool.call.id": isTool ? span.id : undefined,
          // Agent attribution belongs on agent and tool spans, not on waits or markers.
          "gen_ai.agent.name": isTool ? caller : undefined,
          "gen_ai.transfer.target.name": isAgent ? span.agent : undefined,
          "gen_ai.transfer.mode": isAgent ? "return_to_caller" : undefined,
          // Scrubbed where the trace was built, string by string. Scrubbing
          // their JSON again as text would mistake its quotes for a command's.
          "gen_ai.tool.call.arguments":
            captureContent && isTool && span.args ? recap(span.args, MAX_ARGS) : undefined,
          "gen_ai.tool.call.result":
            captureContent && isTool && span.result ? recap(span.result, MAX_RESULT) : undefined,
          "process.exit.code": span.exitCode ?? undefined,
          // bb saw only the call's end, or its start and end at once: its length is unknown, not instant.
          "bb.span.untimed": isTool && (span.endSeq === span.seq || span.end === span.start) ? true : undefined,
          // A name from the list of known programs, or `other`: never the command line.
          "bb.command.program": span.kind === "command" ? span.program?.name : undefined,
          "bb.command.category": span.kind === "command" ? span.program?.category : undefined,
          // `git commit`: words from the program's fixed list of subcommands, never its arguments.
          "bb.command.subcommand": span.kind === "command" ? (span.subcommand ?? undefined) : undefined,
          // `git add,git commit`: the same vetted words, for every command of the line.
          "bb.command.chain": span.kind === "command" ? (span.chain ?? undefined) : undefined,
          "bb.span.detail": captureContent && span.detail ? scrub(span.detail, 300) : undefined,
        },
        error,
        links: isAgent ? null : links?.calls.get(span.id),
      }),
    );
    if (!isAgent) continue;
    spans.push(
      otlpSpan({
        traceId,
        // The subagent's own calls point at this id.
        spanId: id(span.id),
        parentSpanId: callId,
        name: `invoke_agent ${span.agent ?? SUBAGENT}`,
        start: span.start,
        end,
        attributes: {
          ...shared,
          ...state,
          "sentry.op": "gen_ai.invoke_agent",
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": span.agent ?? SUBAGENT,
          "bb.agent.role": "subagent",
          // Its own level is not recorded, and may not be the turn's: none is
          // claimed, not even one a trace provider shares across its spans.
          "gen_ai.request.reasoning.level": undefined,
          // Not `tokens`: Sentry's default data scrubbing drops a key with that in it.
          "bb.subagent.usage.total": span.tokens ?? undefined,
        },
        error,
      }),
    );
  }
  if (usageSpan) spans.push(usageSpan);
  return spans;
}
