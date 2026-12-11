/** Where a thread's turns and a workflow run's spans go: a provider trace, a workflow, or their own trace. */
import {
  PROVIDER_SPAN_MAX_AGE_MS,
  PROVIDER_SPAN_MAX_AHEAD_MS,
  TRACE_PREFIX,
  WORKFLOW_LINK_WAIT_MS,
  WORKFLOW_PREFIX,
  WORKFLOW_RECEIPT_KEEP_MS,
  WORKFLOW_SENT_FLOOR_KEY,
  WORKFLOW_SENT_PREFIX,
} from "./constants.js";
import { type ExportContext, type TraceEntry, type WorkflowEntry, type WorkflowReceipt, type WorkflowRequest } from "./types.js";
import { kv } from "./store.js";
import { threadId as safeThreadId } from "../core/trace/cause.js";
import { workflowSpan } from "../integrations/providers/placement.js";
import { providerSpanId, providerTraceId, traceAttributes } from "../integrations/providers/spans.js";
import { ROOT_KEY, type TraceContext } from "../integrations/providers/types.js";
import { NOT_NOW } from "../integrations/workflows/client.js";
import { type WorkflowContext, workflowTraceId } from "../integrations/workflows/ids.js";
import { type WorkflowPlacement } from "../integrations/workflows/placement.js";
import { type WorkflowRunView, allCalls } from "../integrations/workflows/schema.js";
import { type ThreadInfo } from "../thread.js";

/**
 * Whether a provider's span is never sent: it started more than
 * `PROVIDER_SPAN_MAX_AGE_MS` before its trace was first seen, or starts more
 * than `PROVIDER_SPAN_MAX_AHEAD_MS` after now.
 */
export function spanOutOfTime(start: number, firstSeenAt: number, now: number): "old" | "ahead" | null {
  if (start < firstSeenAt - PROVIDER_SPAN_MAX_AGE_MS) return "old";
  return start > now + PROVIDER_SPAN_MAX_AHEAD_MS ? "ahead" : null;
}

/**
 * The provider trace a thread is in: the one a provider claimed it for, else,
 * for a workflow worker, the one the thread that started its workflow is in.
 * A worker placed that way gets the trace but not that thread's agent.
 */
async function claimedTrace(
  ctx: ExportContext,
  threadId: string,
  workflow: WorkflowContext | null,
): Promise<TraceContext | null> {
  const own = await ctx.providers.claim(threadId);
  if (own || !workflow) {
    if (!own || workflow || own.parentKey === ROOT_KEY) return own;
    // The latest snapshot tells us whether the claimed parent can be sent:
    // it is there, and not so far out of time it never will be.
    const snapshot = await ctx.providers.snapshot(own.provider, own.traceKey);
    const parent = snapshot?.spans.find((span) => span.key === own.parentKey);
    if (!parent) return { ...own, parentKey: ROOT_KEY };
    const entry = await kv(ctx).get<TraceEntry>(`${TRACE_PREFIX}${own.provider}/${own.traceKey}`);
    const now = ctx.now();
    return spanOutOfTime(parent.start, entry?.firstSeenAt ?? now, now) ? { ...own, parentKey: ROOT_KEY } : own;
  }
  const origin = await ctx.providers.claim(workflow.originThreadId);
  return origin ? { ...origin, agentId: null, agentName: null, model: null, attributes: {} } : null;
}

export type PlacedWorkflow = WorkflowContext & { request?: WorkflowRequest | null };

export interface ThreadPlacement {
  workflow: (PlacedWorkflow & { createdAt: number }) | null;
  trace: TraceContext | null;
}

/**
 * The workflow call and the provider trace a thread belongs to, if any, or
 * `NOT_NOW` for a worker while Workflows fails for a moment.
 */
export async function placeThread(ctx: ExportContext, thread: ThreadInfo): Promise<ThreadPlacement | typeof NOT_NOW> {
  const workflow = await ctx.workflows.workerContext(thread);
  if (workflow === NOT_NOW) return NOT_NOW;
  const trace = await claimedTrace(ctx, thread.id, workflow);
  const placed = { workflow, trace };
  if (!workflow) return placed;
  const saved = await kv(ctx).get<WorkflowEntry>(WORKFLOW_PREFIX + workflow.runId) ?? await workflowReceipt(ctx, workflow.runId);
  if (saved) return saved.request !== "pending" ? savedWorkflow(placed, saved) : placed;
  // Its receipt may be gone, aged out or pushed out by the cap, so placing it
  // again could send the run a second time.
  const floor = (await kv(ctx).get<number>(WORKFLOW_SENT_FLOOR_KEY)) ?? -Infinity;
  if (ctx.now() - workflow.createdAt > WORKFLOW_RECEIPT_KEEP_MS || workflow.createdAt <= floor) {
    return { workflow: null, trace: await claimedTrace(ctx, thread.id, null) };
  }
  return placed;
}

export function workflowReceipt(ctx: ExportContext, runId: string): Promise<WorkflowReceipt | undefined> {
  return kv(ctx).get<WorkflowReceipt>(WORKFLOW_SENT_PREFIX + runId);
}

/** Uses the saved trace even if a claim changes before another worker is exported. */
export function savedWorkflow(placed: ThreadPlacement, entry: Pick<WorkflowEntry, "request" | "trace">): ThreadPlacement {
  const { workflow, trace } = placed;
  if (!workflow) return placed;
  const ref = entry.trace;
  return {
    workflow: { ...workflow, request: entry.request === "pending" ? null : entry.request ?? null },
    trace: !ref ? null : {
      ...(trace?.provider === ref.provider && trace.traceKey === ref.traceKey
        ? trace
        : { agentId: null, agentName: null, parentKey: ref.fallbackParentKey, model: null, attributes: {} }),
      ...ref,
      endedAt: null,
    },
  };
}

/** Where a thread is placed for a preview if Workflows cannot answer. */
export async function placeNow(ctx: ExportContext, thread: ThreadInfo): Promise<ThreadPlacement> {
  const placed = await placeThread(ctx, thread);
  return placed === NOT_NOW ? { workflow: null, trace: await claimedTrace(ctx, thread.id, null) } : placed;
}

/** The agent each worker of a run runs as, where the same provider claimed the worker. */
async function workerAgents(ctx: ExportContext, provider: string, view: WorkflowRunView | null) {
  const agents = new Map<string, { agentId: string | null; agentName: string | null }>();
  for (const call of view ? allCalls(view) : []) {
    if (!call.childThreadId) continue;
    const claim = await ctx.providers.claim(call.childThreadId);
    if (claim?.provider === provider) {
      agents.set(call.childThreadId, { agentId: claim.agentId, agentName: claim.agentName });
    }
  }
  return agents;
}

/**
 * Where a workflow run's own spans go, or null to wait: a workflow inside a
 * provider's trace hangs under the span that names it, and the provider may
 * need a moment after the workflow ends to report which span that is.
 */
export async function placeWorkflow(
  ctx: ExportContext,
  runId: string,
  entry: WorkflowEntry,
  view: WorkflowRunView | null,
  captureContent: boolean,
): Promise<WorkflowPlacement | null> {
  const ref = entry.trace;
  if (!ref) {
    if (entry.request === "pending") return null;
    const request = entry.request;
    return {
      traceId: request?.traceId ?? workflowTraceId(runId),
      parentSpanId: request?.parentSpanId ?? null,
      attributes: request ? { "bb.trace.root_thread_id": safeThreadId(request.rootThreadId) } : {},
      pipeline: true,
    };
  }
  let parentSpanId = entry.providerParent;
  if (!parentSpanId) {
    const trace = await ctx.providers.snapshot(ref.provider, ref.traceKey);
    const owner = workflowSpan(trace, { runId, name: view?.name ?? null });
    const finishedAt = view?.finishedAt ?? null;
    const waited = finishedAt === null || ctx.now() - finishedAt >= WORKFLOW_LINK_WAIT_MS;
    // A provider may need a moment to report the span that names the run.
    if (trace !== null && !owner && !waited) return null;
    parentSpanId = providerSpanId(ref.provider, ref.traceKey, owner?.key ?? ref.fallbackParentKey);
  }
  return {
    traceId: providerTraceId(ref.provider, ref.traceKey),
    parentSpanId,
    attributes: traceAttributes(ref, captureContent),
    pipeline: !ref.pipeline,
    agents: await workerAgents(ctx, ref.provider, view),
  };
}
