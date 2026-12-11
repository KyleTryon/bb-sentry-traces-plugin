/**
 * Ids and attributes that tie a workflow worker's turns to its run. The same
 * ids are derived in any export, so a run is one trace however it is sent.
 */
import { spanIdFor, traceIdFor, type AttributeValue } from "../../core/otlp.js";
import { identifier, plainId } from "../../core/text.js";

/** Where a worker thread sits in a Workflows run. */
export interface WorkflowContext {
  runId: string;
  /** The call the worker serves; null on the run's own spans. */
  callId: string | null;
  /** The thread that started the workflow. */
  originThreadId: string;
  /** The workflow's name, when it is a plain identifier. */
  name: string | null;
  callIndex: number | null;
  /** When the worker's call finished, if it has: a turn started later is not the call's. */
  callFinishedAt?: number | null;
}

export function workflowTraceId(runId: string): string {
  return traceIdFor(`workflow-run/${runId}`);
}
export function workflowRootSpanId(runId: string): string {
  return spanIdFor(`workflow-run/${runId}/root`);
}
export function workflowPhaseSpanId(runId: string, phaseIndex: number): string {
  return spanIdFor(`workflow-run/${runId}/phase/${phaseIndex}`);
}
export function workflowCallSpanId(runId: string, callId: string): string {
  return spanIdFor(`workflow-run/${runId}/call/${callId}`);
}

/**
 * The attributes every span of a workflow run carries. `pipeline` is off
 * inside a provider's trace that names a pipeline of its own. The ids are
 * sent only when they read as ids: a worker's come from thread metadata, which
 * any client can write.
 */
export function workflowAttributes(
  workflow: WorkflowContext,
  pipeline: boolean,
): Record<string, AttributeValue> {
  return {
    "bb.workflow.run_id": plainId(workflow.runId),
    "bb.workflow.name": identifier(workflow.name),
    "bb.workflow.origin_thread_id": plainId(workflow.originThreadId),
    "bb.workflow.call_id": plainId(workflow.callId),
    "bb.workflow.call.index": workflow.callIndex ?? undefined,
    // Left out entirely when off, so it cannot blank the run's own value.
    ...(pipeline ? { "gen_ai.pipeline.name": identifier(workflow.name) } : {}),
  };
}
