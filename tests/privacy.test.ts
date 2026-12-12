/**
 * What may leave the machine, especially with content capture off: provider
 * attributes, error text and free-text names, the scrubber's coverage and
 * speed, and the shape of what is sent (times, strings, redirects).
 */
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { envelope, nanos, span as otlpSpan, attributes } from "../src/core/otlp.js";
import { recap, scrub, scrubLine, scrubTail } from "../src/core/scrub/cut.js";
import { scrubSecrets } from "../src/core/scrub/secrets.js";
import { rescrubText, scrubText, scrubValue } from "../src/core/scrub/value.js";
import { checkModel, modelName, pricingName } from "../src/core/model.js";
import { errorCode, identifier, oneLine, toolName } from "../src/core/text.js";
import { TraceBuilder } from "../src/core/trace/builder.js";
import { programTable } from "../src/core/trace/programs.js";
import type { Turn } from "../src/core/trace/types.js";
import { HostInfoReader } from "../src/export/host-info.js";
import { resourceOf } from "../src/export/settings.js";
import { turnSpans } from "../src/export/spans.js";
import { resanitizeContent, sanitizeAttributes, sanitizeContent, sanitizeSharedAttributes, traceSchema } from "../src/integrations/providers/schema.js";
import { deletedTraceSpans, providerSpans } from "../src/integrations/providers/spans.js";
import type { TraceContext } from "../src/integrations/providers/types.js";
import { workflowSpans } from "../src/integrations/workflows/spans.js";
import { parseDsn, sendSpans } from "../src/sentry.js";
import type { ThreadInfo } from "../src/thread.js";
import { attr, DSN, History, SECRETS, SLOW_PATH_MS } from "./helpers.js";
import { disposeHosts, setup } from "./host.js";
import type { OtlpSpan } from "../src/core/otlp.js";

const THREAD: ThreadInfo = {
  id: "thr_one",
  title: "A title",
  projectId: "proj_1",
  providerId: "claude-code",
  parentThreadId: null,
  sourceThreadId: null,
  lifecycleOwnerThreadId: null,
  originKind: null,
  originPluginId: null,
  visibility: null,
  environmentId: "env_1",
  hostId: "host_1",
  isWorktree: null,
  environmentProviderId: null,
  workspaceKind: null,
  branch: "kyle/secret-branch",
};

function context(overrides: Partial<TraceContext> = {}): TraceContext {
  return {
    provider: "example-provider",
    traceKey: "run_42",
    endedAt: null,
    parentKey: "root",
    agentId: null,
    agentName: null,
    model: null,
    pipeline: null,
    traceAttributes: {},
    attributes: {},
    ...overrides,
  };
}

function oneTurn(history: History, content: boolean, now = history.now + 1_000): Turn {
  const builder = new TraceBuilder({ content });
  builder.apply(history.events);
  const turn = builder.snapshot(now)[0];
  if (!turn) throw new Error("no turn");
  return turn;
}

function spansFor(turn: Turn, captureContent: boolean, trace: TraceContext | null = null, thread = THREAD) {
  return turnSpans(turn, { thread, captureContent, now: turn.start + 60_000, trace, usage: new Map() });
}

/** Everything a list of spans would send, as one string. */
const wire = (spans: OtlpSpan[]) => JSON.stringify(spans);

describe("provider attributes", () => {
  const sneaky = {
    "gen_ai.input.messages": "secret prompt",
    "GEN_AI.output.messages": "secret reply",
    "gen_ai.tool.call.arguments": "secret args",
    "gen_ai.prompt": "secret prompt 2",
    "gen_ai.system_instructions": "secret system",
    "bb.environment.branch": "secret-branch",
    "bb.span.detail": "secret detail",
    "SENTRY.op": "evil",
    "Gen_Ai.Conversation.Id": "someone-else",
    "BB.Thread.id": "thr_other",
    "gen_ai.usage.input_tokens": 1_000_000,
    "gen_ai.cost.total": 99,
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": "fake-model",
    "gen_ai.response.model": "fake-model",
    "example.role": "coordinator",
  };

  it("refuses every plugin span attribute in a shared provider map", () => {
    const src = new URL("../src/", import.meta.url);
    const keys = new Set<string>();
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      const code = readFileSync(new URL(file, src), "utf8");
      for (const [, key] of code.matchAll(/"((?:bb|gen_ai|error|process|sentry)\.[\w.]+)"\s*:/g)) {
        if (key) keys.add(key);
      }
    }
    expect(keys).toContain("bb.agent.role");
    expect(keys).toContain("gen_ai.context.utilization");
    const values = Object.fromEntries([...keys].map((key) => [key.toUpperCase(), "forged"]));
    expect(sanitizeSharedAttributes(values)).toEqual({});
  });

  it("filters provider strings with content off and scrubs before cutting with content on", () => {
    const values = {
      "example.state": "in_progress",
      "example.prompt": "The user asked for a password=hunter2",
      "example.token": "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "example.path": "/Users/example/input",
      "example.count": 7,
      "example.ok": false,
    };
    const history = new History();
    history.turn();
    const threadSpans = spansFor(oneTurn(history, false), false, context({ traceAttributes: values, attributes: values }));
    const snapshot = traceSchema.parse({
      key: "run_42", ended: true, attributes: values,
      spans: [{ key: "root", name: "run", start: 1, end: 2, attributes: values }],
    });
    for (const span of [...threadSpans, ...providerSpans(context(), snapshot, false)]) {
      expect(attr(span, "example.state")).toBe("in_progress");
      expect(attr(span, "example.count")).toBe(7);
      expect(attr(span, "example.ok")).toBe(false);
      for (const field of ["prompt", "token", "path"]) expect(attr(span, `example.${field}`)).toBeUndefined();
    }

    const boundary = `${"a".repeat(1_978)} ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ${"😀".repeat(20)}`;
    const withContent = spansFor(oneTurn(history, true), true, context({
      traceAttributes: { "example.note": boundary }, attributes: values,
    }));
    const [span] = withContent;
    expect(attr(span!, "example.note")).toContain("[redacted]");
    expect(String(attr(span!, "example.note")).length).toBeLessThanOrEqual(2_000);
    expect(attr(span!, "example.prompt")).toContain("The user asked");
    expect(wire(withContent)).not.toMatch(/ghp_|hunter2|\\ud[89ab][0-9a-f]{2}/i);
  });

  it("scrubs provider agent labels before cutting with capture on and omits them with capture off", () => {
    const history = new History();
    history.turn();
    const trace = context({
      agentName: "Senior Dev ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      agentId: `${"a".repeat(68)} ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`,
    });
    const [root] = spansFor(oneTurn(history, true), true, trace);
    expect(attr(root!, "gen_ai.agent.name")).toBe("Senior Dev [redacted]");
    expect(attr(root!, "bb.agent.id")).toBe(`${"a".repeat(68)} [redacted]`);

    const [redacted] = spansFor(oneTurn(history, false), false, trace);
    expect(attr(redacted!, "gen_ai.agent.name")).toBe("claude-code");
    expect(attr(redacted!, "bb.agent.id")).toBeUndefined();
  });

  it("keeps provider content from overriding attributes or spoofing protected keys", () => {
    const snapshot = traceSchema.parse({
      key: "run_42", ended: true, attributes: { "example.state": "running" },
      spans: [{
        key: "root", name: "run", start: 1, end: 2,
        attributes: { "gen_ai.usage.input_tokens": 400, "gen_ai.request.model": "model-a", "example.result": 2 },
        content: {
          "gen_ai.usage.input_tokens": "12345", "gen_ai.request.model": "fake-model",
          "GEN_AI.Response.Model": "fake-model", "gen_ai.tool.call.id": "fake-call",
          "example.result": "the result", "EXAMPLE.STATE": "fake-state", "bb.span.detail": "fake-detail",
          "gen_ai.input.messages": "the prompt", "example.note": "a note",
        },
      }],
    });
    const [root] = providerSpans(context(), snapshot, true);
    expect(attr(root!, "gen_ai.usage.input_tokens")).toBe(400);
    expect(attr(root!, "gen_ai.request.model")).toBe("model-a");
    expect(attr(root!, "example.result")).toBe(2);
    expect(attr(root!, "example.state")).toBe("running");
    expect(attr(root!, "gen_ai.input.messages")).toBe("the prompt");
    expect(attr(root!, "example.note")).toBe("a note");
    expect(wire([root!])).not.toMatch(/fake-|the result/);
  });

  it("keeps content, usage and plugin-owned keys out of thread and trace attributes", () => {
    const history = new History();
    history.turn();
    const trace = context({
      traceAttributes: sanitizeAttributes(sneaky),
      attributes: sanitizeAttributes(sneaky),
    });
    const spans = spansFor(oneTurn(history, false), false, trace);
    const sent = wire(spans);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("evil");
    expect(sent).not.toContain("someone-else");
    expect(sent).not.toContain("fake-model");
    for (const span of spans) expect(attr(span, "gen_ai.usage.input_tokens")).toBeUndefined();
    for (const span of spans) {
      expect(attr(span, "example.role")).toBe("coordinator");
      expect(attr(span, "gen_ai.cost.total")).toBeUndefined();
    }
  });

  it("keeps every Sentry key for user or model text out of attributes, in any case", () => {
    const keys = [
      "gen_ai.response.text",
      "gen_ai.response.tool_calls",
      "gen_ai.tool.input",
      "gen_ai.tool.output",
      "gen_ai.request.available_tools",
      "gen_ai.tool.description",
      "gen_ai.tool.definitions",
      "gen_ai.system_instructions",
      "GEN_AI.Response.Text",
      "Gen_AI.Tool.Output",
    ];
    const values: Record<string, string> = { "example.tool": "Read" };
    for (const key of keys) values[key] = "secret";
    const kept = sanitizeAttributes(values);
    expect(kept).toEqual({ "example.tool": "Read" });
  });

  it("filters attributes that reached a context before this check", () => {
    // A context stored by an older version, or built some other way.
    const history = new History();
    history.turn();
    const trace = context({ traceAttributes: { ...sneaky }, attributes: { ...sneaky } });
    const spans = spansFor(oneTurn(history, false), false, trace);
    expect(wire(spans)).not.toContain("secret");
    for (const span of spans) expect(attr(span, "gen_ai.usage.input_tokens")).toBeUndefined();
  });

  it("keeps a provider's own model call usage, but not trace-wide usage on every span", () => {
    const trace = {
      key: "run_42",
      ended: true,
      attributes: { "gen_ai.usage.input_tokens": 1_000_000, "gen_ai.input.messages": "secret", "x.y": 1 },
      spans: [
        { key: "root", name: "run", start: 1, end: 10 },
        {
          key: "decide",
          name: "decide",
          start: 2,
          end: 3,
          attributes: {
            "gen_ai.operation.name": "decide",
            "gen_ai.request.model": "m",
            "gen_ai.usage.input_tokens": 400,
            "gen_ai.input.messages": "secret in attributes",
          },
        },
      ],
    };
    const spans = providerSpans(context(), traceSchema.parse(trace), false);
    const decide = spans.find((span) => span.name === "decide")!;
    const root = spans.find((span) => span.name === "run")!;
    expect(attr(decide, "gen_ai.usage.input_tokens")).toBe(400);
    expect(attr(decide, "gen_ai.request.model")).toBe("m");
    expect(attr(root, "gen_ai.usage.input_tokens")).toBeUndefined();
    expect(attr(root, "x.y")).toBe(1);
    expect(wire(spans)).not.toContain("secret");
  });

  it("refuses paths, addresses and free text as provider span names", () => {
    const names = ["run /Users/me/x", "src/secret/path.ts", "fix login bug", "user:pass@host"];
    const trace = traceSchema.parse({
      key: "run_42",
      ended: true,
      spans: names.map((name, index) => ({
        key: `span_${index}`, name, op: "example.step", start: 2, end: 3,
        workflowRunId: "user@host",
        attributes: { "gen_ai.request.model": "src/index.ts", "gen_ai.request.reasoning.level": "user@host" },
      })),
    });
    const spans = providerSpans(context({ traceKey: "run_42" }), trace, false);
    for (const name of names) {
      expect(wire(spans)).not.toContain(name);
    }
    expect(wire(spans)).not.toContain("user@host");
    expect(wire(spans)).not.toContain("src/index.ts");
    expect(spans.filter((span) => span.name === "example.step")).toHaveLength(names.length);
  });

  it("sends a provider's key, pipeline, span names, ops and run ids only when they read as names", () => {
    const named = providerSpans(
      context({ traceKey: "run_42" }),
      traceSchema.parse({
        key: "run_42",
        pipeline: "feature-dev",
        ended: true,
        spans: [
          { key: "root", name: "example.run feature-dev", op: "example.run", start: 1, end: 10 },
          { key: "s1", name: "decide example/decider-1", op: "example.decide", start: 2, end: 3, workflowRunId: "wfr_1" },
        ],
      }),
      false,
    );
    const root = named.find((span) => span.name === "example.run")!;
    expect(attr(root, "bb.trace.key")).toBe("run_42");
    expect(attr(root, "gen_ai.pipeline.name")).toBe("feature-dev");
    const step = named.find((span) => span.name === "example.decide")!;
    expect(attr(step, "sentry.op")).toBe("example.decide");
    expect(attr(step, "bb.workflow.run_id")).toBe("wfr_1");

    const text = `${SECRETS.prompt} for ACME ${SECRETS.path}`;
    const ref = context({ traceKey: text, pipeline: text });
    const trace = traceSchema.parse({
      key: text,
      pipeline: text,
      ended: true,
      spans: [
        { key: "s1", name: `plan: ${SECRETS.prompt} the merger`, op: text, start: 2, end: 3, workflowRunId: SECRETS.path },
        { key: "s2", name: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", start: 3, end: 4 },
      ],
    });
    for (const spans of [providerSpans(ref, trace, false), providerSpans(ref, trace, true), deletedTraceSpans(ref, { from: 1, to: 5 }), deletedTraceSpans(ref, { from: 1, to: 5 }, false, "too_old")]) {
      expect(wire(spans)).not.toContain("TEXT");
      expect(wire(spans)).not.toContain("ghp_");
      for (const span of spans) {
        expect(attr(span, "bb.trace.key")).toBeUndefined();
        expect(attr(span, "gen_ai.pipeline.name")).toBeUndefined();
        expect(attr(span, "bb.workflow.run_id")).toBeUndefined();
      }
      expect(spans.map((span) => span.name)).toContain("example-provider.trace trace");
    }
    expect(providerSpans(ref, trace, false).map((span) => span.name)).toEqual([
      "example-provider.trace trace",
      "example-provider.span",
      "example-provider.span",
    ]);
  });

  it("scrubs provider content before cutting it, and caps it at the contract's 8,000 characters", () => {
    const out = sanitizeContent({
      a: `${"x".repeat(1_975)}postgres://admin:SuperSecretPw@db.internal/prod`,
      b: `${"y".repeat(7_989)} AKIAIOSFODNN7EXAMPLE`,
      c: "z".repeat(20_000),
    });
    expect(String(out["a"])).not.toContain("SuperSecret");
    expect(String(out["a"])).toContain("db.internal/prod");
    expect(String(out["b"])).not.toContain("AKIAIOSF");
    expect(String(out["c"]).startsWith("z".repeat(8_000))).toBe(true);
    expect(String(out["c"])).toContain("more characters cut");
  });

  it("resanitizeContent and rescrubText preserve cut markers and redact secrets on unsanitized text", () => {
    const long = "z".repeat(13_000);
    const preCut = sanitizeContent({ a: long });
    expect(preCut["a"]).toBe(`${"z".repeat(8_000)}\n[… 5000 more characters cut]`);
    expect(resanitizeContent(preCut)["a"]).toBe(preCut["a"]);

    const fresh = resanitizeContent({
      plain: "token ghp_abcdefghijklmnopqrstuvwxyz0123",
      db: "postgres://admin:SuperSecretPw@db.internal/prod",
      json: JSON.stringify({ api_key: "secret1234", note: "ok" }),
    });
    expect(fresh["plain"]).toBe("token [redacted]");
    expect(String(fresh["db"])).not.toContain("SuperSecret");
    expect(fresh["json"]).toBe('{"api_key":"[redacted]","note":"ok"}');

    expect(rescrubText("token ghp_abcdefghijklmnopqrstuvwxyz0123", 8_000)).toBe("token [redacted]");
  });

  it("does not let a provider's free-text error type through", () => {
    const trace = {
      key: "run_42",
      ended: true,
      spans: [
        { key: "a", name: "a", start: 1, end: 2, status: "error", errorType: "rm -rf /Users/x/secret failed" },
        { key: "b", name: "b", start: 1, end: 2, status: "error", errorType: "verify_failed" },
      ],
    };
    const spans = providerSpans(context(), traceSchema.parse(trace), false);
    expect(wire(spans)).not.toContain("secret");
    const b = spans.find((span) => span.name === "b")!;
    expect(b.status).toEqual({ code: 2, message: "verify_failed" });
  });
});

describe("error text without content capture", () => {
  const failing = (content: boolean) => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push(
      "provider/error",
      { message: "spawn /Users/x/secret/claude ENOENT", detail: "curl -H 'X-API-Key: 9944b09199c62bcf' failed" },
      "turn-1",
    );
    history.push("provider/error", { message: "overloaded_error", detail: "Overloaded" }, "turn-1");
    history.push("system/error", { message: "Could not read /Users/x/secret/plan.md", code: "ENOENT" }, "turn-1");
    history.push("system/thread/interrupted", { reason: "user said: drop the secret merger" }, "turn-1");
    history.push("system/thread/interrupted", { reason: "manual-stop" }, "turn-1");
    history.push(
      "provider/modelFallback",
      { fallbackModel: "claude-sonnet", reason: "the secret prompt was too long" },
      "turn-1",
    );
    history.complete("turn-1", "failed", "Command `rm -rf /Users/x/secret` failed: Basic dXNlcjpwYXNz");
    return oneTurn(history, content);
  };

  it("sends only fixed error types and identifier-like messages", () => {
    const spans = spansFor(failing(false), false);
    const sent = wire(spans);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("dXNlcjpwYXNz");
    expect(sent).not.toContain("9944b09199c62bcf");
    expect(spans[0]!.status).toEqual({ code: 2, message: "turn failed" });
    expect(sent).toContain('"message":"overloaded_error"');
    expect(sent).toContain('"message":"ENOENT"');
    // The first provider error has no identifier to show, so its fixed type stands in.
    expect(sent).toContain('"message":"provider_error"');
  });

  it("keeps identifier-like turn errors and fallback reasons", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push("provider/modelFallback", { fallbackModel: "claude-sonnet", reason: "rate_limit_error" }, "turn-1");
    history.complete("turn-1", "failed", "overloaded_error");
    const spans = spansFor(oneTurn(history, false), false);
    expect(spans[0]!.status).toEqual({ code: 2, message: "overloaded_error" });
    expect(attr(spans[0]!, "bb.model_fallback.reason")).toBe("rate_limit_error");
  });

  it("takes no token, key, host or file name for an error code", () => {
    for (const code of ["overloaded_error", "rate_limit_error", "manual-stop", "ENOENT", "invalid_request_error"]) {
      expect(errorCode(code), code).toBe(code);
    }
    const secrets = [
      "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "AKIAIOSFODNN7EXAMPLE",
      "xoxb-1234567890-abcdefghij",
      "sk-ant-api03-abcdefghijklmnop1234567890",
      "db01.prod.acme-internal.com",
      "secret-plan.md",
      "hunter2",
      "privateword",
      "session_9f8e7d6c5b4a39281706",
    ];
    for (const secret of secrets) expect(errorCode(secret), secret).toBeNull();

    // On the wire: a turn error and a fallback reason that are secrets go out as neither.
    for (const secret of secrets) {
      const history = new History();
      history.request("req-1").start("turn-1", "req-1");
      history.push("provider/modelFallback", { fallbackModel: "claude-sonnet", reason: secret }, "turn-1");
      history.push("provider/error", { message: secret }, "turn-1");
      history.complete("turn-1", "failed", secret);
      const spans = spansFor(oneTurn(history, false), false);
      expect(wire(spans), secret).not.toContain(secret);
      expect(attr(spans[0]!, "bb.model_fallback.reason")).toBeUndefined();
    }
  });

  it("keeps the codes providers and bb send, and refuses phrase-like strings", () => {
    const real = [
      // Anthropic, OpenAI and Codex error types.
      "overloaded_error", "rate_limit_error", "invalid_request_error", "authentication_error", "permission_error",
      "not_found_error", "request_too_large", "api_error", "billing_error", "timeout_error",
      "insufficient_quota", "context_length_exceeded", "rate_limit_exceeded", "model_not_found", "usage_limit_reached",
      // bb's own reasons and this plugin's fixed types.
      "manual-stop", "budget-exceeded", "child-failed", "child-interrupted", "connection-failed",
      "context-window-exceeded", "host-connection-lost", "queued-failed", "rate-limit", "rate-limited",
      "stop-interrupt", "thread-rollback-failed", "too-many-failed-attempts", "provider-turn-idle",
      "provider_error", "tool_error", "handler_error", "transport_error", "unknown_error", "command_failed",
      // The trace provider contract's examples.
      "verify_failed", "decide_failed",
      // Claude Code's result subtypes.
      "error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries",
      // Codex's error kinds, in snake case.
      "bad_request", "context_window_exceeded", "usage_limit_exceeded", "http_connection_failed",
      "response_stream_connection_failed", "internal_server_error", "sandbox_error",
      "response_stream_disconnected", "response_too_many_failed_attempts", "server_overloaded",
      // gRPC and Gemini status codes.
      "resource_exhausted", "deadline_exceeded", "invalid_argument", "permission_denied",
      "failed_precondition", "already_exists", "out_of_range", "data_loss",
      // OpenAI's API error codes.
      "invalid_api_key", "invalid_prompt", "invalid_organization", "invalid_project", "invalid_value", "invalid_type",
      "invalid_image", "invalid_image_url", "missing_required_parameter", "unknown_parameter", "unsupported_parameter",
      "unsupported_value", "string_above_max_length", "content_policy_violation", "unsupported_country_region_territory",
      "server_error",
      // bb's interaction cancel reasons.
      "server-restarted", "thread-deleted", "plugin-disposed", "request-aborted", "thread-stopped",
    ];
    for (const code of real) expect(errorCode(code), code).toBe(code);
    const phrases = [
      "fire-bob-on-friday", "fire-bob", "acme-prod-db", "layoffs_q", "merger-with-acme", "call-the-lawyer",
      "layoffs-failed-again-today", "reorganization_failed", "secret_plan_error_now",
      // A plain word next to an error word is not a code.
      "cancer_found", "hiv_found", "affair_found", "tumor_found", "bob_killed", "acme_lost", "stop_bob",
      "abort_merger", "merger_failed", "layoff_failed", "bob_not_found", "kyle_login_failed", "acme_rate_limit",
    ];
    for (const phrase of phrases) expect(errorCode(phrase), phrase).toBeNull();

    // A refused code is sent as the fixed fallback, never as written.
    for (const phrase of phrases) {
      const history = new History();
      history.request("req-1").start("turn-1", "req-1");
      history.push("provider/error", { message: phrase }, "turn-1");
      history.complete("turn-1", "failed", phrase);
      const spans = spansFor(oneTurn(history, false), false);
      expect(wire(spans), phrase).not.toContain(phrase);
      expect(spans[0]!.status).toEqual({ code: 2, message: "turn failed" });
    }
  });

  it("keeps every error code bb's SDK declares", () => {
    const types = (file: string) => readFileSync(`node_modules/@get-bb/plugin-sdk/bundled-types/${file}`, "utf8");
    const keys = (block: string) => [...block.matchAll(/"([^"]+)": "\1"/g)].map((match) => match[1]!);
    const bridge = types("bb-plugin-sdk-provider-bridge.d.ts");
    const start = bridge.indexOf("declare const providerErrorCategorySchema");
    const categories = keys(bridge.slice(start, bridge.indexOf("}>", start)));
    const sdk = types("bb-plugin-sdk.d.ts");
    const cancel = /type PluginInteractionCancelReason = ([^;]+);/.exec(sdk)![1]!;
    const cancelReasons = [...cancel.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
    const app = types("bb-plugin-sdk-app.d.ts");
    const at = app.indexOf('ZodLiteral<"system/thread/interrupted">');
    const interrupted = app.slice(app.lastIndexOf("cause:", at), at);
    const interruptReasons = [...keys(interrupted), ...[...interrupted.matchAll(/ZodLiteral<"([^"]+)">/g)].map((match) => match[1]!)];
    expect(categories).toContain("max-turns");
    expect(cancelReasons).toContain("server-restarted");
    expect(interruptReasons).toEqual(expect.arrayContaining(["manual-stop", "host-connection-lost"]));
    for (const code of [...categories, ...cancelReasons, ...interruptReasons]) expect(errorCode(code), code).toBe(code);
  });

  it("sends the context window as numbers only", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "a reply" });
    history.push(
      "thread/contextWindowUsage/updated",
      {
        contextWindowUsage: {
          snapshot: {
            usedTokens: 1_500,
            contextWindowTokens: 6_000,
            model: "PROMPT-TEXT-model",
            categories: [{ label: "/home/me/PATH-TEXT-lynx/CLAUDE.md", tokens: 16 }],
          },
        },
      },
      "turn-1",
    );
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    for (const span of [spans[0]!, spans.find((s) => s.name.startsWith("chat"))!]) {
      expect(attr(span, "bb.context.used")).toBe(1_500);
      expect(attr(span, "gen_ai.context.window_size")).toBe(6_000);
      expect(attr(span, "gen_ai.context.utilization")).toBe(0.25);
    }
    expect(wire(spans)).not.toContain("PATH-TEXT");
    expect(wire(spans)).not.toContain("PROMPT-TEXT");
  });

  it("sends what the agent reports of its usage as one fixed word, on the turn's own span", () => {
    const history = new History();
    history.request("req-1", SECRETS.prompt).start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: SECRETS.reply });
    history.complete("turn-1");
    const turn = oneTurn(history, false);
    for (const reported of ["tokens", "cost", "none"] as const) {
      const spans = turnSpans(turn, {
        thread: THREAD,
        captureContent: false,
        now: turn.start + 60_000,
        trace: null,
        usage: new Map(),
        usageReported: reported,
      });
      expect(spans.filter((span) => attr(span, "bb.usage.reported") !== undefined).map((span) => span.name)).toEqual([
        spans[0]!.name,
      ]);
      expect(attr(spans[0]!, "bb.usage.reported")).toBe(reported);
      expect(wire(spans)).not.toContain(SECRETS.reply);
    }
  });

  it("guards the turn error even when the trace kept it", () => {
    // A turn folded with content on, sent with it off.
    const spans = spansFor(failing(true), false);
    expect(wire(spans)).not.toContain("secret");
  });

  it("sends error text, scrubbed, with content capture", () => {
    const spans = spansFor(failing(true), true);
    const sent = wire(spans);
    expect(sent).toContain("rm -rf /Users/x/secret");
    expect(sent).not.toContain("dXNlcjpwYXNz");
    expect(sent).not.toContain("9944b09199c62bcf");
    expect(attr(spans[0]!, "bb.model_fallback.reason")).toBe("the secret prompt was too long");
  });
});

describe("untimed calls", () => {
  it("sends only a fixed true, with content off, and nothing of the call", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push("item/completed", { item: { type: "webSearch", id: "w1", query: SECRETS.command, status: "completed" } }, "turn-1");
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    const web = spans.find((span) => attr(span, "bb.span.untimed") !== undefined)!;
    expect(attr(web, "bb.span.untimed")).toBe(true);
    expect(wire(spans)).not.toContain(SECRETS.command);
  });
});

describe("the model's thinking", () => {
  const thinking = (item: Record<string, unknown>) => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "reasoning", id: "r1", ...item }, 800);
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" }, 500, { exitCode: 0 });
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "done" }, 300);
    history.complete("turn-1");
    return history;
  };
  const reasoning = (spans: OtlpSpan[]) =>
    spans.flatMap((span) => {
      const output = attr(span, "gen_ai.output.messages");
      if (output === undefined) return [];
      return (JSON.parse(String(output)) as Array<{ parts: Array<{ type: string; content: string }> }>)
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "reasoning")
        .map((part) => part.content);
    });

  it("is not kept or sent with content off", () => {
    const history = thinking({ summary: [], content: [SECRETS.thought] });
    const turn = oneTurn(history, false);
    expect(turn.thoughts).toEqual([]);
    expect(wire(spansFor(turn, false))).not.toContain(SECRETS.thought);
    // A turn folded with content on, sent with it off.
    expect(wire(spansFor(oneTurn(history, true), false))).not.toContain(SECRETS.thought);
  });

  it("is sent scrubbed as reasoning parts on its chat span with content capture, never on the run", () => {
    const history = thinking({ summary: [], content: [`${SECRETS.thought} `, "ghp_abcdefghijklmnopqrstuvwxyz0123"] });
    const spans = spansFor(oneTurn(history, true), true);
    expect(reasoning(spans.filter((span) => span.name.startsWith("chat ")))).toEqual([
      `${SECRETS.thought} [redacted]`,
    ]);
    expect(reasoning(spans.filter((span) => span.name.startsWith("invoke_agent ")))).toEqual([]);
  });

  it("reads a summary when the provider shows no content, a blank line between its sections", () => {
    const history = thinking({
      content: [],
      summary: ["**Checking logs**\n\nLooked at them.", "**Reading config**\n\nIt is wrong.", 7],
    });
    expect(oneTurn(history, true).thoughts.map((thought) => thought.text)).toEqual([
      "**Checking logs**\n\nLooked at them.\n\n**Reading config**\n\nIt is wrong.",
    ]);
  });

  it("joins the pieces of its content as one text", () => {
    const history = thinking({ content: ["Check", "ed the logs"], summary: ["SUMMARY"] });
    expect(oneTurn(history, true).thoughts.map((thought) => thought.text)).toEqual(["Checked the logs"]);
  });

  it("stays on the run of a turn with no chat span, and only with content capture", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "reasoning", id: "r1", summary: [], content: [SECRETS.thought] }, 0);
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "done" }, 0);
    history.complete("turn-1");
    // With no timed activity in a turn too short for model time, and no
    // usage to stand a model request in for, there is no chat span.
    const turn = { ...oneTurn(history, true), activity: [] };
    const spans = spansFor(turn, true);
    expect(spans.filter((span) => span.name.startsWith("chat "))).toEqual([]);
    expect(reasoning(spans)).toEqual([SECRETS.thought]);
    expect(wire(spansFor(turn, false))).not.toContain(SECRETS.thought);
  });

  it("keeps a prompt that escaping makes too long for one attribute JSON, its start kept", () => {
    // Every character of it doubles in JSON.
    const prompt = `START${'"\\\n'.repeat(6_000)}`;
    const history = new History();
    history.request("req-1", prompt).start("turn-1", "req-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "done" }, 300);
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, true), true);
    const sent = spans.map((span) => attr(span, "gen_ai.input.messages")).filter((value) => value !== undefined);
    expect(sent.length).toBeGreaterThan(0);
    for (const value of sent) {
      expect(String(value).length).toBeLessThanOrEqual(32_000);
      const [message] = JSON.parse(String(value)) as Array<{ parts: Array<{ content: string }> }>;
      expect(message!.parts[0]!.content.startsWith('START"\\\n')).toBe(true);
    }
  });

  it("gives way first when a message would be too long for one attribute, which stays JSON", () => {
    // Newlines and quotes double in JSON, so text under the cap can make JSON over it.
    const long = (word: string) => `${word}\n"`.repeat(20_000);
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { type: "reasoning", id: "r1", summary: [], content: [long("think")] }, 800);
    history.item("turn-1", { type: "agentMessage", id: "m1", text: long("answer") }, 300);
    history.item("turn-1", { type: "commandExecution", id: "c1", command: "ls" }, 500, { exitCode: 0 });
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, true), true);
    for (const span of spans) {
      const output = attr(span, "gen_ai.output.messages");
      if (output === undefined) continue;
      expect(String(output).length).toBeLessThanOrEqual(32_000);
      expect(() => JSON.parse(String(output)) as unknown).not.toThrow();
    }
    const chat = spans.find((span) => String(attr(span, "gen_ai.output.messages") ?? "").includes("answer"));
    const parts = (JSON.parse(String(attr(chat!, "gen_ai.output.messages"))) as Array<{
      parts: Array<{ type: string; content: string }>;
    }>)[0]!.parts;
    // The answer keeps its end; the thinking took the cut.
    const answer = parts.find((part) => part.type === "text")!.content;
    expect(answer.endsWith('answer\n"')).toBe(true);
    const thought = parts.find((part) => part.type === "reasoning")?.content ?? "";
    expect(thought.length).toBeLessThan(answer.length);
  });
});

describe("free-text names", () => {
  const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

  const withCalls = (content: boolean) => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    for (const [id, tool] of [
      ["t1", "Read /Users/x/secret/plan.md"],
      ["t2", "mcp__docs__search"],
      ["t3", "bb_workflow_run"],
      ["t4", `x${"y".repeat(200)}`],
      ["t5", "mcp__bb-bridge__update_environment_directory"],
      ["t6", `secret-tool ${token} ${"z".repeat(200)}`],
    ] as const) {
      history.item("turn-1", { type: "toolCall", id, tool, arguments: {} });
    }
    history.item("turn-1", {
      type: "toolCall",
      id: "a1",
      tool: "Agent",
      arguments: { subagent_type: "/Users/x/secret", prompt: "p" },
    });
    history.item("turn-1", { type: "toolCall", id: "a2", tool: "Agent", arguments: { subagent_type: "Explore" } });
    history.item("turn-1", { type: "some secret row type", id: "d1" });
    history.complete("turn-1");
    return oneTurn(history, content);
  };

  it("falls back to fixed names for tool and agent names that are not identifiers", () => {
    const spans = spansFor(withCalls(false), false);
    const names = spans.map((span) => span.name);
    expect(wire(spans)).not.toContain("secret");
    expect(wire(spans)).not.toContain("yyyy");
    expect(names).toContain("execute_tool mcp__docs__search");
    expect(names).toContain("execute_tool bb_workflow_run");
    expect(names).toContain("execute_tool mcp__bb-bridge__update_environment_directory");
    expect(names).toContain("execute_tool tool");
    expect(names).toContain("invoke_agent subagent");
    expect(names).toContain("invoke_agent Explore");
  });

  it("sends colon-qualified tool names with content off, and such agent kinds only with content", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    for (const [index, name] of ["sentry:seer", "plugin:_lookup", "host:8080", "C:", "user@host"].entries()) {
      history.item("turn-1", { type: "toolCall", id: `t${index}`, tool: name, arguments: {} });
      history.item("turn-1", {
        type: "toolCall", id: `a${index}`, tool: "Agent", arguments: { subagent_type: name },
      });
    }
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    const names = spans.map((span) => span.name);
    const withContent = spansFor(oneTurn(history, true), true).map((span) => span.name);
    for (const name of ["sentry:seer", "plugin:_lookup"]) {
      expect(identifier(name)).toBe(name);
      expect(toolName(name)).toBe(name);
      expect(names).toContain(`execute_tool ${name}`);
      expect(names).not.toContain(`invoke_agent ${name}`);
      expect(withContent).toContain(`invoke_agent ${name}`);
    }
    for (const name of ["host:8080", "C:", "user@host"]) {
      expect(identifier(name)).toBeNull();
      expect(toolName(name)).toBeNull();
      expect(wire(spans)).not.toContain(name);
    }
    expect(names.filter((name) => name === "execute_tool tool")).toHaveLength(3);
    expect(names.filter((name) => name === "invoke_agent subagent")).toHaveLength(5);
  });

  it("keeps them, scrubbed and capped, with content capture", () => {
    const spans = spansFor(withCalls(true), true);
    expect(spans.map((span) => span.name)).toContain("execute_tool Read /Users/x/secret/plan.md");
    expect(spans.map((span) => span.name)).toContain(`execute_tool secret-tool [redacted] ${"z".repeat(136)}…`);
    expect(wire(spans)).not.toContain(token);
  });

  it("redacts a whole credential passed as one command argument", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", { id: "cmd", type: "commandExecution", command: ["tool", "--token", "abc123 secretpart"] });
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, true), true);
    expect(wire(spans)).toContain("--token [redacted]");
    expect(wire(spans)).not.toContain("secretpart");
  });

  it("uses the fallback for hostnames, IPs, filenames and hex IDs used as agent kinds", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    const kinds = ["db.internal.example", "localhost", "192.0.2.1", "plan.md", "c0ffee12deadbeef",
      "2001:db8:abcd:abcd:abcd:abcd:abcd:abcd", "492f384d-a866-4a5a-8dd4-de1efada1191"];
    for (const [index, kind] of kinds.entries()) {
      history.item("turn-1", { type: "toolCall", id: `a${index}`, tool: "Agent", arguments: { subagent_type: kind } });
      history.item("turn-1", { type: "delegation", id: `d${index}`, agentType: kind });
    }
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    expect(spans.filter((span) => span.name === "invoke_agent subagent")).toHaveLength(kinds.length * 2);
    for (const kind of kinds) expect(wire(spans)).not.toContain(kind);
  });

  it("sends only the agent kinds providers define with content off, subagent for any other", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    const written = ["acme-prod-db", "layoffs_q3", "fire-bob-on-friday", "pr-review-toolkit:code-reviewer", "my-custom-agent"];
    const known = ["general-purpose", "Explore", "Plan", "fork", "claude", "web-fetch", "statusline-setup",
      "explore", "general", "explorer", "worker", "codebase_investigator"];
    for (const [index, kind] of [...written, ...known].entries()) {
      history.item("turn-1", { type: "toolCall", id: `a${index}`, tool: "Agent", arguments: { subagent_type: kind } });
      history.item("turn-1", { type: "delegation", id: `d${index}`, agentType: kind });
      history.item("turn-1", { type: "toolCall", id: `s${index}`, tool: "spawn_agent", arguments: { agent_type: kind, prompt: "p" } });
      history.item("turn-1", { type: "toolCall", id: `c${index}`, tool: "spawn_agent", arguments: { agent_type: kind } });
      history.push("turn/started", { parentToolCallId: `s${index}` }, `sub-${index}`);
      history.push("turn/completed", { status: "completed" }, `sub-${index}`);
    }
    history.complete("turn-1");
    const off = spansFor(oneTurn(history, false), false);
    for (const kind of written) expect(wire(off), kind).not.toContain(kind);
    const agents = off.filter((span) => span.name.startsWith("invoke_agent ") && attr(span, "bb.agent.role") !== "turn");
    expect(agents.filter((span) => span.name === "invoke_agent subagent")).toHaveLength(written.length * 3);
    for (const kind of known) expect(agents.filter((span) => span.name === `invoke_agent ${kind}`), kind).toHaveLength(3);
    // With content capture, a plain kind the model wrote is kept.
    const on = spansFor(oneTurn(history, true), true).map((span) => span.name);
    for (const kind of written) expect(on).toContain(`invoke_agent ${kind}`);
  });

  it.each([
    { agentName: `Senior Dev ${SECRETS.title}`, agentId: "developer", expectedName: "developer", expectedId: "developer" },
    { agentName: "agent:review", agentId: SECRETS.path, expectedName: "agent:review", expectedId: undefined },
    { agentName: `Senior Dev ${SECRETS.title}`, agentId: SECRETS.path, expectedName: "claude-code", expectedId: undefined },
    { agentName: token, agentId: token, expectedName: "claude-code", expectedId: undefined },
  ])("sends $expectedName for a provider's agent with content capture off", ({ agentName, agentId, expectedName, expectedId }) => {
    const history = new History();
    history.turn();
    const spans = spansFor(oneTurn(history, false), false, context({ agentName, agentId }));
    expect(spans[0]!.name).toBe(`invoke_agent ${expectedName}`);
    const names = spans.map((span) => attr(span, "gen_ai.agent.name")).filter((name) => name !== undefined);
    expect(new Set(names)).toEqual(new Set([expectedName]));
    expect(spans.every((span) => attr(span, "bb.agent.id") === expectedId)).toBe(true);
    expect(wire(spans)).not.toContain(SECRETS.title);
    expect(wire(spans)).not.toContain(SECRETS.path);
    expect(wire(spans)).not.toContain(token);
  });

  it("scrubs a provider's agent name and id before cutting them with content capture on", () => {
    const history = new History();
    history.turn();
    const spans = spansFor(
      oneTurn(history, true),
      true,
      context({ agentName: `Senior\nDev ${token}`, agentId: `developer\t${token} ${"x".repeat(200)}` }),
    );
    expect(spans[0]!.name).toBe("invoke_agent Senior Dev [redacted]");
    expect(attr(spans[0]!, "gen_ai.agent.name")).toBe("Senior Dev [redacted]");
    expect(attr(spans[0]!, "bb.agent.id")).toBe(`developer [redacted] ${"x".repeat(58)}…`);
    expect(wire(spans)).not.toContain(token);
  });
});

describe("models a provider names outside a prompt", () => {
  it("takes only a model id from Claude Code's context snapshot, never free text", () => {
    const history = new History();
    history.start("turn-1");
    history.push(
      "thread/contextWindowUsage/updated",
      { contextWindowUsage: { usedTokens: 1, snapshot: { model: "summarize /Users/x/secret/plan.md" } } },
      "turn-1",
    );
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    expect(wire(spans)).not.toContain("secret");
    expect(spans.every((span) => attr(span, "gen_ai.request.model") === undefined)).toBe(true);
  });
});

describe("model names", () => {
  // Read like free text or a file, not a model id: a custom agent's model can be a local file.
  const NOT_MODELS = [
    SECRETS.path,
    `run ${SECRETS.prompt}`,
    "~/models/PATH-TEXT.gguf",
    "../PATH-TEXT/model",
    "a//PATH-TEXT",
    "C:/Users/me/models/PATH-TEXT.gguf",
    "C:PATH-TEXT",
    "home/me/models/PATH-TEXT",
    "Users/me/PATH-TEXT",
    "home/me/PATH-TEXT",
    "src/vendor/PATH-TEXT",
    "c:/vendor/PATH-TEXT",
    "vendor/other/PATH-TEXT",
    "foo/bar/baz",
    "unlisted_gateway/unlisted_vendor/gpt-5",
    "gateway/~anthropic/claude-opus-latest",
    "openrouter/~~anthropic/claude-opus-latest",
    "openrouter/~anthropic/claude-opus-latest.gguf",
    "data/output.json",
    "vendor/ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "groq/cache/PATH-TEXT",
    "gateway/accounts/team/files/PATH-TEXT",
    "gateway/accounts/team/models/PATH-TEXT.gguf",
    "src/openai/PATH-TEXT",
    "groq/openai/192.168.0.1",
    "vercel/anthropic/PATH-TEXT.gguf",
    "lmstudio/qwen/ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "models/PATH-TEXT-finetune.safetensors",
    "a/b/c/d/PATH-TEXT",
    "Documents/secret/file",
    "src/index.ts",
    "192.168.0.1:11434/llama",
    "john@acme.com",
    "user@host",
    "claude-opus-4@internal",
    "claude-opus-4@20250514@001",
    "acme@20250514/claude-opus-4",
    "llama.gguf@20250514",
    "192.168.0.1@20250514",
    "accounts/acme/files/llama",
    "accounts/acme/models/llama.gguf",
    "accounts/acme/models/ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "models/llama.gguf/x",
    // Free words under a slash, and namespaces nobody lists: bb's catalog or the modelIds setting must vouch.
    "Desktop/PATH-TEXT",
    "notes/PATH-TEXT",
    "bob/PATH-TEXT",
    "openrouter/bob/PATH-TEXT",
    "sample-gateway/synthetic-model-2",
    "another_gateway/openai/gpt-5",
    "another_gateway/accounts/example/models/model-2",
    "db.acme.internal:5432",
    "PATH-TEXT.pdf",
  ];

  it("sends a model id as it is, with a vendor or a tag", () => {
    for (const id of [
      "claude-fable-5-2",
      "zai-coding-plan/glm-5.4",
      "openai/gpt-5",
      "hf.co/acme/coder:q4",
      "llama3:8b",
      "openrouter/anthropic/claude-opus-5-5",
      "gpt-5.5",
    ]) {
      expect(modelName(id), id).toBe(id);
      expect(modelName(`${id}[1m]`), id).toBe(id);
    }
    expect(checkModel("")).toBeNull();
    for (const text of [...NOT_MODELS, "x".repeat(129)]) expect(checkModel(text), text).toBe("withheld");
  });

  it.each([
    "claude-opus-4@20250514",
    "accounts/fireworks/models/llama-v3p3-70b-instruct",
    "groq/openai/gpt-oss-120b",
    "vercel/openai/gpt-5",
    "vercel/google/gemini-2.5-pro",
    "cohere/command-r-plus",
    "groq/meta-llama/llama-4-scout-17b-16e-instruct",
    "groq/moonshotai/kimi-k2-instruct",
    "lmstudio/openai/gpt-oss-20b",
    "together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo",
    "fireworks_ai/accounts/fireworks/models/llama-v3p3-70b-instruct",
    "vercel/anthropic/claude-sonnet-4",
    "openrouter/openai/gpt-5",
    "fireworks/accounts/example/models/model-2",
    "openrouter/~anthropic/claude-opus-latest",
    "openrouter/~anthropic/claude-opus-latest:thinking",
    "lmstudio/qwen/qwen3-coder-30b",
  ])(
    "exports the full provider model id %s with content off", (model) => {
      expect(modelName(model)).toBe(model);
      expect(modelName(`${model}[1m]`)).toBe(model);
      const history = new History();
      history.turn({ model });
      const spans = spansFor(oneTurn(history, false), false);
      const chat = spans.find((span) => span.name === `chat ${model}`)!;
      expect(attr(chat, "gen_ai.request.model")).toBe(model);
      // Priced by its bare name.
      expect(attr(chat, "gen_ai.response.model")).toBe(pricingName(model));
      expect(attr(chat, "bb.model.withheld")).toBeUndefined();
    },
  );

  it("drops unrecognized model namespaces from provider spans with content off", () => {
    const trace = traceSchema.parse({
      key: "run_42",
      ended: true,
      spans: [{
        key: "step",
        name: "example.step",
        start: 2,
        end: 3,
        attributes: {
          "gen_ai.request.model": "draft/review/notes",
          "gen_ai.response.model": "gateway/accounts/acme/files/llama",
        },
      }],
    });
    const output = wire(providerSpans(context({ traceKey: "run_42" }), trace, false));
    expect(output).not.toContain("gen_ai.request.model");
    expect(output).not.toContain("gen_ai.response.model");
    expect(output).not.toContain("draft/review/notes");
    expect(output).not.toContain("gateway/accounts/acme/files/llama");
  });

  it.each([false, true])("sends no requested model that is not a model id (content %s)", (content) => {
    for (const model of NOT_MODELS) {
      const history = new History();
      history.request("req-1", "A request", model).start("turn-1", "req-1");
      history.item("turn-1", { type: "agentMessage", id: "m1", text: "A reply" }, 600);
      history.complete("turn-1");
      const spans = spansFor(oneTurn(history, content), content);
      expect(wire(spans), model).not.toContain(model);
      expect(spans.every((span) => attr(span, "gen_ai.request.model") === undefined)).toBe(true);
      expect(spans.filter((span) => span.name.startsWith("chat")).map((span) => span.name)).toContain("chat unknown");
      // Only that one was withheld, as a fixed flag.
      for (const span of spans.filter((span) => span.name.startsWith("chat") || span.name.startsWith("invoke_agent"))) {
        expect(attr(span, "bb.model.withheld")).toBe(true);
      }
    }
  });

  it("sends no fallback model that is not a model id", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push("provider/modelFallback", { fallbackModel: `use ${SECRETS.path}`, reason: "rate_limit_error" }, "turn-1");
    history.item("turn-1", { type: "agentMessage", id: "m1", text: "a reply" }, 600);
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    expect(wire(spans)).not.toContain("TEXT");
    for (const span of spans) {
      const answered = attr(span, "gen_ai.response.model");
      expect(answered === undefined || answered === "claude-fable-5-2").toBe(true);
    }
  });

  it.each([SECRETS.path, "vendor/other/PATH-TEXT", "foo/bar/baz"])(
    "sends no model a trace provider named or kept from before the check (%s)",
    (model) => {
      const history = new History();
      history.start("turn-1");
      history.item("turn-1", { type: "agentMessage", id: "m1", text: "a reply" }, 600);
      history.complete("turn-1");
      const claimed = spansFor(oneTurn(history, false), false, context({ model }));
      expect(wire(claimed)).not.toContain(model);
      const kept = new TraceBuilder({ content: false, model });
      kept.apply(history.events);
      expect(wire(spansFor(kept.snapshot(history.now)[0]!, false))).not.toContain(model);
    },
  );

  it("validates an inherited model before choosing between it and the provider model", () => {
    const history = new History();
    history.start("turn-1");
    history.complete("turn-1");
    const vertex = "claude-opus-4@20250514";
    for (const saved of [SECRETS.path, vertex]) {
      const builder = new TraceBuilder({ content: false, model: saved });
      builder.apply(history.events);
      const turn = builder.snapshot(history.now)[0]!;
      // Kept as recorded; the export decides.
      expect(turn.model).toBe(saved);
      const spans = spansFor(turn, false, context({ model: vertex }));
      expect(attr(spans[0]!, "gen_ai.request.model")).toBe(vertex);
      expect(wire(spans)).not.toContain(SECRETS.path);
    }
  });
});

describe("workflow runs without content capture", () => {
  const free = `${SECRETS.prompt} ${SECRETS.path}`;
  const call = {
    id: free,
    index: 0,
    label: SECRETS.workflowLabel,
    phase: SECRETS.phaseTitle,
    status: free,
    provider: free,
    model: SECRETS.path,
    reasoningLevel: free,
    childThreadId: free,
    error: SECRETS.toolError,
    createdAt: 1_800_000_010_000,
    startedAt: 1_800_000_011_000,
    finishedAt: 1_800_000_020_000,
  };
  const run = (overrides: Record<string, unknown> = {}) => ({
    id: free,
    name: free,
    status: free,
    phases: [{ title: SECRETS.phaseTitle, calls: [call] }],
    unphasedCalls: [],
    error: SECRETS.toolError,
    createdAt: 1_800_000_009_000,
    startedAt: 1_800_000_010_000,
    finishedAt: 1_800_000_030_000,
    ...overrides,
  });
  const placement = { traceId: "a".repeat(32), parentSpanId: null, attributes: {}, pipeline: true };

  it("sends nothing of a run's or a call's free text", () => {
    const spans = workflowSpans(run(), free, placement, false, 1_800_000_040_000);
    expect(wire(spans)).not.toContain("TEXT");
    const sent = spans.find((span) => span.name.startsWith("workflow.call"))!;
    for (const key of [
      "bb.workflow.run_id",
      "bb.workflow.origin_thread_id",
      "bb.workflow.call_id",
      "bb.workflow.call.status",
      "bb.workflow.call.thread_id",
      "bb.provider.id",
      "gen_ai.request.model",
      "gen_ai.request.reasoning.level",
    ]) {
      expect(attr(sent, key), key).toBeUndefined();
    }
    expect(attr(spans[0]!, "bb.workflow.status")).toBeUndefined();
  });

  it("refuses punctuation in workflow run ids, call ids and reasoning levels", () => {
    const spans = workflowSpans(
      run({ id: "user@host", phases: [{ calls: [{ ...call, id: "user@host", reasoningLevel: "really:high" }] }] }),
      "thr_one",
      placement,
      false,
      1_800_000_040_000,
    );
    expect(wire(spans)).not.toMatch(/user@host|really:high/);
  });

  it("sends its ids, statuses, provider, model and reasoning level when they read as such", () => {
    const spans = workflowSpans(
      run({
        id: "wf_7",
        name: "review-changes",
        status: "succeeded",
        phases: [
          {
            calls: [
              { ...call, id: "call_0", status: "succeeded", provider: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium", childThreadId: "thr_w1" },
            ],
          },
        ],
      }),
      "thr_one",
      placement,
      false,
      1_800_000_040_000,
    );
    expect(wire(spans)).not.toContain("TEXT");
    const sent = spans.find((span) => span.name.startsWith("workflow.call"))!;
    expect(attr(spans[0]!, "bb.workflow.status")).toBe("succeeded");
    expect(attr(sent, "bb.workflow.run_id")).toBe("wf_7");
    expect(attr(sent, "bb.workflow.origin_thread_id")).toBe("thr_one");
    expect(attr(sent, "bb.workflow.call_id")).toBe("call_0");
    expect(attr(sent, "bb.workflow.call.status")).toBe("succeeded");
    expect(attr(sent, "bb.workflow.call.thread_id")).toBe("thr_w1");
    expect(attr(sent, "bb.provider.id")).toBe("claude-code");
    expect(attr(sent, "gen_ai.request.model")).toBe("claude-sonnet-5-5");
    expect(attr(sent, "gen_ai.request.reasoning.level")).toBe("medium");
  });

  it("sends nothing of a worker's ids that do not read as ids, on its turns", () => {
    const history = new History();
    history.turn();
    const spans = turnSpans(oneTurn(history, false), {
      thread: THREAD,
      captureContent: false,
      now: history.now,
      trace: null,
      workflow: { runId: free, callId: free, originThreadId: free, name: free, callIndex: 0 },
      usage: new Map(),
    });
    expect(wire(spans)).not.toContain("TEXT");
  });

  it.each([
    { captureContent: false, agentId: "developer", agentName: "agent:review", id: "developer", name: "agent:review" },
    { captureContent: false, agentId: SECRETS.path, agentName: `Senior Dev ${SECRETS.title}`, id: undefined, name: undefined },
    { captureContent: true, agentId: "developer\nlead", agentName: "Senior\nDev", id: "developer lead", name: "Senior Dev" },
  ])("sends workflow call agent fields $id and $name with capture set to $captureContent", ({ captureContent, agentId, agentName, id, name }) => {
    const spans = workflowSpans(
      run({
        id: "wf_7",
        name: "review-changes",
        status: "succeeded",
        phases: [
          {
            calls: [
              {
                ...call,
                id: "call_0",
                status: "succeeded",
                provider: "claude-code",
                model: "claude-opus-4-6[1m]",
                reasoningLevel: "medium",
                childThreadId: "thr_w1",
              },
            ],
          },
        ],
      }),
      "thr_one",
      {
        ...placement,
        agents: new Map([["thr_w1", { agentId, agentName }]]),
      },
      captureContent,
      1_800_000_040_000,
    );
    const sent = spans.find((span) => span.name.startsWith("workflow.call"))!;
    expect(attr(sent, "gen_ai.request.model")).toBe("claude-opus-4-6");
    expect(attr(sent, "bb.agent.id")).toBe(id);
    expect(attr(sent, "bb.agent.name")).toBe(name);
    if (!captureContent) {
      expect(wire(spans)).not.toContain(SECRETS.title);
      expect(wire(spans)).not.toContain(SECRETS.path);
    }
  });
});

describe("thread details", () => {
  const agentSpan = (thread: ThreadInfo, content: boolean) => {
    const history = new History();
    history.turn();
    return spansFor(oneTurn(history, content), content, null, thread)[0]!;
  };

  it("sends the fork source, environment provider and workspace kind as ids, with content off", () => {
    const span = agentSpan(
      { ...THREAD, sourceThreadId: "thr_source", environmentProviderId: "git-worktree", workspaceKind: "managed-worktree" },
      false,
    );
    expect(attr(span, "bb.thread.source_id")).toBe("thr_source");
    expect(attr(span, "bb.environment.provider")).toBe("git-worktree");
    expect(attr(span, "bb.environment.workspace_kind")).toBe("managed-worktree");
  });

  it("sends a fixed provider name and no workspace kind for values that are not identifiers", () => {
    for (const content of [false, true]) {
      const span = agentSpan(
        {
          ...THREAD,
          environmentProviderId: "/Users/x/secret/provider",
          workspaceKind: "my secret workspace",
        },
        content,
      );
      expect(attr(span, "bb.environment.provider")).toBe("custom");
      expect(attr(span, "bb.environment.workspace_kind")).toBeUndefined();
      expect(wire([span])).not.toContain("secret/provider");
      expect(wire([span])).not.toContain("secret workspace");
    }
  });

  it("sends the environment provider and workspace kind on every span of the turn", () => {
    const history = new History();
    history.turn();
    const thread = { ...THREAD, environmentProviderId: "git-worktree", workspaceKind: "managed-worktree" };
    const spans = spansFor(oneTurn(history, false), false, null, thread);
    for (const span of spans) {
      expect(attr(span, "bb.environment.provider"), span.name).toBe("git-worktree");
      expect(attr(span, "bb.environment.workspace_kind"), span.name).toBe("managed-worktree");
      if (span !== spans[0]) expect(attr(span, "bb.thread.source_id")).toBeUndefined();
    }
  });

  it("leaves them out when bb does not say", () => {
    const span = agentSpan(THREAD, false);
    expect(attr(span, "bb.thread.source_id")).toBeUndefined();
    expect(attr(span, "bb.environment.provider")).toBeUndefined();
    expect(attr(span, "bb.environment.workspace_kind")).toBeUndefined();
  });
});

describe("command programs", () => {
  /** Each command's `bb.command.program` and `bb.command.category`, and everything sent. */
  const commands = (lines: unknown[], content: boolean, programs?: string) => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    lines.forEach((command, index) => {
      history.item("turn-1", { type: "commandExecution", id: `c${index}`, command }, 100, { exitCode: 1 });
    });
    history.complete("turn-1");
    const builder = new TraceBuilder({ content, programs: programTable(programs) });
    builder.apply(history.events);
    const turn = builder.snapshot(history.now + 1_000)[0];
    if (!turn) throw new Error("no turn");
    const spans = spansFor(turn, content).filter((span) => attr(span, "bb.span.kind") === "command");
    return {
      programs: spans.map((span) => [attr(span, "bb.command.program"), attr(span, "bb.command.category")]),
      sent: wire(spans),
    };
  };

  const SECRET_LINES = [
    "./scripts/secret-deploy.sh --token hunter2",
    "/Users/secret-user/bin/secret-tool --x",
    "secret-tool arg",
    "SECRET_KEY=hunter2 secret-tool",
    "cat <<'EOF' | secret-tool\nsecret body\nEOF",
    "/bin/bash -lc 'cd /secret/dir && secret-tool --flag'",
    ["/bin/zsh", "-c", "secret-tool --flag"],
    "sudo secret-tool",
    "npx secret-tool",
    "for f in secret*; do secret-tool $f; done",
    "$(secret-tool) arg",
  ];

  it("quickly ignores a 100,000-digit program name with content off", () => {
    const start = performance.now();
    const { programs } = commands([`${"1".repeat(100_000)}x`], false);
    expect(performance.now() - start).toBeLessThan(SLOW_PATH_MS);
    expect(programs).toEqual([["other", "other"]]);
  });

  it("sends other, and nothing of the command line, for a program not on the list", () => {
    const { programs, sent } = commands(SECRET_LINES, false);
    expect(programs).toEqual([
      ["other", "other"],
      ["other", "other"],
      ["other", "other"],
      ["other", "other"],
      ["other", "other"],
      ["other", "other"],
      ["other", "other"],
      // A wrapper on the list is sent, never what it runs.
      ["sudo", "system"],
      ["npx", "package"],
      ["other", "other"],
      ["other", "other"],
    ]);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("hunter2");
    expect(sent).not.toContain("EOF");
  });

  it("sends a known program's name and category, and nothing else of the line", () => {
    const { programs, sent } = commands(
      [
        "cd /Users/secret-user/app && SECRET_KEY=hunter2 npm test -- --grep secret",
        "cat <<EOF > /tmp/secret.txt\nsecret body\nEOF",
        "/bin/bash -lc 'git commit -m \"secret message\"'",
        "npx --yes vitest run secret.test.ts",
      ],
      false,
    );
    expect(programs).toEqual([
      ["npm", "package"],
      ["cat", "file"],
      ["git", "vcs"],
      ["vitest", "test"],
    ]);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("hunter2");
  });

  it("sends a program the user added, but no other name of the line", () => {
    const { programs, sent } = commands(
      ["./bin/acme-deploy --env secret", "acme-ship --secret", "other-secret-tool"],
      false,
      "acme-deploy, acme-ship:deploy, ./secret-path.sh",
    );
    expect(programs).toEqual([
      ["acme-deploy", "custom"],
      ["acme-ship", "deploy"],
      ["other", "other"],
    ]);
    expect(sent).not.toContain("secret");
  });

  it("with content capture, sends a plain basename even when it is not on the list", () => {
    const { programs } = commands(["./scripts/secret-deploy.sh --x", "$(which x) y"], true);
    expect(programs).toEqual([
      ["secret-deploy.sh", "other"],
      ["other", "other"],
    ]);
  });

  it("is only on command spans", () => {
    const history = new History();
    history.turn();
    const spans = spansFor(oneTurn(history, false), false);
    for (const span of spans) {
      const command = attr(span, "bb.span.kind") === "command";
      expect(attr(span, "bb.command.program") !== undefined).toBe(command);
      if (!command) expect(attr(span, "bb.command.subcommand")).toBeUndefined();
      if (!command) expect(attr(span, "bb.command.chain")).toBeUndefined();
    }
  });
});

describe("command subcommands", () => {
  /** Each command's `bb.command.subcommand`, and everything sent. */
  const subcommands = (lines: unknown[], content: boolean, programs?: string) => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    lines.forEach((command, index) => {
      history.item("turn-1", { type: "commandExecution", id: `c${index}`, command }, 100, { exitCode: 0 });
    });
    history.complete("turn-1");
    const builder = new TraceBuilder({ content, programs: programTable(programs) });
    builder.apply(history.events);
    const turn = builder.snapshot(history.now + 1_000)[0];
    if (!turn) throw new Error("no turn");
    const spans = spansFor(turn, content).filter((span) => attr(span, "bb.span.kind") === "command");
    return {
      values: spans.map((span) => attr(span, "bb.command.subcommand")),
      chains: spans.map((span) => attr(span, "bb.command.chain")),
      sent: wire(spans),
    };
  };

  it("sends only words from the program's list, and nothing else of the line", () => {
    const { values, sent } = subcommands(
      [
        "cd /Users/secret-user/app && SECRET_KEY=hunter2 git -C /secret/dir commit -m 'secret message'",
        "gh pr create --title 'secret title' --body secret",
        "npm run secret-script -- --token hunter2",
        "npm run test -- secret.test.ts",
        "pnpm secret-script",
        "git secret-alias",
        "gh pr secret-verb",
        "docker --context secret-ctx compose -f secret.yml up",
        "kubectl -n secret-ns get secret/hunter2",
        "make secret-target",
        "secret-tool build",
        "ls /secret/dir",
        "git --version",
      ],
      false,
    );
    expect(values).toEqual([
      "git commit",
      "gh pr create",
      // A project's own script name is never sent: only `run`.
      "npm run",
      "npm run test",
      "pnpm other",
      "git other",
      "gh pr",
      "docker compose up",
      "kubectl get",
      "make other",
      // No list of subcommands for a program not on the list, nor for `ls`.
      undefined,
      undefined,
      undefined,
    ]);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("hunter2");
  });

  it("with content capture, sends a plain word not on the list", () => {
    const { values } = subcommands(["npm run secret-script", "git my-alias", "git $(secret)"], true);
    expect(values).toEqual(["npm run secret-script", "git my-alias", "git other"]);
  });

  it("reads shell code without sending a condition, a list, a pattern or anything else of the line", () => {
    const { values, chains, sent } = subcommands(
      [
        "if secret-check --token hunter2; then git push; fi",
        'for f in /Users/secret-user/*.secret; do git add "$f"; done; git commit -m "secret message"',
        "while read -r secret; do npm run secret-script; done < /secret/list",
        'case "$SECRET" in secret-pattern) git push;; esac; npm test',
        '[[ "$SECRET" == hunter2 && -f /secret ]] && cargo build',
        "secret-fn() { git pull; }; secret-fn",
        "if secret-tool; then",
      ],
      false,
    );
    expect(values).toEqual(["git push", "git add", "npm run", "npm test", "cargo build", "git pull", undefined]);
    expect(chains).toEqual([
      "git push",
      "git add,git commit",
      "npm run",
      "npm test",
      "cargo build",
      // A function the line defines and calls: the call is a program not on the list.
      "git pull,other",
      undefined,
    ]);
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("hunter2");
  });

  it("sends a chain of only listed words, `other` for the rest", () => {
    const { chains, sent } = subcommands(
      [
        "cd /secret/app && ./secret-build.sh && npm run secret-script && git push origin secret-branch | tee /secret/log",
        "secret-a && secret-b && secret-c",
      ],
      false,
    );
    expect(chains).toEqual(["other,npm run,git push", "other"]);
    expect(sent).not.toContain("secret");
  });

  it("with content capture, sends plain program names in the chain", () => {
    const { chains } = subcommands(["./scripts/deploy.sh && git push", "git $(secret) && my-tool"], true);
    expect(chains).toEqual(["deploy.sh,git push", "git other,my-tool"]);
  });

  it("sends no subcommand for a program the user added", () => {
    const { values, sent } = subcommands(["acme-deploy secret-env --x"], false, "acme-deploy");
    expect(values).toEqual([undefined]);
    expect(sent).not.toContain("secret");
  });
});

describe("scrubber coverage", () => {
  const leaks: Array<[string, string, string]> = [
    // [name, input, text that must not survive]
    ["stripe live", "stripe.api_key = sk_live_51H8abcdefghijklmnopqrstuvwxyz0123456789", "51H8abcdef"],
    ["stripe bare", "curl https://api.stripe.com -d x=sk_test_51H8abcdefghijklmnopqrstuvwx", "51H8abcdef"],
    ["stripe restricted", "rk_live_51H8abcdefghijklmnopqrstuvwxyz0123456789", "51H8abcdef"],
    ["npm", "token npm_abcdefghijklmnopqrstuvwxyz0123456789", "abcdefghijklmnop"],
    ["gitlab", "glpat-abcdefghij0123456789", "abcdefghij0123"],
    ["slack app", "xapp-1-A0123456789-1234567890123-abcdef0123456789abcdef", "abcdef0123456789abcdef"],
    ["slack webhook", "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX", "XXXXXXXX"],
    ["aws sts", "ASIAIOSFODNN7EXAMPLE tmp", "IOSFODNN7"],
    ["aws secret bare", "aws_secret_access_key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtn"],
    ["aws secret ini", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtn"],
    [
      "pgp",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBF0abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP\n=abcd\n-----END PGP PRIVATE KEY BLOCK-----",
      "lQOYBF0",
    ],
    ["redis empty user", "redis://:s3cr3tP4ssw0rd@redis.example.com:6379/0", "s3cr3t"],
    ["pg slash pw", "postgres://admin:ab/cd+ef==@db.internal:5432/prod", "ab/cd"],
    ["pg at pw", "postgres://admin:p@ssw0rd@db.internal/prod", "ssw0rd"],
    ["basic header", `curl -H "Authorization: Basic dXNlcjpodW50ZXIycGFzc3dvcmQ=" https://x`, "dXNlcjpo"],
    ["token header", "curl -H 'Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b' x", "9944b0"],
    ["api key header", "curl -H 'X-API-Key: 9944b09199c62bcf9418ad846dd0e4bb' https://x", "9944b0"],
    ["cookie header", "curl -H 'Cookie: sid=9944b09199c62bcf9418ad846dd0e4bb' x", "9944b0"],
    ["curl -u", "curl -u admin:hunter2pass https://x", "hunter2"],
    ["mysql -p", "mysql -u root -phunter2 db", "hunter2"],
    ["azure", "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abcDEF123+/==;EndpointSuffix=core", "abcDEF"],
    ["DB_PASS", "DB_PASS=hunter2", "hunter2"],
    ["MYSQL_PWD", "export MYSQL_PWD=hunter3", "hunter3"],
    ["STRIPE_KEY", "STRIPE_KEY=rawstripe123", "rawstripe"],
    ["SIGNING_KEY", "cd x && SIGNING_KEY=rawsign123 run", "rawsign"],
    ["yaml pass", "db:\n  pass: hunter4", "hunter4"],
    ["json api-key", '{"api-key": "raw5"}', "raw5"],
    ["json X-Api-Key", '{"X-Api-Key": "raw6"}', "raw6"],
    ["ghp after _", "MY_ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", "aBcDeFgH"],
    ["anthropic", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-ABCDEFGHIJ", "abcdefghijklmnop"],
    ["openai project", "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", "abcdefghijklmnop"],
    ["sentry org token", "sntrys_eyJpYXQiOjE2ODAwMDAwMDAuMCwidXJsIjoiaHR0cHM6Ly9zZW50cnkuaW8ifQ==_abcdef", "eyJpYXQi"],
    ["sentry user token", "sntryu_0123456789abcdef0123456789abcdef0123456789abcdef", "0123456789abcdef"],
    ["google", "AIzaSyA1234567890abcdefghijklmnopqrstuv", "SyA123"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "dozjg"],
    ["github", "token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", "aBcDeFgH"],
    ["const assignment", "const apiKey = 'hunter2'", "hunter2"],
    ["let assignment", 'let token = "hunter2"', "hunter2"],
    ["member assignment", 'self.api_key = "hunter2"', "hunter2"],
    ["environment index", "os.environ['API_KEY'] = 'hunter2'", "hunter2"],
    ["hashrocket", '"password" => "hunter2"', "hunter2"],
    ["define", "define('DB_PASSWORD','hunter2')", "hunter2"],
    ["password flag", "cli --password hunter2", "hunter2"],
    ["token flag", "cli --token X", " X"],
    ["auth flag", `cli --auth-token ${"f".repeat(64)}`, "ffff"],
    ["sshpass flag", "sshpass -p 'hunter two' ssh host", "hunter two"],
    ["docker login flag", "docker login --username bob -p hunter2", "hunter2"],
    ["redis-cli flag", "redis-cli -a hunter2 PING", "hunter2"],
    ["private token header", 'curl -H "PRIVATE-TOKEN: hunter2"', "hunter2"],
    ["apikey header", '-H "apikey: hunter2"', "hunter2"],
    ["yaml list", "- password: hunter2", "hunter2"],
    ["yaml dotted key", "db.password: hunter2", "hunter2"],
    ["numeric JSON", 'event {"password": 12345}', "12345"],
    ["userinfo", "https://hunter2@github.com/owner/repo", "hunter2"],
    ["plural name", "GITHUB_TOKENS=hunter2", "hunter2"],
    ["SendGrid", `SG.${"a".repeat(22)}.${"b".repeat(43)}`, "bbbb"],
    ["Google OAuth", `ya29.${"a".repeat(36)}`, "aaaa"],
    ["DigitalOcean", `dop_v1_${"a".repeat(64)}`, "aaaa"],
    ["PyPI", `pypi-${"a".repeat(48)}`, "aaaa"],
    ["Linear", `lin_api_${"a".repeat(40)}`, "aaaa"],
    ["age", `AGE-SECRET-KEY-1${"Q".repeat(58)}`, "QQQQ"],
    ["Twilio", `SK${"a".repeat(32)}`, "aaaa"],
    ["Azure storage key", "AZURE_STORAGE_KEY=hunter2", "hunter2"],
    ["glued token", "xxxghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_"],
    ["pg at and slash", "postgres://user:p@ss/w@host/db", "ss/w@"],
    ["mysql digits and slash", "mysql://root:1234/5@localhost/x", "1234/5"],
    ["github fine-grained", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789", "11ABCDEFG"],
  ];

  it.each(leaks)("redacts %s", (_name, input, secret) => {
    expect(scrubSecrets(input)).not.toContain(secret);
  });

  const long = `Zq9${"x7Kp".repeat(1_250)}`.slice(0, 5_000);
  it.each([
    ["bearer header", `curl -H 'Authorization: Bearer ${long}' x`],
    ["bare authorization header", `Authorization: ${long}`],
    ["api key header", `curl -H 'X-API-Key: ${long}' x`],
    ["cookie header", `curl -H 'Cookie: sid=${long}' x`],
    ["curl -u", `curl -u admin:${long} https://x`],
    ["mysql -p", `mysql -u root -p${long} db`],
  ])("redacts all of a 5,000-character credential in a %s", (_name, input) => {
    const out = scrubSecrets(input);
    expect(out).not.toContain("x7Kp");
    expect(out).toContain("[redacted]");
  });

  it("redacts a cookie header for at most 4,096 characters and the word that runs past them", () => {
    const out = scrubSecrets(`curl -H Cookie: sid=abc123; theme=dark ${"plain words ".repeat(800)}END`);
    expect(out).not.toContain("abc123");
    expect(out).toContain("plain words END");
  });

  it("scrubs a JWT embedded after an identifier separator", () => {
    const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(scrubSecrets(`MY_${token}`)).toBe("MY_[redacted]");
  });

  it("redacts escaped JSON pairs in log lines and incomplete JSON", () => {
    for (const input of [
      String.raw`log {\"password\": \"hunter2\"}`,
      String.raw`{"message":"{\"password\": \"hunter2\"}"} trailing`,
      String.raw`log {\"password\": \"hunter2`,
      `log ${JSON.stringify(JSON.stringify('{"password":"hunter2"}'))}`,
    ]) expect(scrubSecrets(input), input).not.toContain("hunter2");
  });

  it("scrubs consecutive escaped log lines when one quoted value is cut off", () => {
    const input = String.raw`log {\\\"password\\\": \\\"hunter2
\\\"password\\\": \\\"other-secret\\\"`;
    expect(scrubSecrets(input)).not.toMatch(/hunter2|other-secret/);
  });

  it("scrubs keys, credential subtrees and name/value entries", () => {
    const out = scrubValue({
      ghp_abcdefghijklmnopqrstuvwxyz0123456789: 1,
      "postgres://u:pw@h/d": true,
      password: ["array-secret"],
      nested: { token: { value: "object-secret" } },
      env: [{ name: "DB_PASSWORD", value: { text: "env-secret" } }],
      headers: [{ name: "PRIVATE-TOKEN", value: "header-secret" }],
      settings: [{ name: "PORT", value: 8000 }],
    }, 4_000);
    expect(out).not.toMatch(/ghp_|u:pw|array-secret|object-secret|env-secret|header-secret/);
    expect(out).toContain('"value":8000');
  });

  it("redacts numbers under credential keys in structured values", () => {
    const out = scrubValue({ password: 123456789, pin: 1, env: { DB_PASS: "rawD", STRIPE_KEY: "rawC" } }, 4_000);
    expect(out).not.toContain("123456789");
    expect(out).not.toContain("rawD");
    expect(out).not.toContain("rawC");
    expect(out).toContain('"pin":1');
    expect(scrubValue({ headers: { "X-Api-Key": "rawA", "api-key": "rawB" } }, 4_000)).not.toMatch(/rawA|rawB/);
  });

  it("leaves ordinary prose and code mostly alone", () => {
    const kept = [
      "Press any key on the keyboard to continue",
      "Bring your passport and a monkey wrench",
      "const key = map.get(k);",
      "for key in items: print(key)",
      "The password reset flow is described below.",
      "bypass=true compass=north passthrough=1",
      "primary_key=id sort_key=created_at cache_key=abc public_key=ssh-ed25519",
      "OLDPWD is set by the shell",
      "http://localhost:3000/@vite/client",
      "https://example.com:8443/path/to@x",
      "docker run -u 1000:1000 image",
      "mysql --version; ls -p dir",
      "max_tokens=100 author=ada",
      '{"key": "ENG-123", "name": "x"}',
      '{"url":"http://host:abc","email":"a@b.com"}',
      "Basic information is in the README",
    ];
    for (const text of kept) expect(scrubSecrets(text)).toBe(text);
  });
});

describe("scrubber speed", () => {
  const N = 32_000;
  const rep = (piece: string) => piece.repeat(Math.ceil(N / piece.length)).slice(0, N);
  it.each([
    ["a.", rep("a.")],
    ["quote TOKEN", `"${rep("TOKEN")}`],
    ["quotes TOKEN", rep('"TOKEN')],
    ["TOKEN word", rep("TOKEN")],
    ["TOKEN word with end", `${rep("TOKEN")}!`],
    ["a://", rep("a://")],
    ["x://a:", `x://${rep("a:")}`],
    ["a://b:", rep("a://b:")],
    ["a://b:@", `a://b:${rep("@x")}`],
    ["_KEY", rep("A_KEY_")],
    ["PASS", rep("_PASS")],
    ["header", rep("Authorization: ")],
    ["long header values", `Authorization: Bearer ${rep("x")} X-Api-Key: ${rep("y")} Cookie: ${rep("z ")}`],
    ["long flag values", `curl -u a:${rep("b")} mysql -p${rep("c")}`],
    ["curl", `curl ${rep("-u ")}`],
    ["mysql", `mysql ${rep("-p ")}`],
    ["aws secret", rep("aws_secret ")],
    ["pem begins", rep("-----BEGIN RSA PRIVATE KEY-----\n")],
    ["escaped JSON pairs", rep(String.raw`\"password\": \"x\", `)],
    ["dotted words", rep("SG.a.")],
    ["JWT prefixes", rep("_eyJabcdefghijk")],
    ["database URL fragments", rep("postgres://a:@x/")],
    ["space-separated flags", rep("--token       ")],
    ["quoted inline values", rep('TOKEN="x" ')],
    ["pem spaces", `-----BEGIN ${" ".repeat(N)}`],
  ])("scrubs adversarial %s within the regression budget", (_name, input) => {
    scrubSecrets(input.slice(0, 1_000));
    const started = performance.now();
    scrubSecrets(input);
    expect(performance.now() - started).toBeLessThan(SLOW_PATH_MS);
  });

  it("checks a long credential-like key quickly", () => {
    const started = performance.now();
    scrubValue({ [`"${rep("TOKEN")}`]: "v" }, 4_000);
    expect(performance.now() - started).toBeLessThan(SLOW_PATH_MS);
  });
});

describe("provider times", () => {
  it("refuses times far outside milliseconds since the epoch", () => {
    const parse = (start: number) =>
      traceSchema.safeParse({ key: "k", ended: true, spans: [{ key: "a", name: "x", start, end: start }] }).success;
    expect(parse(1_800_000_000_000)).toBe(true);
    expect(parse(1_800_000_000_000.5)).toBe(true);
    expect(parse(1e300)).toBe(false);
    expect(parse(-5)).toBe(false);
  });

  it.each([Infinity, -Infinity, NaN])("clamps a non-finite end (%s) to the start", (end) => {
    const span = otlpSpan({ traceId: "t", spanId: "s", name: "x", start: 1, end, attributes: {} });
    expect(span.endTimeUnixNano).toBe(span.startTimeUnixNano);
  });

  it("writes any time as a plain nanosecond string", () => {
    for (const ms of [1e300, Number.MAX_VALUE, Infinity, NaN, -1, 1_800_000_000_000.6]) {
      expect(nanos(ms)).toMatch(/^\d+$/);
      expect(() => BigInt(nanos(ms))).not.toThrow();
    }
    expect(nanos(1_800_000_000_000)).toBe("1800000000000000000");
  });
});

describe("lone surrogates", () => {
  const emoji = "😀";
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

  it("are never written as an attribute, a name or a status message", () => {
    const span = otlpSpan({
      traceId: "t",
      spanId: "s",
      name: `${"a".repeat(199)}${emoji}`,
      start: 1,
      end: 2,
      attributes: { broken: "a\ud83d b", cut: `${"a".repeat(31_999)}${emoji}` },
      error: { message: `${"a".repeat(499)}${emoji}` },
    });
    expect(JSON.stringify(span)).not.toMatch(/\\ud83d(?!\\ude00)/);
    for (const attribute of span.attributes) {
      if ("stringValue" in attribute.value) expect(attribute.value.stringValue).not.toMatch(lone);
    }
    expect(span.name).not.toMatch(lone);
    expect(span.status.message).not.toMatch(lone);
    expect(attributes({ x: "\udc00" })[0]!.value).toEqual({ stringValue: "\ufffd" });
  });

  it("are not made by a cut", () => {
    const text = emoji.repeat(50);
    for (let max = 1; max < 20; max++) {
      expect(scrub(text, max)).not.toMatch(lone);
      expect(scrubTail(text, max)).not.toMatch(lone);
      expect(scrubLine(text, max)).not.toMatch(lone);
      expect(recap(text, max)).not.toMatch(lone);
      expect(oneLine(text, max)).not.toMatch(lone);
      expect(scrubText(text, max)).not.toMatch(lone);
      expect(scrubValue({ a: text }, max)).not.toMatch(lone);
    }
  });
});

describe("sending to Sentry", () => {
  it("does not follow a redirect, and does not retry one", async () => {
    let asked: RequestInit | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      asked = init;
      return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } });
    }) as typeof fetch;
    const parsed = parseDsn(DSN);
    if (!parsed.ok) throw new Error("bad DSN");
    const result = await sendSpans(
      parsed.target,
      [otlpSpan({ traceId: "t", spanId: "s", name: "x", start: 1, end: 2, attributes: {} })],
      { pluginVersion: "0" },
      fetchImpl,
    );
    expect(asked?.redirect).toBe("manual");
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.message).toMatch(/redirect/i);
  });

  it("warns about a plain http DSN unless it points at this machine", () => {
    const remote = parseDsn("http://key@sentry.example.com/7");
    expect(remote.ok && remote.warning).toMatch(/plain http/i);
    for (const host of ["localhost", "127.0.0.1", "[::1]", "localhost:9000"]) {
      const local = parseDsn(`http://key@${host}/7`);
      expect(local.ok && local.warning).toBeFalsy();
    }
    const secure = parseDsn(DSN);
    expect(secure.ok && secure.warning).toBeFalsy();
  });
});

describe("turn dimensions, rollups and agent roles without content capture", () => {
  function turnWith(fields: Partial<Turn>): Turn {
    const history = new History();
    history.turn();
    return { ...oneTurn(history, false), ...fields };
  }

  it("sends the turn's dimensions on every span only as plain identifiers", () => {
    const spans = spansFor(turnWith({ permissionMode: "auto", initiator: "user", source: "spawn" }), false);
    for (const span of spans) {
      expect(attr(span, "bb.turn.status")).toBe("completed");
      expect(attr(span, "bb.turn.initiator")).toBe("user");
      expect(attr(span, "bb.turn.source")).toBe("spawn");
      expect(attr(span, "bb.permission_mode")).toBe("auto");
      const kind = span.name.split(" ")[0];
      expect(attr(span, "gen_ai.request.reasoning.level")).toBe(kind === "invoke_agent" || kind === "chat" ? "high" : undefined);
      expect(attr(span, "bb.service_tier")).toBe("default");
      // THREAD has no origin and is not hidden.
      expect(attr(span, "bb.thread.origin")).toBeUndefined();
      expect(attr(span, "bb.thread.hidden")).toBeUndefined();
    }
  });

  it("drops a dimension that is not a plain identifier, on every span", () => {
    const free = `${SECRETS.prompt} ${SECRETS.path}`;
    const turn = turnWith({
      permissionMode: free,
      initiator: free,
      source: SECRETS.path,
      reasoningLevel: free,
      serviceTier: free,
    });
    const spans = turnSpans(turn, {
      thread: { ...THREAD, originKind: SECRETS.path, visibility: "hidden" },
      captureContent: false,
      now: turn.start + 60_000,
      trace: null,
      usage: new Map(),
    });
    expect(wire(spans)).not.toContain("TEXT");
    for (const span of spans) {
      for (const key of [
        "bb.turn.initiator",
        "bb.turn.source",
        "bb.permission_mode",
        "gen_ai.request.reasoning.level",
        "bb.service_tier",
        "bb.thread.origin",
      ]) {
        expect(attr(span, key), `${span.name} ${key}`).toBeUndefined();
      }
      expect(attr(span, "bb.thread.hidden")).toBe(true);
    }
  });

  it("sends a sender, a fork source and rate limit words only when they read as ids", () => {
    const spansOf = (turn: Turn, thread: ThreadInfo) =>
      turnSpans(turn, { thread, captureContent: false, now: turn.start + 60_000, trace: null, usage: new Map() });
    const plain = spansOf(turnWith({
        sender: "thr_abc123",
        rateLimit: {
          status: "allowed_warning",
          kind: "subscription-window",
          overageStatus: "rejected",
          window: { key: "five_hour", status: "warning", resetsInMs: 3_600_000 },
        },
      }), {
      ...THREAD,
      sourceThreadId: "thr_source",
      environmentProviderId: "git-worktree",
    })[0]!;
    expect(attr(plain, "bb.turn.sender")).toBe("thr_abc123");
    expect(attr(plain, "bb.rate_limit.status")).toBe("allowed_warning");
    expect(attr(plain, "bb.rate_limit.kind")).toBe("subscription-window");
    expect(attr(plain, "bb.rate_limit.overage_status")).toBe("rejected");
    expect(attr(plain, "bb.rate_limit.window")).toBe("five_hour");
    expect(attr(plain, "bb.rate_limit.window_status")).toBe("warning");
    expect(attr(plain, "bb.rate_limit.resets_in_ms")).toBe(3_600_000);
    expect(attr(plain, "bb.thread.source_id")).toBe("thr_source");
    expect(attr(plain, "bb.environment.provider")).toBe("git-worktree");

    // A prompt can start with its own `[bb message from thread:…]`, so a sender may be anything typed there.
    const spans = spansOf(turnWith({
        sender: "someone@example.com",
        rateLimit: {
          status: `${SECRETS.prompt} ${SECRETS.path}`,
          kind: SECRETS.path,
          overageStatus: "someone@example.com",
          window: { key: `${SECRETS.prompt} ${SECRETS.path}`, status: SECRETS.path, resetsInMs: null },
        },
      }), {
      ...THREAD,
      sourceThreadId: SECRETS.path,
      environmentProviderId: "someone@example.com",
    });
    expect(wire(spans)).not.toContain("example.com");
    expect(wire(spans)).not.toContain("TEXT");
    const root = spans[0]!;
    expect(attr(root, "bb.turn.sender")).toBeUndefined();
    for (const key of [
      "bb.rate_limit.status",
      "bb.rate_limit.kind",
      "bb.rate_limit.overage_status",
      "bb.rate_limit.window",
      "bb.rate_limit.window_status",
      "bb.rate_limit.resets_in_ms",
    ]) {
      expect(attr(root, key), key).toBeUndefined();
    }
    expect(attr(root, "bb.thread.source_id")).toBeUndefined();
    expect(attr(root, "bb.environment.provider")).toBe("custom");
  });

  it("takes a sender from a prompt's first line only when it reads as a thread id", () => {
    const senderOf = (first: string) => {
      const history = new History();
      history.request("req-1", `${first} ${SECRETS.prompt}`).start("turn-1", "req-1").complete("turn-1");
      return oneTurn(history, false).sender;
    };
    expect(senderOf("[bb message from thread:thr_abc123]")).toBe("thr_abc123");
    expect(senderOf("[bb message from thread:ProjectApollo]")).toBeNull();
    expect(senderOf("[bb message from thread:thr_abc/../secret]")).toBeNull();
  });

  it("sends the turn's rollups as numbers on the root span, and a fixed agent role", () => {
    const spans = spansFor(turnWith({}), false);
    const root = spans[0]!;
    expect(attr(root, "bb.agent.role")).toBe("turn");
    const rollups = root.attributes.filter((a) =>
      /^bb\.turn\.(tool_calls|tool_errors|edits|commands|subagents|compactions|model_ms|tool_ms|wait_ms)$/.test(a.key),
    );
    expect(rollups).toHaveLength(9);
    for (const a of rollups) expect(Object.keys(a.value)).toEqual(["intValue"]);
    expect(attr(root, "bb.turn.tool_calls")).toBe(3);
    expect(attr(root, "bb.turn.commands")).toBe(1);
    for (const span of spans.slice(1)) {
      expect(span.attributes.filter((a) => rollups.some((r) => r.key === a.key))).toEqual([]);
      expect(attr(span, "bb.agent.role")).toBeUndefined();
    }
  });

  it("names a subagent's run only by the fixed role `subagent`", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push(
      "item/started",
      {
        item: {
          type: "toolCall",
          id: "agent-1",
          tool: "Agent",
          arguments: { description: SECRETS.label, subagent_type: SECRETS.path },
          status: "pending",
        },
      },
      "turn-1",
    );
    history.push("turn/started", { parentToolCallId: "agent-1" }, "sub-turn");
    history.push("turn/completed", { status: "completed" }, "sub-turn");
    history.push(
      "item/completed",
      { item: { type: "toolCall", id: "agent-1", tool: "Agent", arguments: {}, status: "completed" } },
      "turn-1",
    );
    history.complete("turn-1");
    const spans = spansFor(oneTurn(history, false), false);
    const roles = spans.filter((s) => s.name.startsWith("invoke_agent")).map((s) => attr(s, "bb.agent.role"));
    expect(roles).toEqual(["turn", "subagent"]);
    // The subagent may run at a level of its own, so the turn's is not claimed for it.
    const levels = spans.filter((s) => s.name.startsWith("invoke_agent")).map((s) => attr(s, "gen_ai.request.reasoning.level"));
    expect(levels).toEqual(["high", undefined]);
    expect(wire(spans)).not.toContain("TEXT");
  });
});

describe("bb's version on the resource", () => {
  const reader = (answer: () => unknown) =>
    new HostInfoReader({ sdk: { system: { version: async () => answer() } } } as never, () => 0);

  it("omits a stale environment label that would fail settings validation", () => {
    const host = { bbVersion: null, installKind: null };
    for (const environment of ["None", "/Users/me", "fix login bug", "user:pass@host", "dev:local", "x".repeat(65)]) {
      expect(resourceOf({ dsn: DSN, enabled: true, captureContent: false, environment }, host).environment).toBeNull();
    }
  });

  it("sends bb's version and install kind as bb reports them", async () => {
    const host = await reader(() => ({ currentVersion: "0.62.1", installKind: "desktop" })).get();
    const body = envelope([], resourceOf({ dsn: DSN, enabled: true, captureContent: false, environment: "" }, host));
    const resource = body.resourceSpans[0]!.resource;
    expect(resource.attributes).toContainEqual({ key: "service.version", value: { stringValue: "0.62.1" } });
    expect(resource.attributes).toContainEqual({ key: "bb.install_kind", value: { stringValue: "desktop" } });
  });

  it("leaves out a version or install kind that is not one, and never throws", async () => {
    for (const answer of [
      () => ({ currentVersion: SECRETS.path, installKind: SECRETS.title }),
      () => ({ currentVersion: "0.62.1", installKind: SECRETS.title }),
      () => {
        throw new Error(SECRETS.path);
      },
      () => null,
    ]) {
      const host = await reader(answer).get();
      expect(JSON.stringify(host)).not.toContain("TEXT");
      expect(host.installKind).toBeNull();
    }
  });
});

describe("parent threads and links", () => {
  it("says where a turn is in its trace with a fixed word and thread ids only, with content off", () => {
    const history = new History();
    history.turn();
    const turn = oneTurn(history, false);
    const place = { traceId: "c".repeat(32), parentSpanId: "d".repeat(16), cause: "spawn" as const, rootThreadId: "thr_root" };
    const options = { thread: THREAD, captureContent: false, now: turn.start + 60_000, trace: null, usage: new Map() };
    const spans = turnSpans(turn, { ...options, places: new Map([[turn.id, place]]) });
    for (const span of spans) {
      expect(span.traceId, span.name).toBe(place.traceId);
      expect(attr(span, "bb.turn.cause"), span.name).toBe("spawn");
      expect(attr(span, "bb.trace.root_thread_id"), span.name).toBe("thr_root");
    }
    expect(spans.filter((span) => span.parentSpanId === place.parentSpanId).map((span) => span.name)).toEqual([
      expect.stringMatching(/^invoke_agent /),
    ]);
    const sent = JSON.stringify(spans);
    for (const secret of Object.values(SECRETS)) expect(sent).not.toContain(secret);
    // A root that does not read as an id is not sent.
    const odd = turnSpans(turn, { ...options, places: new Map([[turn.id, { ...place, rootThreadId: SECRETS.prompt }]]) });
    for (const span of odd) expect(attr(span, "bb.trace.root_thread_id"), span.name).toBeUndefined();
    // Without a place, neither is sent and the turn is its own trace.
    for (const span of turnSpans(turn, options)) {
      expect(attr(span, "bb.turn.cause"), span.name).toBeUndefined();
      expect(attr(span, "bb.trace.root_thread_id"), span.name).toBeUndefined();
      expect(span.parentSpanId === place.parentSpanId).toBe(false);
    }
  });

  it("sends only a validated request root ID on workflow worker spans with content off", () => {
    const history = new History();
    history.turn();
    const turn = oneTurn(history, false);
    const request = { traceId: "c".repeat(32), parentSpanId: "d".repeat(16), rootThreadId: "thr_root" };
    const workflow = { runId: "wf_1", callId: "call_1", originThreadId: "thr_origin", name: "review", callIndex: 1 };
    const options = { thread: THREAD, captureContent: false, now: history.now, trace: null, usage: new Map() };
    for (const rootThreadId of [request.rootThreadId, SECRETS.prompt, SECRETS.path]) {
      const spans = turnSpans(turn, { ...options, workflow: { ...workflow, request: { ...request, rootThreadId } } });
      for (const span of spans) {
        expect(attr(span, "bb.trace.root_thread_id")).toBe(rootThreadId === request.rootThreadId ? rootThreadId : undefined);
        expect(attr(span, "bb.turn.cause")).toBe("workflow");
      }
      for (const secret of Object.values(SECRETS)) expect(wire(spans)).not.toContain(secret);
    }
  });

  it("marks every span of a workflow worker's turn with the fixed cause workflow, with content off", () => {
    const history = new History();
    history.turn();
    const turn = oneTurn(history, false);
    const free = `${SECRETS.prompt} ${SECRETS.path}`;
    const options = { thread: THREAD, captureContent: false, now: history.now, trace: null, usage: new Map() };
    // Whatever the worker's ids say, the cause is one fixed word.
    for (const workflow of [
      { runId: "wf_1", callId: "call_1", originThreadId: "thr_origin", name: "review", callIndex: 1 },
      { runId: free, callId: free, originThreadId: free, name: free, callIndex: 0 },
    ]) {
      const spans = turnSpans(turn, { ...options, workflow });
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) expect(attr(span, "bb.turn.cause"), span.name).toBe("workflow");
      for (const secret of Object.values(SECRETS)) expect(wire(spans)).not.toContain(secret);
    }
    // A turn in no workflow run keeps the cause its place gives, or none.
    for (const span of turnSpans(turn, options)) expect(attr(span, "bb.turn.cause")).toBeUndefined();
  });

  it("gives the cause workflow only to turns that started before the worker's call finished", () => {
    const history = new History();
    history.turn();
    const turn = oneTurn(history, false);
    const options = { thread: THREAD, captureContent: false, now: history.now, trace: null, usage: new Map() };
    const workflow = { runId: "wf_1", callId: "call_1", originThreadId: "thr_origin", name: "review", callIndex: 1 };
    const cause = (callFinishedAt: number | null) =>
      new Set(turnSpans(turn, { ...options, workflow: { ...workflow, callFinishedAt } }).map((span) => attr(span, "bb.turn.cause")));
    expect(cause(null)).toEqual(new Set(["workflow"]));
    expect(cause(turn.start + 1)).toEqual(new Set(["workflow"]));
    // A person typed it into the worker thread after the call was over.
    expect(cause(turn.start - 1)).toEqual(new Set([undefined]));
  });

  it("sends the parent id on every span, and links with only ids and a fixed type, with content off", () => {
    const history = new History();
    history.turn();
    const turn = oneTurn(history, false);
    const call = turn.spans.find((span) => span.kind === "command");
    if (!call) throw new Error("no command");
    const link = { traceId: "a".repeat(32), spanId: "b".repeat(16), attributes: { "sentry.link.type": "spawned_thread" } };
    const spans = turnSpans(turn, {
      thread: { ...THREAD, parentThreadId: "thr_parent" },
      captureContent: false,
      now: turn.start + 60_000,
      trace: null,
      usage: new Map(),
      links: new Map([[turn.id, { turn: [], calls: new Map([[call.id, [link]]]) }]]),
    });
    for (const span of spans) expect(attr(span, "bb.thread.parent_id"), span.name).toBe("thr_parent");
    const linked = spans.filter((span) => span.links);
    expect(linked).toHaveLength(1);
    expect(linked[0]?.links).toEqual([
      {
        traceId: link.traceId,
        spanId: link.spanId,
        attributes: [
          { key: "sentry.link.type", value: { stringValue: "spawned_thread" } },
        ],
        flags: 0x101,
      },
    ]);
    for (const secret of Object.values(SECRETS)) expect(wire(spans)).not.toContain(secret);
  });
});

describe("withheld models", () => {
  afterEach(disposeHosts);
  const listed = (ids: string[]) => () => ({
    modelLoadError: null,
    models: ids.map((id) => ({ id, model: id, displayName: id })),
    providers: [{ id: "claude-code", capabilities: { modelCatalogScope: "host" } }],
  });
  const PATHS = [SECRETS.path, "Users/me/PATH-TEXT", "PATH-TEXT.gguf", "db.PATH-TEXT.internal", "notes/PATH TEXT"];

  it.each([false, true])("refuses a path-shaped model even when bb's catalog lists it (content %s)", async (content) => {
    for (const model of PATHS) {
      const { history, emit, spans } = await setup({ models: listed(PATHS), settings: { captureContent: content } });
      history.turn({ model });
      await emit("thread.idle");
      const all = spans();
      // With content on the prompt and tool calls carry text of their own; the model is in none of the names.
      if (!content) expect(JSON.stringify(all), model).not.toContain("PATH");
      for (const span of all) expect(span.name).not.toContain("PATH");
      for (const span of all.filter((span) => /^(chat|invoke_agent)/.test(span.name))) {
        expect(attr(span, "gen_ai.request.model")).toBeUndefined();
        expect(attr(span, "gen_ai.response.model")).toBeUndefined();
        // Only the fixed flag: never the name, part of it or a hash.
        expect(attr(span, "bb.model.withheld")).toBe(true);
      }
      await disposeHosts();
    }
  });

  it("refuses a modelIds entry that fails the basic checks, so it can never vouch for one", async () => {
    const { harness } = await setup();
    for (const entry of [SECRETS.path, "Users/me/*", "x.gguf", "a=b.pdf"]) {
      await expect(harness.behavior.setSettings({ modelIds: entry }), entry).rejects.toThrow(/Not a model id/);
    }
  });

  it("never shows a withheld model in status, and names it only in the local export summary", async () => {
    const withheld = "notes/PATH-TEXT-plan";
    const { history, emit, spans, harness } = await setup();
    history.turn({ model: withheld });
    await emit("thread.idle");
    expect(JSON.stringify(spans())).not.toContain("PATH-TEXT");
    const status = await harness.behavior.runCli(["status"]);
    const json = await harness.behavior.runCli(["status", "--json"]);
    for (const output of [status.stdout, json.stdout]) expect(output).not.toContain("PATH-TEXT");
    expect(status.stdout).toContain("Models withheld: 1 turns");
    expect((JSON.parse(json.stdout) as { stats: { modelsWithheld: number } }).stats.modelsWithheld).toBe(1);
    // This output stays on the machine, so it says which model, to add to customModels or modelIds.
    const summary = await harness.behavior.runCli(["export", "--summary"], { threadId: "thr_one" });
    expect(summary.stdout).toContain(`Model withheld (not sent): ${withheld}`);
    expect(summary.stdout).toContain("chat unknown");
  });

  it("withholds a trace provider's model that nothing vouches for, unless modelIds names it", () => {
    const trace = traceSchema.parse({
      key: "run_42",
      ended: true,
      spans: [{
        key: "step",
        name: "example.step",
        start: 2,
        end: 3,
        attributes: { "gen_ai.request.model": "example/decider-1", "gen_ai.response.model": "example/decider-1" },
      }],
    });
    const withheld = providerSpans(context({ traceKey: "run_42" }), trace, false);
    expect(wire(withheld)).not.toContain("decider");
    const step = withheld.find((span) => span.name === "example.step")!;
    expect(attr(step, "bb.model.withheld")).toBe(true);
    const allowed = providerSpans(context({ traceKey: "run_42" }), trace, false, {
      models: { allowed: [{ pattern: "example/*", price: null }] },
    }).find((span) => span.name === "example.step")!;
    expect(attr(allowed, "gen_ai.request.model")).toBe("example/decider-1");
    expect(attr(allowed, "gen_ai.response.model")).toBe("decider-1");
    expect(attr(allowed, "bb.model.withheld")).toBeUndefined();
  });

  it("keeps a trace provider's model as it may be sent, never a path, while the trace is stored", () => {
    const kept = sanitizeAttributes({ "gen_ai.request.model": SECRETS.path, "gen_ai.response.model": "gpt-5" });
    expect(JSON.stringify(kept)).not.toContain("TEXT");
    expect(kept).toEqual({ "bb.model.withheld": true, "gen_ai.response.model": "gpt-5" });
  });

  it("withholds a workflow call's model that nothing vouches for", () => {
    const call = {
      id: "call_1",
      index: 0,
      status: "completed",
      provider: "codex",
      model: "notes/PATH-TEXT",
      createdAt: 1_800_000_010_000,
      startedAt: 1_800_000_011_000,
      finishedAt: 1_800_000_020_000,
    };
    const run = {
      id: "run_1",
      name: "review",
      status: "completed",
      phases: [{ calls: [call] }],
      unphasedCalls: [],
      createdAt: 1_800_000_009_000,
      startedAt: 1_800_000_010_000,
      finishedAt: 1_800_000_030_000,
    };
    const placement = { traceId: "a".repeat(32), parentSpanId: null, attributes: {}, pipeline: true };
    const spans = workflowSpans(run, "thr_one", placement, false, 1_800_000_040_000);
    expect(wire(spans)).not.toContain("PATH-TEXT");
    const sent = spans.find((span) => span.name.startsWith("workflow.call"))!;
    expect(attr(sent, "gen_ai.request.model")).toBeUndefined();
    expect(attr(sent, "bb.model.withheld")).toBe(true);
    // bb's catalog for the call's provider can vouch for a name the name check refuses, never for a path.
    const proxied = { ...run, phases: [{ calls: [{ ...call, model: "myproxy/coder-2" }] }] };
    const vouched = (model: unknown) =>
      workflowSpans(model as never, "thr_one", placement, false, 1_800_000_040_000, () => ({
        catalog: () => ({ route: null, alias: false }),
      })).find((span) => span.name.startsWith("workflow.call"))!;
    expect(attr(vouched(proxied), "gen_ai.request.model")).toBe("myproxy/coder-2");
    expect(attr(vouched(run), "bb.model.withheld")).toBe(true);
  });
});
