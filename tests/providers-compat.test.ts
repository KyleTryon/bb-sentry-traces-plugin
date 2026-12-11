/**
 * Compatibility with every bb agent provider, not just one. The fixtures are
 * the shapes real threads record (Claude Code, Codex, OpenCode, Antigravity,
 * Grok), with every prompt, path, label and id replaced by a placeholder.
 */
import { describe, expect, it } from "vitest";
import type { OtlpSpan } from "../src/core/otlp.js";
import { checkModel, modelName, providerName } from "../src/core/model.js";
import { TraceBuilder } from "../src/core/trace/builder.js";
import { promptOrigin, sentBy, startedByBb } from "../src/core/trace/cause.js";
import { callAt } from "../src/core/trace/links.js";
import { unwrapCommand } from "../src/core/trace/shell.js";
import { TRACE_EVENT_TYPES, type Span, type TraceEvent, type Turn } from "../src/core/trace/types.js";
import {
  contextAttributes,
  costDelta,
  parseRawUsage,
  readContextWindow,
  readCost,
  readTotal,
  toSentryUsage,
  usageDelta,
  usageReported,
  type RawUsage,
} from "../src/core/usage.js";
import { turnSpans, type TurnUsage } from "../src/export/spans.js";
import type { ThreadInfo } from "../src/thread.js";
import { attr } from "./helpers.js";

const T0 = 1_800_000_000_000;

/** Events at fixed times, as bb stores them: thread-scoped when no turn is given. */
function events(rows: Array<[at: number, type: string, data: unknown, turnId?: string]>): TraceEvent[] {
  return rows.map(([at, type, data, turnId], index) => ({
    seq: index + 1,
    createdAt: T0 + at,
    type,
    scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
    data,
  }));
}

function fold(rows: TraceEvent[], content = false): Turn[] {
  const builder = new TraceBuilder({ content });
  builder.apply(rows);
  return builder.snapshot(T0 + 10_000_000);
}

function only<T>(items: readonly T[], what: string): T {
  if (items.length !== 1 || items[0] === undefined) throw new Error(`expected one ${what}, got ${items.length}`);
  return items[0];
}

function spanById(turn: Turn, id: string): Span {
  return only(turn.spans.filter((span) => span.id === id), `span ${id}`);
}

function thread(providerId: string): ThreadInfo {
  return {
    id: "thr_example",
    title: null,
    projectId: "proj_example",
    providerId,
    parentThreadId: null,
    sourceThreadId: null,
    lifecycleOwnerThreadId: null,
    originKind: null,
    originPluginId: null,
    visibility: null,
    environmentId: null,
    hostId: null,
    isWorktree: null,
    environmentProviderId: null,
    workspaceKind: null,
    branch: null,
  };
}

function otlp(turn: Turn, providerId: string, usage = new Map<string, TurnUsage>()): OtlpSpan[] {
  return turnSpans(turn, { thread: thread(providerId), captureContent: false, now: T0 + 10_000_000, trace: null, usage });
}

const millis = (span: OtlpSpan) => Number((BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1_000_000n);
const named = (spans: OtlpSpan[], name: string) => only(spans.filter((span) => span.name === name), name);

const request = (model: string) => ({
  requestId: "creq_1",
  initiator: "user",
  source: "spawn",
  input: [{ type: "text", text: "PROMPT" }],
  execution: { model, reasoningLevel: "high", permissionMode: "auto" },
});
const opening = (model: string): Array<[number, string, unknown, string?]> => [
  [0, "client/turn/requested", request(model)],
  [10, "turn/started", { providerThreadId: "p" }, "t1"],
  [20, "turn/input/accepted", { clientRequestId: "creq_1" }, "t1"],
];

describe("input acceptance by scope and event order", () => {
  it.each([
    ["turn", "after"],
    ["thread", "after"],
    ["turn", "before"],
    ["thread", "before"],
  ])("matches %s-scoped prompts accepted %s their turn starts", (kind, order) => {
    const turnId = kind === "turn" ? "t1" : undefined;
    const scope = turnId ? { kind, turnId } : { kind };
    const early = order === "before";
    const accepted: Parameters<typeof events>[0][number] = [
      early ? 10 : 20, "turn/input/accepted", { clientRequestId: "creq_1", scope, providerThreadId: "p" },
    ];
    if (turnId) accepted[3] = turnId;
    const rows: Parameters<typeof events>[0] = [
      [0, "client/turn/requested", request("claude-sonnet-5")],
      [early ? 20 : 10, "turn/started", { providerThreadId: "p" }, "t1"],
      accepted,
      [30, "client/turn/requested", {
        requestId: "creq_2",
        initiator: "agent",
        source: "message",
        input: [{ type: "text", text: "STEER" }],
        execution: { model: "claude-opus-5", reasoningLevel: "low" },
      }],
      [40, "turn/input/accepted", { clientRequestId: "creq_2", scope: { kind: "turn", turnId: "t1" } }, "t1"],
      [50, "turn/completed", { status: "completed" }, "t1"],
    ];
    const builder = new TraceBuilder({ content: true });
    builder.apply(events(rows.sort((a, b) => a[0] - b[0])));

    expect(builder.earliestRequestToResume(0)).toBeNull();
    expect(only(builder.snapshot(), "turn")).toMatchObject({
      input: "PROMPT\n\nSTEER",
      model: "claude-sonnet-5",
      reasoningLevel: "high",
      initiator: "user",
      source: "spawn",
      requestSeq: 1,
    });
  });
});

const presentation = (detail?: string) => ({
  label: { pending: "Launching subagent", completed: "Launched subagent" },
  icon: { glyph: "UserRound" },
  title: "LABEL",
  ...(detail === undefined ? {} : { detail }),
});

/**
 * Claude Code today: a background `delegation` row whose call returns at
 * once (`item/delegation/completed`, thread-scoped), an agent task that ends
 * when the agent does, and the agent's own items pointing at the row.
 */
function claudeCodeDelegation(detail = "general-purpose agent", kind?: string): TraceEvent[] {
  const delegation = { type: "delegation", id: "i1", childRef: "toolu_1", label: "LABEL", background: true, subagent_type: kind };
  const task = { type: "backgroundTask", id: "i2", familyId: "f1", taskType: "local_agent", description: "LABEL", skipTranscript: false, foreground: false, parentToolCallId: "i1" };
  return events([
    ...opening("claude-opus-5-5[1m]"),
    [1_000, "item/started", { item: { ...delegation, status: "pending", presentation: presentation(detail) } }, "t1"],
    [1_100, "item/started", { item: { ...task, status: "pending", taskStatus: "running" } }, "t1"],
    [1_112, "item/delegation/completed", { item: { ...delegation, status: "completed", summary: "SUMMARY" } }],
    [2_000, "item/started", { item: { type: "commandExecution", id: "i3", command: "COMMAND", status: "pending", parentToolCallId: "i1" } }, "t1"],
    [2_500, "item/completed", { item: { type: "commandExecution", id: "i3", command: "COMMAND", status: "completed", exitCode: 0, parentToolCallId: "i1" } }, "t1"],
    [3_000, "item/completed", { item: { type: "reasoning", id: "i4", summary: [], content: ["THOUGHT"], parentToolCallId: "i1" } }, "t1"],
    [4_000, "turn/completed", { status: "completed" }, "t1"],
    [480_000, "item/backgroundTask/progress", { item: { ...task, status: "completed", taskStatus: "completed", usage: { totalTokens: 158_296 } } }],
    [480_000, "item/backgroundTask/completed", { item: { ...task, status: "completed", taskStatus: "completed", usage: { totalTokens: 159_194 } } }],
  ]);
}

describe("Claude Code delegation rows", () => {
  it("reads delegation events, which the SDK lists", () => {
    expect(TRACE_EVENT_TYPES).toContain("item/delegation/progress");
    expect(TRACE_EVENT_TYPES).toContain("item/delegation/completed");
  });

  it("ends the handoff when its call returns and the agent when its task does", () => {
    const turn = only(fold(claudeCodeDelegation()), "turn");
    const agent = spanById(turn, "i1");
    expect(agent).toMatchObject({ kind: "subagent", toolName: "Agent", agent: "general-purpose", background: true, tokens: 159_194, status: "completed" });
    expect(agent.callEnd! - agent.start).toBe(112);
    expect(agent.end! - agent.start).toBe(479_000);
    expect(spanById(turn, "i3").parentId).toBe("i1");
    expect(only(turn.activity, "activity").lane).toBe("i1");

    const spans = otlp(turn, "claude-code");
    const call = named(spans, "execute_tool Agent");
    const run = named(spans, "invoke_agent general-purpose");
    expect(millis(call)).toBe(112);
    expect(millis(run)).toBe(479_000);
    expect(attr(call, "gen_ai.transfer.target.name")).toBe("general-purpose");
    expect(run.parentSpanId).toBe(call.spanId);
    expect(attr(named(spans, "execute_tool shell"), "gen_ai.agent.name")).toBe("general-purpose");
    expect(JSON.stringify(spans)).not.toMatch(/LABEL|SUMMARY|COMMAND|THOUGHT|PROMPT/);
  });

  it("keeps a delegation running through its progress events", () => {
    const delegation = { type: "delegation", id: "i1", childRef: "toolu_1", label: "LABEL", background: true };
    const turn = only(
      fold(
        events([
          ...opening("claude-opus-5-5"),
          [1_000, "item/started", { item: { ...delegation, status: "pending", presentation: presentation() } }, "t1"],
          [2_000, "item/delegation/progress", { item: { ...delegation, status: "pending" } }],
          [3_000, "item/delegation/completed", { item: { ...delegation, status: "failed" } }],
          [4_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    expect(spanById(turn, "i1")).toMatchObject({ status: "failed", end: T0 + 3_000, callEnd: T0 + 3_000, agent: "subagent" });
  });

  it.each([
    ["Explore agent · model haiku", "Explore"],
    // Grok puts the bare kind there.
    ["general-purpose", "general-purpose"],
    ["model haiku", "subagent"],
    ["a team of agents", "subagent"],
    ["../../etc/passwd agent", "subagent"],
  ])("reads the kind from the detail line %j", (detail, kind) => {
    const turn = only(fold(claudeCodeDelegation(detail)), "turn");
    expect(spanById(turn, "i1").agent).toBe(kind);
  });

  it.each(["fix-acme-login", "fix-acme-login agent · model haiku", "pr-review-toolkit:code-reviewer agent"])(
    "keeps an unrecognized delegation detail out of agent names (%s)",
    (detail) => {
      const turn = only(fold(claudeCodeDelegation(detail)), "turn");
      expect(spanById(turn, "i1").agent).toBe("subagent");
      const spans = otlp(turn, "claude-code");
      expect(attr(named(spans, "execute_tool shell"), "gen_ai.agent.name")).toBe("subagent");
      expect(JSON.stringify(spans)).not.toMatch(/fix-acme-login|pr-review-toolkit/);
    },
  );

  it("prefers a structured subagent kind over the display detail", () => {
    const turn = only(fold(claudeCodeDelegation("Explore agent", "code-review")), "turn");
    expect(spanById(turn, "i1").agent).toBe("code-review");
  });

  it("completes a delegation task whose follow-up events omit parentToolCallId and taskType", () => {
    const delegation = { type: "delegation", id: "i1", childRef: "toolu_1", label: "LABEL", background: true };
    const rows = events([
      ...opening("claude-opus-5-5[1m]"),
      [1_000, "item/started", { item: { ...delegation, status: "pending", presentation: presentation("general-purpose agent") } }, "t1"],
      [1_100, "item/started", { item: { type: "backgroundTask", id: "i2", taskType: "local_agent", description: "LABEL", parentToolCallId: "i1", status: "pending" } }, "t1"],
      [1_112, "item/delegation/completed", { item: { ...delegation, status: "completed", summary: "SUMMARY" } }],
      [4_000, "turn/completed", { status: "completed" }, "t1"],
      [480_000, "item/backgroundTask/progress", { item: { type: "backgroundTask", id: "i2", status: "pending", usage: { totalTokens: 158_296 } } }],
      [480_500, "item/backgroundTask/completed", { item: { type: "backgroundTask", id: "i2", status: "completed", usage: { totalTokens: 159_194 } } }],
    ]);
    const turn = only(fold(rows), "turn");
    expect(spanById(turn, "i1")).toMatchObject({
      kind: "subagent",
      background: true,
      status: "completed",
      end: T0 + 480_500,
      tokens: 159_194,
    });
    expect(JSON.stringify(otlp(turn, "claude-code"))).not.toMatch(/LABEL|SUMMARY|PROMPT/);
  });
});

describe("subagents by shape", () => {
  it("keeps a background agent's failed handoff after the agent finishes", () => {
    const call = { type: "toolCall", id: "i1", tool: "Agent" };
    const task = { type: "backgroundTask", id: "i2", taskType: "local_agent", parentToolCallId: "i1" };
    const rows = events([
      ...opening("claude-opus-5-5"),
      [100, "item/started", { item: { ...call, status: "pending" } }, "t1"],
      [200, "item/started", { item: { ...task, status: "pending" } }, "t1"],
      [300, "item/completed", { item: { ...call, status: "failed", error: "HANDOFF ERROR" } }, "t1"],
      [400, "turn/completed", { status: "completed" }, "t1"],
      [500, "item/backgroundTask/completed", { item: { ...task, status: "completed" } }],
    ]);
    expect(spanById(only(fold(rows, true), "turn"), "i1")).toMatchObject({
      status: "failed",
      errorType: "tool_error",
      error: "HANDOFF ERROR",
      callEnd: T0 + 300,
      end: T0 + 500,
    });
    expect(spanById(only(fold(rows), "turn"), "i1").error).toBeNull();
  });

  it("does not reopen a finished background agent on late pending progress", () => {
    const call = { type: "toolCall", id: "i1", tool: "Agent" };
    const task = { type: "backgroundTask", id: "i2", taskType: "local_agent", parentToolCallId: "i1" };
    const rows = events([
      ...opening("claude-opus-5-5"),
      [100, "item/started", { item: { ...call, status: "pending" } }, "t1"],
      [200, "item/started", { item: { ...task, status: "pending" } }, "t1"],
      [300, "item/completed", { item: { ...call, status: "completed" } }, "t1"],
      [400, "turn/completed", { status: "completed" }, "t1"],
      [500, "item/backgroundTask/completed", { item: { ...task, status: "completed", usage: { totalTokens: 123 } } }],
      [600, "item/backgroundTask/progress", { item: { ...task, status: "pending", usage: { totalTokens: 100 } } }],
    ]);
    expect(spanById(only(fold(rows), "turn"), "i1")).toMatchObject({
      status: "completed",
      callEnd: T0 + 300,
      end: T0 + 500,
      tokens: 123,
    });
  });

  it("nests a forked Skill's agent under the Skill call", () => {
    const skill = { type: "toolCall", id: "i1", tool: "Skill", arguments: { skill: "code-review", args: "ARGS" } };
    const task = { type: "backgroundTask", id: "i2", familyId: "f1", taskType: "local_agent", description: "/code-review", skipTranscript: true, foreground: true, parentToolCallId: "i1" };
    const turn = only(
      fold(
        events([
          ...opening("claude-opus-5-5"),
          [1_000, "item/started", { item: { ...skill, status: "pending" } }, "t1"],
          [1_001, "item/started", { item: { ...task, status: "pending", taskStatus: "running" } }, "t1"],
          [2_000, "item/started", { item: { type: "fileRead", id: "i3", path: "/PATH", status: "pending", parentToolCallId: "i1" } }, "t1"],
          [2_100, "item/completed", { item: { type: "fileRead", id: "i3", path: "/PATH", status: "completed", parentToolCallId: "i1" } }, "t1"],
          [90_000, "item/backgroundTask/completed", { item: { ...task, status: "completed", taskStatus: "completed" } }],
          [90_010, "item/completed", { item: { ...skill, status: "completed", result: "RESULT" } }, "t1"],
          [91_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    expect(spanById(turn, "i1")).toMatchObject({ kind: "subagent", toolName: "Skill", agent: "code-review", end: T0 + 90_010 });
    expect(spanById(turn, "i3").parentId).toBe("i1");
    const spans = otlp(turn, "claude-code");
    expect(named(spans, "invoke_agent code-review").parentSpanId).toBe(named(spans, "execute_tool Skill").spanId);
    expect(attr(named(spans, "execute_tool Read"), "gen_ai.agent.name")).toBe("code-review");
  });

  it("does not take a command's own background task for an agent", () => {
    const command = { type: "commandExecution", id: "i1", command: "COMMAND" };
    const turn = only(
      fold(
        events([
          ...opening("claude-opus-5-5"),
          [1_000, "item/started", { item: { ...command, status: "pending" } }, "t1"],
          [1_010, "item/started", { item: { type: "backgroundTask", id: "i2", taskType: "local_bash", status: "pending", parentToolCallId: "i1" } }, "t1"],
          [1_020, "item/completed", { item: { ...command, status: "completed" } }, "t1"],
          [2_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    expect(spanById(turn, "i1").kind).toBe("command");
    expect(spanById(turn, "i2").parentId).toBeNull();
  });

  it("finds a subagent whose turn points at a tool of any name, even before the call", () => {
    const call = { type: "toolCall", id: "i1", tool: "spawn_helper", arguments: { agent: "planner", prompt: "PROMPT" } };
    const turn = only(
      fold(
        events([
          ...opening("some-model"),
          [900, "turn/started", { parentToolCallId: "i1" }, "sub"],
          [1_000, "item/started", { item: { ...call, status: "pending" } }, "t1"],
          [1_500, "item/started", { item: { type: "commandExecution", id: "i2", command: "COMMAND", status: "pending" } }, "sub"],
          [1_600, "item/completed", { item: { type: "commandExecution", id: "i2", command: "COMMAND", status: "completed" } }, "sub"],
          [1_700, "turn/completed", { status: "completed" }, "sub"],
          [1_800, "item/completed", { item: { ...call, status: "completed" } }, "t1"],
          [2_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    // A kind no provider defines is kept only with content.
    expect(spanById(turn, "i1")).toMatchObject({ kind: "subagent", toolName: "spawn_helper", agent: "subagent" });
    expect(spanById(turn, "i2").parentId).toBe("i1");
  });

  it("knows Antigravity's invoke_subagent by name, its kind by TypeName", () => {
    const call = { type: "toolCall", id: "i1", tool: "invoke_subagent", arguments: { Prompt: "PROMPT", Role: "ROLE Reviewer", TypeName: "research" } };
    const turn = only(
      fold(
        events([
          ...opening("gemini-4-neon"),
          [1_000, "item/started", { item: { ...call, status: "pending" } }, "t1"],
          [2_267, "item/completed", { item: { ...call, status: "completed" } }, "t1"],
          [3_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    expect(spanById(turn, "i1")).toMatchObject({ kind: "subagent", agent: "research", callEnd: T0 + 2_267 });
    expect(JSON.stringify(otlp(turn, "acp-antigravity"))).not.toMatch(/ROLE|PROMPT/);
  });

  it("takes OpenCode's lowercase task for a subagent only with a subagent_type", () => {
    const turns = fold(
      events([
        ...opening("opencode/deepseek-v4.1-flash-free"),
        [1_000, "item/started", { item: { type: "toolCall", id: "i1", tool: "task", arguments: { description: "LABEL", prompt: "PROMPT", subagent_type: "explore" }, status: "pending" } }, "t1"],
        [1_100, "item/completed", { item: { type: "toolCall", id: "i1", tool: "task", arguments: {}, status: "completed" } }, "t1"],
        [1_200, "item/started", { item: { type: "toolCall", id: "i2", tool: "task", arguments: { title: "TITLE" }, status: "pending" } }, "t1"],
        [1_300, "item/completed", { item: { type: "toolCall", id: "i2", tool: "task", arguments: {}, status: "completed" } }, "t1"],
        [2_000, "turn/completed", { status: "completed" }, "t1"],
      ]),
    );
    const turn = only(turns, "turn");
    expect(spanById(turn, "i1")).toMatchObject({ kind: "subagent", agent: "explore" });
    expect(spanById(turn, "i2").kind).toBe("tool");
  });

  it("refuses a kind with a path or spaces in it", () => {
    const turn = only(
      fold(
        events([
          ...opening("claude-opus-5-5"),
          [1_000, "item/started", { item: { type: "toolCall", id: "i1", tool: "Agent", arguments: { subagent_type: "team/secret-project" }, status: "pending" } }, "t1"],
          [1_100, "item/completed", { item: { type: "toolCall", id: "i1", tool: "Agent", arguments: {}, status: "completed" } }, "t1"],
          [2_000, "turn/completed", { status: "completed" }, "t1"],
        ]),
      ),
      "turn",
    );
    expect(spanById(turn, "i1").agent).toBe("subagent");
  });
});

describe("the model's thinking by shape", () => {
  // Claude Code records its thinking as `content`; Codex leaves `content`
  // empty and records a `summary`, one entry per section.
  const reasoning = (item: Record<string, unknown>) =>
    events([
      ...opening("gpt-6.2-sol"),
      [1_000, "item/started", { item: { type: "reasoning", id: "i1", summary: [], content: [] } }, "t1"],
      [2_000, "item/completed", { item: { type: "reasoning", id: "i1", ...item } }, "t1"],
      [3_000, "turn/completed", { status: "completed" }, "t1"],
    ]);

  it("reads Codex's summary sections with a blank line between them", () => {
    const rows = reasoning({ summary: ["**HEADING ONE**\n\nSECTION ONE", "**HEADING TWO**\n\nSECTION TWO"], content: [] });
    expect(only(fold(rows, true), "turn").thoughts.map((thought) => thought.text)).toEqual([
      "**HEADING ONE**\n\nSECTION ONE\n\n**HEADING TWO**\n\nSECTION TWO",
    ]);
    const turn = only(fold(rows), "turn");
    expect(turn.thoughts).toEqual([]);
    expect(JSON.stringify(otlp(turn, "codex"))).not.toMatch(/HEADING|SECTION|PROMPT/);
  });

  it("reads Claude Code's content as one text", () => {
    const rows = reasoning({ summary: [], content: ["THOUGHT ", "IN PIECES"] });
    expect(only(fold(rows, true), "turn").thoughts.map((thought) => thought.text)).toEqual(["THOUGHT IN PIECES"]);
  });

  it("keeps only the latest completion when a provider emits item/completed twice for the same id", () => {
    const rows = events([
      ...opening("claude-opus-5-5"),
      [1_000, "item/started", { item: { type: "reasoning", id: "r1", summary: [], content: [] } }, "t1"],
      [1_500, "item/completed", { item: { type: "reasoning", id: "r1", summary: [], content: ["DRAFT THOUGHT"] } }, "t1"],
      [1_800, "item/completed", { item: { type: "reasoning", id: "r1", summary: [], content: ["FINAL THOUGHT"] } }, "t1"],
      [2_000, "item/started", { item: { type: "agentMessage", id: "m1", text: "" } }, "t1"],
      [2_200, "item/completed", { item: { type: "agentMessage", id: "m1", text: "DRAFT REPLY" } }, "t1"],
      [2_500, "item/completed", { item: { type: "agentMessage", id: "m1", text: "FINAL REPLY" } }, "t1"],
      [3_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    const withContent = only(fold(rows, true), "turn");
    expect(withContent.thoughts).toEqual([{ at: T0 + 1_800, text: "FINAL THOUGHT" }]);
    expect(withContent.replies).toEqual([{ at: T0 + 2_500, text: "FINAL REPLY" }]);

    const withoutContent = only(fold(rows, false), "turn");
    expect(withoutContent.thoughts).toEqual([]);
    expect(withoutContent.replies).toEqual([]);
    expect(JSON.stringify(otlp(withoutContent, "claude-code"))).not.toMatch(/DRAFT|FINAL|THOUGHT|REPLY|PROMPT/);
  });
});

describe("unwrapCommand", () => {
  it.each([
    ["/bin/zsh -lc 'git status'", "git status"],
    ['/bin/bash -lc "npm test"', "npm test"],
    ["bash -lc 'ls -la'", "ls -la"],
    ["sh -c 'echo hi'", "echo hi"],
    ["zsh -c make", "make"],
    ['powershell -NoProfile -Command "Get-ChildItem"', "Get-ChildItem"],
    ["pwsh -Command Get-Date", "Get-Date"],
    ['powershell.exe -ExecutionPolicy Bypass -Command "Get-Item ."', "Get-Item ."],
    ['cmd /c "dir /b"', "dir /b"],
    ["cmd.exe /C dir", "dir"],
    ["git status", "git status"],
    ["bash script.sh", "bash script.sh"],
  ])("unwraps %j", (command, inner) => {
    expect(unwrapCommand(command)).toBe(inner);
  });

  it("unwraps a command given as words", () => {
    expect(unwrapCommand(["/bin/zsh", "-lc", "git status"])).toBe("git status");
    expect(unwrapCommand(["pwsh", "-NoProfile", "-Command", "Get-Date"])).toBe("Get-Date");
    expect(unwrapCommand(["git", "status"])).toEqual(["git", "status"]);
  });

  it.each([
    [["git", "commit", "-m", "fix: a && rm b"], "git commit", "completed"],
    [["rg", "a && npm test"], "rg", "completed"],
    [["npm", "test", "x | rg y"], "npm test", "failed"],
    [["/bin/bash", "-c", "git status && git push", "arg && npm test"], "git status,git push", "failed"],
  ])("keeps argv boundaries in %j", (command, chain, status) => {
    const row = { type: "commandExecution", id: "i1", command };
    const turn = only(fold(events([
      ...opening("gpt-6.2-sol"),
      [1_000, "item/started", { item: { ...row, status: "pending" } }, "t1"],
      [2_000, "item/completed", { item: { ...row, status: "completed", exitCode: command[0] === "git" ? 0 : 1 } }, "t1"],
      [3_000, "turn/completed", { status: "completed" }, "t1"],
    ])), "turn");
    expect(spanById(turn, "i1")).toMatchObject({ chain, status });
    const sent = named(otlp(turn, "codex"), "execute_tool shell");
    expect(attr(sent, "bb.command.chain")).toBe(chain);
    expect(JSON.stringify(sent)).not.toMatch(/fix: a|a && npm test|x \| rg y/);
  });

  it("changes only what is captured, never the tool name", () => {
    const command = { type: "commandExecution", id: "i1", command: "/bin/zsh -lc 'npm test'" };
    const rows = events([
      ...opening("gpt-6.2-sol"),
      [1_000, "item/started", { item: { ...command, status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...command, status: "completed", exitCode: 0 } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    expect(spanById(only(fold(rows, false), "turn"), "i1")).toMatchObject({ toolName: "shell", args: null });
    const span = spanById(only(fold(rows, true), "turn"), "i1");
    expect(span).toMatchObject({ toolName: "shell", args: "npm test" });
    expect(span).not.toHaveProperty("name");
  });
});

describe("a command's failure by shape", () => {
  // Grok over ACP reports every command that ran as completed, with its exit code.
  const row = (command: unknown) => ({ type: "commandExecution", id: "i1", command, cwd: "/example/dir", approvalStatus: null });
  const ran = (command: string, exitCode: number, status = "completed", content = false) => {
    const rows = events([
      ...opening("grok-4.7"),
      [1_000, "item/started", { item: { ...row(command), status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...row(command), status, aggregatedOutput: "OUTPUT", exitCode } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    return spanById(only(fold(rows, content), "turn"), "i1");
  };
  const FAILED = { status: "failed", errorType: "tool_error" };
  const COMPLETED = { status: "completed", errorType: null };

  it("fails a command called completed that exited with a code above 0", () => {
    expect(ran("./gradlew --version", 127)).toMatchObject({ ...FAILED, exitCode: 127 });
    expect(ran("ls /example/missing", 1)).toMatchObject(FAILED);
    expect(ran("grep -q x file", 2)).toMatchObject(FAILED);
    expect(ran("npm test", 0)).toMatchObject(COMPLETED);
    // Not an exit code a program gave.
    expect(ran("npm test", -1)).toMatchObject(COMPLETED);
  });

  it.each([
    "grep -q x file",
    "rg TODO src",
    "diff a b",
    "test -f x",
    "[ -f x ]",
    "[[ -n $X ]]",
    "which nothing",
    "command -v nothing",
    "pgrep -f server",
    "/usr/bin/grep x file",
    "sudo grep x /example/file",
    "cd /example/dir && grep x file",
    "cat file | grep x",
    "npm test | grep FAIL",
    "git diff | grep x",
  ])("does not fail %s for exit code 1, with or without content capture", (command) => {
    expect(ran(command, 1)).toMatchObject({ ...COMPLETED, exitCode: 1 });
    expect(ran(command, 1, "completed", true)).toMatchObject({ ...COMPLETED, exitCode: 1 });
  });

  it.each([
    // The line's exit code is its last command's.
    "grep x file && npm test",
    "grep x file; ls /example/missing",
    // A script of the project is not the program it shares a name with.
    "./scripts/test",
    "bin/test",
    "tools/diff a b",
    "for f in *; do grep x $f; done",
  ])("fails %s for exit code 1, with or without content capture", (command) => {
    expect(ran(command, 1)).toMatchObject(FAILED);
    expect(ran(command, 1, "completed", true)).toMatchObject(FAILED);
  });

  it("keeps the status of an agent that marks its own failures", () => {
    expect(ran("grep -q x file", 1, "failed")).toMatchObject(FAILED);
    expect(ran("npm test", 1, "interrupted")).toMatchObject({ status: "interrupted", errorType: "interrupted" });
  });

  it("reads a command line that came in an earlier event of the row", () => {
    // OpenCode's shape: a placeholder, then the line, then a completion that may not repeat it.
    const rows = (command: string) =>
      events([
        ...opening("glm-5.3"),
        [1_000, "item/started", { item: { ...row("shell"), status: "pending" } }, "t1"],
        [1_010, "item/started", { item: { ...row(command), status: "pending" } }, "t1"],
        [1_100, "item/completed", { item: { ...row(""), status: "completed", exitCode: 1 } }, "t1"],
        [2_000, "turn/completed", { status: "completed" }, "t1"],
      ]);
    expect(spanById(only(fold(rows("grep x file")), "turn"), "i1")).toMatchObject(COMPLETED);
    expect(spanById(only(fold(rows("npm test")), "turn"), "i1")).toMatchObject(FAILED);
  });

  it("clears the failure of a command that completes after all", () => {
    const rows = events([
      ...opening("grok-4.7"),
      [1_000, "item/started", { item: { ...row("npm test"), status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...row("npm test"), status: "failed", exitCode: 1 } }, "t1"],
      [1_200, "item/completed", { item: { ...row("npm test"), status: "completed", exitCode: 0 } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    expect(spanById(only(fold(rows), "turn"), "i1")).toMatchObject({ ...COMPLETED, exitCode: 0 });
  });

  it("counts it as a tool error of the turn and sends no output without content capture", () => {
    const rows = events([
      ...opening("grok-4.7"),
      [1_000, "item/started", { item: { ...row("COMMAND"), status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...row("COMMAND"), status: "completed", aggregatedOutput: "OUTPUT", exitCode: 127 } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    const spans = otlp(only(fold(rows), "turn"), "acp-grok");
    const root = only(spans.filter((span) => span.name.startsWith("invoke_agent")), "root");
    expect(root.attributes.find((attribute) => attribute.key === "bb.turn.tool_errors")?.value).toEqual({ intValue: "1" });
    const tool = named(spans, "execute_tool shell");
    expect(tool.status).toEqual({ code: 2, message: "tool_error" });
    expect(JSON.stringify(spans)).not.toContain("OUTPUT");
    expect(JSON.stringify(spans)).not.toContain("COMMAND");
  });
});

describe("command programs by shape", () => {
  it("takes OpenCode's command line from the event after its placeholder", () => {
    // OpenCode over ACP starts a command as `shell` and sends its line in a second `item/started`.
    const row = { type: "commandExecution", id: "i1", cwd: "/example/dir" };
    const rows = events([
      ...opening("example-model"),
      [1_000, "item/started", { item: { ...row, command: "shell", status: "pending" } }, "t1"],
      [1_050, "item/started", { item: { ...row, command: "git log --oneline -5", status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...row, command: "git log --oneline -5", status: "completed", exitCode: 0 } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    expect(spanById(only(fold(rows, false), "turn"), "i1")).toMatchObject({
      args: null,
      program: { name: "git", category: "vcs" },
    });
    expect(spanById(only(fold(rows, true), "turn"), "i1")).toMatchObject({
      args: "git log --oneline -5",
      program: { name: "git", category: "vcs" },
    });
  });

  it("keeps the program when a later event has no command line", () => {
    const row = { type: "commandExecution", id: "i1" };
    const rows = events([
      ...opening("example-model"),
      [1_000, "item/started", { item: { ...row, command: ["/bin/zsh", "-lc", "npm test"], status: "pending" } }, "t1"],
      [1_100, "item/completed", { item: { ...row, status: "completed", exitCode: 0 } }, "t1"],
      [2_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    expect(spanById(only(fold(rows, false), "turn"), "i1").program).toEqual({ name: "npm", category: "package" });
  });
});

describe("token usage conventions", () => {
  const raw = (value: Record<string, number>): RawUsage => parseRawUsage(value)!;
  // Real totals: Claude Code leaves its cache out of input, Codex counts it in.
  const claude = raw({ totalTokens: 12_496_491, inputTokens: 76, cachedInputTokens: 12_429_294, cacheReadInputTokens: 12_324_490, cacheWriteInputTokens: 104_804, outputTokens: 67_121, reasoningOutputTokens: 0 });
  const codex = raw({ totalTokens: 13_383_698, inputTokens: 13_344_292, cachedInputTokens: 13_086_720, cacheReadInputTokens: 13_086_720, cacheWriteInputTokens: 0, outputTokens: 39_406, reasoningOutputTokens: 6_962 });

  it("adds Claude Code's cache to its input", () => {
    for (const providerId of ["claude-code", null]) {
      expect(toSentryUsage(claude, providerId)).toEqual({
        inputTokens: 12_429_370,
        outputTokens: 67_121,
        totalTokens: 12_496_491,
        cacheReadTokens: 12_324_490,
        cacheWriteTokens: 104_804,
        reasoningTokens: 0,
      });
    }
  });

  it("reads the latest report beside the running total, as Claude Code and Codex send them", () => {
    // Claude Code: `last` is the latest result's usage, `total` bb's sum of them since the session started.
    const claudeEvent = {
      providerThreadId: "p",
      tokenUsage: {
        total: { totalTokens: 4_146_177, inputTokens: 88, cachedInputTokens: 4_118_807, cacheReadInputTokens: 3_994_245, cacheWriteInputTokens: 124_562, outputTokens: 27_282, reasoningOutputTokens: 0 },
        last: { totalTokens: 672_080, inputTokens: 12, cachedInputTokens: 667_530, cacheReadInputTokens: 657_194, cacheWriteInputTokens: 10_336, outputTokens: 4_538, reasoningOutputTokens: 0 },
        modelContextWindow: 1_000_000,
        promptCacheTtlMs: 3_600_000,
      },
    };
    const total = readTotal(claudeEvent)!;
    expect(total.latest).toBe(672_080);
    // bb restarted, and the session counted one result from 0 again.
    const restarted = readTotal({ tokenUsage: { total: claudeEvent.tokenUsage.last, last: claudeEvent.tokenUsage.last } })!;
    expect(usageDelta(restarted, total)).toMatchObject({ inputTokens: 12, outputTokens: 4_538 });
    // Codex: `last` is the latest request; its input holds the cache.
    const codexEvent = {
      tokenUsage: {
        total: { totalTokens: 7_159_526, inputTokens: 7_145_075, cachedInputTokens: 6_946_816, cacheReadInputTokens: 6_946_816, cacheWriteInputTokens: 0, outputTokens: 14_451, reasoningOutputTokens: 2_924 },
        last: { totalTokens: 146_880, inputTokens: 146_616, cachedInputTokens: 144_768, cacheReadInputTokens: 144_768, cacheWriteInputTokens: 0, outputTokens: 264, reasoningOutputTokens: 0 },
        modelContextWindow: 475_000,
      },
    };
    const before = readTotal({ tokenUsage: { total: { ...codexEvent.tokenUsage.total, totalTokens: 7_012_646, inputTokens: 6_998_459, cachedInputTokens: 6_802_048, cacheReadInputTokens: 6_802_048, outputTokens: 14_187 } } })!;
    expect(usageDelta(readTotal(codexEvent)!, before)).toMatchObject({ totalTokens: 146_880, outputTokens: 264 });
  });

  it("keeps Codex's input, which already holds its cache and reasoning", () => {
    for (const providerId of ["codex", null]) {
      expect(toSentryUsage(codex, providerId)).toEqual({
        inputTokens: 13_344_292,
        outputTokens: 39_406,
        totalTokens: 13_383_698,
        cacheReadTokens: 13_086_720,
        cacheWriteTokens: 0,
        reasoningTokens: 6_962,
      });
    }
  });

  it("lets a known provider decide where the total cannot", () => {
    // A stretch whose total is unknown, as after a provider restarts its count.
    const noTotal = raw({ inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 50 });
    expect(toSentryUsage(noTotal, "claude-code").inputTokens).toBe(1_600);
    expect(toSentryUsage(noTotal, "codex").inputTokens).toBe(1_000);
    // Ambiguous with no provider to go by: the input is taken to hold its cache.
    expect(toSentryUsage(noTotal, "pi").inputTokens).toBe(1_000);
  });

  it("knows a cache larger than the input cannot be part of it", () => {
    const split = raw({ inputTokens: 10, cachedInputTokens: 0, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 5 });
    expect(toSentryUsage(split, null)).toMatchObject({ inputTokens: 1_010, cacheReadTokens: 900, cacheWriteTokens: 100 });
    const cached = raw({ inputTokens: 10, cachedInputTokens: 1_000, outputTokens: 5 });
    expect(toSentryUsage(cached, "codex").inputTokens).toBe(1_010);
  });
});

describe("ACP prompt usage, as bb would record it (get-bb/bb#6968)", () => {
  // bb's proposed bridge (get-bb/bb#7153) turns an ACP prompt's `usage` into
  // bb's usual breakdown: input without its cache, the cache on its own, and
  // thinking added to the output when the agent's total says it was outside.
  // These are the breakdowns it would store for each kind of agent.
  const raw = (value: Record<string, number>): RawUsage => parseRawUsage(value)!;

  it("reads an agent whose input holds its cache (GLM)", () => {
    // ACP: totalTokens 2,482, inputTokens 2,432 (cache included), outputTokens 50, cachedReadTokens 2,000, thoughtTokens 20.
    const glm = raw({ totalTokens: 2_482, inputTokens: 432, cachedInputTokens: 2_000, cacheReadInputTokens: 2_000, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 20 });
    expect(toSentryUsage(glm, "acp-glm")).toEqual({
      inputTokens: 2_432,
      outputTokens: 50,
      totalTokens: 2_482,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 0,
      reasoningTokens: 20,
    });
  });

  it("reads an agent that counts neither its cache in its input nor its thinking in its output (Antigravity)", () => {
    const expected = {
      inputTokens: 9_500,
      outputTokens: 400,
      totalTokens: 9_900,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 0,
      reasoningTokens: 300,
    };
    // ACP: inputTokens 500, cachedReadTokens 9,000, outputTokens 100, thoughtTokens 300, totalTokens 9,900.
    // bb sees the thinking outside the output and adds it there.
    const whole = raw({ totalTokens: 9_900, inputTokens: 500, cachedInputTokens: 9_000, cacheReadInputTokens: 9_000, cacheWriteInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 300 });
    expect(toSentryUsage(whole, "acp-antigravity")).toEqual(expected);
    // The same turn with a total that leaves the cache out: bb cannot tell
    // the thinking was outside the output, so it is added here.
    const noCache = raw({ totalTokens: 900, inputTokens: 500, cachedInputTokens: 9_000, cacheReadInputTokens: 9_000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 300 });
    expect(toSentryUsage(noCache, "acp-antigravity")).toEqual({ ...expected, totalTokens: 9_900 });
  });

  it("adds no thinking to an output that a total with no cache shows already holds it", () => {
    // ACP: inputTokens 500, cachedReadTokens 9,000, outputTokens 400 (thinking included), thoughtTokens 300, totalTokens 900.
    const inside = raw({ totalTokens: 900, inputTokens: 500, cachedInputTokens: 9_000, cacheReadInputTokens: 9_000, cacheWriteInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 300 });
    expect(toSentryUsage(inside, "acp-antigravity")).toMatchObject({ inputTokens: 9_500, outputTokens: 400, reasoningTokens: 300 });
  });
});

describe("ACP cost", () => {
  it("finds no tokens or cost on Grok's and Antigravity's context window updates", () => {
    // All acp-grok and acp-agy threads report only how full the context window is.
    for (const update of [
      { providerThreadId: "p", contextWindowUsage: { usedTokens: 162_566, modelContextWindow: 256_000, estimated: false } },
      { providerThreadId: "p", contextWindowUsage: { usedTokens: 81_146, modelContextWindow: 1_048_576, estimated: false } },
    ]) {
      expect(readCost(update)).toBeNull();
      expect(readTotal(update)).toBeNull();
    }
  });

  it("tells tokens from a cost alone and from nothing", () => {
    const total = parseRawUsage({ totalTokens: 15, inputTokens: 10, outputTokens: 5 });
    expect(usageReported(total, null)).toBe("tokens");
    expect(usageReported(total, 0.5)).toBe("tokens");
    expect(usageReported(null, 0)).toBe("cost");
    expect(usageReported(null, null)).toBe("none");
    expect(usageReported(parseRawUsage({ totalTokens: 0, inputTokens: 0, outputTokens: 0 }), null)).toBe("none");
  });

  it("reads OpenCode's running cost in USD only", () => {
    const update = (cost: unknown) => ({ contextWindowUsage: { usedTokens: 81_191, modelContextWindow: 1_048_576, estimated: false, cost } });
    expect(readCost(update({ amount: 0.42, currency: "USD" }))).toBe(0.42);
    expect(readCost(update({ amount: 0.42, currency: "EUR" }))).toBeNull();
    expect(readCost(update(undefined))).toBeNull();
    expect(costDelta(0.5, 0.2)).toBeCloseTo(0.3);
    expect(costDelta(0.5, null)).toBe(0.5);
    // Went backwards: a new session counts from 0 again.
    expect(costDelta(0.1, 0.5)).toBe(0.1);
  });

  it("sends a provider's cost only where there are no tokens", () => {
    const rows = events([...opening("opencode/glm-5.3-flash"), [5_000, "turn/completed", { status: "completed" }, "t1"]]);
    const turn = only(fold(rows), "turn");
    const costOnly = new Map<string, TurnUsage>([["t1", { usage: null, turns: 1, costUsd: 0.0123 }]]);
    const chat = named(otlp(turn, "acp-opencode", costOnly), "chat opencode/glm-5.3-flash");
    expect(attr(chat, "gen_ai.cost.total_tokens")).toBe(0.0123);
    expect(attr(chat, "gen_ai.usage.input_tokens")).toBeUndefined();

    const usage = toSentryUsage(parseRawUsage({ totalTokens: 15, inputTokens: 10, outputTokens: 5 })!);
    const both = new Map<string, TurnUsage>([["t1", { usage, turns: 1, costUsd: 0.0123 }]]);
    const priced = named(otlp(turn, "acp-opencode", both), "chat opencode/glm-5.3-flash");
    expect(attr(priced, "gen_ai.cost.total_tokens")).toBeUndefined();
    expect(attr(priced, "gen_ai.usage.input_tokens")).toBe(10);
  });
});

describe("context window", () => {
  it("reads every provider's shape", () => {
    // ACP agents and Codex, at the top; OpenCode adds its running cost.
    const acp = { contextWindowUsage: { usedTokens: 81_146, modelContextWindow: 1_048_576, estimated: false } };
    const opencode = {
      contextWindowUsage: { ...acp.contextWindowUsage, cost: { amount: 0.42, currency: "USD" } },
    };
    // Claude Code, in a snapshot with a breakdown by category.
    const claude = {
      contextWindowUsage: {
        snapshot: {
          usedTokens: 144_390,
          contextWindowTokens: 1_000_000,
          autoCompactAtTokens: 967_000,
          estimated: true,
          categories: [{ id: "x", label: "System prompt", kind: "used", tokens: 3_930, entries: [] }],
        },
      },
    };
    expect(readContextWindow(acp)).toEqual({ usedTokens: 81_146, windowTokens: 1_048_576 });
    expect(readContextWindow(opencode)).toEqual({ usedTokens: 81_146, windowTokens: 1_048_576 });
    expect(readCost(opencode)).toBe(0.42);
    expect(readContextWindow(claude)).toEqual({ usedTokens: 144_390, windowTokens: 1_000_000 });
    // An estimate with no window yet, and one with nothing to say.
    expect(readContextWindow({ contextWindowUsage: { usedTokens: 12, modelContextWindow: null } })).toEqual({
      usedTokens: 12,
      windowTokens: null,
    });
    expect(readContextWindow({ contextWindowUsage: { usedTokens: null, modelContextWindow: 0 } })).toBeNull();
  });

  it("sends the utilization only with both numbers", () => {
    expect(contextAttributes({ usedTokens: 81_146, windowTokens: 1_048_576 })).toEqual({
      "bb.context.used": 81_146,
      "gen_ai.context.window_size": 1_048_576,
      "gen_ai.context.utilization": 0.0774,
    });
    expect(contextAttributes({ usedTokens: 12, windowTokens: null })["gen_ai.context.utilization"]).toBeUndefined();
    expect(contextAttributes(null)).toEqual({});
  });

  it("drops a reading of more tokens than the window holds, as Grok sends", () => {
    // acp-grok sends the input it billed for the turn as the tokens in use (get-bb/bb#7560).
    const grok = { providerThreadId: "p", contextWindowUsage: { usedTokens: 618_064, modelContextWindow: 256_000, estimated: false } };
    expect(contextAttributes(readContextWindow(grok))).toEqual({
      "bb.context.used": undefined,
      "gen_ai.context.window_size": 256_000,
      "gen_ai.context.utilization": undefined,
    });
    // A full window is still a reading.
    expect(contextAttributes({ usedTokens: 256_000, windowTokens: 256_000 })["gen_ai.context.utilization"]).toBe(1);
  });
});

describe("model and vendor names", () => {
  it.each([
    ["acp-opencode", "zai-coding-plan/glm-5.3", "zai-coding-plan"],
    // The gateway it went through, not the model's maker.
    ["acp-opencode", "opencode/deepseek-v4.1-flash-free", "opencode"],
    ["acp-opencode", "openrouter/anthropic/claude-opus-5-5", "openrouter"],
    ["acp-opencode", "mistralai/devstral-2", "mistral"],
    ["acp-opencode", "opencode/beam-free", "opencode"],
    ["acp-opencode", "google/some-model", "gcp.gemini"],
    ["acp-antigravity", "gemini-4-neon", "gcp.gemini"],
    ["acp-grok", "grok-4.7", "x_ai"],
    ["codex", "gpt-6.2-sol", "openai"],
    ["claude-code", "claude-opus-5-5", "anthropic"],
    ["claude-code", "opus", "anthropic"],
    ["pi", "local-model", "pi"],
    ["pi", null, "pi"],
  ])("names %s's %s as %s", (providerId, model, vendor) => {
    const verdict = checkModel(model);
    expect(providerName(verdict === "withheld" ? null : verdict, providerId)).toBe(vendor);
  });

  it("gives a turn bb starts without a prompt the model the thread last ran", () => {
    // Claude Code woken by its background agent finishing: no request, no accepted input.
    const rows = events([
      ...opening("claude-opus-5-5"),
      [1_000, "turn/completed", { status: "completed" }, "t1"],
      [5_000, "turn/started", { providerThreadId: "p" }, "t2"],
      [6_000, "turn/completed", { status: "completed" }, "t2"],
    ]);
    const turns = fold(rows);
    expect(turns.map((turn) => [turn.model, turn.modelSource])).toEqual([
      ["claude-opus-5-5", "request"],
      ["claude-opus-5-5", "inherited"],
    ]);
    // A fold that starts after the prompt takes the model it was handed.
    const later = new TraceBuilder({ content: false, model: "claude-opus-5-5" });
    later.apply(rows.slice(4));
    expect(only(later.snapshot(T0 + 10_000_000), "turn").model).toBe("claude-opus-5-5");
  });

  it("lets the model Claude Code reports replace an inherited one, never a requested one", () => {
    const snapshot = (model: string) => ({ providerThreadId: "p", contextWindowUsage: { usedTokens: 1, snapshot: { model } } });
    const rows = events([
      ...opening("claude-opus-5-5"),
      [500, "thread/contextWindowUsage/updated", snapshot("claude-sonnet-5-5"), "t1"],
      [1_000, "turn/completed", { status: "completed" }, "t1"],
      [5_000, "turn/started", { providerThreadId: "p" }, "t2"],
      [5_500, "thread/contextWindowUsage/updated", snapshot("claude-haiku-5-5"), "t2"],
      [6_000, "turn/completed", { status: "completed" }, "t2"],
    ]);
    const [requested, woken] = fold(rows);
    expect([requested?.model, requested?.modelSource]).toEqual(["claude-opus-5-5", "request"]);
    expect([woken?.model, woken?.modelSource]).toEqual(["claude-haiku-5-5", "reported"]);
  });

  it("takes the model Claude Code names in its context snapshot when no prompt named one", () => {
    const rows = events([
      [0, "turn/started", { providerThreadId: "p" }, "t1"],
      [100, "thread/contextWindowUsage/updated", { providerThreadId: "p", contextWindowUsage: { usedTokens: 50_000, modelContextWindow: 1_000_000, estimated: false, snapshot: { model: "claude-opus-5-5[1m]", usedTokens: 50_000, contextWindowTokens: 1_000_000 } } }, "t1"],
      [1_000, "turn/completed", { status: "completed" }, "t1"],
      [2_000, "turn/started", { providerThreadId: "p" }, "t2"],
      [2_100, "thread/contextWindowUsage/updated", { providerThreadId: "p", contextWindowUsage: { usedTokens: 1, snapshot: { model: "not a model, a sentence" } } }, "t2"],
      [3_000, "turn/completed", { status: "completed" }, "t2"],
    ]);
    const [first, second] = fold(rows);
    expect(first?.model).toBe("claude-opus-5-5[1m]");
    expect(first?.modelSource).toBe("reported");
    // Sent without the context window suffix, as pricing tables name it.
    const chat = named(otlp(first!, "claude-code", new Map([["t1", { usage: null, turns: 1, costUsd: 0.01 }]])), "chat claude-opus-5-5");
    expect(attr(chat, "gen_ai.request.model")).toBe("claude-opus-5-5");
    // Free text is never taken for a model: the thread's model stays.
    expect(second?.model).toBe("claude-opus-5-5[1m]");
  });

  it("prices Claude Code's alias as the model its context snapshot names", () => {
    // Shape: the prompt asks for `opus`; the snapshot names the model behind it.
    const rows = events([
      ...opening("opus"),
      [500, "thread/contextWindowUsage/updated", { providerThreadId: "p", contextWindowUsage: { usedTokens: 1, snapshot: { model: "claude-opus-5-5[1m]" } } }, "t1"],
      [1_000, "turn/completed", { status: "completed" }, "t1"],
    ]);
    const turn = only(fold(rows), "turn");
    expect([turn.model, turn.modelSource, turn.reports.map((report) => report.model)]).toEqual(["opus", "request", ["claude-opus-5-5[1m]"]]);
    const chat = named(otlp(turn, "claude-code", new Map([["t1", { usage: null, turns: 1, costUsd: 0.01 }]])), "chat opus");
    expect(attr(chat, "gen_ai.request.model")).toBe("opus");
    expect(attr(chat, "gen_ai.response.model")).toBe("claude-opus-5-5");
  });

  it("sends a user's own namespace that only bb's catalog lists, under the route it names", () => {
    // Shape: OpenCode's catalog entry for a model behind a user-configured proxy.
    const turn = only(fold(events([...opening("myproxy/coder-2"), [1_000, "turn/completed", { status: "completed" }, "t1"]])), "turn");
    const models = { catalog: (id: string) => (id === "myproxy/coder-2" ? { route: "myproxy", alias: false } : null) };
    const spans = turnSpans(turn, { thread: thread("acp-opencode"), captureContent: false, now: T0 + 10_000_000, trace: null, usage: new Map(), models });
    const root = named(spans, "invoke_agent acp-opencode");
    expect(attr(root, "gen_ai.request.model")).toBe("myproxy/coder-2");
    expect(attr(root, "gen_ai.response.model")).toBe("coder-2");
    expect(attr(root, "gen_ai.provider.name")).toBe("myproxy");
    // Without the catalog, nothing vouches for it.
    expect(attr(named(otlp(turn, "acp-opencode"), "invoke_agent acp-opencode"), "bb.model.withheld")).toBe(true);
  });

  it("drops a context window suffix from the model id", () => {
    expect(modelName("claude-opus-4-6[1m]")).toBe("claude-opus-4-6");
    expect(modelName("gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(modelName("")).toBeNull();
  });

  it("reports the requested model as the response model unless bb saw a fallback", () => {
    const turn = only(fold(claudeCodeDelegation()), "turn");
    const spans = otlp(turn, "claude-code");
    const root = named(spans, "invoke_agent claude-code");
    expect(attr(root, "gen_ai.request.model")).toBe("claude-opus-5-5");
    expect(attr(root, "gen_ai.response.model")).toBe("claude-opus-5-5");
    for (const chat of spans.filter((span) => span.name.startsWith("chat "))) {
      expect(chat.name).toBe("chat claude-opus-5-5");
      expect(attr(chat, "gen_ai.response.model")).toBe("claude-opus-5-5");
    }
  });
});

describe("what started a turn, by the shape of its prompt", () => {
  const execution = { model: "claude-opus-5-5" };
  const prompt = (requestId: string, fields: Record<string, unknown>) => ({
    direction: "outbound",
    requestId,
    senderThreadId: null,
    senderUserId: "usr_example",
    systemMessageKind: "unlabeled",
    systemMessageSubject: null,
    input: [{ type: "text", text: "PROMPT" }],
    target: { kind: "new-turn" },
    execution,
    ...fields,
  });
  // bb waking a parent when a child finishes, as it records it for every provider.
  const woken = prompt("r2", {
    source: "tell",
    initiator: "system",
    systemMessageKind: "child-completed",
    systemMessageSubject: { kind: "thread", threadId: "thr_child", threadName: "TITLE", outcomes: [{ threadId: "thr_child", status: "completed" }] },
  });
  const spawned = prompt("r1", { source: "spawn", initiator: "user", target: { kind: "thread-start" } });
  const told = prompt("r3", { source: "tell", initiator: "agent", senderThreadId: "thr_other" });
  const typed = prompt("r4", { source: "tell", initiator: "user" });
  const child = { id: "thr_example", parentThreadId: "thr_parent" };

  it("takes a turn bb started for one, whatever its notice is about", () => {
    expect(startedByBb(promptOrigin(woken))).toBe(true);
    expect(sentBy(child, promptOrigin(woken))).toBeNull();
    const other = { ...woken, systemMessageKind: "environment-directory-updated", systemMessageSubject: { kind: "directory", path: "/PATH" } };
    expect(startedByBb(promptOrigin(other))).toBe(true);
    for (const row of [spawned, told, typed]) expect(startedByBb(promptOrigin(row))).toBe(false);
  });

  it("takes a spawn prompt of a child for its parent's, and a message for its sender's", () => {
    expect(sentBy(child, promptOrigin(spawned))).toEqual({ from: "thr_parent", cause: "spawn" });
    expect(sentBy({ id: "thr_example", parentThreadId: null }, promptOrigin(spawned))).toBeNull();
    expect(sentBy(child, promptOrigin(told))).toEqual({ from: "thr_other", cause: "message" });
    // A person writing in a child thread starts a turn of their own.
    expect(sentBy(child, promptOrigin(typed))).toBeNull();
    // A sender that does not read as a thread id is not one.
    expect(sentBy(child, promptOrigin({ ...told, senderThreadId: "../PATH" }))).toBeNull();
  });

  it("keeps the same words on the folded turn", () => {
    const turns = fold(
      events([
        [0, "client/turn/requested", spawned],
        [10, "turn/started", {}, "t1"],
        [10, "turn/input/accepted", { clientRequestId: "r1" }, "t1"],
        [500, "turn/completed", { status: "completed" }, "t1"],
        [1_000, "client/turn/requested", woken],
        [1_010, "turn/started", {}, "t2"],
        [1_010, "turn/input/accepted", { clientRequestId: "r2" }, "t2"],
        [1_500, "turn/completed", { status: "completed" }, "t2"],
      ]),
    );
    expect(turns.map((turn) => [turn.initiator, turn.source, turn.sender])).toEqual([
      ["user", "spawn", null],
      ["system", "tell", null],
    ]);
  });
});

describe("a workflow launched through bb's MCP tool, by shape", () => {
  // Claude Code as bb records it: the MCP prefix split into `server` and `tool`.
  const split = { type: "toolCall", id: "i1", tool: "bb_workflow_run", server: "bb", arguments: { script: "SCRIPT" } };
  // The same call with the tool's name as the agent sees it.
  const prefixed = { type: "toolCall", id: "i1", tool: "mcp__bb-bridge__bb_workflow_run", arguments: { script: "SCRIPT" } };

  it.each([["split", split], ["prefixed", prefixed]])("finds the %s call as the launching one", (_, call) => {
    const turns = fold(
      events([
        ...opening("claude-opus-5-5"),
        [1_000, "item/started", { item: { ...call, status: "pending" } }, "t1"],
        [1_100, "item/started", { item: { type: "commandExecution", id: "i2", command: "COMMAND", status: "pending" } }, "t1"],
        [2_000, "item/completed", { item: { type: "commandExecution", id: "i2", command: "COMMAND", status: "completed" } }, "t1"],
        [3_000, "item/completed", { item: { ...call, status: "completed", result: "RESULT" } }, "t1"],
        [4_000, "turn/completed", { status: "completed" }, "t1"],
      ]),
    );
    expect(callAt(turns, T0 + 1_500, "workflow")?.span?.id).toBe("i1");
  });

  it("does not take another server's tool of a similar name for it", () => {
    const turns = fold(
      events([
        ...opening("claude-opus-5-5"),
        [1_000, "item/started", { item: { ...prefixed, tool: "mcp__other__not_bb_workflow_run", status: "pending" } }, "t1"],
        [3_000, "item/completed", { item: { ...prefixed, tool: "mcp__other__not_bb_workflow_run", status: "completed" } }, "t1"],
        [4_000, "turn/completed", { status: "completed" }, "t1"],
      ]),
    );
    expect(callAt(turns, T0 + 1_500, "workflow")?.span).toBeNull();
  });
});
