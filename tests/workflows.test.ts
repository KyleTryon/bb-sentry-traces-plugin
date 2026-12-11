import { afterEach, describe, expect, it } from "vitest";
import { turnSpanId, turnTraceId } from "../src/export/spans.js";
import { providerSpanId, providerTraceId } from "../src/integrations/providers/spans.js";
import {
  workflowCallSpanId,
  workflowRootSpanId,
  workflowTraceId,
} from "../src/integrations/workflows/ids.js";
import { attr, History, SECRETS, withheldOnWire } from "./helpers.js";
import { disposeHosts, KEY, must, names, P, setup, THREAD, type Setup } from "./host.js";

afterEach(disposeHosts);

describe("workflow runs", () => {
  const WF = "wf_7";
  const WORKERS = ["thr_w1", "thr_w2"];
  const call = (index: number, extra: Record<string, unknown> = {}) => ({
    id: `call_${index}`,
    index,
    label: `${SECRETS.workflowLabel} ${index}`,
    phase: SECRETS.phaseTitle,
    status: "succeeded",
    provider: "claude-code",
    model: "claude-sonnet-5-5",
    reasoningLevel: "medium",
    cached: false,
    childThreadId: WORKERS[index] ?? null,
    providerRetryAttempts: 0,
    repairAttempts: 0,
    error: null,
    createdAt: 1_800_000_010_000 + index * 1_000,
    startedAt: 1_800_000_011_000 + index * 1_000,
    finishedAt: 1_800_000_020_000 + index * 1_000,
    ...extra,
  });
  const view = (status: string, extra: Record<string, unknown> = {}) => ({
    id: WF,
    name: "review-changes",
    description: SECRETS.prompt,
    status,
    currentPhase: null,
    phases: [{ title: SECRETS.phaseTitle, detail: null, calls: [call(0), call(1)] }],
    unphasedCalls: [call(2, { status: "failed", error: SECRETS.toolError, childThreadId: null })],
    resultAvailable: true,
    error: null,
    createdAt: 1_800_000_009_000,
    startedAt: 1_800_000_010_000,
    finishedAt: status === "running" ? null : 1_800_000_030_000,
    ...extra,
  });
  const worker = { originPluginId: "workflows", lifecycleOwnerThreadId: THREAD, visibility: "hidden" };
  const metadata = Object.fromEntries(
    WORKERS.map((id, index) => [
      id,
      { workflowWorker: 1, runId: WF, callId: `call_${index}`, originThreadId: THREAD },
    ]),
  );
  const threads = Object.fromEntries(WORKERS.map((id) => [id, worker]));

  function launchingRun(history: History, finish = true): number {
    history.request("launch").start("launch", "launch");
    const launch = { type: "commandExecution", id: "workflow-launch", command: `bb workflows run ${SECRETS.path}` };
    const other = { type: "commandExecution", id: "other-call", command: "bb thread list" };
    history.push("item/started", { item: { ...launch, status: "pending" } }, "launch");
    history.push("item/started", { item: { ...other, status: "pending" } }, "launch");
    const at = history.now;
    if (finish) {
      history.wait(10);
      history.push("item/completed", { item: { ...other, status: "completed" } }, "launch");
      history.push("item/completed", { item: { ...launch, status: "completed" } }, "launch");
      history.complete("launch");
    }
    return at;
  }

  it("marks the worker's turns as the workflow's only until its call finished", async () => {
    const finishedAt = 1_800_000_600_000;
    const running = { title: SECRETS.phaseTitle, detail: null, calls: [call(0, { finishedAt }), call(1)] };
    const { histories, emit, spans } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { phases: [running] }) },
    });
    histories['thr_w1'] = new History(finishedAt - 60_000);
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    // A person types into the worker thread once the call is over.
    histories['thr_w1'].wait(120_000).turn();
    await emit("thread.idle", "thr_w1");
    const turns = spans().filter((one) => one.name.startsWith("invoke_agent") && attr(one, "bb.thread.id") === "thr_w1");
    expect(turns.map((one) => attr(one, "bb.turn.cause"))).toEqual(["workflow", undefined]);
  });

  it("puts a workflow launched mid-turn under its launching call", async () => {
    let createdAt = 0;
    let status = "running";
    const { history, histories, emit, tick, spans } = await setup({
      threads,
      workflows: {
        metadata,
        // The worker's call is still running while its turn is exported.
        view: () => view(status, { createdAt, phases: [{ title: SECRETS.phaseTitle, detail: null, calls: [call(0, { finishedAt: null, status: "running" }), call(1)] }] }),
      },
    });
    createdAt = launchingRun(history, false);
    histories['thr_w1'] = new History(createdAt + 10_000);
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");

    const agent = must(spans().find((one) => one.name.startsWith("invoke_agent")), "worker turn");
    const traceId = turnTraceId(THREAD, "launch", null);
    expect(agent.traceId).toBe(traceId);
    expect(agent.parentSpanId).toBe(workflowCallSpanId(WF, "call_0"));
    expect(attr(agent, "bb.trace.root_thread_id")).toBe(THREAD);
    expect(attr(agent, "bb.turn.cause")).toBe("workflow");
    status = "succeeded";
    await tick();
    const root = must(spans().find((one) => one.spanId === workflowRootSpanId(WF)), "workflow root");
    expect(root.parentSpanId).toBe(turnSpanId(THREAD, "launch", "workflow-launch"));
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([traceId]));
    for (const span of spans()) expect(attr(span, "bb.trace.root_thread_id")).toBe(THREAD);
    for (const secret of Object.values(SECRETS)) expect(JSON.stringify(spans())).not.toContain(secret);
  });

  it("uses the request root when a spawned thread launches the workflow", async () => {
    const child = "thr_child";
    let createdAt = 0;
    const childMetadata = { ...metadata, thr_w1: { ...metadata['thr_w1'], originThreadId: child } };
    const { history, histories, emit, tick, spans } = await setup({
      threads: { ...threads, [child]: { parentThreadId: THREAD } },
      workflows: { metadata: childMetadata, view: () => view("succeeded", { createdAt }) },
    });
    history.request("parent").start("parent", "parent");
    const spawn = { type: "commandExecution", id: "spawn", command: "bb thread spawn" };
    history.push("item/started", { item: spawn }, "parent");
    const origin = new History(history.now);
    histories[child] = origin;
    createdAt = launchingRun(origin);
    history.wait(1_000).push("item/completed", { item: spawn }, "parent");
    history.complete("parent");
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    await emit("thread.idle", child);
    await tick();

    const launch = must(spans().find((one) => one.spanId === turnSpanId(child, "launch", "workflow-launch")), "launching call");
    const root = must(spans().find((one) => one.spanId === workflowRootSpanId(WF)), "workflow root");
    expect(root.parentSpanId).toBe(launch.spanId);
    expect(root.traceId).toBe(launch.traceId);
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([turnTraceId(THREAD, "parent", null)]));
    expect(attr(root, "bb.trace.root_thread_id")).toBe(THREAD);
  });

  it.each([
    { reason: "an unrelated shell call", commands: ["npm test"] },
    { reason: "an unrelated bb call", commands: ["bb thread list"] },
    { reason: "no active call", commands: [] },
    { reason: "overlapping workflow launches", commands: ["bb workflows run first", "bb workflows run second"] },
  ])("parents a workflow to its origin turn with $reason", async ({ commands }) => {
    let createdAt = 0;
    const { history, histories, emit, tick, spans } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt }) },
    });
    history.request("launch").start("launch", "launch");
    for (const [index, command] of commands.entries()) {
      history.push("item/started", { item: { type: "commandExecution", id: `call-${index}`, command } }, "launch");
    }
    createdAt = history.wait(10).now;
    history.wait(10).complete("launch");
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    await tick();

    const root = must(spans().find((one) => one.spanId === workflowRootSpanId(WF)), "workflow root");
    expect(root.parentSpanId).toBe(turnSpanId(THREAD, "launch", "turn"));
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([turnTraceId(THREAD, "launch", null)]));
  });

  it.each(["outside a turn", "past the age limit"])("stays standalone when created %s", async (reason) => {
    let createdAt = 0;
    const { history, histories, emit, tick, spans, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt }) },
    });
    createdAt = launchingRun(history);
    if (reason === "outside a turn") createdAt = history.now;
    else clock.now += 25 * 60 * 60_000;
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([workflowTraceId(WF)]));
    const root = must(spans().find((one) => one.spanId === workflowRootSpanId(WF)), "workflow root");
    expect(root.parentSpanId).toBeUndefined();
  });

  it.each(["recovers", "times out"])("holds a worker while its origin is unavailable and %s", async (outcome) => {
    const origin = new History();
    const createdAt = launchingRun(origin);
    const { histories, emit, tick, spans, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt }) },
    });
    delete histories[THREAD];
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    expect(spans()).toEqual([]);

    if (outcome === "recovers") histories[THREAD] = origin;
    clock.now += outcome === "recovers" ? 60_000 : 16 * 60_000;
    await tick();
    const traceId = outcome === "recovers" ? turnTraceId(THREAD, "launch", null) : workflowTraceId(WF);
    expect(spans()).not.toEqual([]);
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([traceId]));
  });

  it("keeps an existing standalone run in place after upgrading", async () => {
    let createdAt = 0;
    const { bb, history, histories, emit, tick, spans, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt }) },
    });
    createdAt = launchingRun(history);
    await bb.storage.kv.set(`workflow:${WF}`, { originThreadId: THREAD, firstSeenAt: clock.now, sentAt: null, trace: null });
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    expect(new Set(spans().map((one) => one.traceId))).toEqual(new Set([workflowTraceId(WF)]));
  });

  it("keeps a sent run's placement for a worker turn two days later, and does not send the run again", async () => {
    let createdAt = 0;
    const { bb, history, histories, emit, tick, spans, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt, finishedAt: createdAt + 70_000 }) },
    });
    createdAt = launchingRun(history);
    await emit("thread.idle", THREAD);
    histories['thr_w1'] = new History(createdAt + 10_000);
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    const traceId = turnTraceId(THREAD, "launch", null);
    const roots = () => spans().filter((one) => one.spanId === workflowRootSpanId(WF));
    expect(roots().map((one) => one.traceId)).toEqual([traceId]);

    // Two days later, past when the sent run's entry is dropped, a person types into the worker.
    clock.now += 2 * 24 * 60 * 60_000;
    await tick();
    must(histories['thr_w1'], "thr_w1").wait(2 * 24 * 60 * 60_000).turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    const turns = spans().filter((one) => one.name.startsWith("invoke_agent") && attr(one, "bb.thread.id") === "thr_w1");
    expect(turns).toHaveLength(2);
    expect(turns.map((one) => one.traceId)).toEqual([traceId, traceId]);
    expect(roots()).toHaveLength(1);
    expect(spans().filter((one) => one.spanId === workflowCallSpanId(WF, "call_0"))).toHaveLength(1);
    expect(await bb.storage.kv.get(`workflow:${WF}`)).toBeUndefined();

    // The receipt goes once no worker of a run that old is placed in it.
    clock.now += 31 * 24 * 60 * 60_000;
    await tick();
    expect(await bb.storage.kv.get(`workflow-sent:${WF}`)).toBeUndefined();
  });

  it("exports a worker of a run older than its receipt as a thread of its own", async () => {
    const DAY = 24 * 60 * 60_000;
    const { histories, emit, tick, spans, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view("succeeded", { createdAt: clock.now - 31 * DAY, finishedAt: clock.now - 31 * DAY + 70_000 }) },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    expect(spans()).not.toEqual([]);
    expect(spans().filter((one) => one.spanId === workflowRootSpanId(WF))).toEqual([]);
    for (const span of spans()) expect(attr(span, "bb.workflow.run_id")).toBeUndefined();
  });

  describe("once a store of runs is full", () => {
    const DAY = 24 * 60 * 60_000;
    const OTHER = "wf_8";
    const otherWorker = "thr_w9";

    /** Sends wf_7 from a launching turn, then returns what a late worker turn two days later came to. */
    async function lateTurn(fill: (host: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
      let createdAt = 0;
      const host = await setup({
        threads: { ...threads, [otherWorker]: worker },
        workflows: {
          metadata: { ...metadata, [otherWorker]: { workflowWorker: 1, runId: OTHER, callId: "call_0", originThreadId: THREAD } },
          view: ({ runId }) => view("succeeded", {
            id: runId,
            createdAt,
            finishedAt: createdAt + 70_000,
            phases: [{ title: SECRETS.phaseTitle, detail: null, calls: [call(0, { childThreadId: runId === WF ? "thr_w1" : otherWorker })] }],
            unphasedCalls: [],
          }),
        },
      });
      const { history, histories, emit, tick, spans, clock } = host;
      createdAt = launchingRun(history);
      await emit("thread.idle", THREAD);
      histories['thr_w1'] = new History(createdAt + 10_000);
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      await tick();
      await fill(host);
      clock.now += 2 * DAY;
      await tick();
      must(histories['thr_w1'], "thr_w1").wait(2 * DAY).turn();
      await emit("thread.idle", "thr_w1");
      await tick();
      const turns = spans().filter((one) => one.name.startsWith("invoke_agent") && attr(one, "bb.thread.id") === "thr_w1");
      return { turns, roots: spans().filter((one) => one.spanId === workflowRootSpanId(WF)) };
    }

    it("keeps the receipt of a sent run the entry cap drops", async () => {
      const { turns, roots } = await lateTurn(async ({ bb, clock, histories, emit }) => {
        // 199 runs sent after it fill the store; one more run pushes it out.
        for (let index = 0; index < 199; index++) {
          await bb.storage.kv.set(`workflow:wf_f${index}`, { originThreadId: THREAD, firstSeenAt: clock.now, sentAt: clock.now + 1, trace: null, request: null });
        }
        histories[otherWorker] = new History(clock.now - 1_000);
        must(histories[otherWorker], otherWorker).turn();
        await emit("thread.idle", otherWorker);
        expect(await bb.storage.kv.get(`workflow:${WF}`)).toBeUndefined();
      });
      const traceId = turnTraceId(THREAD, "launch", null);
      expect(turns.map((one) => one.traceId)).toEqual([traceId, traceId]);
      expect(roots).toHaveLength(1);
    });

    it("gives a worker its own trace when the receipt cap dropped its run's receipt", async () => {
      const { turns, roots } = await lateTurn(async ({ bb, clock }) => {
        for (let index = 0; index < 1_000; index++) {
          await bb.storage.kv.set(`workflow-sent:wf_r${index}`, { request: null, trace: null, sentAt: clock.now + 1 });
        }
      });
      expect(turns).toHaveLength(2);
      expect(turns[1]!.traceId).not.toBe(turns[0]!.traceId);
      expect(turns[1]!.traceId).not.toBe(workflowTraceId(WF));
      expect(attr(turns[1]!, "bb.workflow.run_id")).toBeUndefined();
      expect(roots).toHaveLength(1);
    });
  });

  it("retries a partially sent request workflow with the same IDs after a restart", async () => {
    let createdAt = 0;
    let status = "running";
    let requests = 0;
    const calls = Array.from({ length: 450 }, (_, index) => call(index));
    const workflows = { metadata, view: () => view(status, { createdAt, phases: [], unphasedCalls: calls }) };
    const first = await setup({
      threads,
      workflows,
      respond: () => (status === "succeeded" && ++requests === 2 ? 503 : 200),
    });
    createdAt = launchingRun(first.history);
    first.histories['thr_w1'] = new History();
    first.histories['thr_w1'].turn();
    await first.emit("thread.idle", "thr_w1");
    status = "succeeded";
    const before = first.sent.length;
    await first.tick();
    const accepted = first.sent.slice(before).flatMap((request) => request.spans);
    expect(accepted).toHaveLength(400);

    const key = `workflow:${WF}`;
    const checkpoint = await first.bb.storage.kv.get(key);
    await first.harness.lifecycle.dispose();
    const second = await setup({ threads, workflows });
    await second.bb.storage.kv.set(key, must(checkpoint, "persisted run"));
    second.clock.now = first.clock.now + 2 * 60_000;
    // The new exporter cannot reconstruct the launch from its history.
    await second.tick();
    const all = [...accepted, ...second.spans()];
    expect(new Set(all.map((one) => one.traceId))).toEqual(new Set([turnTraceId(THREAD, "launch", null)]));
    expect(all.map((one) => one.spanId).sort()).toEqual(
      [workflowRootSpanId(WF), ...calls.map((one) => workflowCallSpanId(WF, one.id))].sort(),
    );
  });

  it.each(["not_found", "forbidden", "unexpected result"])("keeps another run eligible after %s", async (failure) => {
    const otherRunId = "wf_other";
    let refused = true;
    const { histories, emit, spans } = await setup({
      threads,
      workflows: {
        metadata: { ...metadata, thr_w2: { ...metadata['thr_w2'], runId: otherRunId } },
        view: () => {
          if (!refused) return view("running", { id: otherRunId });
          if (failure === "unexpected result") return { id: WF };
          throw Object.assign(new Error(failure), { code: failure, status: failure === "not_found" ? 404 : 403 });
        },
      },
    });
    for (const id of WORKERS) {
      histories[id] = new History();
      must(histories[id], id).turn();
      await emit("thread.idle", id);
      refused = false;
    }
    const first = must(spans().find((one) => attr(one, "bb.thread.id") === "thr_w1"), "first worker");
    const second = must(spans().find((one) => attr(one, "bb.thread.id") === "thr_w2"), "second worker");
    expect(first.parentSpanId).toBeUndefined();
    expect(second.traceId).toBe(workflowTraceId(otherRunId));
    expect(second.parentSpanId).toBe(workflowCallSpanId(otherRunId, "call_1"));
  });

  it.each(["missing_call", "call_1", "call_2"])("ignores metadata when %s does not belong to its thread", async (callId) => {
    const { histories, emit, spans } = await setup({
      threads,
      workflows: {
        metadata: { ...metadata, thr_w1: { ...metadata['thr_w1'], callId } },
        view: () => view("running"),
      },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    const root = must(spans()[0], "first worker");
    expect(root.parentSpanId).toBeUndefined();
    expect(attr(root, "bb.workflow.run_id")).toBeUndefined();
  });

  it("puts a workflow's workers in one trace, under their calls", async () => {
    let status = "running";
    const { histories, emit, tick, spans, sent } = await setup({
      threads,
      workflows: { metadata, view: () => view(status) },
    });
    for (const id of WORKERS) {
      histories[id] = new History();
      must(histories[id], id).turn();
      await emit("thread.idle", id);
    }
    const agents = spans().filter((span) => span.name.startsWith("invoke_agent"));
    expect(new Set(spans().map((span) => span.traceId))).toEqual(new Set([workflowTraceId(WF)]));
    expect(agents.map((span) => span.parentSpanId)).toEqual([
      workflowCallSpanId(WF, "call_0"),
      workflowCallSpanId(WF, "call_1"),
    ]);
    for (const span of spans()) {
      expect(attr(span, "bb.workflow.run_id")).toBe(WF);
      expect(attr(span, "bb.workflow.name")).toBe("review-changes");
      expect(attr(span, "gen_ai.pipeline.name")).toBe("review-changes");
      expect(attr(span, "bb.workflow.origin_thread_id")).toBe(THREAD);
    }
    expect(attr(must(agents[1], "second agent span"), "bb.workflow.call.index")).toBe(1);
    // Each worker is still its own conversation.
    expect(agents.map((span) => attr(span, "gen_ai.conversation.id"))).toEqual(WORKERS);

    // The run's own spans wait for the run to end, and are then sent once.
    const before = sent.length;
    await tick();
    expect(sent).toHaveLength(before);
    status = "failed";
    await tick();
    await tick();
    expect(sent).toHaveLength(before + 1);
    const structure = sent.at(-1)!.spans;
    expect(names(structure)).toEqual([
      "invoke_workflow review-changes",
      "workflow.phase 1",
      "workflow.call 0",
      "workflow.call 1",
      "workflow.call 2",
    ]);
    const root = must(structure[0], "root span");
    const phase = must(structure[1], "phase span");
    const first = must(structure[2], "first call span");
    const unphased = must(structure[4], "unphased call span");
    expect(root.spanId).toBe(workflowRootSpanId(WF));
    expect(root.parentSpanId).toBeUndefined();
    expect(root.traceId).toBe(workflowTraceId(WF));
    expect(attr(root, "gen_ai.operation.name")).toBe("invoke_workflow");
    expect(attr(root, "sentry.description")).toBe("invoke_workflow review-changes");
    expect(root.status).toEqual({ code: 2, message: "workflow failed" });
    expect(phase.parentSpanId).toBe(root.spanId);
    expect(first.spanId).toBe(workflowCallSpanId(WF, "call_0"));
    expect(first.parentSpanId).toBe(phase.spanId);
    expect(attr(first, "gen_ai.request.model")).toBe("claude-sonnet-5-5");
    expect(attr(first, "bb.workflow.call.thread_id")).toBe("thr_w1");
    expect(unphased.parentSpanId).toBe(root.spanId);
    expect(unphased.status).toEqual({ code: 2, message: "workflow call failed" });
    // Labels, phase titles and errors are written by the script's author.
    const body = JSON.stringify(sent);
    for (const secret of [SECRETS.workflowLabel, SECRETS.phaseTitle, SECRETS.toolError, SECRETS.prompt]) {
      expect(body).not.toContain(secret);
    }
  });

  it("sends each workflow span once across a batch failure", async () => {
    let requests = 0;
    let status = "running";
    const calls = Array.from({ length: 450 }, (_, index) => call(index));
    const { histories, emit, tick, sent, clock } = await setup({
      threads,
      workflows: { metadata, view: () => view(status, { phases: [], unphasedCalls: calls }) },
      respond: () => (status === "succeeded" && ++requests === 2 ? 503 : 200),
    });
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    const before = sent.length;
    status = "succeeded";
    await tick();
    expect(sent.slice(before).map((request) => request.spans.length)).toEqual([400]);
    calls.reverse();
    clock.now += 2 * 60_000;
    await tick();
    await tick();

    const ids = sent.slice(before).flatMap((request) => request.spans.map((one) => one.spanId));
    expect(ids).toHaveLength(calls.length + 1);
    expect(ids.sort()).toEqual([workflowRootSpanId(WF), ...calls.map((one) => workflowCallSpanId(WF, one.id))].sort());
  });

  it("reports unsent workflow spans and stops when the checkpoint exceeds 4,000 IDs", async () => {
    let requests = 0;
    let status = "running";
    const calls = Array.from({ length: 4_500 }, (_, index) => call(index));
    const { bb, histories, emit, tick, sent, clock, harness } = await setup({
      threads,
      workflows: { metadata, view: () => view(status, { phases: [], unphasedCalls: calls }) },
      respond: () => (status === "succeeded" && ++requests === 12 ? 503 : 200),
    });
    histories['thr_w1'] = new History();
    histories['thr_w1'].turn();
    await emit("thread.idle", "thr_w1");
    const before = sent.length;
    status = "succeeded";
    await tick();
    expect(await bb.storage.kv.get(`workflow:${WF}`)).toMatchObject({ sentAt: null, abandonedAt: clock.now });
    clock.now += 2 * 60_000;
    await tick();
    expect(requests).toBe(12);
    const ids = sent.slice(before).flatMap((request) => request.spans.map((one) => one.spanId));
    expect(ids).toHaveLength(4_400);
    expect(new Set(ids).size).toBe(ids.length);
    const json = await harness.behavior.runCli(["status", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ openWorkflows: 0, stats: { spansDropped: 101, workflowsSent: 0 } });
    const statusText = await harness.behavior.runCli(["status"]);
    expect(statusText.stdout).toContain("spans dropped: 101");
  });

  it("counts a workflow call error withheld as unsafe to cut in status", async () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEow".repeat(190_000)}\n-----END PRIVATE KEY-----`;
    const failed = { title: SECRETS.phaseTitle, detail: null, calls: [call(0), call(1, { status: "failed", error: pem })] };
    const { harness, histories, emit, tick, spans } = await setup({
      settings: { captureContent: true },
      threads,
      workflows: { metadata, view: () => view("failed", { phases: [failed] }) },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    const onWire = withheldOnWire(spans());
    expect(onWire).toBeGreaterThan(0);
    const json = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as { stats: { textWithheld: number } };
    expect(json.stats.textWithheld).toBe(onWire);
    expect(JSON.stringify(json)).not.toContain("MIIEow");
  });

  it("names phases and calls by their labels with content capture", async () => {
    const { histories, emit, tick, sent } = await setup({
      settings: { captureContent: true },
      threads,
      workflows: { metadata, view: () => view("succeeded") },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    expect(names(sent.at(-1)!.spans)).toEqual([
      "invoke_workflow review-changes",
      `workflow.phase ${SECRETS.phaseTitle}`,
      `workflow.call ${SECRETS.workflowLabel} 0`,
      `workflow.call ${SECRETS.workflowLabel} 1`,
      `workflow.call ${SECRETS.workflowLabel} 2`,
    ]);
  });

  it("does not send a workflow name that is free text", async () => {
    const { histories, emit, spans } = await setup({
      threads,
      workflows: { metadata, view: () => view("running", { name: SECRETS.workflowLabel }) },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    expect(attr(must(spans()[0], "first span"), "bb.workflow.name")).toBeUndefined();
    expect(JSON.stringify(spans())).not.toContain(SECRETS.workflowLabel);
  });

  it("strips the context-window tag from a workflow call's model", async () => {
    const { histories, emit, tick, sent } = await setup({
      threads,
      workflows: {
        metadata,
        view: () => view("succeeded", { phases: [], unphasedCalls: [call(0, { model: "claude-opus-4-6[1m]" })] }),
      },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    const callSpan = must(
      sent.at(-1)?.spans.find((one) => one.name.startsWith("workflow.call")),
      "workflow call span",
    );
    expect(attr(callSpan, "gen_ai.request.model")).toBe("claude-opus-4-6");
  });

  it("vouches for a call's model with the launching thread's catalog list", async () => {
    const listed = ["myproxy/coder-2"];
    const lookups: Array<Record<string, unknown>> = [];
    const { histories, emit, tick, sent } = await setup({
      threads: { ...threads, [THREAD]: { environmentId: "env_1", environmentHostId: "host_1" } },
      models: (args) => {
        lookups.push(args);
        return {
          modelLoadError: null,
          models: listed.map((id) => ({ id, model: id, displayName: id })),
          providers: [{ id: "claude-code", capabilities: { modelCatalogScope: "workspace" } }],
        };
      },
      workflows: {
        metadata,
        view: () => view("succeeded", { phases: [], unphasedCalls: [call(0, { model: "myproxy/coder-2" })] }),
      },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    await tick();
    const callSpan = must(
      sent.at(-1)?.spans.find((one) => one.name.startsWith("workflow.call")),
      "workflow call span",
    );
    expect(attr(callSpan, "gen_ai.request.model")).toBe("myproxy/coder-2");
    // The call's lookup reads the list the launching thread's export keeps, not the worker's.
    expect(lookups.at(-1)).toMatchObject({ providerId: "claude-code", environmentId: "env_1" });
  });

  it.each([
    { first: true, model: "myproxy/coder-2" },
    { first: false, model: undefined },
  ])("names a call's model in a run's retry as its sent part did (listed first: $first)", async ({ first, model }) => {
    let requests = 0;
    let status = "running";
    let listed = first;
    const calls = Array.from({ length: 450 }, (_, index) => call(index, { model: "myproxy/coder-2" }));
    const { histories, emit, tick, sent, clock } = await setup({
      threads,
      models: () => {
        if (!listed) throw new Error("bb is busy");
        return {
          modelLoadError: null,
          models: [{ id: "myproxy/coder-2", model: "myproxy/coder-2", displayName: "coder" }],
          providers: [{ id: "claude-code", capabilities: { modelCatalogScope: "host" } }],
        };
      },
      workflows: { metadata, view: () => view(status, { phases: [], unphasedCalls: calls }) },
      respond: () => (status === "succeeded" && ++requests === 2 ? 503 : 200),
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    const before = sent.length;
    status = "succeeded";
    await tick();
    listed = !first;
    clock.now += 2 * 60_000;
    await tick();
    const callSpans = sent.slice(before).flatMap((request) => request.spans).filter((one) => one.name.startsWith("workflow.call"));
    expect(callSpans).toHaveLength(calls.length);
    expect(new Set(callSpans.map((one) => attr(one, "gen_ai.request.model")))).toEqual(new Set([model]));
  });

  it("exports a worker on its own when Workflows cannot place it", async () => {
    const { histories, emit, spans } = await setup({
      threads,
      // Forged or damaged metadata: no call id.
      workflows: { metadata: { thr_w1: { runId: WF } }, view: () => view("running") },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    expect(must(spans()[0], "first span").parentSpanId).toBeUndefined();
    expect(attr(must(spans()[0], "first span"), "bb.workflow.run_id")).toBeUndefined();
    expect(attr(must(spans()[0], "first span"), "bb.thread.origin_plugin")).toBe("workflows");
  });

  it("gives a workflow Workflows deleted a root, then stops asking", async () => {
    let gone = false;
    const { histories, emit, tick, sent, rpc } = await setup({
      threads,
      workflows: { metadata, view: () => (gone ? null : view("running")) },
    });
    histories['thr_w1'] = new History();
    must(histories['thr_w1'], "thr_w1").turn();
    await emit("thread.idle", "thr_w1");
    gone = true;
    await tick();
    const root = must(sent.at(-1)?.spans[0], "root span");
    expect(root.spanId).toBe(workflowRootSpanId(WF));
    expect(attr(root, "bb.workflow.status")).toBe("deleted");
    const asked = rpc.mock.calls.length;
    await tick();
    expect(rpc.mock.calls.length).toBe(asked);
  });

  describe("inside a provider's trace", () => {
    const origin = (extra: Record<string, unknown> = {}) => ({
      trace: { key: KEY, pipeline: "feature", attributes: { "example.run_id": KEY } },
      agent: { id: "coordinator", name: "Lead" },
      attributes: { "example.role": "coordinator" },
      ...extra,
    });
    const span = (key: string, extra: Record<string, unknown> = {}) => ({
      key,
      parentKey: key === "root" ? null : "root",
      name: key,
      start: 1_800_000_000_000,
      end: 1_800_000_400_000,
      ...extra,
    });
    const trace = (spans: unknown[]) => ({ key: KEY, ended: false, spans: [span("root"), ...spans] });

    it("joins the trace through the thread that started the workflow", async () => {
      let createdAt = 0;
      const { history, histories, emit, tick, spans, sent, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded", { createdAt }) },
      });
      createdAt = launchingRun(history);
      // The provider claims the thread that started the workflow, not its workers.
      await claim({ [THREAD]: origin() });
      await report(trace([span("step-1")]));
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");

      const agent = must(spans()[0], "agent span");
      expect(agent.traceId).toBe(providerTraceId(P, KEY));
      // The worker's place is its workflow call.
      expect(agent.parentSpanId).toBe(workflowCallSpanId(WF, "call_0"));
      expect(attr(agent, "example.run_id")).toBe(KEY);
      // It takes the trace from the origin thread, not that thread's agent or attributes.
      expect(agent.name).toBe("invoke_agent claude-code");
      expect(attr(agent, "bb.agent.id")).toBeUndefined();
      expect(attr(agent, "example.role")).toBeUndefined();
      // Inside a trace that names a pipeline, that is the pipeline.
      expect(attr(agent, "gen_ai.pipeline.name")).toBe("feature");
      expect(attr(agent, "bb.workflow.name")).toBe("review-changes");

      // The workflow just finished and no span of the trace names it yet: wait for that link.
      clock.now = 1_800_000_030_000 + 60_000;
      const before = sent.length;
      await tick();
      expect(sent).toHaveLength(before);
      await report(trace([span("step-1", { workflowRunId: WF })]));
      await tick();
      expect(sent).toHaveLength(before + 1);
      const root = must(sent.at(-1)?.spans[0], "root span");
      expect(root.name).toBe("invoke_workflow review-changes");
      expect(root.traceId).toBe(providerTraceId(P, KEY));
      expect(root.parentSpanId).toBe(providerSpanId(P, KEY, "step-1"));
      expect(attr(root, "example.run_id")).toBe(KEY);
      expect(attr(root, "gen_ai.pipeline.name")).toBe("feature");
    });

    it("keeps a provider workflow's parent across a failed send and a new snapshot", async () => {
      let reject = false;
      const { history, histories, emit, tick, spans, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded", { createdAt }) },
        respond: () => reject ? 503 : 200,
      });
      const createdAt = launchingRun(history);
      await claim({ [THREAD]: origin() });
      await report(trace([span("first", { workflowRunId: WF })]));
      histories['thr_w1'] = new History();
      histories['thr_w1'].turn();
      await emit("thread.idle", "thr_w1");

      reject = true;
      await tick();
      expect(spans().some((one) => one.spanId === workflowRootSpanId(WF))).toBe(false);
      await report(trace([span("later", { workflowRunId: WF })]));
      reject = false;
      clock.now += 2 * 60_000;
      await tick();
      const root = must(spans().find((one) => one.spanId === workflowRootSpanId(WF)), "workflow root");
      expect(root.parentSpanId).toBe(providerSpanId(P, KEY, "first"));
    });

    it("hangs the workflow under a span that names its script, without waiting", async () => {
      const { histories, emit, tick, sent, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded") },
      });
      await claim({ [THREAD]: origin() });
      // A provider that writes the script knows its name before the run has an id.
      await report(trace([span("step-1", { workflowName: "review-changes" })]));
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      clock.now = 1_800_000_030_000 + 1_000;
      await tick();
      const root = sent.at(-1)!.spans.find((span) => span.name.startsWith("invoke_workflow"))!;
      expect(root.parentSpanId).toBe(providerSpanId(P, KEY, "step-1"));
    });

    it("hangs the workflow where its origin thread hangs when no span ever names it", async () => {
      const { histories, emit, tick, sent, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded") },
      });
      await claim({ [THREAD]: origin({ parent: "subtask-ENG-8" }) });
      await report(trace([span("subtask-ENG-8")]));
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      clock.now = 1_800_000_030_000 + 11 * 60_000;
      await tick();
      const root = sent.at(-1)!.spans.find((span) => span.name.startsWith("invoke_workflow"))!;
      expect(root.parentSpanId).toBe(providerSpanId(P, KEY, "subtask-ENG-8"));
    });

    it("waits for the trace's first snapshot rather than placing the workflow for good", async () => {
      const { histories, emit, tick, sent, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded") },
      });
      await claim({ [THREAD]: origin({ parent: "subtask-ENG-8" }) });
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      const workflowRoots = () =>
        sent.flatMap((request) => request.spans).filter((span) => span.name.startsWith("invoke_workflow"));
      clock.now = 1_800_000_030_000 + 60_000;
      await tick();
      expect(workflowRoots()).toEqual([]);
      await report(trace([span("step-1", { workflowRunId: WF })]));
      await tick();
      expect(must(workflowRoots()[0], "workflow root").parentSpanId).toBe(providerSpanId(P, KEY, "step-1"));
    });

    it("names a worker after the agent its provider claims it as", async () => {
      const { histories, emit, tick, spans, sent, clock, claim, report } = await setup({
        threads,
        workflows: { metadata, view: () => view("succeeded") },
      });
      await claim({
        [THREAD]: origin(),
        // The provider can claim the worker itself, to name its agent.
        thr_w1: { trace: { key: KEY, pipeline: "feature" }, agent: { id: "developer", name: "senior-dev" } },
      });
      await report(trace([span("step-1", { workflowRunId: WF })]));
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      const agent = must(spans()[0], "agent span");
      const tools = spans().filter((span) => span.name.startsWith("execute_tool"));
      expect(agent.name).toBe("invoke_agent senior-dev");
      expect(attr(agent, "gen_ai.agent.name")).toBe("senior-dev");
      expect(attr(agent, "bb.agent.id")).toBe("developer");
      expect(new Set(tools.map((span) => attr(span, "gen_ai.agent.name")))).toEqual(new Set(["senior-dev"]));
      // Named, and still placed under its workflow call.
      expect(agent.parentSpanId).toBe(workflowCallSpanId(WF, "call_0"));

      clock.now = 1_800_000_030_000 + 60_000;
      await tick();
      const calls = sent.at(-1)!.spans.filter((span) => span.name.startsWith("workflow.call"));
      expect(calls.map((span) => attr(span, "bb.agent.id"))).toEqual(["developer", undefined, undefined]);
      expect(attr(must(calls[0], "first call span"), "bb.agent.name")).toBe("senior-dev");
    });
  });

  describe("when Workflows fails for a moment", () => {
    const failure = Object.assign(new Error("HTTP 500: database is locked"), { status: 500, code: "handler_error" });

    it("waits for Workflows to answer again, then places the worker in its run", async () => {
      let failing = true;
      const { bb, histories, emit, tick, spans, clock } = await setup({
        threads,
        workflows: {
          metadata,
          view: () => {
            if (failing) throw failure;
            return view("running");
          },
        },
      });
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      expect(spans()).toEqual([]);
      expect(await bb.storage.kv.list("retry:")).toEqual(["retry:thr_w1"]);
      failing = false;
      clock.now += 2 * 60_000;
      await tick();
      const agent = must(spans().find((span) => span.name.startsWith("invoke_agent")), "agent span");
      expect(agent.traceId).toBe(workflowTraceId(WF));
      expect(agent.parentSpanId).toBe(workflowCallSpanId(WF, "call_0"));
    });

    it("exports the worker on its own once Workflows has failed for 30 minutes", async () => {
      const { histories, emit, tick, spans, clock } = await setup({
        threads,
        workflows: { metadata, view: () => { throw failure; } },
      });
      histories['thr_w1'] = new History();
      must(histories['thr_w1'], "thr_w1").turn();
      await emit("thread.idle", "thr_w1");
      clock.now += 10 * 60_000;
      await tick();
      expect(spans()).toEqual([]);
      clock.now += 21 * 60_000;
      await tick();
      const agent = must(spans().find((span) => span.name.startsWith("invoke_agent")), "agent span");
      expect(agent.parentSpanId).toBeUndefined();
      expect(attr(agent, "bb.workflow.run_id")).toBeUndefined();
    });
  });

  describe("with Workflows disabled or removed", () => {
    const quietly = async (options: Setup) => {
      const ctx = await setup(options);
      await ctx.claim({ [THREAD]: { trace: { key: KEY } } });
      for (const id of WORKERS) ctx.histories[id] = new History();
      for (let round = 0; round < 3; round++) {
        for (const id of WORKERS) {
          must(ctx.histories[id], id).turn();
          await ctx.emit("thread.idle", id);
        }
        ctx.clock.now += 6 * 60_000;
        await ctx.tick();
      }
      return ctx;
    };
    const expectOwnTraces = async (ctx: Awaited<ReturnType<typeof quietly>>) => {
      const agents = ctx.spans().filter((span) => span.name.startsWith("invoke_agent"));
      // Every turn went out when its thread went idle, each as its own trace.
      expect(agents).toHaveLength(6);
      expect(new Set(agents.map((span) => span.traceId)).size).toBe(6);
      for (const span of ctx.spans()) {
        expect(span.traceId).not.toBe(workflowTraceId(WF));
        expect(span.traceId).not.toBe(providerTraceId(P, KEY));
        expect(attr(span, "bb.workflow.run_id")).toBeUndefined();
      }
      expect(await ctx.bb.storage.kv.list("workflow:")).toEqual([]);
      expect(await ctx.bb.storage.kv.list("retry:")).toEqual([]);
      const logs = ctx.harness.inspection.logEntries;
      expect(logs.filter((entry) => entry.level === "warn" || entry.level === "error")).toEqual([]);
      // Said once, not once for every worker or every tick.
      expect(logs.filter((entry) => entry.message.includes("Workflows")).length).toBeLessThanOrEqual(1);
    };

    // What bb's `callRpc` throws when the plugin is gone, disabled or lacks the method.
    const absent = {
      removed: Object.assign(new Error('HTTP 404: unknown plugin "workflows"'), { status: 404, code: null }),
      disabled: Object.assign(new Error('HTTP 503: plugin "workflows" is not running (status: disabled)'), {
        status: 503,
        code: null,
      }),
      "without the method": Object.assign(new Error('HTTP 404: plugin "workflows" has no rpc method "workflowRunView"'), {
        status: 404,
        code: "unknown_method",
      }),
    };
    for (const [why, error] of Object.entries(absent)) {
      it(`exports workers as their own threads, at once, when Workflows is ${why}`, async () => {
        // The metadata is still in bb's thread record; the plugin that answers for it is not.
        await expectOwnTraces(await quietly({ threads, workflows: { metadata, view: () => { throw error; } } }));
      });
    }

    it("exports workers as their own threads when their Workflows metadata cannot be read", async () => {
      await expectOwnTraces(await quietly({ threads, metadataFails: true }));
    });
  });
});
