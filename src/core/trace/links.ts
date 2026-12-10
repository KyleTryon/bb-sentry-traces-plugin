/**
 * Which call of a thread's turn started another thread or sent it a message.
 * bb records no such link in the sender's events: the receiver's prompt
 * names its sender, and a spawned thread its parent, so the call is found by
 * time, as the one running when the prompt was sent. Pure: no bb, no I/O.
 */
import { isToolCall } from "../breakdown.js";
import type { Span, Turn } from "./types.js";

/** The turn that was running at `at`, and the call in it that most likely sent the prompt then. */
export interface CallAt {
  turn: Turn;
  /** Null when no call of the turn was running then: the turn itself sent it, as far as can be told. */
  span: Span | null;
}

/**
 * A command whose line runs `bb thread …` is the call that sent it, then any
 * other `bb` command, then any other call. The program, subcommand and chain
 * come from the same fixed lists as `bb.command.program`,
 * `bb.command.subcommand` and `bb.command.chain`, so no command line is read
 * here. A line that writes a prompt file first (`cat > p.md <<EOF … EOF; bb
 * thread spawn …`) is named after `cat`, but its chain has the spawn.
 */
function rank(span: Span): number {
  const commands = [span.subcommand, ...(span.chain?.split(",") ?? [])];
  if (commands.some((command) => command?.startsWith("bb thread "))) return 0;
  if (span.program?.name === "bb" || commands.some((command) => command?.split(" ")[0] === "bb")) return 1;
  return 2;
}

/**
 * The top-level turn of `turns` running at `at`, and the call in it running
 * then: the best ranked, then the shortest, then the latest to start. A
 * subagent's own run is not a call; the calls it made are.
 */
export function callAt(turns: readonly Turn[], at: number): CallAt | null {
  const turn = turns
    .filter((candidate) => candidate.start <= at && (candidate.end === null || at <= candidate.end))
    .at(-1);
  if (!turn) return null;
  const running = turn.spans.filter(
    (span) =>
      isToolCall(span) &&
      span.start <= at &&
      (span.end === null || at <= span.end),
  );
  const length = (span: Span) => (span.end ?? Number.POSITIVE_INFINITY) - span.start;
  const [best] = running.sort(
    (a, b) => rank(a) - rank(b) || length(a) - length(b) || b.start - a.start,
  );
  return { turn, span: best ?? null };
}
