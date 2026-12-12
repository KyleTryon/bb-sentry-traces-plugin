/**
 * The shapes a trace is built from: its turns, their spans and activity, and
 * the event rows the builder reads. The folding logic is in `builder.ts`.
 */
import type { RateLimit } from "../rate-limit.js";
import type { ContextWindow } from "../usage.js";
import type { CommandProgram, ProgramTable } from "./programs.js";

/** The only event types the trace reads, so history can be filtered. */
export const TRACE_EVENT_TYPES = [
  "client/turn/requested",
  "turn/started",
  "turn/input/accepted",
  "turn/completed",
  "item/started",
  "item/completed",
  "item/backgroundTask/progress",
  "item/backgroundTask/completed",
  // A delegation row's call returning, or its agent ending, arrives here, not as `item/completed`.
  "item/delegation/progress",
  "item/delegation/completed",
  "system/interaction/lifecycle",
  "provider/error",
  "system/error",
  "system/thread/interrupted",
  "provider/modelFallback",
  "provider/rateLimits/updated",
  "thread/contextWindowUsage/updated",
] as const;

const SPAN_KINDS = [
  "command",
  "tool",
  "read",
  "edit",
  "search",
  "web",
  "subagent",
  "background",
  "waiting",
  "compaction",
  "startup",
  "error",
] as const;
const STATUSES = ["running", "completed", "failed", "interrupted"] as const;
const ACTIVITY_KINDS = ["thinking", "writing"] as const;

export type SpanKind = (typeof SPAN_KINDS)[number];
export type Status = (typeof STATUSES)[number];
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** A low-cardinality reason a span failed. Safe to send without content capture. */
type ErrorType =
  | "tool_error"
  | "interrupted"
  | "provider_error"
  | "bb_error"
  | "never_finished";

export interface Span {
  id: string;
  /** The subagent this ran inside, or null for the turn's own agent. */
  parentId: string | null;
  kind: SpanKind;
  /**
   * The tool's own name, or a fixed label such as `shell` or `Question`.
   * Free-text names are scrubbed and cut with content capture, and fall
   * back to a fixed label without it.
   */
  toolName: string;
  /** A short description. Empty unless content capture is on. */
  detail: string;
  start: number;
  /** Null while it runs. */
  end: number | null;
  status: Status;
  /** Runs alongside its agent instead of blocking it, like a dev server or a background subagent. */
  background: boolean;
  /** Tokens a subagent has reported so far; null when the provider reports none. */
  tokens: number | null;
  /**
   * For a subagent: the kind of agent it is, such as `Explore`. One of a small
   * set of names, never the task it was given. Null for everything else.
   */
  agent: string | null;
  /** For a subagent: when the tool call that started it returned. The agent may work on after. */
  callEnd: number | null;
  /** The command's exit code, when it reported one. */
  exitCode: number | null;
  /**
   * For a command: the program it ran and its category. Without content
   * capture, a name from the list of known programs or `other`; nothing else
   * of the command line. Null for everything else.
   */
  program: CommandProgram | null;
  /**
   * For a command: what it asked its program to do, as `git commit`. Without
   * content capture, only words from the program's fixed list of
   * subcommands. Null for everything else, and for a program with no list.
   */
  subcommand: string | null;
  /**
   * For a command: every command its line runs, as `git add,git commit`.
   * The same words as `subcommand` and `program`, never anything else.
   */
  chain: string | null;
  errorType: ErrorType | null;
  /**
   * What went wrong. A tool's own error text is tool output, so it is kept
   * only with content capture. Provider and bb errors are kept whole with
   * content capture, and without it only when they read as a code.
   */
  error: string | null;
  /** The call's arguments as text. Null unless content capture is on. */
  args: string | null;
  /** The call's output as text. Null unless content capture is on. */
  result: string | null;
  /** The event that started the span. */
  seq: number;
  /** The event that ended it. */
  endSeq: number | null;
}

/** When an agent was visibly thinking or writing its reply. */
export interface Activity {
  id: string;
  /** The subagent it belongs to, or null for the turn's own agent. */
  lane: string | null;
  kind: ActivityKind;
  start: number;
  end: number | null;
}

/** A message the turn's own agent wrote, or a stretch of its thinking, and when it finished. */
export interface Reply {
  at: number;
  text: string;
}

export interface Turn {
  id: string;
  /** 1-based position among the thread's top-level turns. */
  index: number;
  /** The thread that sent the prompt, or `bb` for bb's own notices; null when the user did. */
  sender: string | null;
  /** The model the turn was requested with, as bb recorded it. */
  model: string | null;
  /**
   * Where `model` came from: the turn's prompt, the provider's own report, or
   * the thread's last model for a turn bb started without a prompt. A report
   * replaces an inherited model, never a requested one.
   */
  modelSource: ModelSource | null;
  /**
   * The models the provider's own reports named, whatever was requested, and
   * when: the model behind an alias such as `opus`, which can change mid-turn.
   * A new entry only when the model changes, at most MAX_MODEL_REPORTS.
   */
  reports: { model: string; at: number }[];
  reasoningLevel: string | null;
  serviceTier: string | null;
  permissionMode: string | null;
  /** Who started the turn: `user`, `agent` or `system`. */
  initiator: string | null;
  /** How the prompt reached the thread, such as `spawn`. */
  source: string | null;
  /** The model the provider switched to mid-turn, when it did. */
  fallback: { model: string; reason: string | null; at: number } | null;
  /** The provider's latest rate limit reading during the turn. */
  rateLimit: RateLimit | null;
  /** The latest context window reading during the turn. */
  context: ContextWindow | null;
  /** Accepted prompts in order. Null unless content capture is on. */
  input: string | null;
  /**
   * The same prompts one by one, each with when the turn accepted it, so a
   * prompt steered in mid-turn goes on the model request that read it.
   * Empty unless content capture is on.
   */
  prompts: Reply[];
  /** The turn's own agent's replies, oldest first. Empty unless content capture is on. */
  replies: Reply[];
  /** The turn's own agent's thinking, as far as its provider shows it, oldest first. Empty unless content capture is on. */
  thoughts: Reply[];
  start: number;
  /** When bb started the turn, before any startup time added to its span. */
  startedAt: number;
  /** Null while it runs. */
  end: number | null;
  status: Status;
  /** The provider's error for a failed turn. */
  error: string | null;
  spans: Span[];
  activity: Activity[];
  /** The first accepted prompt's request event, which may precede `firstSeq`. */
  requestSeq: number | null;
  /** When the first prompt was sent, for locating a call that sent it from another thread. */
  requestedAt: number | null;
  /** The stretch of history the turn ran over, from its `turn/started` to its `turn/completed`. */
  firstSeq: number;
  lastSeq: number;
}

/** The slice of a bb thread event row the trace reads. */
export interface TraceEvent {
  seq: number;
  createdAt: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: unknown;
}

export interface TraceBuilderOptions {
  /** Keep prompts, replies, thinking, arguments and outputs. Off keeps none of them. */
  content: boolean;
  /** How many top-level turns came before the first event this builder will see. */
  indexOffset?: number;
  /** Programs a command may be named after without content. The defaults when absent. */
  programs?: ProgramTable;
  /**
   * The model of the thread's latest turn before the first event this builder
   * will see, for a turn bb starts without a prompt of its own.
   */
  model?: string | null;
}

type ModelSource = "request" | "reported" | "inherited";

/** A model the provider reported for a turn, over the one it had unless that was requested. */
export function reportModel(
  turn: Pick<Turn, "model" | "modelSource" | "reports">,
  model: string | null,
  at: number,
): boolean {
  if (!model) return false;
  if (turn.reports.at(-1)?.model !== model) {
    // The first report and the latest ones are what price the turn.
    if (turn.reports.length >= MAX_MODEL_REPORTS) turn.reports.splice(1, 1);
    turn.reports.push({ model, at });
  }
  if (turn.modelSource === "request") return false;
  turn.model = model;
  turn.modelSource = "reported";
  return true;
}

const MAX_MODEL_REPORTS = 16;

/** Per-field caps for captured content, in characters. */
export const MAX_INPUT = 16_000;
export const MAX_REPLY = 16_000;
export const MAX_ARGS = 4_000;
export const MAX_RESULT = 4_000;
/** Error text kept or sent with content capture: a provider's, bb's, a tool's or a workflow's. */
export const MAX_ERROR = 300;
