/**
 * The synthetic trace `bb sentry-traces test` sends: fixed text and fixed
 * shape, under a new trace id each time, so it can be told apart from real runs.
 */
import { span as otlpSpan, spanIdFor, traceIdFor, type OtlpSpan } from "./core/otlp.js";

const MODEL = "claude-sonnet-4-5";

const messages = (role: "user" | "assistant", content: string) =>
  JSON.stringify([{ role, parts: [{ type: "text", content }] }]);

/**
 * One synthetic request: no thread data, fixed text, a new trace each time.
 * A turn a person started is the trace's root. Its shell call spawns a
 * made-up thread, whose turn hangs under that call and outlives the turn that
 * made it; bb then wakes the first thread, and that turn hangs under the root.
 * The wake-up turn spawns one more made-up thread that stands for one placed
 * in a different trace: the two link to each other instead.
 */
export function syntheticSpans(now: number, nonce: string): { traceId: string; spans: OtlpSpan[] } {
  const traceId = traceIdFor(`test/${nonce}`);
  const linkedTraceId = traceIdFor(`test/${nonce}/linked`);
  const id = (key: string) => spanIdFor(`test/${nonce}/${key}`);
  const conversation = `bb-sentry-traces-test-${nonce}`;
  const agent = "bb-sentry-traces-test";
  const start = now - 6_000;

  /** The attributes every span of one turn carries. */
  const turnAttributes = (suffix: string, cause?: "user" | "spawn" | "system") => ({
    "gen_ai.conversation.id": `${conversation}${suffix}`,
    "gen_ai.agent.name": `${agent}${suffix}`,
    "gen_ai.provider.name": "anthropic",
    "bb.synthetic": true,
    ...(cause ? { "bb.turn.cause": cause } : {}),
  });
  const parent = turnAttributes("", "user");
  const child = { ...turnAttributes("-child", "spawn"), "bb.turn.source": "spawn", "bb.thread.parent_id": conversation };
  const wake = { ...turnAttributes("", "system"), "bb.turn.initiator": "system" };
  // Placed in another trace, as a thread in a workflow run is: no cause.
  const linked = { ...turnAttributes("-linked"), "bb.turn.source": "spawn", "bb.thread.parent_id": conversation };

  const parentInput = messages("user", "Synthetic test prompt from bb sentry-traces.");
  const parentOutput = messages("assistant", "Synthetic test reply.");
  const childInput = messages("user", "Synthetic test prompt for a spawned thread.");
  const childOutput = messages("assistant", "Synthetic test reply from the spawned thread.");
  const wakeInput = messages("user", "Synthetic test notice: the spawned thread finished.");
  const wakeOutput = messages("assistant", "Synthetic test reply to the notice.");

  const turn = (
    key: string,
    parentKey: string | undefined,
    attributes: Record<string, string | boolean>,
    from: number,
    to: number,
    text?: { input: string; output: string },
  ) =>
    otlpSpan({
      traceId,
      spanId: id(key),
      ...(parentKey ? { parentSpanId: id(parentKey) } : {}),
      name: `invoke_agent ${String(attributes["gen_ai.agent.name"])}`,
      start: from,
      end: to,
      attributes: {
        ...attributes,
        "sentry.op": "gen_ai.invoke_agent",
        "gen_ai.operation.name": "invoke_agent",
        "bb.agent.role": "turn",
        "gen_ai.request.model": MODEL,
        "gen_ai.response.model": MODEL,
        ...(text ? { "gen_ai.input.messages": text.input, "gen_ai.output.messages": text.output } : {}),
      },
    });

  /** A model call. Usage goes on one chat span of each turn, so cost is counted once. */
  const chat = (
    key: string,
    turnKey: string,
    attributes: Record<string, string | boolean>,
    from: number,
    to: number,
    text: { input?: string; output?: string },
  ) =>
    otlpSpan({
      traceId,
      spanId: id(key),
      parentSpanId: id(turnKey),
      name: `chat ${MODEL}`,
      client: true,
      start: from,
      end: to,
      attributes: {
        ...attributes,
        "sentry.op": "gen_ai.chat",
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": MODEL,
        "gen_ai.response.model": MODEL,
        "bb.inferred": true,
        ...(text.input ? { "gen_ai.input.messages": text.input } : {}),
        ...(text.output
          ? {
              "gen_ai.usage.input_tokens": 1_200,
              "gen_ai.usage.cache_read.input_tokens": 1_000,
              "gen_ai.usage.output_tokens": 80,
              "gen_ai.usage.total_tokens": 1_280,
              "gen_ai.output.messages": text.output,
            }
          : {}),
      },
    });

  const spawnCall = (
    key: string,
    turnKey: string,
    attributes: Record<string, string | boolean>,
    callId: string,
    from: number,
    to: number,
  ) => ({
    traceId,
    spanId: id(key),
    parentSpanId: id(turnKey),
    name: "execute_tool shell",
    start: from,
    end: to,
    attributes: {
      ...attributes,
      "sentry.op": "gen_ai.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "shell",
      "gen_ai.tool.call.id": callId,
      "process.exit.code": 0,
      "bb.command.program": "bb",
      "bb.command.subcommand": "bb thread spawn",
    },
  });

  return {
    traceId,
    spans: [
      // The turn a person started: the root of the trace.
      turn("turn", undefined, parent, start, start + 3_000, { input: parentInput, output: parentOutput }),
      chat("chat:0", "turn", parent, start, start + 1_000, { input: parentInput }),
      otlpSpan(spawnCall("tool", "turn", parent, `test-${nonce}`, start + 1_000, start + 2_000)),
      // A handoff: the tool call is its record, and the target agent's run nests under it.
      otlpSpan({
        traceId,
        spanId: id("handoff"),
        parentSpanId: id("turn"),
        name: "execute_tool Agent",
        start: start + 2_000,
        end: start + 2_500,
        attributes: {
          ...parent,
          "sentry.op": "gen_ai.execute_tool",
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": "Agent",
          "gen_ai.tool.call.id": `test-${nonce}-handoff`,
          "gen_ai.transfer.target.name": `${agent}-helper`,
          "gen_ai.transfer.mode": "return_to_caller",
        },
      }),
      otlpSpan({
        traceId,
        spanId: id("helper"),
        parentSpanId: id("handoff"),
        name: `invoke_agent ${agent}-helper`,
        start: start + 2_000,
        end: start + 2_500,
        attributes: {
          ...parent,
          "sentry.op": "gen_ai.invoke_agent",
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": `${agent}-helper`,
          "bb.agent.role": "subagent",
        },
      }),
      chat("chat:1", "turn", parent, start + 2_500, start + 3_000, { output: parentOutput }),
      // The spawned thread's first turn: its own conversation, under the call
      // that spawned it, still running after the turn that made it has ended.
      turn("child", "tool", child, start + 1_500, start + 4_500, { input: childInput, output: childOutput }),
      chat("child/chat:0", "child", child, start + 1_500, start + 4_500, { input: childInput, output: childOutput }),
      // The wake-up turn bb started when the spawned thread finished: under the root turn.
      turn("wake", "turn", wake, start + 4_700, now, { input: wakeInput, output: wakeOutput }),
      chat("wake/chat:0", "wake", wake, start + 4_700, start + 5_000, { input: wakeInput }),
      otlpSpan({
        ...spawnCall("wake/tool", "wake", wake, `test-${nonce}-wake`, start + 5_000, start + 5_500),
        links: [
          {
            traceId: linkedTraceId,
            spanId: id("linked"),
            attributes: { "sentry.link.type": "spawned_thread" },
          },
        ],
      }),
      chat("wake/chat:1", "wake", wake, start + 5_500, now, { output: wakeOutput }),
      // A thread placed in a different trace: joined to its caller by links only.
      otlpSpan({
        traceId: linkedTraceId,
        spanId: id("linked"),
        name: `invoke_agent ${agent}-linked`,
        start: start + 5_250,
        end: now,
        attributes: {
          ...linked,
          "sentry.op": "gen_ai.invoke_agent",
          "gen_ai.operation.name": "invoke_agent",
          "bb.agent.role": "turn",
        },
        links: [
          {
            traceId,
            spanId: id("wake/tool"),
            attributes: { "sentry.link.type": "spawn_origin" },
          },
        ],
      }),
    ],
  };
}
