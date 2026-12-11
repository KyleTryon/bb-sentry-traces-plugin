/**
 * Which call of a thread's turn started a workflow or started or messaged another thread.
 * bb records no such link in the sender's events: the receiver's prompt
 * names its sender, and a spawned thread its parent, so the call is found by
 * time, as the one running when the prompt was sent. Pure: no bb, no I/O.
 */
import { isToolCall } from "../breakdown.js";
import type { Span, Turn } from "./types.js";

/** The turn running at `at` and the call most likely responsible. */
export interface CallAt {
  turn: Turn;
  /** Null when the turn has no identifiable call for this action. */
  span: Span | null;
}

/**
 * Use the recorded subcommand and chain to recognize launches. The chain
 * includes calls later in a shell script, even when the first command is
 * unrelated.
 */
function commandsOf(span: Span): (string | null)[] {
  return [span.subcommand, ...(span.chain?.split(",") ?? [])];
}

function rankThreadCall(span: Span): number {
  const commands = commandsOf(span);
  if (commands.some((command) => command?.startsWith("bb thread "))) return 0;
  if (span.program?.name === "bb" || commands.some((command) => command?.split(" ")[0] === "bb")) return 1;
  return 2;
}

/**
 * bb's tool that starts a workflow. bb records Claude Code's MCP calls with
 * the prefix split off into `server`; an agent that keeps it reports
 * `mcp__<server>__bb_workflow_run`.
 */
function isWorkflowTool(name: string): boolean {
  return name === "bb_workflow_run" || (name.startsWith("mcp__") && name.endsWith("__bb_workflow_run"));
}

/**
 * The top-level turn running at `at`. For workflows, only a single
 * recognizable launch identifies a call. For threads, use the best ranked
 * call, breaking ties by which one started latest.
 */
export function callAt(turns: readonly Turn[], at: number, launch: "thread" | "workflow" = "thread"): CallAt | null {
  const turn = turns
    .filter((candidate) => candidate.startedAt <= at && (candidate.end === null || at <= candidate.end))
    .at(-1);
  if (!turn) return null;
  const running = turn.spans.filter(
    (span) =>
      isToolCall(span) &&
      span.start <= at &&
      (span.end === null || at <= span.end),
  );
  if (launch === "workflow") {
    const [first, second] = running.filter(
      (span) => isWorkflowTool(span.toolName) || commandsOf(span).includes("bb workflows run"),
    );
    return { turn, span: second ? null : first ?? null };
  }
  const [best] = running.sort((a, b) => rankThreadCall(a) - rankThreadCall(b) || b.start - a.start);
  return { turn, span: best ?? null };
}
