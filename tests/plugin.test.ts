import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spanIdFor, traceIdFor, type OtlpSpan } from "../src/core/otlp.js";
import { RETRY_BASE_MS } from "../src/export/constants.js";
import { attr, eventsList, History, SECRETS, withheldOnWire } from "./helpers.js";
import {
  agentTurns,
  backgroundTurn,
  CLAUDE_TOTAL,
  disposeHosts,
  exportedSpans,
  KEY,
  must,
  names,
  P,
  setup,
  THREAD,
  turnIndexes,
  turnOf,
} from "./host.js";

afterEach(disposeHosts);

describe("configuration", () => {
  it("says how to clear the notice, and checks a DSN changed later", async () => {
    const { harness } = await setup();
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
    await harness.behavior.setSettings({ dsn: "" });
    expect(harness.inspection.needsConfigurationMessages.at(-1)).toContain("No DSN is set.");
    expect(harness.inspection.needsConfigurationMessages.at(-1)).toContain("bb plugin reload sentry-traces");
  });

  it("refuses a DSN that cannot send when it is saved, without echoing its key", async () => {
    const { harness } = await setup();
    await expect(harness.behavior.setSettings({ dsn: "not a url" })).rejects.toThrow(/The DSN is not a URL\./);
    const noProject = harness.behavior.setSettings({ dsn: "https://KEY-TEXT-heron@o1.ingest.sentry.io/" });
    await expect(noProject).rejects.toThrow(/does not end with a project id/);
    await expect(noProject).rejects.not.toThrow(/KEY-TEXT-heron/);
  });

  it.each([
    ["my laptop", /spaces or slashes/],
    ["dev/kyle", /spaces or slashes/],
    ["None", /None/],
    ["x".repeat(65), /at most 64/],
  ])("refuses %j as an environment, as Sentry would", async (environment, message) => {
    const { harness } = await setup();
    await expect(harness.behavior.setSettings({ environment })).rejects.toThrow(message);
    await harness.behavior.setSettings({ environment: " laptop " });
  });

  it("sends nothing of a thread whose project is not sent, and reads none of it", async () => {
    const { harness, history, emit, sent } = await setup({ settings: { excludedProjects: "proj_x, proj_1" } });
    history.turn();
    await emit("thread.active");
    await emit("thread.idle");
    expect(sent).toHaveLength(0);
    expect(harness.inspection.sdk.callsTo("threads.events.list")).toHaveLength(0);
    await expect(harness.behavior.setSettings({ excludedProjects: "proj_1 ../secret" })).rejects.toThrow(
      /Not a project id: \.\.\/secret/,
    );
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toContain("projects not sent: proj_x, proj_1");
  });

  it("reports needs-configuration until a DSN is set, and sends nothing", async () => {
    const { harness, history, emit, sent } = await setup({ settings: { dsn: "" } });
    expect(harness.inspection.needsConfigurationMessages[0]).toContain("No DSN is set.");
    history.turn();
    await emit("thread.idle");
    expect(sent).toHaveLength(0);
  });

  it("names command spans after programs from the setting, and refuses names that are not plain", async () => {
    const { harness, history, emit, spans } = await setup({ settings: { commandPrograms: "deploy-acme-prod.sh" } });
    await expect(harness.behavior.setSettings({ commandPrograms: "ok-tool, ./bin/x.sh" })).rejects.toThrow(
      /Not a plain program name: "\.\/bin\/x\.sh"/,
    );
    history.turn();
    await emit("thread.idle");
    const command = must(
      spans().find((span) => attr(span, "bb.span.kind") === "command"),
      "command span",
    );
    expect(attr(command, "bb.command.program")).toBe("deploy-acme-prod.sh");
    expect(attr(command, "bb.command.category")).toBe("custom");
  });

  it("sends nothing while disabled, and reads no thread", async () => {
    const { harness, history, emit, sent } = await setup({ settings: { enabled: false } });
    history.turn();
    await emit("thread.active");
    await emit("thread.idle");
    expect(sent).toHaveLength(0);
    expect(harness.inspection.sdk.callsTo("threads.events.list")).toHaveLength(0);
  });
});

describe("exporting a thread", () => {
  it("sends a finished turn as one trace of agent, model and tool spans", async () => {
    const { history, emit, sent, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");

    expect(sent).toHaveLength(1);
    expect(must(sent[0], "request").url).toContain("/api/4500000000000001/integration/otlp/v1/traces");
    const all = spans();
    expect(new Set(all.map((span) => span.traceId)).size).toBe(1);
    // The chat span that carries the turn's usage goes last.
    expect(names(all)).toEqual([
      "invoke_agent claude-code",
      "chat claude-fable-5-2",
      "chat claude-fable-5-2",
      "execute_tool shell",
      "execute_tool mcp__docs__search",
      "execute_tool Read",
      "chat claude-fable-5-2",
    ]);
    expect(attr(all.at(-1)!, "gen_ai.usage.input_tokens")).toBeDefined();

    const agent = must(all[0], "agent span");
    const rest = all.slice(1);
    expect(agent.parentSpanId).toBeUndefined();
    expect(attr(agent, "sentry.op")).toBe("gen_ai.invoke_agent");
    expect(attr(agent, "gen_ai.operation.name")).toBe("invoke_agent");
    expect(attr(agent, "gen_ai.agent.name")).toBe("claude-code");
    expect(attr(agent, "gen_ai.request.model")).toBe("claude-fable-5-2");
    expect(attr(agent, "gen_ai.provider.name")).toBe("anthropic");
    expect(attr(agent, "gen_ai.request.reasoning.level")).toBe("high");
    for (const span of all) {
      expect(attr(span, "gen_ai.conversation.id")).toBe(THREAD);
      if (span !== agent) expect(span.parentSpanId).toBe(agent.spanId);
    }
    const tool = rest.find((span) => span.name === "execute_tool shell")!;
    expect(attr(tool, "gen_ai.operation.name")).toBe("execute_tool");
    expect(attr(tool, "gen_ai.tool.name")).toBe("shell");
    expect(attr(tool, "process.exit.code")).toBe(0);
    expect(attr(tool, "gen_ai.tool.call.id")).toBe("turn-1-c1");
    const chat = rest.find((span) => span.name.startsWith("chat"))!;
    expect(attr(chat, "gen_ai.operation.name")).toBe("chat");
    expect(attr(chat, "bb.inferred")).toBe(true);
    // bb records no other answering model, so the requested one answered.
    expect(attr(chat, "gen_ai.response.model")).toBe("claude-fable-5-2");
    // OpenTelemetry's kinds: a model request is a client span, the rest internal.
    expect([agent.kind, chat.kind, tool.kind]).toEqual([1, 3, 1]);
  });

  it("puts the turn's token usage on exactly one span, in Sentry's convention", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");

    const withUsage = spans().filter(
      (span) => attr(span, "gen_ai.usage.input_tokens") !== undefined,
    );
    expect(withUsage).toHaveLength(1);
    expect(must(withUsage[0], "span with usage").name).toBe("chat claude-fable-5-2");
    // Input includes the cached tokens Claude Code reports separately.
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.input_tokens")).toBe(10_100);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.cache_read.input_tokens")).toBe(9_000);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.cache_creation.input_tokens")).toBe(1_000);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.output_tokens")).toBe(900);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.total_tokens")).toBe(11_000);
  });

  it("sends an agent's own cost when it reports no tokens, once per stretch", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.cost(0.25);
    await emit("thread.idle");
    history.turn();
    history.cost(0.4);
    await emit("thread.idle");

    const costs = spans()
      .map((span) => attr(span, "gen_ai.cost.total_tokens"))
      .filter((value) => value !== undefined);
    expect(costs).toHaveLength(2);
    expect(costs[0]).toBeCloseTo(0.25);
    expect(costs[1]).toBeCloseTo(0.15);
    expect(spans().some((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined)).toBe(false);
  });

  it("does not charge a long thread's first turn sent with the cost of its history", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    // 4 + 2 × 19,990 events: with the turns around it, more than one read takes.
    h.request("req-big").start("big", "req-big");
    for (let index = 0; index < 19_990; index++) {
      h.item("big", { type: "commandExecution", id: `b${index}`, command: "ls" }, 1);
    }
    h.complete("big");
    h.cost(12.4);
    await emit("thread.active");
    h.turn();
    h.cost(12.55);
    await emit("thread.idle");

    const costs = spans()
      .map((span) => attr(span, "gen_ai.cost.total_tokens"))
      .filter((value) => value !== undefined);
    expect(costs).toHaveLength(1);
    expect(costs[0]).toBeCloseTo(0.15);
  }, 30_000);

  it("sends no cost in another currency, and none beside token usage", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.cost(3, "EUR");
    await emit("thread.idle");
    history.turn();
    history.usage(CLAUDE_TOTAL);
    history.cost(1);
    await emit("thread.idle");

    expect(spans().some((span) => attr(span, "gen_ai.cost.total_tokens") !== undefined)).toBe(false);
  });

  it("charges each later turn only with what it added", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    history.turn();
    history.usage({ ...CLAUDE_TOTAL, totalTokens: 11_700, inputTokens: 300, outputTokens: 1_400 });
    await emit("thread.idle");

    const inputs = spans()
      .map((span) => attr(span, "gen_ai.usage.input_tokens"))
      .filter((value) => value !== undefined);
    expect(inputs).toEqual([10_100, 200]);
  });

  it("charges a turn with all of a total that started over", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    // bb restarted: the session's total counts from 0 again.
    history.turn();
    history.usage({ ...CLAUDE_TOTAL, totalTokens: 1_700, inputTokens: 20, cachedInputTokens: 1_500, cacheReadInputTokens: 1_400, cacheWriteInputTokens: 100, outputTokens: 180 });
    await emit("thread.idle");

    const inputs = spans()
      .map((span) => attr(span, "gen_ai.usage.input_tokens"))
      .filter((value) => value !== undefined);
    expect(inputs).toEqual([10_100, 1_520]);
  });

  it("prices a turn bb starts without a prompt with the thread's model, across exports", async () => {
    const { history, emit, spans } = await setup();
    await emit("thread.active");
    history.turn({ model: "claude-opus-5-5" });
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    // The agent wakes when its background work finishes: no request of its own.
    history.wait(60_000).start("turn-woken");
    history.item("turn-woken", { type: "agentMessage", id: "woken-m1", text: SECRETS.reply }, 600);
    history.complete("turn-woken");
    history.usage({ ...CLAUDE_TOTAL, totalTokens: 12_000, cachedInputTokens: 10_900, cacheReadInputTokens: 9_900, outputTokens: 1_000 });
    await emit("thread.idle");

    const usageSpans = spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(usageSpans.map((span) => attr(span, "gen_ai.request.model"))).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
    expect(usageSpans.map((span) => attr(span, "bb.turn.id"))).toEqual(["turn-1", "turn-woken"]);
  });

  it("does not charge a first exported turn with the history of an older thread", async () => {
    const { history, emit, spans } = await setup();
    history.turn();
    history.turn();
    history.usage(CLAUDE_TOTAL);
    // The plugin never saw this thread start, so it has no total to subtract from.
    await emit("thread.idle");
    expect(names(spans())[0]).toBe("invoke_agent claude-code");
    expect(spans().some((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined)).toBe(
      false,
    );
    // Only the newest turn goes out when the plugin is first turned on.
    expect(spans().filter((span) => span.name.startsWith("invoke_agent"))).toHaveLength(1);
    expect(attr(must(spans()[0], "first span"), "bb.turn.index")).toBe(2);
  });

  it("sends each turn once, and reads only new events the next time", async () => {
    const { harness, history, emit, sent, spans } = await setup();
    history.turn();
    await emit("thread.idle");
    await emit("thread.idle");
    await emit("thread.failed");
    expect(sent).toHaveLength(1);

    history.turn();
    const firstNewSeq = history.events.find((event) => event.type === "client/turn/requested" && event.seq > 3)!.seq;
    await emit("thread.idle");
    expect(sent).toHaveLength(2);
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.index"))).toEqual([1, 2]);
    // Two turns, two traces, one conversation.
    expect(new Set(agents.map((span) => span.traceId)).size).toBe(2);
    expect(new Set(agents.map((span) => span.spanId)).size).toBe(2);

    const reads = harness.inspection.sdk
      .callsTo("threads.events.list")
      .map((args) => (args[0] as { afterSeq?: string }).afterSeq)
      .filter((afterSeq) => afterSeq !== undefined);
    expect(Number(reads.at(-1))).toBe(firstNewSeq - 1);
  });

  it("does not count a queued prompt's wait as startup when the turn before was sent earlier", async () => {
    const { history: h, emit, spans } = await setup();
    h.request("req-1").wait(50).start("t1", "req-1");
    h.wait(1_000).request("req-2");
    h.wait(20_000);
    h.item("t1", { type: "agentMessage", id: "m1", text: "x" }, 100);
    h.complete("t1");
    h.start("t2", "req-2");
    // Exported while the queued turn runs, so the next export begins inside it.
    await emit("thread.idle");
    h.item("t2", { type: "agentMessage", id: "m2", text: "y" }, 100);
    h.complete("t2");
    await emit("thread.idle");
    expect(spans().filter((span) => span.name === "Starting")).toEqual([]);
    const second = must(
      spans().filter((span) => span.name.startsWith("invoke_agent"))[1],
      "second agent span",
    );
    const ms = Number((BigInt(second.endTimeUnixNano) - BigInt(second.startTimeUnixNano)) / 1_000_000n);
    expect(ms).toBeLessThan(1_000);
  });

  it("starts a long thread at its newest turn, not at the end of its first read", async () => {
    const { history: h, emit, spans } = await setup();
    // Ten turns of 2,100 calls each: more events than one export reads at once.
    for (let turn = 1; turn <= 10; turn++) {
      h.request(`req-${turn}`).start(`t${turn}`, `req-${turn}`);
      for (let index = 0; index < 2_100; index++) {
        h.item(`t${turn}`, { type: "commandExecution", id: `t${turn}-c${index}`, command: "ls" }, 1);
      }
      h.complete(`t${turn}`);
    }
    h.turn();
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.index"))).toEqual([11]);
  }, 30_000);

  it("keeps a queued prompt's model for the turn that later runs it", async () => {
    const { history, emit, spans } = await setup();
    history.request("req-a", "first", "model-a").start("turn-a", "req-a");
    // Sent while the first turn is still running.
    history.request("req-b", "second", "model-b");
    history.complete("turn-a");
    await emit("thread.idle");
    history.start("turn-b", "req-b").complete("turn-b");
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "gen_ai.request.model"))).toEqual(["model-a", "model-b"]);
    expect(agents.map((span) => attr(span, "bb.turn.index"))).toEqual([1, 2]);
  });

  it("reports a subagent as a tool call that hands work to another agent", async () => {
    const { history, emit, spans } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.push(
      "item/started",
      {
        item: {
          type: "toolCall",
          id: "agent-1",
          tool: "Agent",
          arguments: { description: SECRETS.label, subagent_type: "Explore" },
          status: "pending",
        },
      },
      "turn-1",
    );
    history.push("turn/started", { parentToolCallId: "agent-1" }, "sub-turn");
    history.item("sub-turn", { type: "commandExecution", id: "sub-cmd", command: "ls" }, 200);
    history.push("turn/completed", { status: "completed" }, "sub-turn");
    history.push(
      "item/completed",
      { item: { type: "toolCall", id: "agent-1", tool: "Agent", arguments: {}, status: "completed" } },
      "turn-1",
    );
    history.complete("turn-1");
    await emit("thread.idle");

    const root = must(spans()[0], "root span");
    const call = spans().find((span) => span.name === "execute_tool Agent")!;
    const agent = spans().find((span) => span.name === "invoke_agent Explore")!;
    const inner = spans().find((span) => span.name === "execute_tool shell")!;
    // The tool call is the handoff; no separate handoff span exists.
    expect(call.parentSpanId).toBe(root.spanId);
    expect(attr(call, "gen_ai.operation.name")).toBe("execute_tool");
    expect(attr(call, "gen_ai.tool.name")).toBe("Agent");
    expect(attr(call, "gen_ai.tool.call.id")).toBe("agent-1");
    expect(attr(call, "gen_ai.transfer.target.name")).toBe("Explore");
    expect(attr(call, "gen_ai.transfer.mode")).toBe("return_to_caller");
    expect(attr(call, "gen_ai.agent.name")).toBe("claude-code");
    // The target agent's run nests under the call, and its own calls under it.
    expect(agent.parentSpanId).toBe(call.spanId);
    expect(attr(agent, "gen_ai.operation.name")).toBe("invoke_agent");
    expect(attr(agent, "gen_ai.agent.name")).toBe("Explore");
    expect(inner.parentSpanId).toBe(agent.spanId);
    expect(attr(inner, "gen_ai.agent.name")).toBe("Explore");
    expect(attr(inner, "gen_ai.transfer.mode")).toBeUndefined();
    expect(spans().some((span) => attr(span, "sentry.op") === "gen_ai.handoff")).toBe(false);
    expect(JSON.stringify(spans())).not.toContain(SECRETS.label);
  });

  it("keeps gen_ai attributes off spans that are not agent, model or tool spans", async () => {
    const { history, emit, spans } = await setup();
    history.request("req-1");
    // A slow start becomes a startup span.
    history.wait(2_000).start("turn-1", "req-1");
    history.push(
      "system/interaction/lifecycle",
      { interaction: { id: "q1", status: "pending", payload: { kind: "user_question" } } },
      "turn-1",
    );
    history.wait(5_000);
    history.push(
      "system/interaction/lifecycle",
      { interaction: { id: "q1", status: "resolved", payload: { kind: "user_question" } } },
      "turn-1",
    );
    history.complete("turn-1");
    await emit("thread.idle");
    const others = spans().filter((span) => !String(attr(span, "sentry.op")).startsWith("gen_ai."));
    expect(names(others)).toEqual(["Starting", "wait Question"]);
    for (const span of others) {
      expect(attr(span, "gen_ai.agent.name")).toBeUndefined();
      expect(attr(span, "gen_ai.operation.name")).toBeUndefined();
      // Sentry shows no description for these unless one is sent.
      expect(attr(span, "sentry.description")).toBe(span.name);
      expect(attr(span, "gen_ai.conversation.id")).toBe(THREAD);
    }
  });

  it("marks a failed turn and failed tool calls as errors", async () => {
    const { history, emit, spans } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "false" }, 100, {
      status: "failed",
      exitCode: 2,
      error: SECRETS.toolError,
    });
    history.complete("turn-1", "failed", "overloaded_error");
    await emit("thread.failed");
    const agent = must(spans()[0], "agent span");
    expect(agent.status).toEqual({ code: 2, message: "overloaded_error" });
    const tool = spans().find((span) => span.name === "execute_tool shell")!;
    expect(tool.status.code).toBe(2);
    expect(attr(tool, "error.type")).toBe("tool_error");
    expect(attr(tool, "process.exit.code")).toBe(2);
    expect(JSON.stringify(tool)).not.toContain(SECRETS.toolError);
  });

  it("sends the newest turn of a long thread when the read ends right after it", async () => {
    const { history: h, emit, spans } = await setup();
    // 4 + 2 × 19,998 = 40,000 events: exactly one read, ending at the turn's end.
    h.request("req-1").start("t1", "req-1");
    for (let index = 0; index < 19_998; index++) {
      h.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 1);
    }
    h.complete("t1");
    for (let index = 0; index < 5; index++) {
      h.push("thread/contextWindowUsage/updated", { contextWindowUsage: { usedTokens: index } });
    }
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.id"))).toEqual(["t1"]);
  }, 30_000);

  it.each(["local_agent", "local_subagent"])(
    "waits for a background subagent (%s) that outlives its turn, then sends its real end",
    async (taskType) => {
      const { bb, history, emit, tick, clock, spans } = await setup();
      history.request("req-1").start("turn-1", "req-1");
      const agentCall = {
        type: "toolCall",
        id: "agent-1",
        tool: "Agent",
        arguments: { subagent_type: "Explore", run_in_background: true },
      };
      history.push("item/started", { item: { ...agentCall, status: "pending" } }, "turn-1");
      history.push("turn/started", { parentToolCallId: "agent-1" }, "sub-turn");
      history.push("item/completed", { item: { ...agentCall, status: "completed" } }, "turn-1");
      const task = { type: "backgroundTask", id: "task-1", taskType, parentToolCallId: "agent-1" };
      history.push("item/backgroundTask/progress", { item: { ...task, status: "pending" } }, "turn-1");
      history.complete("turn-1");
      await emit("thread.idle");
      expect(spans()).toHaveLength(0);
      expect(await bb.storage.kv.get(`retry:${THREAD}`)).toMatchObject({ attempts: 0 });

      history.wait(60_000);
      history.item("sub-turn", { type: "commandExecution", id: "sub-cmd", command: "ls" }, 200);
      history.push("turn/completed", { status: "completed" }, "sub-turn");
      const done = history.push("item/backgroundTask/completed", {
        item: { ...task, status: "completed", usage: { totalTokens: 1_234 } },
      });
      clock.now += 20 * 60_000;
      await tick();

      const agent = spans().find((span) => span.name === "invoke_agent Explore")!;
      expect(agent).toBeDefined();
      expect(attr(agent, "bb.span.running")).toBeUndefined();
      expect(attr(agent, "bb.span.status")).toBe("completed");
      expect(attr(agent, "bb.subagent.usage.total")).toBe(1_234);
      expect(Number(agent.endTimeUnixNano)).toBe(done.createdAt * 1_000_000);
      expect(spans().some((span) => span.name === "execute_tool Background")).toBe(false);
      expect(await bb.storage.kv.list("retry:")).toEqual([]);
    },
  );

  it("sends a turn whose background subagent never reports back once the wait is over", async () => {
    const { history, emit, tick, clock, spans } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    const agentCall = { type: "toolCall", id: "agent-1", tool: "Agent", arguments: { run_in_background: true } };
    history.push("item/started", { item: { ...agentCall, status: "pending" } }, "turn-1");
    history.push("item/completed", { item: { ...agentCall, status: "completed" } }, "turn-1");
    const task = { type: "backgroundTask", id: "task-1", taskType: "local_agent", parentToolCallId: "agent-1" };
    history.push("item/backgroundTask/progress", { item: { ...task, status: "pending" } }, "turn-1");
    history.complete("turn-1");
    await emit("thread.idle");
    expect(spans()).toHaveLength(0);
    clock.now += 3 * 60 * 60_000;
    await tick();
    const agent = spans().find((span) => span.name === "invoke_agent subagent")!;
    expect(attr(agent, "bb.span.running")).toBe(true);
  });

  it("keeps a long thread's newest turn when it waits after the catch-up read", async () => {
    const { history: h, emit, tick, clock, spans } = await setup();
    // 4 + 2 × 19,991 events, then the 8 of a waiting turn: 39,994, then 10 more.
    h.request("req-1").start("t1", "req-1");
    for (let index = 0; index < 19_991; index++) {
      h.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 1);
    }
    h.complete("t1");
    const finish = backgroundTurn(h, "t2");
    for (let index = 0; index < 10; index++) {
      h.push("thread/contextWindowUsage/updated", { contextWindowUsage: { usedTokens: index } });
    }
    await emit("thread.idle");
    expect(spans()).toHaveLength(0);
    finish();
    clock.now += 20 * 60_000;
    await tick();
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.filter((span) => attr(span, "bb.turn.id") === "t2")).not.toHaveLength(0);
    expect(agents.some((span) => attr(span, "bb.turn.id") === "t1")).toBe(false);
    const sub = agents.find((span) => span.name === "invoke_agent Explore")!;
    expect(attr(sub, "bb.span.status")).toBe("completed");
  }, 30_000);

  it("reads on past an old turn when a later turn fills the rest of the read", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    // 4 + 2 × 19,990 events: more than the rest of the first read, less than a whole read.
    h.request("req-big").start("big", "req-big");
    for (let index = 0; index < 19_990; index++) {
      h.item("big", { type: "commandExecution", id: `b${index}`, command: "ls" }, 1);
    }
    h.complete("big");
    h.turn();
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.id"))).toEqual(["turn-2"]);
  }, 30_000);

  it("sends the turns after a waiting turn at once, and the waiting turn when it is done", async () => {
    const { history, emit, tick, clock, spans } = await setup();
    const finish = backgroundTurn(history, "slow");
    await emit("thread.idle");
    for (let turn = 0; turn < 30; turn++) {
      history.turn();
      await emit("thread.idle");
    }
    expect(agentTurns(spans())).toEqual(Array.from({ length: 30 }, (_, index) => index + 2));
    finish();
    clock.now += 20 * 60_000;
    await tick();
    const all = agentTurns(spans());
    expect(all).toHaveLength(31);
    expect(new Set(all).size).toBe(31);
    expect(all.at(-1)).toBe(1);
  }, 30_000);

  it("keeps a waiting turn's tokens off the turns sent before it", async () => {
    const { history, emit, tick, clock, spans } = await setup();
    await emit("thread.active");
    history.turn();
    await emit("thread.idle");
    // Two turns go out together; the second waits on its subagent.
    history.turn();
    const finish = backgroundTurn(history, "slow");
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    const usageOf = () => spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(agentTurns(spans())).toEqual([1, 2]);
    expect(usageOf()).toHaveLength(0);

    finish();
    clock.now += 20 * 60_000;
    await tick();
    expect(usageOf()).toHaveLength(1);
    expect(attr(must(usageOf()[0], "span with usage"), "bb.turn.id")).toBe("slow");
    expect(attr(must(usageOf()[0], "span with usage"), "gen_ai.usage.input_tokens")).toBe(10_100);
    // Turn 1 exported before any usage arrived, turn 2 went out while `slow` waited, and `slow` carries the total for all 3.
    expect(attr(must(usageOf()[0], "span with usage"), "bb.usage.turns")).toBe(3);
  });

  it("sends a new thread's first usage when its first export has to be retried", async () => {
    let status = 503;
    const { history, emit, tick, clock, spans } = await setup({ respond: () => status });
    // The thread was never seen starting, and its first prompt is not its first event.
    history.push("thread/started", {});
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    expect(spans()).toHaveLength(0);
    status = 200;
    clock.now += 2 * 60_000;
    await tick();
    const withUsage = spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(withUsage).toHaveLength(1);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.input_tokens")).toBe(10_100);
  });

  it("sends a long thread's newest finished turn when the turn after it never finishes", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    h.request("req-open").start("open", "req-open");
    for (let index = 0; index < 20_000; index++) {
      h.item("open", { type: "commandExecution", id: `o${index}`, command: "ls" }, 1);
    }
    await emit("thread.failed");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.id"))).toEqual(["turn-1"]);
  }, 30_000);

  it("sends a turn longer than one read, and the turns after it", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    await emit("thread.idle");
    turnOf(h, "long", 20_000);
    h.turn();
    await emit("thread.idle");
    expect(turnIndexes(spans())).toEqual([1, 2, 3]);
    expect(spans().filter((span) => attr(span, "bb.turn.id") === "long").length).toBeGreaterThan(20_000);
  }, 60_000);

  it("starts a thread never sent before at its newest turn, past a turn longer than one read", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    turnOf(h, "long", 20_000);
    h.turn();
    h.turn();
    await emit("thread.idle");
    expect(turnIndexes(spans())).toEqual([4]);
    h.turn();
    await emit("thread.idle");
    expect(turnIndexes(spans())).toEqual([4, 5]);
  }, 60_000);

  it("sends a first turn's usage from a state that never read a total", async () => {
    const { bb, history, emit, spans } = await setup();
    // As left by a first export that failed before this state recorded what it knew.
    await bb.storage.kv.set(`thread:${THREAD}`, {
      sentTurn: 0,
      resumeSeq: 0,
      turnsBefore: 0,
      usage: null,
      usageKnown: false,
      partial: null,
      updatedAt: 0,
    });
    history.turn();
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    const withUsage = spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(withUsage).toHaveLength(1);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.input_tokens")).toBe(10_100);
  });

  it("reads on after a turn longer than one read without waiting for the thread's next event", async () => {
    const { bb, history: h, emit, tick, spans } = await setup();
    h.turn();
    await emit("thread.idle");
    turnOf(h, "long", 20_000);
    // Too long to end in the page the long turn ends in.
    turnOf(h, "after", 150);
    await emit("thread.idle");
    expect(turnIndexes(spans())).toEqual([1, 2]);
    await tick();
    expect(turnIndexes(spans())).toEqual([1, 2, 3]);
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
  }, 60_000);

  it("starts a thread never sent before at its newest turn when a long turn ends its read exactly", async () => {
    const { history: h, emit, spans } = await setup();
    h.turn();
    // 4 + 2 × 19,998 events: read from its own start, this turn ends on the read's last
    // event, so the read shows no later turn although one has finished.
    turnOf(h, "long", 19_998);
    // Long enough that the first read, from the thread's start, is cut short too.
    turnOf(h, "after", 150);
    h.turn();
    await emit("thread.idle");
    expect(turnIndexes(spans())).toEqual([4]);
  }, 60_000);
});

describe("content capture", () => {
  it("is off by default: no prompt, reply, command, argument, output, path or title is sent", async () => {
    const { history, emit, sent } = await setup();
    history.turn();
    await emit("thread.idle");
    const body = JSON.stringify(sent);
    for (const secret of Object.values(SECRETS)) expect(body).not.toContain(secret);
  });

  it("sends scrubbed messages and tool content when turned on", async () => {
    const { history, emit, spans } = await setup({ settings: { captureContent: true } });
    history.request("req-1", `${SECRETS.prompt} with ghp_abcdefghijklmnopqrstuvwxyz0123`);
    history.start("turn-1", "req-1");
    history.item(
      "turn-1",
      { type: "commandExecution", id: "c1", command: SECRETS.command },
      100,
      { exitCode: 0, aggregatedOutput: SECRETS.output },
    );
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply }, 100);
    history.complete("turn-1");
    await emit("thread.idle");

    const agent = must(spans()[0], "agent span");
    const input: unknown = JSON.parse(String(attr(agent, "gen_ai.input.messages")));
    expect(input).toEqual([
      { role: "user", parts: [{ type: "text", content: `${SECRETS.prompt} with [redacted]` }] },
    ]);
    expect(JSON.parse(String(attr(agent, "gen_ai.output.messages")))).toEqual([
      { role: "assistant", parts: [{ type: "text", content: SECRETS.reply }] },
    ]);
    expect(attr(agent, "bb.thread.title")).toBe(SECRETS.title);
    const tool = spans().find((span) => span.name === "execute_tool shell")!;
    expect(attr(tool, "gen_ai.tool.call.arguments")).toBe("deploy-acme-prod.sh --token [redacted]");
    expect(attr(tool, "gen_ai.tool.call.result")).toBe(SECRETS.output);
  });

  it("puts a prompt accepted mid-turn on the model request that took it in, and all of them on the run", async () => {
    const { history: h, emit, spans } = await setup({ settings: { captureContent: true } });
    h.request("r1", "FIRST PROMPT").start("t1", "r1");
    h.wait(2_000);
    h.item("t1", { type: "commandExecution", id: "c1", command: "ls" }, 500, { exitCode: 0 });
    h.wait(2_000);
    h.request("r2", "ANSWER");
    h.push("turn/input/accepted", { clientRequestId: "r2" }, "t1");
    h.wait(1_000);
    h.item("t1", { type: "commandExecution", id: "c2", command: "ls" }, 500, { exitCode: 0 });
    h.wait(2_000);
    h.complete("t1");
    await emit("thread.idle");

    const texts = (span: OtlpSpan) =>
      String(attr(span, "gen_ai.input.messages") ?? "");
    const chats = spans().filter((span) => span.name.startsWith("chat "));
    expect(chats.length).toBeGreaterThan(2);
    const answeredOn = chats.findIndex((chat) => texts(chat).includes("ANSWER"));
    expect(texts(chats[0]!)).toContain("FIRST PROMPT");
    expect(texts(chats[0]!)).not.toContain("ANSWER");
    expect(answeredOn).toBeGreaterThan(0);
    expect(texts(chats[answeredOn]!)).not.toContain("FIRST PROMPT");
    // It goes on the model request running when the agent took it in.
    const accepted = h.events.filter((event) => event.type === "turn/input/accepted").at(-1)!.createdAt;
    const ms = (nanos: string) => Number(BigInt(nanos) / 1_000_000n);
    expect(ms(chats[answeredOn]!.startTimeUnixNano)).toBeLessThanOrEqual(accepted);
    expect(ms(chats[answeredOn]!.endTimeUnixNano)).toBeGreaterThan(accepted);
    const run = must(spans()[0], "agent span");
    expect(JSON.parse(texts(run))).toEqual([
      { role: "user", parts: [{ type: "text", content: "FIRST PROMPT\n\nANSWER" }] },
    ]);
  });

  it("counts a question the agent works through as waiting only once it stops", async () => {
    const { history: h, emit, spans } = await setup();
    const question = (status: string) =>
      h.push("system/interaction/lifecycle", { interaction: { id: "q1", status, payload: { kind: "user_question" } } }, "t1");
    h.request("r1").start("t1", "r1");
    h.item("t1", { type: "commandExecution", id: "c1", command: "ls" }, 500, { exitCode: 0 });
    question("pending");
    // Codex asks and carries on: two calls, with model time between them.
    h.wait(1_000);
    h.item("t1", { type: "commandExecution", id: "c2", command: "ls" }, 500, { exitCode: 0 });
    h.wait(3_000);
    h.item("t1", { type: "commandExecution", id: "c3", command: "ls" }, 500, { exitCode: 0 });
    const stopped = h.events.at(-1)!.createdAt;
    // Then it has nothing left to do but wait for the answer.
    h.wait(2_000);
    const answered = h.now;
    question("resolved");
    h.wait(1_000);
    h.complete("t1");
    await emit("thread.idle");

    const run = must(spans()[0], "agent span");
    expect(attr(run, "bb.turn.wait_ms")).toBe(answered - stopped);
    const wait = spans().find((span) => span.name === "wait Question")!;
    const ms = (nanos: string) => Number(BigInt(nanos) / 1_000_000n);
    // The span still shows how long the question was open.
    expect(ms(wait.endTimeUnixNano) - ms(wait.startTimeUnixNano)).toBeGreaterThan(6_000);
    const tools = spans().filter((span) => span.name === "execute_tool shell");
    const [c2, c3] = [tools[1]!, tools[2]!];
    const between = spans().filter(
      (span) =>
        span.name.startsWith("chat ") &&
        ms(span.startTimeUnixNano) >= ms(c2.endTimeUnixNano) &&
        ms(span.endTimeUnixNano) <= ms(c3.startTimeUnixNano),
    );
    expect(between).toHaveLength(1);
  });

  it("still counts a call held up by its own permission prompt as waiting", async () => {
    const { history: h, emit, spans } = await setup();
    h.request("r1").start("t1", "r1");
    h.push("item/started", { item: { type: "commandExecution", id: "c1", command: "rm x", status: "pending" } }, "t1");
    const asked = h.now;
    h.push("system/interaction/lifecycle", { interaction: { id: "p1", status: "pending", payload: { kind: "permission" } } }, "t1");
    h.wait(4_000);
    const answered = h.now;
    h.push("system/interaction/lifecycle", { interaction: { id: "p1", status: "resolved", payload: { kind: "permission" } } }, "t1");
    h.push("item/completed", { item: { type: "commandExecution", id: "c1", command: "rm x", status: "completed", exitCode: 0 } }, "t1");
    h.complete("t1");
    await emit("thread.idle");
    expect(attr(must(spans()[0], "agent span"), "bb.turn.wait_ms")).toBe(answered - asked);
  });

  it("marks a call bb saw only finish as untimed, and no other", async () => {
    const { history: h, emit, spans } = await setup();
    h.request("r1").start("t1", "r1");
    h.wait(1_000);
    h.push("item/completed", { item: { type: "webSearch", id: "w1", query: "q", status: "completed" } }, "t1");
    h.wait(1_000);
    h.item("t1", { type: "commandExecution", id: "c1", command: "ls" }, 300, { exitCode: 0 });
    // Started and finished at the same moment, as Codex reports some commands.
    h.push("item/started", { item: { type: "commandExecution", id: "c2", command: "ls", status: "pending" } }, "t1");
    h.wait(-10);
    h.push("item/completed", { item: { type: "commandExecution", id: "c2", command: "ls", status: "completed", exitCode: 0 } }, "t1");
    h.complete("t1");
    await emit("thread.idle");
    const web = spans().find((span) => span.name === "execute_tool WebSearch")!;
    const [timed, instant] = spans().filter((span) => span.name === "execute_tool shell");
    expect(attr(web, "bb.span.untimed")).toBe(true);
    expect(web.startTimeUnixNano).toBe(web.endTimeUnixNano);
    expect(attr(timed!, "bb.span.untimed")).toBeUndefined();
    expect(attr(instant!, "bb.span.untimed")).toBe(true);
  });

  it("puts each reply and thought on the model request that wrote it, and only the answer on the run", async () => {
    const { history, emit, spans } = await setup({ settings: { captureContent: true } });
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "reasoning", id: "r1", summary: [], content: ["Logs are the place to start."] }, 400);
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "Looking at the logs first." }, 300);
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" }, 1_000, { exitCode: 0 });
    history.wait(400);
    history.item("turn-1", { type: "agentMessage", id: "m2", text: "Found it; checking the config." }, 300);
    history.item("turn-1", { type: "commandExecution", id: "c2", command: "pwd" }, 1_000, { exitCode: 0 });
    history.wait(400);
    history.item("turn-1", { type: "agentMessage", id: "m3", text: "The answer." }, 300);
    history.complete("turn-1");
    await emit("thread.idle");

    const output = (span: OtlpSpan) => {
      const value = attr(span, "gen_ai.output.messages");
      return value === undefined
        ? []
        : (JSON.parse(String(value)) as Array<{ parts: Array<{ content: string }> }>).flatMap((message) =>
            message.parts.map((part) => part.content),
          );
    };
    const agent = must(spans()[0], "agent span");
    expect(output(agent)).toEqual(["The answer."]);
    const chats = spans()
      .filter((span) => span.name.startsWith("chat "))
      .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
    expect(chats.map(output)).toEqual([
      ["Logs are the place to start.", "Looking at the logs first."],
      ["Found it; checking the config."],
      ["The answer."],
    ]);
    // The prompt goes with the turn's first model request, where Sentry shows it.
    expect(chats.map((chat) => attr(chat, "gen_ai.input.messages") !== undefined)).toEqual([true, false, false]);
  });

  it("keeps the end of a long reply and the true size of each cut", async () => {
    const { history, emit, spans } = await setup({ settings: { captureContent: true } });
    history.request("req-1").start("turn-1", "req-1");
    history.item(
      "turn-1",
      { type: "toolCall", id: "t1", tool: "mcp__docs__search", arguments: { query: "q".repeat(6_000) } },
      100,
      { result: "r".repeat(6_000) },
    );
    history.item("turn-1", { type: "agentMessage", id: "m1", text: `${"a".repeat(20_000)}THE-END` }, 100);
    history.complete("turn-1");
    await emit("thread.idle");

    const chat = spans().find((span) => attr(span, "gen_ai.output.messages") !== undefined)!;
    const output = String(attr(chat, "gen_ai.output.messages"));
    expect(output).toContain("THE-END");
    expect(output).toContain("[… 4007 earlier characters cut]");
    const tool = spans().find((span) => span.name === "execute_tool mcp__docs__search")!;
    expect(String(attr(tool, "gen_ai.tool.call.arguments"))).toMatch(/\[… 2012 more characters cut\]$/);
    expect(String(attr(tool, "gen_ai.tool.call.result"))).toMatch(/\[… 2000 more characters cut\]$/);
  });

  it.each([
    {
      name: "the tail of a large minified reply",
      reply: JSON.stringify({ output: "ordinary".repeat(310_000), end: "tail-sentinel", password: "synthetic-value" }),
      expected: "earlier characters cut",
      retained: "tail-sentinel",
      secret: "synthetic-value",
    },
    {
      name: "a fixed marker for a large reply that cannot be cut safely",
      reply: `-----BEGIN PRIVATE KEY-----\n${"MIIEow".repeat(190_000)}\n-----END PRIVATE KEY-----`,
      expected: "[… content withheld: unsafe to cut]",
      retained: "[… content withheld: unsafe to cut]",
      secret: "MIIEow",
    },
  ])("sends $name", async ({ reply, expected, retained, secret }) => {
    const { history, emit, spans } = await setup({ settings: { captureContent: true } });
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "reply", text: reply }, 100);
    history.complete("turn-1");
    await emit("thread.idle");
    const outputs = spans().map((span) => attr(span, "gen_ai.output.messages")).filter(Boolean);
    expect(outputs.length).toBeGreaterThan(0);
    for (const output of outputs) {
      expect(output).toContain(expected);
      expect(output).toContain(retained);
      expect(output).not.toContain(secret);
    }
  });

  it("counts the values sent as withheld in status, and never prints them", async () => {
    const { harness, history, emit, spans } = await setup({ settings: { captureContent: true } });
    const status = async () => JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as { stats: Record<string, unknown> };
    expect((await status()).stats["textWithheld"]).toBe(0);
    history.request("req-1").start("turn-1", "req-1");
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIEow".repeat(190_000)}\n-----END PRIVATE KEY-----`;
    history.item("turn-1", { type: "agentMessage", id: "reply", text: key }, 100);
    history.complete("turn-1");
    await emit("thread.idle");
    const sent = withheldOnWire(spans());
    expect(sent).toBeGreaterThan(0);
    expect((await status()).stats["textWithheld"]).toBe(sent);
    const text = (await harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain(`text withheld (unsafe to cut): ${sent}`);
    expect(text).not.toContain("MIIEow");
    // A turn with nothing withheld adds nothing.
    history.turn();
    await emit("thread.idle");
    expect((await status()).stats["textWithheld"]).toBe(sent);
  });

  it("counts withheld values once across a partial send and its retry, and only those Sentry took", async () => {
    let calls = 0;
    const { harness, history, emit, tick, clock, spans } = await setup({
      settings: { captureContent: true },
      respond: () => (++calls === 2 ? 503 : 200),
    });
    history.request("req-1").start("turn-1", "req-1");
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIEow".repeat(190_000)}\n-----END PRIVATE KEY-----`;
    // More spans than one request takes, with withheld text in each request: a reply on the
    // chat spans, which go first, and a tool's result on the last call. Neither is read as
    // shell, as a withheld command line would be on every fold.
    history.item("turn-1", { type: "agentMessage", id: "reply", text: key }, 1);
    for (let n = 0; n < 450; n++) history.item("turn-1", { type: "commandExecution", id: `c${n}`, command: "ls" }, 1);
    history.item("turn-1", { type: "toolCall", id: "last", tool: "mcp__docs__search", arguments: { q: "x" } }, 1, { result: key });
    history.complete("turn-1");
    await emit("thread.idle");
    const status = async () => (JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as { stats: { textWithheld: number } }).stats;
    expect(calls).toBe(2);
    const first = withheldOnWire(spans());
    expect(first).toBeGreaterThan(0);
    expect((await status()).textWithheld).toBe(first);
    clock.now += 2 * 60 * 60_000;
    await tick();
    const accepted = withheldOnWire(spans());
    expect(accepted).toBeGreaterThan(first);
    expect((await status()).textWithheld).toBe(accepted);
  });

  it("does not count marker text that a prompt or reply quotes", async () => {
    const { harness, history, emit, spans } = await setup({ settings: { captureContent: true } });
    const quote = 'The marker "[… content withheld: unsafe to cut]" shows text was held back. [… content withheld: unsafe to cut]';
    history.request("req-1", quote).start("turn-1", "req-1");
    // Plain text, not JSON, that quotes the marker in double quotes.
    history.item("turn-1", { type: "commandExecution", id: "c0", command: 'echo "[… content withheld: unsafe to cut]"' }, 10);
    history.item("turn-1", { type: "agentMessage", id: "reply", text: quote }, 100);
    history.complete("turn-1");
    await emit("thread.idle");
    expect(JSON.stringify(spans())).toContain("content withheld: unsafe to cut");
    const json = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as { stats: { textWithheld: number } };
    expect(json.stats.textWithheld).toBe(0);
  });

  it("sends tool arguments scrubbed string by string, with their JSON whole", async () => {
    const { history, emit, spans } = await setup({ settings: { captureContent: true } });
    history.request("req-1").start("turn-1", "req-1");
    history.item(
      "turn-1",
      {
        type: "toolCall",
        id: "t1",
        tool: "Grep",
        arguments: { pattern: "API_KEY=", path: "src", env: { GH_TOKEN: "ghs-not-a-known-shape" } },
      },
      100,
      { result: { matches: ["src/a.ts: const x = 'API_KEY=' + key"], count: 1 } },
    );
    history.item("turn-1", { type: "fileRead", id: "f1", path: "/tmp/x?token=abc123" }, 100);
    history.complete("turn-1");
    await emit("thread.idle");
    const tool = spans().find((span) => span.name === "execute_tool Grep")!;
    expect(attr(tool, "gen_ai.tool.call.arguments")).toBe(
      '{"pattern":"API_KEY=","path":"src","env":{"GH_TOKEN":"[redacted]"}}',
    );
    expect(attr(tool, "gen_ai.tool.call.result")).toBe(
      `{"matches":["src/a.ts: const x = 'API_KEY=[redacted]"],"count":1}`,
    );
    const read = spans().find((span) => span.name === "execute_tool Read")!;
    expect(attr(read, "gen_ai.tool.call.arguments")).toBe("/tmp/x?token=[redacted]");
  });
});

describe("failures", () => {
  it("never sends a turn twice when saving a failure fails part way through an export", async () => {
    let request = 0;
    const statuses = [200, 200, 413];
    const { bb, history, emit, spans } = await setup({ respond: () => statuses[request++] ?? 200 });
    history.turn();
    await emit("thread.idle");
    history.turn();
    history.turn();
    // Sentry takes turn 2 and refuses turn 3, and the failure cannot be counted.
    const set = bb.storage.kv.set.bind(bb.storage.kv);
    let full = true;
    bb.storage.kv.set = async (key: string, value: unknown) => {
      if (full && key === "stats") throw new Error("disk full");
      return set(key, value);
    };
    await emit("thread.idle");
    full = false;
    history.turn();
    await emit("thread.idle");
    const sent = spans()
      .filter((span) => attr(span, "bb.agent.role") === "turn")
      .map((span) => attr(span, "bb.turn.index"));
    expect(sent).toEqual([1, 2, 4]);
  });

  it("stops retrying once Sentry refuses the key, instead of every minute", async () => {
    let status = 503;
    let posts = 0;
    const { bb, history, emit, tick, clock } = await setup({
      respond: () => {
        posts++;
        return status;
      },
    });
    history.turn();
    await emit("thread.idle");
    status = 401;
    clock.now += 2 * 60_000;
    await tick();
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
    const after = posts;
    for (let round = 0; round < 5; round++) {
      clock.now += 61 * 60_000;
      await tick();
    }
    expect(posts).toBe(after);
  });

  it("drops a retry that finds nothing left to send", async () => {
    const { bb, history, emit, tick, sent } = await setup();
    history.turn();
    await emit("thread.idle");
    // As left by an export that failed after its turn was recorded as sent.
    await bb.storage.kv.set(`retry:${THREAD}`, { attempts: 1, nextAt: 0 });
    await tick();
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("skips a turn Sentry refuses as it is, so the turns after it still go", async () => {
    let status = 200;
    const { history, emit, spans } = await setup({ respond: () => status });
    history.turn();
    await emit("thread.idle");
    status = 413;
    history.turn();
    await emit("thread.idle");
    status = 200;
    history.turn();
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.index"))).toEqual([1, 3]);
  });

  it("does not send a long turn's spans twice when a later request of it fails", async () => {
    let requests = 0;
    const { history, emit, tick, clock, spans } = await setup({
      respond: () => (++requests === 2 ? 503 : 200),
    });
    await emit("thread.active");
    history.request("req-1");
    history.start("t1", "req-1");
    for (let index = 0; index < 450; index++) {
      history.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 10);
    }
    history.complete("t1");
    history.usage(CLAUDE_TOTAL);
    await emit("thread.idle");
    clock.now += 2 * 60_000;
    await tick();

    const ids = spans().map((span) => span.spanId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(spans().filter((span) => span.name === "execute_tool shell")).toHaveLength(450);
    const withUsage = spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(withUsage).toHaveLength(1);
    expect(attr(must(withUsage[0], "span with usage"), "gen_ai.usage.input_tokens")).toBe(10_100);
  });

  it("reports unsent turn spans and stops when a retry would overflow the checkpoint", async () => {
    let requests = 0;
    const { bb, history, emit, tick, clock, spans, harness } = await setup({
      respond: () => [4, 13].includes(++requests) ? 503 : 200,
    });
    await emit("thread.active");
    history.request("req").start("t1", "req");
    for (let index = 0; index < 4_500; index++) {
      history.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 10);
    }
    history.complete("t1");
    await emit("thread.idle");
    expect(spans()).toHaveLength(1_200);
    clock.now += 2 * 60_000;
    await tick();
    clock.now += 4 * 60_000;
    await tick();
    expect(requests).toBe(13);
    expect(spans()).toHaveLength(4_400);
    expect(new Set(spans().map((span) => span.spanId)).size).toBe(4_400);
    expect(await bb.storage.kv.get(`thread:${THREAD}`)).toMatchObject({ partial: null });
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
    const status = await harness.behavior.runCli(["status", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({ stats: { spansDropped: 101, turnsSent: 0 } });
    history.turn();
    await emit("thread.idle");
    expect(requests).toBe(14);
  });

  it("keeps a queued prompt's trace ID on retry after a background subagent completes", async () => {
    let requests = 0;
    let failAt = Infinity;
    const { bb, history, emit, tick, clock, sent } = await setup({
      respond: () => (++requests === failAt ? 503 : 200),
    });
    history.turn();
    await emit("thread.idle");
    const before = sent.length;
    failAt = requests + 3;
    history.request("req-1").start("t1", "req-1");
    history.push("turn/started", { parentToolCallId: "background" }, "subagent");
    // Keep the subagent's start outside placement's recent event window too.
    for (let index = 0; index < 100; index++) {
      history.push("turn/input/accepted", { clientRequestId: "req-1" }, "t1");
    }
    history.complete("t1");
    history.request("req-2");
    const requestSeq = must(history.events.at(-1), "queued request").seq;
    history.push("turn/input/accepted", { clientRequestId: "req-2" });
    history.complete("subagent").start("t2");
    for (let index = 0; index < 450; index++) {
      history.item("t2", { type: "commandExecution", id: `c${index}`, command: "ls" }, 10);
    }
    history.complete("t2");
    await emit("thread.idle");
    expect(requests).toBe(failAt);
    expect(sent[before + 1]?.spans).toHaveLength(400);
    const firstTraceId = must(sent[before]?.spans[0], "first turn").traceId;
    const traceId = must(sent[before + 1]?.spans[0], "queued turn").traceId;
    expect(traceId).not.toBe(firstTraceId);
    expect(await bb.storage.kv.get(`thread:${THREAD}`)).toMatchObject({ resumeSeq: requestSeq - 1 });

    clock.now += 2 * 60_000;
    await tick();
    const retried = sent.slice(before + 2).flatMap((request) => request.spans);
    expect(retried.length).toBeGreaterThan(0);
    expect(new Set(retried.map((one) => one.traceId))).toEqual(new Set([traceId]));
  });

  it("retries an export that could not reach Sentry, then sends the turn once", async () => {
    let status = 503;
    const { bb, history, emit, tick, sent, clock } = await setup({ respond: () => status });
    history.turn();
    await emit("thread.idle");
    expect(sent).toHaveLength(0);
    expect(await bb.storage.kv.get(`retry:${THREAD}`)).toMatchObject({ attempts: 1 });

    // Not due yet.
    status = 200;
    await tick();
    expect(sent).toHaveLength(0);

    clock.now += 2 * 60_000;
    await tick();
    expect(sent).toHaveLength(1);
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("keeps a retry when bb cannot read its thread this once, and drops it when the thread is gone", async () => {
    let status = 503;
    let lookup: Error | null = new Error("ECONNRESET: bb is busy");
    const { bb, harness, history, emit, tick, sent, clock } = await setup({ respond: () => status });
    history.turn();
    await emit("thread.idle");
    expect(await bb.storage.kv.get(`retry:${THREAD}`)).toMatchObject({ attempts: 1 });
    harness.sdk.stub("threads.get", async () => {
      if (lookup) throw lookup;
      return makeThreadResponse({ id: THREAD, providerId: "claude-code", projectId: "proj_1" });
    });

    // bb does not answer: the thread may well be there, so its retry waits.
    status = 200;
    clock.now += 2 * 60_000;
    await tick();
    expect(sent).toHaveLength(0);
    expect(await bb.storage.kv.get(`retry:${THREAD}`)).toMatchObject({ attempts: 2 });

    lookup = null;
    clock.now += 5 * 60_000;
    await tick();
    expect(sent).toHaveLength(1);
    expect(await bb.storage.kv.list("retry:")).toEqual([]);

    // bb says there is no such thread: nothing is left to retry.
    await bb.storage.kv.set(`retry:${THREAD}`, { attempts: 1, nextAt: 0 });
    lookup = Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
    await tick();
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
  });

  it("does not queue a retry when Sentry rejects the key", async () => {
    const { bb, harness, history, emit } = await setup({ respond: () => 401 });
    history.turn();
    await emit("thread.idle");
    expect(await bb.storage.kv.list("retry:")).toEqual([]);
    expect(harness.inspection.logEntries.some((entry) => entry.message.includes("401"))).toBe(true);
    // The key is never logged.
    expect(JSON.stringify(harness.inspection.logEntries)).not.toContain("0123456789abcdef");
  });

  it("never throws from an event handler when bb's own API fails", async () => {
    const { harness, emit, sent } = await setup();
    harness.sdk.stub("threads.events.list", async () => {
      throw new Error("server busy");
    });
    await expect(emit("thread.idle")).resolves.toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
    expect(
      harness.inspection.logEntries.some((entry) => entry.message.includes("server busy")),
    ).toBe(true);
  });

  it("forgets a deleted thread", async () => {
    const { bb, harness, history, emit } = await setup();
    history.turn();
    await emit("thread.idle");
    expect(await bb.storage.kv.get(`thread:${THREAD}`)).toBeDefined();
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: THREAD }),
    });
    await vi.waitFor(async () =>
      expect(await bb.storage.kv.get(`thread:${THREAD}`)).toBeUndefined(),
    );
  });

  it("sends a failed first turn with the next one, not just the next one", async () => {
    let status = 503;
    const { clock, history, emit, spans } = await setup({ respond: () => status });
    await emit("thread.active");
    history.turn();
    await emit("thread.idle");
    expect(spans()).toHaveLength(0);
    status = 200;
    clock.now += RETRY_BASE_MS;
    history.turn();
    await emit("thread.idle");
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents.map((span) => attr(span, "bb.turn.index"))).toEqual([1, 2]);
  });
});

describe("bb details", () => {
  const environment = {
    environmentId: "env_1",
    environmentHostId: "host_1",
    environmentIsWorktree: true,
    environmentProviderId: "git-worktree",
    environmentWorkspaceDisplayKind: "managed-worktree",
    environmentBranchName: SECRETS.branch,
    parentThreadId: "thr_parent",
    sourceThreadId: "thr_source",
    originKind: "plugin",
    originPluginId: "automations",
    visibility: "hidden",
  };

  it("says where a turn ran, who started it and how the thread came to be", async () => {
    const { history, emit, spans, sent } = await setup({ threads: { [THREAD]: environment } });
    history.turn();
    await emit("thread.idle");
    const agent = must(spans()[0], "agent span");
    expect(attr(agent, "bb.environment.id")).toBe("env_1");
    expect(attr(agent, "bb.environment.worktree")).toBe(true);
    expect(attr(agent, "bb.environment.provider")).toBe("git-worktree");
    expect(attr(agent, "bb.environment.workspace_kind")).toBe("managed-worktree");
    expect(attr(agent, "bb.thread.source_id")).toBe("thr_source");
    expect(attr(agent, "bb.host.id")).toBe("host_1");
    expect(attr(agent, "bb.thread.parent_id")).toBe("thr_parent");
    expect(attr(agent, "bb.thread.origin")).toBe("plugin");
    expect(attr(agent, "bb.thread.origin_plugin")).toBe("automations");
    expect(attr(agent, "bb.thread.hidden")).toBe(true);
    expect(attr(agent, "bb.turn.initiator")).toBe("user");
    expect(attr(agent, "bb.turn.source")).toBe("spawn");
    expect(attr(agent, "bb.permission_mode")).toBe("auto");
    // bb names a branch after the thread's title, so it counts as content.
    expect(JSON.stringify(sent)).not.toContain(SECRETS.branch);
  });

  it("names bb's version and install kind on the resource, reading them once", async () => {
    const version = vi.fn(() => ({ currentVersion: "0.62.1", installKind: "npm" }));
    const { history, emit, sent } = await setup({ system: version });
    history.turn();
    await emit("thread.idle");
    history.turn();
    await emit("thread.idle");
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      const resource = must(request.body.resourceSpans[0], "resource").resource.attributes;
      expect(resource).toContainEqual({ key: "service.version", value: { stringValue: "0.62.1" } });
      expect(resource).toContainEqual({ key: "bb.install_kind", value: { stringValue: "npm" } });
    }
    expect(version).toHaveBeenCalledTimes(1);
  });

  it("still sends, without bb's version, when bb cannot say it", async () => {
    const { history, emit, sent } = await setup();
    history.turn();
    await emit("thread.idle");
    expect(sent).toHaveLength(1);
    const resource = must(must(sent[0], "request").body.resourceSpans[0], "resource").resource.attributes;
    expect(resource.map((a) => a.key)).not.toContain("service.version");
    expect(resource.map((a) => a.key)).not.toContain("bb.install_kind");
  });

  it("sends the branch only with content capture", async () => {
    const { history, emit, spans } = await setup({
      settings: { captureContent: true },
      threads: { [THREAD]: environment },
    });
    history.turn();
    await emit("thread.idle");
    expect(attr(must(spans()[0], "first span"), "bb.environment.branch")).toBe(SECRETS.branch);
  });

  it("reports the model a provider fell back to, from the moment it did", async () => {
    const { history, emit, spans } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "reasoning", id: "r1" }, 1_000);
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" }, 500);
    history.push(
      "provider/modelFallback",
      { originalModel: "claude-fable-5-2", fallbackModel: "claude-opus-5-5", reason: "provider", message: "x" },
      "turn-1",
    );
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "done" }, 1_000);
    history.complete("turn-1");
    await emit("thread.idle");
    const agent = must(spans()[0], "agent span");
    const chats = spans().filter((span) => span.name.startsWith("chat"));
    expect(attr(agent, "gen_ai.request.model")).toBe("claude-fable-5-2");
    expect(attr(agent, "gen_ai.response.model")).toBe("claude-opus-5-5");
    expect(attr(agent, "bb.model_fallback.reason")).toBe("provider");
    expect(chats.map((span) => attr(span, "gen_ai.response.model"))).toEqual([
      "claude-fable-5-2",
      "claude-opus-5-5",
    ]);
  });

  it("prices each model request by the model behind an alias when it ran", async () => {
    const { history, emit, spans } = await setup();
    const snapshot = (model: string) =>
      history.push("thread/contextWindowUsage/updated", { contextWindowUsage: { usedTokens: 1, snapshot: { model } } }, "turn-1");
    history.request("req-1", SECRETS.prompt, "opus").start("turn-1", "req-1");
    snapshot("claude-opus-5-5[1m]");
    history.item("turn-1", { type: "reasoning", id: "r1" }, 1_000);
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" }, 500);
    history.push(
      "provider/modelFallback",
      { originalModel: "opus", fallbackModel: "claude-sonnet-5-5", reason: "provider", message: "x" },
      "turn-1",
    );
    snapshot("claude-sonnet-5-5");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "done" }, 1_000);
    history.complete("turn-1");
    await emit("thread.idle");
    const chats = spans().filter((span) => span.name.startsWith("chat"));
    expect(chats.map((span) => attr(span, "gen_ai.response.model"))).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(chats.map((span) => attr(span, "gen_ai.request.model"))).toEqual(["opus", "opus"]);
  });

  it("reports the rate limit status and context window of a turn as Sentry keeps them", async () => {
    // Sentry's default data scrubbing drops a key with `token` in it, as it did `bb.context.used_tokens`.
    const { history, emit, stored: spans } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" });
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.push("provider/rateLimits/updated", { rateLimits: { status: "allowed" } });
    history.push("provider/rateLimits/updated", {
      rateLimits: {
        status: "warning",
        kind: "subscription-window",
        overageStatus: "rejected",
        overageReason: null,
        providerId: "claude-code",
        reachedReason: null,
        windows: [
          { label: "5-hour limit", providerKey: "five_hour", resetsAtMs: history.now + 1_800_000, status: "warning" },
          { label: "Weekly limit", providerKey: "seven_day", resetsAtMs: history.now + 86_400_000, status: "allowed" },
        ],
      },
    });
    history.push("thread/contextWindowUsage/updated", {
      contextWindowUsage: { usedTokens: null, modelContextWindow: null },
    });
    history.push("thread/contextWindowUsage/updated", {
      contextWindowUsage: { snapshot: { usedTokens: 287_498, contextWindowTokens: 1_000_000 } },
    });
    history.complete("turn-1");
    await emit("thread.idle");
    const agent = must(spans()[0], "agent span");
    expect(attr(agent, "bb.rate_limit.status")).toBe("warning");
    expect(attr(agent, "bb.rate_limit.kind")).toBe("subscription-window");
    expect(attr(agent, "bb.rate_limit.overage_status")).toBe("rejected");
    expect(attr(agent, "bb.rate_limit.window")).toBe("five_hour");
    expect(attr(agent, "bb.rate_limit.window_status")).toBe("warning");
    expect(attr(agent, "bb.rate_limit.resets_in_ms")).toBe(1_800_000);
    // A window's label is the provider's own words: not sent.
    expect(JSON.stringify(spans())).not.toContain("5-hour limit");
    const chats = spans().filter((span) => span.name.startsWith("chat"));
    // On the agent's run and on its last model request, where Sentry looks for it.
    for (const span of [agent, must(chats.at(-1), "last chat span")]) {
      expect(attr(span, "bb.context.used")).toBe(287_498);
      expect(attr(span, "gen_ai.context.window_size")).toBe(1_000_000);
      expect(attr(span, "gen_ai.context.utilization")).toBe(0.2875);
    }
    for (const span of chats.slice(0, -1)) expect(attr(span, "gen_ai.context.window_size")).toBeUndefined();
  });

  it("sends no context fill a reading cannot have, as Grok's turn bill over its window", async () => {
    const { history, emit, stored } = await setup({ threads: { [THREAD]: { providerId: "acp-grok" } } });
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.push(
      "thread/contextWindowUsage/updated",
      { contextWindowUsage: { usedTokens: 618_064, modelContextWindow: 256_000, estimated: false } },
      "turn-1",
    );
    history.complete("turn-1");
    await emit("thread.idle");
    for (const span of stored().filter((s) => s.name.startsWith("invoke_agent") || s.name.startsWith("chat"))) {
      expect(attr(span, "bb.context.used")).toBeUndefined();
      expect(attr(span, "gen_ai.context.utilization")).toBeUndefined();
    }
    expect(attr(must(stored()[0], "agent span"), "gen_ai.context.window_size")).toBe(256_000);
  });

  it("says on each turn whether its agent reports tokens, only a cost, or nothing", async () => {
    const reported = async (providerId: string, report: (history: History) => void) => {
      const { history, emit, stored } = await setup({ threads: { [THREAD]: { providerId } } });
      history.request("req-1").start("turn-1", "req-1");
      history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
      history.complete("turn-1");
      report(history);
      await emit("thread.idle");
      return attr(must(stored()[0], "agent span"), "bb.usage.reported");
    };
    expect(await reported("claude-code", (history) => history.usage(CLAUDE_TOTAL))).toBe("tokens");
    expect(await reported("acp-opencode", (history) => history.cost(0.0123))).toBe("cost");
    // A subscription plan's cost is 0: still a cost the agent reports.
    expect(await reported("acp-opencode", (history) => history.cost(0))).toBe("cost");
    expect(await reported("acp-agy", () => {})).toBe("none");
  });

  it("sends an ACP agent's tokens per turn once bb records them, over its running cost", async () => {
    const { history, emit, stored } = await setup({ threads: { [THREAD]: { providerId: "acp-opencode" } } });
    // What bb's ACP bridge would store after each prompt (get-bb/bb#7153).
    const turnOne = { totalTokens: 2_482, inputTokens: 432, cachedInputTokens: 2_000, cacheReadInputTokens: 2_000, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 20 };
    const turnTwo = { totalTokens: 2_553, inputTokens: 453, cachedInputTokens: 2_050, cacheReadInputTokens: 2_050, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0 };
    const sum = (a: Record<string, number>, b: Record<string, number>) =>
      Object.fromEntries(Object.keys(a).map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]));

    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.cost(0.01);
    history.usage(turnOne);
    history.complete("turn-1");
    await emit("thread.idle");

    history.request("req-2").start("turn-2", "req-2");
    history.item("turn-2", { type: "agentMessage", id: "m2", text: SECRETS.reply });
    history.cost(0.02);
    history.usage(sum(turnOne, turnTwo));
    history.complete("turn-2");
    await emit("thread.idle");

    const usageSpans = stored().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(usageSpans.map((span) => [attr(span, "bb.turn.id"), attr(span, "gen_ai.usage.input_tokens"), attr(span, "gen_ai.usage.output_tokens")])).toEqual([
      ["turn-1", 2_432, 50],
      ["turn-2", 2_503, 50],
    ]);
    // Sentry prices the tokens; the agent's own cost is not sent beside them.
    expect(stored().some((span) => attr(span, "gen_ai.cost.total_tokens") !== undefined)).toBe(false);
    const turns = stored().filter((span) => attr(span, "bb.agent.role") === "turn");
    expect(turns.map((span) => attr(span, "bb.usage.reported"))).toEqual(["tokens", "tokens"]);
  });

  it("waits for a context window reading that comes in just after the turn ends", async () => {
    const { history, clock, emit, stored } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.complete("turn-1");
    // Claude Code's reading: written after the turn's end, which started the export.
    history.later(() =>
      history.push(
        "thread/contextWindowUsage/updated",
        { contextWindowUsage: { snapshot: { usedTokens: 50_000, contextWindowTokens: 200_000 } } },
        "turn-1",
      ),
    );
    clock.now = history.now;
    await emit("thread.idle");
    const agent = must(stored()[0], "agent span");
    expect(attr(agent, "bb.context.used")).toBe(50_000);
    expect(attr(agent, "gen_ai.context.utilization")).toBe(0.25);
  });

  it("takes the model a late reading names for a turn without a prompt, never over a requested one", async () => {
    const { history, clock, emit, spans } = await setup();
    const reading = (turnId: string, model: string) => () =>
      history.push(
        "thread/contextWindowUsage/updated",
        { contextWindowUsage: { snapshot: { model, usedTokens: 50_000, contextWindowTokens: 200_000 } } },
        turnId,
      );
    history.request("req-1", SECRETS.prompt, "claude-opus-5-5").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.complete("turn-1");
    history.usage(CLAUDE_TOTAL);
    // A reading naming another model does not replace the one the prompt asked for.
    history.later(reading("turn-1", "claude-sonnet-5-5"));
    clock.now = history.now;
    await emit("thread.idle");

    // Woken without a prompt: the inherited model is a guess, the late reading says what ran.
    history.wait(60_000).start("turn-2");
    history.item("turn-2", { type: "agentMessage", id: "m2", text: SECRETS.reply });
    history.complete("turn-2");
    history.usage({ ...CLAUDE_TOTAL, totalTokens: 12_000, cachedInputTokens: 10_900, cacheReadInputTokens: 9_900, outputTokens: 1_000 });
    history.later(reading("turn-2", "claude-haiku-5-5"));
    clock.now = history.now;
    await emit("thread.idle");

    const usageSpans = spans().filter((span) => attr(span, "gen_ai.usage.input_tokens") !== undefined);
    expect(usageSpans.map((span) => [attr(span, "bb.turn.id"), attr(span, "gen_ai.request.model")])).toEqual([
      ["turn-1", "claude-opus-5-5"],
      ["turn-2", "claude-haiku-5-5"],
    ]);
  });

  it("takes no late reading of another turn, nor waits for a turn long over", async () => {
    const { history, clock, emit, spans, harness } = await setup();
    history.request("req-1").start("turn-1", "req-1");
    history.complete("turn-1");
    history.later(() =>
      history.push("thread/contextWindowUsage/updated", { contextWindowUsage: { usedTokens: 9 } }, "turn-2"),
    );
    clock.now = history.now;
    await emit("thread.idle");
    expect(attr(must(spans()[0], "agent span"), "bb.context.used")).toBeUndefined();

    const waits = () => harness.inspection.sdk.calls.filter((call) => JSON.stringify(call).includes("wait")).length;
    const before = waits();
    history.request("req-3").start("turn-3", "req-3");
    history.complete("turn-3");
    clock.now = history.now + 10 * 60_000;
    await emit("thread.idle");
    expect(waits()).toBe(before);
  });
});

describe("bb sentry-traces", () => {
  it("status shows the project but never the key", async () => {
    const { harness, history, emit } = await setup();
    history.turn();
    await emit("thread.idle");
    const text = await harness.behavior.runCli(["status"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Sending: yes");
    expect(text.stdout).toContain("o42.ingest.us.sentry.io, project 4500000000000001");
    expect(text.stdout).toContain("Sent: 1 turns");
    expect(text.stdout).not.toContain("0123456789abcdef");
    const json: unknown = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
    expect(json).toMatchObject({
      enabled: true,
      sending: true,
      captureContent: false,
      dsn: { configured: true, projectId: "4500000000000001" },
      stats: { turnsSent: 1 },
    });
    expect(JSON.stringify(json)).not.toContain("0123456789abcdef");
  });

  it("status says what to do when nothing is configured", async () => {
    const { harness } = await setup({ settings: { dsn: "", enabled: false } });
    const result = await harness.behavior.runCli(["status"]);
    expect(result.stdout).toContain("Sending: no");
    expect(result.stdout).toContain("bb plugin config sentry-traces set dsn <dsn>");
  });

  it("test sends one synthetic trace, even while export is off", async () => {
    const { harness, sent } = await setup({ settings: { enabled: false } });
    const result = await harness.behavior.runCli(["test"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Trace id: [0-9a-f]{32}/);
    expect(sent).toHaveLength(1);
    expect(names(must(sent[0], "request").spans)).toEqual([
      "invoke_agent bb-sentry-traces-test",
      "chat claude-sonnet-4-5",
      "execute_tool shell",
      "execute_tool Agent",
      "invoke_agent bb-sentry-traces-test-helper",
      "chat claude-sonnet-4-5",
      "invoke_agent bb-sentry-traces-test-child",
      "chat claude-sonnet-4-5",
      "invoke_agent bb-sentry-traces-test",
      "chat claude-sonnet-4-5",
      "execute_tool shell",
      "chat claude-sonnet-4-5",
      "invoke_agent bb-sentry-traces-test-linked",
    ]);
    expect(must(sent[0], "request").spans.every((span) => attr(span, "bb.synthetic") === true)).toBe(true);
  });

  it("test fails clearly without a DSN or when Sentry refuses", async () => {
    const missing = await setup({ settings: { dsn: "" } });
    const noDsn = await missing.harness.behavior.runCli(["test"]);
    expect(noDsn.exitCode).not.toBe(0);
    expect(noDsn.stderr).toContain("No DSN is set.");
    const refused = await setup({ respond: () => 403 });
    const result = await refused.harness.behavior.runCli(["test"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Sentry answered 403");
  });

  it("link prints the thread's conversation in Sentry, and says when Sentry has none of it", async () => {
    const { harness, history, emit, sent } = await setup({ settings: { organization: "acme" } });
    const before = await harness.behavior.runCli(["link", THREAD]);
    expect(before.exitCode).toBe(0);
    expect(before.stdout).toBe(`https://acme.sentry.io/explore/conversations/${THREAD}/`);
    expect(before.stderr).toContain("no record of sending this thread yet");

    history.turn();
    await emit("thread.idle");
    expect(sent).toHaveLength(1);
    const after = await harness.behavior.runCli(["link"], { threadId: THREAD });
    expect(after.stdout).toBe(`https://acme.sentry.io/explore/conversations/${THREAD}/`);
    expect(after.stderr).toBe("");
    const json = JSON.parse((await harness.behavior.runCli(["link", THREAD, "--json"])).stdout) as {
      threadId: string;
      note: string | null;
      lastSentAt: number | null;
    };
    expect(json).toMatchObject({ threadId: THREAD, note: null });
    expect(typeof json.lastSentAt).toBe("number");

    // The organization is only for links: no request carries it.
    expect(JSON.stringify(sent)).not.toContain("acme");
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toContain("conversations: https://acme.sentry.io/explore/conversations/");
  });

  it("link says why Sentry has none of a thread that was never sent", async () => {
    const off = await setup({ settings: { organization: "acme", enabled: false } });
    expect((await off.harness.behavior.runCli(["link", THREAD])).stderr).toContain("Sending is off");
    const excluded = await setup({ settings: { organization: "acme", excludedProjects: "proj_1" } });
    expect((await excluded.harness.behavior.runCli(["link", THREAD])).stderr).toContain("project is not sent");
  });

  it("link explains a missing organization or thread, and the setting refuses what cannot link", async () => {
    const { harness } = await setup();
    const unset = await harness.behavior.runCli(["link", THREAD]);
    expect(unset.exitCode).not.toBe(0);
    expect(unset.stderr).toContain("No Sentry organization is set.");
    expect(unset.stderr).toContain("bb plugin config sentry-traces set organization <slug>");
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("set organization for links");

    await expect(harness.behavior.setSettings({ organization: "https://sentry.example.com/" })).rejects.toThrow(
      /does not name an organization/,
    );
    const dsn = harness.behavior.setSettings({ organization: "https://KEY-TEXT-heron@o1.ingest.sentry.io/1" });
    await expect(dsn).rejects.toThrow(/looks like a DSN/);
    await expect(dsn).rejects.not.toThrow(/KEY-TEXT-heron/);
    await harness.behavior.setSettings({ organization: "https://acme.sentry.io/issues/" });
    expect((await harness.behavior.runCli(["link"])).stderr).toContain("bb sentry-traces link <thread-id>");
    expect((await harness.behavior.runCli(["link", "thr_missing"])).stderr).toContain("No thread with id thr_missing");
  });

  it("export prints the OTLP JSON without sending or recording anything", async () => {
    const { bb, harness, history, sent } = await setup();
    history.turn();
    history.turn();
    const result = await harness.behavior.runCli(["export", THREAD, "--all"]);
    expect(result.exitCode).toBe(0);
    const spans = exportedSpans(result.stdout);
    expect(spans.filter((span) => span.name.startsWith("invoke_agent"))).toHaveLength(2);
    expect(result.stdout).not.toContain(SECRETS.prompt);
    expect(sent).toHaveLength(0);
    expect(await bb.storage.kv.list()).toEqual([]);

    const withContent = await harness.behavior.runCli(["export", "--content", "--summary"], {
      threadId: THREAD,
    });
    expect(withContent.stdout).toContain("1 turns");
    expect(withContent.stdout).toContain("execute_tool shell");
  });

  it("export can include the turn in progress, and the whole thread's usage", async () => {
    const { harness, history } = await setup();
    history.turn();
    history.request("req-open").start("turn-open", "req-open");
    history.item("turn-open", { type: "commandExecution", id: "open-c1", command: "ls" }, 100);
    history.usage(CLAUDE_TOTAL);

    const finished = await harness.behavior.runCli(["export", THREAD, "--all"]);
    expect(finished.stdout).not.toContain("gen_ai.usage.input_tokens");
    const all = await harness.behavior.runCli(["export", THREAD, "--all", "--running"]);
    const spans = exportedSpans(all.stdout);
    expect(spans.filter((span) => span.name.startsWith("invoke_agent"))).toHaveLength(2);
    expect(
      spans.filter((span) =>
        span.attributes.some((attribute) => attribute.key === "gen_ai.usage.input_tokens"),
      ),
    ).toHaveLength(1);

    // The summary says that usage is the thread's total, not what each turn sent.
    const summary = await harness.behavior.runCli(["export", THREAD, "--all", "--running", "--summary"]);
    expect(summary.stdout).toContain("thread's whole total");
    const one = await harness.behavior.runCli(["export", THREAD, "--summary"]);
    expect(one.stdout).not.toContain("thread's whole total");
  });

  it("export shows the newest turns of a thread longer than one read", async () => {
    const { harness, history } = await setup();
    history.turn();
    // 4 + 2 × 19,990 events: with the turns around it, more than one read takes.
    history.request("req-big").start("big", "req-big");
    for (let index = 0; index < 19_990; index++) {
      history.item("big", { type: "commandExecution", id: `b${index}`, command: "ls" }, 1);
    }
    history.complete("big");
    for (let n = 0; n < 20; n++) history.turn();
    history.usage(CLAUDE_TOTAL);

    const newest = await harness.behavior.runCli(["export", THREAD]);
    const agents = exportedSpans(newest.stdout).filter((span) => span.name.startsWith("invoke_agent"));
    expect(agents).toHaveLength(1);
    expect(JSON.stringify(agents[0]?.attributes)).toContain('"turn-21"');
    const all = await harness.behavior.runCli(["export", THREAD, "--all", "--summary"]);
    expect(all.stdout).toContain("22 turns");
    expect(all.stdout).toContain("thread's whole total");
    expect(all.stdout).not.toContain("may be missing");
  }, 30_000);

  it("export explains a missing thread", async () => {
    const { harness } = await setup();
    const none = await harness.behavior.runCli(["export"]);
    expect(none.exitCode).not.toBe(0);
    expect(none.stderr).toContain("bb sentry-traces export <thread-id>");
    const unknown = await harness.behavior.runCli(["export", "thr_missing"]);
    expect(unknown.stderr).toContain("No thread with id thr_missing");
  });

  it("export shows the provider trace a claim puts the thread in", async () => {
    const { harness, history, claim } = await setup();
    await claim({ [THREAD]: { trace: { key: KEY } } });
    history.turn();
    const summary = await harness.behavior.runCli(["export", THREAD, "--summary"]);
    expect(summary.stdout).toContain(`${P} trace ${KEY}`);
    expect(summary.stderr).toBe("");
  });

  it("status lists the providers that reported lately, with their threads and open traces", async () => {
    const { harness, clock, claim, report } = await setup();
    const none = await harness.behavior.runCli(["status"]);
    expect(none.stdout).toContain("Trace providers: none reported in the last 30 days");
    await claim({ thr_a: { trace: { key: KEY } }, thr_b: { trace: { key: KEY } } });
    await report({ key: KEY, ended: false, spans: [] });
    await claim({ thr_c: { trace: { key: "other" } } }, "other-provider");
    clock.now += 2 * 60 * 60_000;
    const text = await harness.behavior.runCli(["status"]);
    expect(text.stdout).toContain(`Trace provider ${P}: 2 threads claimed, 1 traces open, last report 2h ago`);
    expect(text.stdout).toContain("Trace provider other-provider: 1 threads claimed, 0 traces open");
    const json = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as { providers: unknown };
    expect(json.providers).toEqual([
      { provider: P, claimedThreads: 2, openTraces: 1, lastReportAt: clock.now - 2 * 60 * 60_000 },
      { provider: "other-provider", claimedThreads: 1, openTraces: 0, lastReportAt: clock.now - 2 * 60 * 60_000 },
    ]);
    // A provider not heard from in 30 days is not listed.
    clock.now += 31 * 24 * 60 * 60_000;
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("Trace providers: none reported");
  });

  it("loads and exports with a providers setting left from an older version", async () => {
    const { harness, history, emit, spans, rpc } = await setup({ settings: { providers: "example-provider" } });
    history.turn();
    await emit("thread.idle");
    expect(spans().length).toBeGreaterThan(0);
    expect(rpc).not.toHaveBeenCalled();
    expect((await harness.behavior.runCli(["status"])).exitCode).toBe(0);
  });
});

describe("links between threads", () => {
  const CHILD = "thr_child";
  const traceOf = (thread: string, turn: string) => traceIdFor(`thread/${thread}/turn/${turn}`);
  const spanOf = (thread: string, turn: string, key: string) => spanIdFor(`thread/${thread}/turn/${turn}/${key}`);
  const linkOf = (span: OtlpSpan) =>
    (span.links ?? []).map((link) => ({
      traceId: link.traceId,
      spanId: link.spanId,
      type: link.attributes.find((a) => a.key === "sentry.link.type")?.value,
      flags: link.flags,
    }));

  /**
   * A parent whose first turn runs `bb thread spawn` and whose second runs
   * `bb thread tell`, and the child turn each of them started, as two rounds
   * of a parent turn and then the child's.
   */
  function family(history: History, child: History) {
    let createdAt = 0;
    const spawned = () => {
      history.request("req-1").wait(50).start("turn-1", "req-1");
      const spawn = {
        type: "commandExecution",
        id: "turn-1-spawn",
        command: `cat > p.md <<'EOF'\n${SECRETS.prompt}\nEOF\nbb thread spawn --parent-self --prompt-file p.md`,
      };
      history.push("item/started", { item: { ...spawn, status: "pending" } }, "turn-1");
      createdAt = history.now + 200;
      history.wait(1_000);
      const done = { ...spawn, status: "completed", exitCode: 0, aggregatedOutput: `Thread spawned: ${CHILD}` };
      history.push("item/completed", { item: done }, "turn-1");
      history.complete("turn-1");
      child.wait(createdAt - child.now);
      child.request("c-req-1").start("c-turn-1", "c-req-1");
      child.item("c-turn-1", { type: "commandExecution", id: "c-1", command: "ls" }, 300);
      child.complete("c-turn-1");
    };
    const told = () => {
      history.wait(Math.max(5_000, child.now - history.now + 1_000));
      history.request("req-2").wait(50).start("turn-2", "req-2");
      const tell = { type: "commandExecution", id: "turn-2-tell", command: `bb thread tell ${CHILD} "${SECRETS.prompt}"` };
      history.push("item/started", { item: { ...tell, status: "pending" } }, "turn-2");
      const toldAt = history.now + 100;
      history.wait(500);
      history.push("item/completed", { item: { ...tell, status: "completed", exitCode: 0 } }, "turn-2");
      history.complete("turn-2");
      child.wait(toldAt - child.now);
      child.push("client/turn/requested", {
        requestId: "c-req-2",
        senderThreadId: THREAD,
        initiator: "agent",
        source: "tell",
        input: [{ type: "text", text: `[bb message from thread:${THREAD}]\n\n${SECRETS.prompt}`, mentions: [] }],
        execution: { model: "claude-fable-5-2" },
      });
      child.start("c-turn-2", "c-req-2");
      child.complete("c-turn-2");
    };
    return { spawned, told, createdAt: () => createdAt };
  }

  async function sendBoth(
    order: "parent-first" | "child-first",
    threads: Record<string, Record<string, unknown>> = {},
    settings: Record<string, string | boolean> = {},
  ) {
    const parent = new History();
    const child = new History();
    const rounds = family(parent, child);
    const records: Record<string, Record<string, unknown>> = {
      [CHILD]: { parentThreadId: THREAD, ...threads[CHILD] },
      [THREAD]: { ...threads[THREAD] },
    };
    const host = await setup({ settings, threads: records });
    host.histories[THREAD] = parent;
    host.histories[CHILD] = child;
    for (const round of [rounds.spawned, rounds.told]) {
      round();
      Object.assign(must(records[CHILD], "child record"), { createdAt: rounds.createdAt(), updatedAt: child.now });
      for (const id of order === "parent-first" ? [THREAD, CHILD] : [CHILD, THREAD]) await host.emit("thread.idle", id);
    }
    return host;
  }

  const spanBy = (spans: OtlpSpan[], thread: string, id: string) =>
    must(
      spans.find((span) => attr(span, "bb.thread.id") === thread && attr(span, "gen_ai.tool.call.id") === id),
      `${thread} call ${id}`,
    );
  const turnSpan = (spans: OtlpSpan[], thread: string, turn: string) =>
    must(
      spans.find((span) => span.spanId === spanOf(thread, turn, "turn")),
      `${thread} turn ${turn}`,
    );

  /** Every span of a thread's turn. */
  const turnOf = (spans: OtlpSpan[], thread: string, turn: string) =>
    spans.filter((span) => attr(span, "bb.thread.id") === thread && attr(span, "bb.turn.id") === turn);
  /** Every span with a parent has it in the same trace, among what was sent. */
  const expectWhole = (spans: OtlpSpan[]) => {
    for (const span of spans) {
      if (!span.parentSpanId) continue;
      const found = spans.some((other) => other.traceId === span.traceId && other.spanId === span.parentSpanId);
      expect(found, `${span.name} has its parent in its trace`).toBe(true);
    }
  };

  const message = (history: History, requestId: string, senderThreadId: string) =>
    history.push("client/turn/requested", { requestId, senderThreadId, initiator: "agent", source: "tell" });

  const workflowView = () => ({
    id: "wf_one", name: "review", status: "running", createdAt: 1_800_000_000_000,
    unphasedCalls: [{ id: "call_0", index: 0, status: "running", childThreadId: THREAD, createdAt: 1_800_000_000_000 }],
  });

  it.each(["as they end", "receiver thread first"])("keeps a 16-turn message chain whole (%s)", async (order) => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    const child = new History();
    host.histories[CHILD] = child;
    // Give both threads a baseline so a later export can send all their turns.
    for (const [id, history] of [[THREAD, host.history], [CHILD, child]] as const) {
      history.request("baseline").start("baseline", "baseline").complete("baseline");
      await host.emit("thread.idle", id);
    }
    const turns = Array.from({ length: 16 }, (_, index) => ({
      id: `chain-${index}`,
      thread: index % 2 === 0 ? THREAD : CHILD,
      history: index % 2 === 0 ? host.history : child,
    }));
    let at = host.history.now + 5_000;
    for (const [index, turn] of turns.entries()) {
      const sender = turns[index - 1];
      turn.history.wait(at - turn.history.now);
      if (sender) message(turn.history, turn.id, sender.thread);
      else turn.history.push("client/turn/requested", { requestId: turn.id, initiator: "user" });
      turn.history.wait(10).start(turn.id, turn.id).wait(100).complete(turn.id);
      at = turn.history.now - 50;
      if (order === "as they end") await host.emit("thread.idle", turn.thread);
    }
    if (order === "receiver thread first") {
      await host.emit("thread.idle", CHILD);
      await host.emit("thread.idle", THREAD);
    }
    for (const [index, turn] of turns.entries()) {
      const span = turnSpan(host.spans(), turn.thread, turn.id);
      const root = index > 12 ? turn : must(turns[0], "request root");
      expect(span.traceId, turn.id).toBe(traceOf(root.thread, root.id));
      if (index > 12) expect(span.parentSpanId).toBeUndefined();
    }
    expectWhole(host.spans());
  });

  it.each(["quiet for six hours", "more than one fold budget of later events"])(
    "finds a call in a sender with %s", async (historyShape) => {
      const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
      const child = new History();
      host.histories[CHILD] = child;
      host.history.request("request").start("parent", "request");
      const call = { id: "spawn", type: "commandExecution", command: "bb thread spawn" };
      host.history.push("item/started", { item: call }, "parent");
      child.wait(host.history.now + 1_000 - child.now).request("child").start("child", "child").complete("child");
      if (historyShape.startsWith("more")) {
        host.history.wait(2_000);
        for (let index = 0; index < 2_010; index++) host.history.push("provider/rateLimits/updated", {}, "parent");
        host.history.complete("parent");
      }
      host.clock.now = Math.max(host.history.now, child.now) + 7 * 60 * 60_000;
      await host.emit("thread.idle", CHILD);
      const span = turnSpan(host.spans(), CHILD, "child");
      expect(span.traceId).toBe(traceOf(THREAD, "parent"));
      expect(span.parentSpanId).toBe(spanOf(THREAD, "parent", "spawn"));
      const senderReads = host.harness.inspection.sdk.calls.filter((call) =>
        JSON.stringify(call).includes(THREAD) && JSON.stringify(call).includes("item/started"));
      expect(senderReads).toHaveLength(1);
    },
  );

  it.each([false, true])("chooses the same overlapping call with later completions present: %s", async (completed) => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    const child = new History();
    host.histories[CHILD] = child;
    host.history.request("parent").start("parent", "parent");
    const older = { id: "older", type: "commandExecution", command: "bb thread spawn" };
    const newer = { ...older, id: "newer" };
    host.history.push("item/started", { item: older }, "parent");
    host.history.push("item/started", { item: newer }, "parent");
    child.wait(host.history.now - child.now).request("child").start("child", "child").complete("child");
    if (completed) {
      host.history.wait(50).push("item/completed", { item: older }, "parent");
      host.history.wait(2_000).push("item/completed", { item: newer }, "parent");
      host.history.complete("parent");
    }
    await host.emit("thread.idle", CHILD);
    expect(turnSpan(host.spans(), CHILD, "child").parentSpanId).toBe(spanOf(THREAD, "parent", "newer"));
  });

  it("holds a child when threads.get fails transiently, then finds its sender", async () => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    const child = new History();
    host.histories[CHILD] = child;
    family(host.history, child).spawned();
    let broken = true;
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (broken && threadId === THREAD) throw new Error("ECONNRESET: bb is busy");
      return makeThreadResponse({ id: threadId, parentThreadId: threadId === CHILD ? THREAD : null });
    });
    host.clock.now = child.now + 1_000;
    await host.emit("thread.idle", CHILD);
    expect(host.spans()).toHaveLength(0);
    broken = false;
    host.clock.now += 60_000;
    await host.tick();
    expect(turnSpan(host.spans(), CHILD, "c-turn-1").traceId).toBe(traceOf(THREAD, "turn-1"));
  });

  it("waits while Workflows cannot place the turn that sent the prompt", async () => {
    let broken = true;
    const host = await setup({
      threads: { [THREAD]: { originPluginId: "workflows" }, [CHILD]: { parentThreadId: THREAD } },
      workflows: {
        metadata: { [THREAD]: { runId: "wf_one", callId: "call_0", originThreadId: "thr_owner" } },
        view: () => {
          if (broken) throw new Error("Workflows is busy");
          return workflowView();
        },
      },
    });
    const child = new History();
    host.histories[CHILD] = child;
    family(host.history, child).spawned();
    host.clock.now = child.now + 1_000;
    await host.emit("thread.idle", CHILD);
    expect(host.spans()).toHaveLength(0);
    broken = false;
    host.clock.now += 60_000;
    await host.tick();
    expect(linkOf(turnSpan(host.spans(), CHILD, "c-turn-1"))).toHaveLength(1);
  });

  it("does not link a message accepted as steering to the turn it steered", async () => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD, updatedAt: 1_800_000_010_000 } } });
    const child = new History();
    host.histories[CHILD] = child;
    child.push("client/turn/requested", { requestId: "first", initiator: "user" });
    child.start("child", "first");
    host.history.request("parent").start("parent", "parent").wait(1_000);
    child.wait(host.history.now - child.now);
    message(child, "steer", THREAD);
    child.push("turn/input/accepted", { clientRequestId: "steer" }, "child");
    child.complete("child");
    host.history.wait(1_000).complete("parent");
    await host.claim({ [THREAD]: { trace: { key: KEY } } });
    await host.emit("thread.idle", THREAD);
    await host.emit("thread.idle", CHILD);
    expect(turnSpan(host.spans(), CHILD, "child").traceId).toBe(traceOf(CHILD, "child"));
    expect(host.spans().filter((span) => span.links)).toEqual([]);
  });

  it.each(["turn", "thread"])("uses a %s-scoped early accept when resolving a sender's ancestry", async (scope) => {
    const descendant = "thr_descendant";
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD }, [descendant]: { parentThreadId: CHILD } } });
    host.history.request("parent").start("parent", "parent");
    const child = new History(host.history.now + 50);
    host.histories[CHILD] = child;
    child.request("first");
    child.push("turn/input/accepted", { clientRequestId: "first" }, scope === "turn" ? "child" : undefined);
    child.start("child").wait(1_000);
    const receiver = new History(child.now - 100);
    host.histories[descendant] = receiver;
    message(receiver, "descendant", CHILD);
    receiver.start("descendant", "descendant").complete("descendant");
    host.history.wait(2_000).complete("parent");
    child.complete("child");
    await host.emit("thread.idle", THREAD);
    await host.emit("thread.idle", CHILD);
    if (scope === "thread") {
      // Put the sender outside the newest page to exercise the targeted read.
      for (let index = 0; index < 30; index++) {
        const id = `later-${index}`;
        child.request(id).start(id, id).complete(id);
      }
    }
    await host.emit("thread.idle", descendant);
    expect(turnSpan(host.spans(), CHILD, "child").traceId).toBe(traceOf(THREAD, "parent"));
    expect(turnSpan(host.spans(), descendant, "descendant").traceId).toBe(traceOf(THREAD, "parent"));
    expectWhole(host.spans());
  });

  it("links a thread-scoped early accept in a full page of message history", async () => {
    const records = { [CHILD]: { parentThreadId: THREAD, createdAt: 1, updatedAt: 1 } };
    const host = await setup({ threads: records });
    const child = new History();
    host.histories[CHILD] = child;
    for (let index = 0; index < 30; index++) {
      const id = `earlier-${index}`;
      child.request(id).start(id, id).complete(id);
    }
    host.history.wait(child.now - host.history.now).request("parent").start("parent", "parent");
    child.wait(host.history.now - child.now);
    message(child, "message", THREAD);
    child.push("turn/input/accepted", { clientRequestId: "message" });
    child.start("messaged").complete("messaged");
    records[CHILD].updatedAt = child.now;
    host.history.wait(1_000).complete("parent");
    await host.claim({ [THREAD]: { trace: { key: KEY } } });
    await host.emit("thread.idle", THREAD);
    expect(linkOf(turnSpan(host.spans(), THREAD, "parent"))).toEqual([
      { traceId: traceOf(CHILD, "messaged"), spanId: spanOf(CHILD, "messaged", "turn"), type: { stringValue: "messaged_thread" }, flags: 0x101 },
    ]);
  });

  it("keeps a wake-up turn in its request's trace when export is toggled mid-request", async () => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    host.history.turn();
    await host.emit("thread.idle", THREAD);
    const child = new History(host.history.now - 50);
    host.histories[CHILD] = child;
    child.request("first").start("child", "first").complete("child");
    await host.emit("thread.idle", CHILD);
    await host.harness.behavior.setSettings({ enabled: false });
    await host.harness.behavior.setSettings({ enabled: true });
    host.history.wait(host.clock.now - host.history.now + 1_000).start("wake").complete("wake");
    host.clock.now = host.history.now + 1_000;
    await host.emit("thread.idle", THREAD);
    const wake = turnSpan(host.spans(), THREAD, "wake");
    expect(wake.traceId).toBe(traceOf(THREAD, "turn-1"));
    expect(wake.parentSpanId).toBe(spanOf(THREAD, "turn-1", "turn"));
    expectWhole(host.spans());
  });

  it("keeps the same trace when a project is re-included after it started a child", async () => {
    const host = await setup({ threads: { [THREAD]: { projectId: "proj_quiet" }, [CHILD]: { parentThreadId: THREAD } } });
    const child = new History();
    host.histories[CHILD] = child;
    await host.harness.behavior.setSettings({ excludedProjects: "proj_quiet" });
    const rounds = family(host.history, child);
    rounds.spawned();
    await host.emit("thread.idle", THREAD);
    await host.emit("thread.idle", CHILD);
    await host.harness.behavior.setSettings({ excludedProjects: "" });
    host.history.wait(host.clock.now - host.history.now + 1_000).start("wake").wait(1_000).complete("wake");
    host.clock.now = host.history.now + 1_000;
    await host.emit("thread.idle", THREAD);
    const spawned = turnSpan(host.spans(), CHILD, "c-turn-1");
    expect(spawned.traceId).toBe(traceOf(THREAD, "turn-1"));
    expect(turnSpan(host.spans(), THREAD, "wake").traceId).toBe(spawned.traceId);
    expect(turnOf(host.spans(), THREAD, "turn-1")).toHaveLength(0);
  });

  it.each(["parent-first", "child-first"] as const)(
    "puts a spawned turn and a messaged turn in the trace of the turn that sent them, under its call (%s)",
    async (order) => {
      const { spans, sent } = await sendBoth(order);
      const all = spans();
      const spawned = turnSpan(all, CHILD, "c-turn-1");
      expect(spawned.parentSpanId).toBe(spanOf(THREAD, "turn-1", "turn-1-spawn"));
      const told = turnSpan(all, CHILD, "c-turn-2");
      expect(told.parentSpanId).toBe(spanOf(THREAD, "turn-2", "turn-2-tell"));
      for (const [turn, trace, cause] of [
        ["c-turn-1", "turn-1", "spawn"],
        ["c-turn-2", "turn-2", "message"],
      ] as const) {
        const own = turnOf(all, CHILD, turn);
        expect(own.length).toBeGreaterThan(0);
        for (const span of own) {
          expect(span.traceId, span.name).toBe(traceOf(THREAD, trace));
          expect(attr(span, "bb.turn.cause"), span.name).toBe(cause);
          expect(attr(span, "bb.trace.root_thread_id"), span.name).toBe(THREAD);
          // Each thread is still its own conversation.
          expect(attr(span, "gen_ai.conversation.id"), span.name).toBe(CHILD);
        }
      }
      // The parent's own turns are the roots, in the traces they always had.
      for (const turn of ["turn-1", "turn-2"]) {
        expect(turnSpan(all, THREAD, turn).parentSpanId).toBeUndefined();
        for (const span of turnOf(all, THREAD, turn)) {
          expect(span.traceId, span.name).toBe(traceOf(THREAD, turn));
          expect(attr(span, "bb.turn.cause"), span.name).toBe("user");
          expect(attr(span, "bb.trace.root_thread_id"), span.name).toBe(THREAD);
        }
      }
      // Inside one trace the parent says it: no link says it again.
      expect(all.filter((span) => span.links)).toEqual([]);
      expectWhole(all);
      expect(new Set(all.map((span) => span.traceId)).size).toBe(2);
      // Nothing of a prompt or command line, which the parent's commands and the child's prompts carry.
      expect(JSON.stringify(sent)).not.toContain(SECRETS.prompt);
    },
  );

  const CHILD_2 = "thr_child2";
  /**
   * A parent whose first turn spawns a child, and which bb wakes when that
   * child finishes, `after` ms later; the woken turn spawns a second child.
   */
  async function woken(order: "parent-first" | "child-first", after = 5_000) {
    const parent = new History();
    const child = new History();
    const second = new History();
    const rounds = family(parent, child);
    rounds.spawned();
    const records: Record<string, Record<string, unknown>> = {
      [CHILD]: { parentThreadId: THREAD, createdAt: rounds.createdAt(), updatedAt: child.now },
      [CHILD_2]: { parentThreadId: THREAD },
    };
    const host = await setup({ threads: records });
    Object.assign(host.histories, { [THREAD]: parent, [CHILD]: child, [CHILD_2]: second });
    await host.emit("thread.idle", THREAD);
    await host.emit("thread.idle", CHILD);
    parent.wait(Math.max(0, child.now - parent.now) + after);
    parent.push("client/turn/requested", {
      requestId: "req-w",
      senderThreadId: null,
      initiator: "system",
      source: "tell",
      systemMessageKind: "child-completed",
      systemMessageSubject: { kind: "thread", threadId: CHILD, threadName: SECRETS.prompt },
      input: [{ type: "text", text: `[bb system]\n\n${SECRETS.prompt}`, mentions: [] }],
      execution: { model: "claude-fable-5-2" },
    });
    parent.wait(50).start("turn-w", "req-w");
    const spawn = { type: "commandExecution", id: "w-spawn", command: "bb thread spawn --parent-self --prompt-file p.md" };
    parent.push("item/started", { item: { ...spawn, status: "pending" } }, "turn-w");
    const createdAt = parent.now + 100;
    parent.wait(500);
    parent.push("item/completed", { item: { ...spawn, status: "completed", exitCode: 0 } }, "turn-w");
    parent.complete("turn-w");
    second.wait(createdAt - second.now);
    second.request("d-req-1").start("d-turn-1", "d-req-1");
    second.complete("d-turn-1");
    Object.assign(must(records[CHILD_2], "second child"), { createdAt, updatedAt: second.now });
    host.clock.now = Math.max(host.clock.now, parent.now, second.now) + 1_000;
    for (const id of order === "parent-first" ? [THREAD, CHILD_2] : [CHILD_2, THREAD]) await host.emit("thread.idle", id);
    return host;
  }

  it.each(["parent-first", "child-first"] as const)(
    "keeps a turn bb started, and the thread it spawns, in the trace of the request it follows (%s)",
    async (order) => {
      const host = await woken(order);
      const all = host.spans();
      const wake = turnSpan(all, THREAD, "turn-w");
      expect(wake.parentSpanId).toBe(spanOf(THREAD, "turn-1", "turn"));
      for (const span of turnOf(all, THREAD, "turn-w")) {
        expect(span.traceId, span.name).toBe(traceOf(THREAD, "turn-1"));
        expect(attr(span, "bb.turn.cause"), span.name).toBe("system");
        expect(attr(span, "bb.trace.root_thread_id"), span.name).toBe(THREAD);
      }
      // The second child finds its trace through the turn bb started, whichever is sent first.
      const later = turnSpan(all, CHILD_2, "d-turn-1");
      expect(later.traceId).toBe(traceOf(THREAD, "turn-1"));
      expect(later.parentSpanId).toBe(spanOf(THREAD, "turn-w", "w-spawn"));
      expect(attr(later, "bb.turn.cause")).toBe("spawn");
      expect(attr(later, "bb.trace.root_thread_id")).toBe(THREAD);
      expect(new Set(all.map((span) => span.traceId))).toEqual(new Set([traceOf(THREAD, "turn-1")]));
      expect(all.filter((span) => span.links)).toEqual([]);
      expectWhole(all);
      expect(JSON.stringify(host.sent)).not.toContain(SECRETS.prompt);
    },
  );

  it("starts a new trace for a turn bb started more than a day after the request it follows", async () => {
    const host = await woken("parent-first", 25 * 60 * 60_000);
    const all = host.spans();
    const wake = turnSpan(all, THREAD, "turn-w");
    expect(wake.traceId).toBe(traceOf(THREAD, "turn-w"));
    expect(wake.parentSpanId).toBeUndefined();
    expect(attr(wake, "bb.turn.cause")).toBe("system");
    // What it spawns goes with it.
    const later = turnSpan(all, CHILD_2, "d-turn-1");
    expect(later.traceId).toBe(traceOf(THREAD, "turn-w"));
    expect(later.parentSpanId).toBe(spanOf(THREAD, "turn-w", "w-spawn"));
    expectWhole(all);
  });

  it("compares recorded starts at the 24-hour boundary, including through a child", async () => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    host.history.request("first").wait(10_000);
    const startedAt = host.history.now;
    host.history.start("first", "first").complete("first");
    await host.emit("thread.idle", THREAD);
    host.history.wait(startedAt + 24 * 60 * 60_000 - host.history.now - 10_000);
    host.history.push("client/turn/requested", { requestId: "wake", initiator: "system" });
    host.history.wait(startedAt + 24 * 60 * 60_000 + 1 - host.history.now).start("wake", "wake");
    const child = new History(host.history.now + 30);
    host.histories[CHILD] = child;
    child.request("child").start("child", "child").complete("child");
    host.history.wait(1_000).complete("wake");
    host.clock.now = host.history.now + 1_000;
    await host.emit("thread.idle", CHILD);
    await host.emit("thread.idle", THREAD);
    expect(turnSpan(host.spans(), THREAD, "wake").traceId).toBe(traceOf(THREAD, "wake"));
    expect(turnSpan(host.spans(), CHILD, "child").traceId).toBe(traceOf(THREAD, "wake"));
    expectWhole(host.spans());
  });

  it("holds a turn back while the thread that sent it cannot be read, so it is not left outside its trace", async () => {
    const parent = new History();
    const child = new History();
    family(parent, child).spawned();
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    Object.assign(host.histories, { [THREAD]: parent, [CHILD]: child });
    await host.emit("thread.idle", THREAD);
    const events = parent.events;
    let broken = true;
    Object.defineProperty(parent, "events", {
      get: () => {
        if (broken) throw new Error("bb is busy");
        return events;
      },
    });
    host.clock.now = child.now + 1_000;
    await host.emit("thread.idle", CHILD);
    const childSpans = () => host.spans().filter((span) => attr(span, "bb.thread.id") === CHILD);
    expect(childSpans()).toHaveLength(0);
    broken = false;
    host.clock.now += 60_000;
    await host.tick();
    expect(turnSpan(childSpans(), CHILD, "c-turn-1").traceId).toBe(traceOf(THREAD, "turn-1"));
  });

  it("keeps the root chosen after a 15-minute placement timeout when reads recover", async () => {
    const parent = new History();
    const child = new History();
    family(parent, child).spawned();
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    Object.assign(host.histories, { [THREAD]: parent, [CHILD]: child });
    const events = parent.events;
    let broken = true;
    Object.defineProperty(parent, "events", {
      get: () => {
        if (broken) throw new Error("bb is busy");
        return events;
      },
    });
    host.clock.now = child.now + 1_000;
    await host.emit("thread.idle", CHILD);
    expect(host.spans()).toHaveLength(0);
    host.clock.now = child.now + 15 * 60_000 + 5_000;
    await host.tick();
    const own = turnSpan(host.spans(), CHILD, "c-turn-1");
    expect(own.traceId).toBe(traceOf(CHILD, "c-turn-1"));
    expect(own.parentSpanId).toBeUndefined();

    broken = false;
    child.start("wake").complete("wake");
    await host.emit("thread.idle", CHILD);
    expect(turnSpan(host.spans(), CHILD, "wake").traceId).toBe(own.traceId);
    expectWhole(host.spans());
  });

  it("puts the parent id on every span of a child's turn, its chat spans with cost too", async () => {
    const { spans } = await sendBoth("child-first");
    const child = spans().filter((span) => attr(span, "bb.thread.id") === CHILD);
    expect(child.length).toBeGreaterThan(2);
    for (const span of child) expect(attr(span, "bb.thread.parent_id"), span.name).toBe(THREAD);
    for (const span of spans().filter((span) => attr(span, "bb.thread.id") === THREAD)) {
      expect(attr(span, "bb.thread.parent_id"), span.name).toBeUndefined();
    }
  });

  it("keeps the trace and parent ids even when the parent project is excluded", async () => {
    const { spans } = await sendBoth("parent-first", { [THREAD]: { projectId: "proj_quiet" } }, { excludedProjects: "proj_quiet" });
    const all = spans();
    expect(all.some((span) => attr(span, "bb.thread.id") === THREAD)).toBe(false);
    const child = all.filter((span) => attr(span, "bb.thread.id") === CHILD);
    expect(child.length).toBeGreaterThan(0);
    for (const span of child) {
      expect(span.links, span.name).toBeUndefined();
      expect(attr(span, "bb.thread.parent_id")).toBe(THREAD);
      const parent = attr(span, "bb.turn.id") === "c-turn-1" ? "turn-1" : "turn-2";
      expect(span.traceId, span.name).toBe(traceOf(THREAD, parent));
      expect(attr(span, "bb.trace.root_thread_id"), span.name).toBe(THREAD);
    }
    expect(attr(turnSpan(all, CHILD, "c-turn-1"), "bb.turn.cause")).toBe("spawn");
    expect(attr(turnSpan(all, CHILD, "c-turn-2"), "bb.turn.cause")).toBe("message");
  });

  /** A parent turn that spawns a child, sent before the child has started; and the child, to start later. */
  async function spawnNotStarted(requestRecorded = false) {
    const parent = new History();
    const child = new History();
    parent.request("req-1").wait(50).start("turn-1", "req-1");
    const spawn = { type: "commandExecution", id: "turn-1-spawn", command: "bb thread spawn --parent-self --prompt-file p.md" };
    parent.push("item/started", { item: { ...spawn, status: "pending" } }, "turn-1");
    const createdAt = parent.now + 100;
    parent.wait(500);
    parent.push("item/completed", { item: { ...spawn, status: "completed", exitCode: 0 } }, "turn-1");
    parent.complete("turn-1");
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD, createdAt, updatedAt: createdAt } } });
    host.histories[THREAD] = parent;
    host.histories[CHILD] = child;
    if (requestRecorded) child.wait(createdAt - child.now).request("c-req-1");
    host.clock.now = parent.now + 2_000;
    await host.emit("thread.idle", THREAD);
    const start = () => {
      child.wait(host.clock.now - child.now);
      if (!requestRecorded) child.request("c-req-1");
      child.start("c-turn-1", "c-req-1");
      child.complete("c-turn-1");
    };
    return { host, start, createdAt };
  }
  const parentSpans = (spans: OtlpSpan[]) => spans.filter((span) => attr(span, "bb.thread.id") === THREAD);

  it("sends a parent immediately when its late-starting child's spawn prompt is recorded", async () => {
    const { host, start } = await spawnNotStarted(true);
    expect(turnSpan(host.spans(), THREAD, "turn-1").traceId).toBe(traceOf(THREAD, "turn-1"));
    host.clock.now += 60_000;
    start();
    await host.emit("thread.idle", CHILD);
    expect(turnSpan(host.spans(), CHILD, "c-turn-1").traceId).toBe(traceOf(THREAD, "turn-1"));
    expectWhole(host.spans());
  });

  it("pages the fake host's limited child list to find a spawned thread past its first page", async () => {
    const threads: Record<string, { parentThreadId: string; createdAt: number; updatedAt: number }> = {};
    for (let index = 0; index < 200; index++) {
      threads[`thr_old${index}`] = { parentThreadId: THREAD, createdAt: 1, updatedAt: 1 };
    }
    const host = await setup({ threads });
    for (const id of Object.keys(threads)) host.histories[id] = new History();
    const child = new History();
    host.histories[CHILD] = child;
    const rounds = family(host.history, child);
    rounds.spawned();
    threads[CHILD] = { parentThreadId: THREAD, createdAt: rounds.createdAt(), updatedAt: child.now };
    await host.claim({ [THREAD]: { trace: { key: KEY } } });
    expect(await host.bb.sdk.threads.list({ parentThreadId: THREAD, limit: 200 })).toHaveLength(200);
    await host.emit("thread.idle", THREAD);
    expect(linkOf(spanBy(host.spans(), THREAD, "turn-1-spawn"))).toEqual([
      { traceId: traceOf(CHILD, "c-turn-1"), spanId: spanOf(CHILD, "c-turn-1", "turn"), type: { stringValue: "spawned_thread" }, flags: 0x101 },
    ]);
  });

  it.each(["asc", "desc"] as const)("links to the first top-level turn in a child with many events (default %s)", async (order) => {
    const records: Record<string, Record<string, string | number>> = { [CHILD]: { parentThreadId: THREAD } };
    const host = await setup({ threads: records });
    const { history } = host;
    history.request("parent").start("parent", "parent");
    const call = { id: "spawn", type: "commandExecution", command: "bb thread spawn" };
    history.push("item/started", { item: call }, "parent");
    const createdAt = history.now + 50;
    history.wait(500).push("item/completed", { item: call }, "parent");
    history.complete("parent");

    const child = new History(createdAt);
    host.histories[CHILD] = child;
    child.request("first");
    if (order === "asc") {
      // A full page of requests can precede the first turn start.
      for (let index = 0; index < 100; index++) child.request(`queued-${index}`);
    }
    child.push("turn/started", { parentToolCallId: "handoff" }, "subagent");
    child.start("first", "first").complete("first");
    for (let index = 0; index < 30; index++) {
      const id = `later-${index}`;
      child.request(id).start(id, id).complete(id);
    }
    Object.assign(must(records[CHILD], "child record"), { createdAt, updatedAt: child.now });
    const list = eventsList(host.histories);
    host.harness.sdk.stub("threads.events.list", (query: Parameters<typeof list>[0]) =>
      list(query.threadId === CHILD ? { ...query, order: query.order ?? order } : query));

    await host.claim({ [THREAD]: { trace: { key: KEY } } });
    await host.emit("thread.idle", THREAD);
    expect(linkOf(spanBy(host.spans(), THREAD, "spawn"))).toEqual([
      { traceId: traceOf(CHILD, "first"), spanId: spanOf(CHILD, "first", "turn"), type: { stringValue: "spawned_thread" }, flags: 0x101 },
    ]);
  });

  it("reuses the same prompt page for spawns and messages across twenty children", async () => {
    const threads: Record<string, { parentThreadId: string; createdAt: number; updatedAt: number }> = {};
    const host = await setup({ threads });
    host.history.request("parent").start("parent", "parent");
    const call = { id: "spawn", type: "commandExecution", command: "bb thread spawn" };
    host.history.push("item/started", { item: call }, "parent");
    for (let index = 0; index < 20; index++) {
      const id = `thr_worker${index}`;
      const createdAt = host.history.now + index * 20;
      const child = new History(createdAt);
      child.request("child").start("child", "child").complete("child");
      host.histories[id] = child;
      threads[id] = { parentThreadId: THREAD, createdAt, updatedAt: child.now };
    }
    host.history.wait(1_000).push("item/completed", { item: call }, "parent");
    host.history.complete("parent");
    await host.claim({ [THREAD]: { trace: { key: KEY } } });
    const reads = await host.emit("thread.idle", THREAD);
    expect(linkOf(spanBy(host.spans(), THREAD, "spawn"))).toHaveLength(20);
    expect(reads).toBeLessThan(90);
  });

  it("uses the worker's workflow placement once for both links and spans", async () => {
    const host = await setup({ threads: { [THREAD]: { originPluginId: "workflows" } }, workflows: {
      metadata: { [THREAD]: { runId: "wf_one", callId: "call_0", originThreadId: "thr_owner" } },
      view: workflowView,
    } });
    host.histories['thr_owner'] = new History();
    host.history.turn();
    await host.emit("thread.idle", THREAD);
    const reads = host.harness.inspection.sdk.calls.filter((call) => JSON.stringify(call).includes("getPluginMetadata"));
    expect(reads).toHaveLength(1);
    expect(attr(turnSpan(host.spans(), THREAD, "turn-1"), "bb.workflow.run_id")).toBe("wf_one");
  });

  it("uses the recorded start for provider placement when a prompt was queued before the trace ended", async () => {
    const host = await setup({ threads: { [CHILD]: { parentThreadId: THREAD } } });
    const child = new History();
    host.histories[CHILD] = child;
    host.history.request("parent").start("parent", "parent").wait(1_000);
    child.wait(host.history.now - child.now);
    message(child, "child", THREAD);
    await host.claim({ [CHILD]: { trace: { key: KEY, endedAt: child.now + 250 } } });
    child.wait(10_000).start("child", "child").complete("child");
    host.history.wait(2_000).complete("parent");
    await host.emit("thread.idle", THREAD);
    await host.emit("thread.idle", CHILD);
    expect(turnSpan(host.spans(), CHILD, "child").traceId).toBe(traceOf(THREAD, "parent"));
    expect(host.spans().filter((span) => span.links)).toEqual([]);
    expectWhole(host.spans());
  });

  it("holds a turn back until the thread it spawned starts, then links its call to that thread's first turn", async () => {
    const { host, start } = await spawnNotStarted();
    expect(parentSpans(host.spans())).toHaveLength(0);
    host.clock.now += 30_000;
    start();
    host.clock.now += 60_000;
    await host.tick();
    expect(linkOf(spanBy(parentSpans(host.spans()), THREAD, "turn-1-spawn"))).toEqual([
      { traceId: traceOf(CHILD, "c-turn-1"), spanId: spanOf(CHILD, "c-turn-1", "turn"), type: { stringValue: "spawned_thread" }, flags: 0x101 },
    ]);
  });

  it("sends the turn without the link once the spawned thread has not started for 15 minutes", async () => {
    const { host, createdAt } = await spawnNotStarted();
    expect(parentSpans(host.spans())).toHaveLength(0);
    host.clock.now = createdAt + 15 * 60_000 + 2_000;
    await host.tick();
    const call = spanBy(parentSpans(host.spans()), THREAD, "turn-1-spawn");
    expect(call.links).toBeUndefined();
  });

  it("sends a turn without links when the other thread cannot be read", async () => {
    const parent = new History();
    const child = new History();
    const rounds = family(parent, child);
    rounds.spawned();
    const host = await setup({ threads: { [CHILD]: { parentThreadId: "thr_gone" } } });
    host.histories[CHILD] = child;
    await host.emit("thread.idle", CHILD);
    const sentChild = host.spans().filter((span) => attr(span, "bb.thread.id") === CHILD);
    expect(sentChild.length).toBeGreaterThan(0);
    expect(sentChild.every((span) => span.links === undefined)).toBe(true);
  });
});

describe("bb's model catalog", () => {
  const catalog = (models: Array<string | { id: string; displayName?: string; routeProviderId?: string }>) => ({
    modelLoadError: null,
    models: models.map((entry) =>
      typeof entry === "string"
        ? { id: entry, model: entry, displayName: entry }
        : { model: entry.id, displayName: entry.id, ...entry },
    ),
    providers: [{ id: "claude-code", capabilities: { modelCatalogScope: "host" } }],
  });
  const chats = (all: OtlpSpan[]) => all.filter((span) => span.name.startsWith("chat"));

  it("sends a model only bb lists, and keeps bb's list for ten minutes", async () => {
    const models = vi.fn(() => catalog(["myproxy/coder-2"]));
    const { history, emit, spans, harness, clock } = await setup({ models });
    history.turn({ model: "myproxy/coder-2" });
    await emit("thread.idle");
    const chat = must(chats(spans())[0], "chat span");
    expect(chat.name).toBe("chat myproxy/coder-2");
    expect(attr(chat, "gen_ai.request.model")).toBe("myproxy/coder-2");
    expect(attr(chat, "gen_ai.response.model")).toBe("coder-2");
    expect(attr(chat, "gen_ai.provider.name")).toBe("myproxy");
    expect(attr(chat, "bb.model.withheld")).toBeUndefined();
    expect(models).toHaveBeenCalledWith(expect.objectContaining({ providerId: "claude-code", preferCached: true }));

    clock.now += 5 * 60_000;
    history.turn({ model: "myproxy/coder-2" });
    await emit("thread.idle");
    expect(harness.inspection.sdk.callsTo("providers.models")).toHaveLength(1);

    clock.now += 6 * 60_000;
    history.turn({ model: "myproxy/coder-2" });
    await emit("thread.idle");
    expect(harness.inspection.sdk.callsTo("providers.models")).toHaveLength(2);
  });

  it("names a model as the sent part of a turn did when a retry after a restart cannot read bb's list", async () => {
    let requests = 0;
    const longTurn = (history: History) => {
      history.request("req-1", SECRETS.prompt, "myproxy/coder-2").start("t1", "req-1");
      for (let index = 0; index < 450; index++) {
        history.item("t1", { type: "reasoning", id: `r${index}` }, 10);
        history.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 10);
      }
      history.complete("t1");
    };
    const first = await setup({
      respond: () => (++requests === 2 ? 503 : 200),
      models: () => catalog(["myproxy/coder-2"]),
    });
    await first.emit("thread.active");
    longTurn(first.history);
    await first.emit("thread.idle");
    const sentFirst = first.spans();
    const kept = await Promise.all(
      [...(await first.bb.storage.kv.list("")).values()].map(async (key) => [key, await first.bb.storage.kv.get(key)] as const),
    );
    expect(Object.fromEntries(kept)[`thread:${THREAD}`]).toMatchObject({
      partial: { turnId: "t1", catalog: { "myproxy/coder-2": { route: null, alias: false } } },
    });
    await first.harness.lifecycle.dispose();

    // bb restarted, and no longer lists the model or answers at all.
    const second = await setup({
      models: () => {
        throw new Error("bb is busy");
      },
    });
    for (const [key, value] of kept) await second.bb.storage.kv.set(key, value);
    longTurn(second.history);
    second.clock.now = first.clock.now + 2 * 60_000;
    await second.tick();
    const all = [...sentFirst, ...second.spans()];
    // The chats still owed went out in the retry.
    expect(chats(second.spans()).length).toBeGreaterThan(0);
    expect(new Set(all.map((span) => span.spanId)).size).toBe(all.length);
    const sent = chats(all);
    expect(sent.length).toBeGreaterThan(400);
    expect(sent.filter((span) => attr(span, "gen_ai.request.model") !== "myproxy/coder-2")).toEqual([]);
    expect(sent.filter((span) => attr(span, "bb.model.withheld") !== undefined)).toEqual([]);
  });

  it("keeps a model withheld in the retry of a turn whose sent part withheld it, though bb now lists it", async () => {
    let requests = 0;
    let listed = false;
    const { history, emit, tick, spans, clock } = await setup({
      respond: () => (++requests === 2 ? 503 : 200),
      models: () => {
        if (!listed) throw new Error("bb is busy");
        return catalog(["myproxy/coder-2"]);
      },
    });
    await emit("thread.active");
    history.request("req-1", SECRETS.prompt, "myproxy/coder-2").start("t1", "req-1");
    for (let index = 0; index < 450; index++) {
      history.item("t1", { type: "reasoning", id: `r${index}` }, 10);
      history.item("t1", { type: "commandExecution", id: `c${index}`, command: "ls" }, 10);
    }
    history.complete("t1");
    await emit("thread.idle");
    const before = chats(spans()).length;
    expect(before).toBeGreaterThan(0);
    listed = true;
    clock.now += 2 * 60_000;
    await tick();
    const sent = chats(spans());
    expect(sent.length).toBeGreaterThan(before);
    expect(new Set(sent.map((span) => span.spanId)).size).toBe(sent.length);
    expect(sent.filter((span) => attr(span, "gen_ai.request.model") !== undefined)).toEqual([]);
    expect(sent.filter((span) => attr(span, "bb.model.withheld") !== true)).toEqual([]);
  });

  it("asks bb once for a fresh list when it lacks a model, then waits ten minutes to ask again", async () => {
    // bb's stored list is older than its fresh one.
    const models = vi.fn((args: { preferCached?: boolean }) =>
      catalog(args.preferCached ? ["myproxy/coder-2"] : ["myproxy/coder-2", "myproxy/coder-3"]),
    );
    const { history, emit, spans, clock } = await setup({ models });
    history.turn({ model: "myproxy/coder-3" });
    await emit("thread.idle");
    // bb's stored list was older than the model: the fresh one has it.
    expect(models.mock.calls.map((call) => (call as unknown as [{ preferCached: boolean }])[0].preferCached)).toEqual([
      true,
      false,
    ]);
    expect(attr(must(chats(spans()).at(-1), "chat"), "gen_ai.request.model")).toBe("myproxy/coder-3");

    clock.now += 60_000;
    history.turn({ model: "myproxy/unlisted-4" });
    await emit("thread.idle");
    expect(models).toHaveBeenCalledTimes(2);
    const withheld = must(chats(spans()).at(-1), "chat");
    expect(withheld.name).toBe("chat unknown");
    expect(attr(withheld, "bb.model.withheld")).toBe(true);
    expect(JSON.stringify(spans())).not.toContain("unlisted-4");

    clock.now += 10 * 60_000;
    history.turn({ model: "myproxy/unlisted-4" });
    await emit("thread.idle");
    expect(models.mock.calls.map((call) => (call as unknown as [{ preferCached: boolean }])[0].preferCached)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it("falls back to the name check when bb does not answer within two seconds", async () => {
    const { history, emit, spans, sent, harness } = await setup({ models: () => new Promise(() => undefined) });
    history.turn({ model: "openai/gpt-5" });
    await emit("thread.idle");
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    const chat = must(chats(spans())[0], "chat");
    expect(attr(chat, "gen_ai.request.model")).toBe("openai/gpt-5");
    expect(attr(chat, "gen_ai.response.model")).toBe("gpt-5");
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toContain("model catalog: unavailable for claude-code, using the name check");
  });

  it("falls back to the name check when bb refuses, withholding what only bb could vouch for", async () => {
    const { history, emit, spans, harness } = await setup({
      models: () => {
        throw new Error("no catalog");
      },
    });
    history.turn({ model: "myproxy/coder-2" });
    await emit("thread.idle");
    const chat = must(chats(spans())[0], "chat");
    expect(chat.name).toBe("chat unknown");
    expect(attr(chat, "bb.model.withheld")).toBe(true);
    const status = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as {
      stats: { modelsWithheld: number };
      modelCatalog: { state: string; unavailable: string[] };
    };
    expect(status.stats.modelsWithheld).toBe(1);
    expect(status.modelCatalog).toEqual({ state: "unavailable", unavailable: ["claude-code"] });
  });

  it("reads the catalog only in the export, never in an event handler", async () => {
    const models = vi.fn(() => new Promise(() => undefined));
    const { history, harness } = await setup({ models });
    history.turn({ model: "myproxy/coder-2" });
    const thread = makeThreadResponse({ id: THREAD, providerId: "claude-code", projectId: "proj_1" });
    const handled = await Promise.race([
      harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null }).then(() => "returned"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 200)),
    ]);
    expect(handled).toBe("returned");
    await harness.behavior.emitThreadEvent("thread.active", { thread });
    // Only the queued export asked, once.
    await vi.waitFor(() => expect(models).toHaveBeenCalledTimes(1));
  });

  it("prices an alias as the model the provider reported running", async () => {
    const { history, emit, spans } = await setup({
      models: () => catalog([{ id: "opus", displayName: "Opus alias" }, "claude-opus-5-5"]),
    });
    history.request("req-1", "a prompt", "opus").start("turn-1", "req-1");
    history.push(
      "thread/contextWindowUsage/updated",
      { providerThreadId: "p", contextWindowUsage: { usedTokens: 10, snapshot: { model: "claude-opus-5-5[1m]" } } },
      "turn-1",
    );
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "a reply" }, 600);
    history.complete("turn-1");
    await emit("thread.idle");
    const chat = must(chats(spans())[0], "chat");
    expect(attr(chat, "gen_ai.request.model")).toBe("opus");
    expect(attr(chat, "gen_ai.response.model")).toBe("claude-opus-5-5");
    expect(attr(chat, "gen_ai.provider.name")).toBe("anthropic");
  });

  it("sends and prices the models the modelIds setting names, and refuses entries that cannot be models", async () => {
    const { history, emit, spans, harness } = await setup({ settings: { modelIds: "myproxy/*, my-orchestrator=gpt-5" } });
    await expect(harness.behavior.setSettings({ modelIds: "ok-model, /Users/me/model.gguf" })).rejects.toThrow(
      /Not a model id, prefix\/\* or id=model-name: \/Users\/me\/model.gguf/,
    );
    await expect(harness.behavior.setSettings({ modelIds: "x=notes/plan" })).rejects.toThrow(/x=notes\/plan/);
    history.turn({ model: "myproxy/coder-2" });
    await emit("thread.idle");
    history.turn({ model: "my-orchestrator" });
    await emit("thread.idle");
    const first = chats(spans()).at(0);
    const second = chats(spans()).at(-1);
    expect(attr(must(first, "first"), "gen_ai.request.model")).toBe("myproxy/coder-2");
    expect(attr(must(second, "second"), "gen_ai.request.model")).toBe("my-orchestrator");
    expect(attr(must(second, "second"), "gen_ai.response.model")).toBe("gpt-5");
  });
});
