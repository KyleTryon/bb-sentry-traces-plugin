import type { OtlpSpan, OtlpTraces } from "../src/core/otlp.js";
import type { TraceEvent } from "../src/core/trace/types.js";

/** Text that must never leave the machine while content capture is off. */
/**
 * What a test of a slow-input path may take by the wall clock. Those paths
 * take milliseconds; the blowups they guard against take minutes. So the
 * limit is far above the first, short of the test timeout, and leaves room
 * for a slow Windows runner.
 */
export const SLOW_PATH_MS = process.platform === "win32" ? 15_000 : 4_000;

/**
 * How many values in `spans` the plugin withheld as unsafe to cut: the marker
 * as a whole value, or as a whole string inside a JSON value.
 */
export function withheldOnWire(spans: OtlpSpan[]): number {
  const marker = "[… content withheld: unsafe to cut]";
  const inJson = (value: unknown): number =>
    value === marker ? 1
    : Array.isArray(value) ? value.reduce((total: number, item) => total + inJson(item), 0)
    : typeof value === "object" && value !== null ? inJson(Object.values(value))
    : 0;
  const inValue = (value: string): number => {
    if (value === marker) return 1;
    try {
      return inJson(JSON.parse(value));
    } catch {
      return 0;
    }
  };
  let total = 0;
  for (const span of spans) {
    for (const value of [span.status.message, ...span.attributes.map((one) => ("stringValue" in one.value ? one.value.stringValue : undefined))]) {
      if (value !== undefined) total += inValue(value);
    }
  }
  return total;
}

export const SECRETS = {
  prompt: "PROMPT-TEXT-zebra",
  reply: "REPLY-TEXT-walrus",
  thought: "THOUGHT-TEXT-pangolin",
  command: "deploy-acme-prod.sh --token COMMAND-TEXT-otter",
  output: "OUTPUT-TEXT-heron",
  path: "/home/me/PATH-TEXT-lynx/secret-plan.md",
  toolArg: "ARG-TEXT-ibis",
  toolResult: "RESULT-TEXT-newt",
  label: "LABEL-TEXT-quail",
  title: "TITLE-TEXT-marmot",
  toolError: "TOOLERR-TEXT-gecko",
  branch: "BRANCH-TEXT-osprey",
  workflowLabel: "WFLABEL TEXT puffin",
  phaseTitle: "PHASE TEXT tapir",
  rationale: "RATIONALE-TEXT-civet",
} as const;

/** Builds a thread's event history with increasing sequence numbers and times. */
export class History {
  readonly events: TraceEvent[] = [];
  private lastTotal: Record<string, number> | null = null;
  private seq = 0;
  private at: number;
  private turns = 0;
  private readonly pending: Array<() => void> = [];

  constructor(start = 1_800_000_000_000) {
    this.at = start;
  }

  get now(): number {
    return this.at;
  }

  wait(ms: number): this {
    this.at += ms;
    return this;
  }

  push(type: string, data: unknown, turnId?: string): TraceEvent {
    const event: TraceEvent = {
      seq: ++this.seq,
      createdAt: this.at,
      type,
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      data,
    };
    this.events.push(event);
    this.at += 10;
    return event;
  }

  request(requestId: string, prompt: string = SECRETS.prompt, model = "claude-fable-5-2"): this {
    this.push("client/turn/requested", {
      requestId,
      senderThreadId: null,
      initiator: "user",
      source: "spawn",
      input: [{ type: "text", text: prompt, mentions: [] }],
      execution: { model, reasoningLevel: "high", serviceTier: "default", permissionMode: "auto" },
    });
    return this;
  }

  start(turnId: string, requestId?: string): this {
    this.push("turn/started", { providerThreadId: "p" }, turnId);
    if (requestId) {
      this.push("turn/input/accepted", { clientRequestId: requestId }, turnId);
    }
    return this;
  }

  item(turnId: string, item: Record<string, unknown>, ms = 500, done?: Record<string, unknown>): this {
    this.push("item/started", { item: { ...item, status: "pending" } }, turnId);
    this.wait(ms);
    this.push("item/completed", { item: { ...item, status: "completed", ...done } }, turnId);
    return this;
  }

  complete(turnId: string, status = "completed", error?: string): this {
    this.push(
      "turn/completed",
      { status, ...(error ? { error: { message: error } } : {}) },
      turnId,
    );
    return this;
  }

  /** One ordinary turn: thinking, a command, a tool call, a file read, and a reply. */
  turn(options: { status?: string; model?: string } = {}): string {
    const n = ++this.turns;
    const turnId = `turn-${n}`;
    const requestId = `req-${n}`;
    this.request(requestId, SECRETS.prompt, options.model);
    this.wait(50);
    this.start(turnId, requestId);
    this.item(turnId, { type: "reasoning", id: `${turnId}-r1`, summary: [], content: [SECRETS.thought] }, 800);
    this.item(
      turnId,
      {
        type: "commandExecution",
        id: `${turnId}-c1`,
        command: SECRETS.command,
        presentation: { title: SECRETS.command },
      },
      1_200,
      { exitCode: 0, aggregatedOutput: SECRETS.output },
    );
    this.wait(300);
    this.item(
      turnId,
      {
        type: "toolCall",
        id: `${turnId}-t1`,
        tool: "mcp__docs__search",
        arguments: { query: SECRETS.toolArg },
        presentation: { title: SECRETS.toolArg },
      },
      400,
      { result: SECRETS.toolResult },
    );
    this.item(
      turnId,
      { type: "fileRead", id: `${turnId}-f1`, path: SECRETS.path, presentation: { title: "secret-plan.md" } },
      100,
    );
    this.item(turnId, { type: "agentMessage", id: `${turnId}-m1`, text: SECRETS.reply }, 600);
    this.complete(turnId, options.status ?? "completed");
    return turnId;
  }

  /**
   * Writes events only when an export waits for one, as bb writes Claude
   * Code's context window reading just after the turn's end.
   */
  later(write: () => void): this {
    this.pending.push(write);
    return this;
  }

  /** Writes what `later` held back. */
  flushLater(): void {
    for (const write of this.pending.splice(0)) write();
  }

  /**
   * A running token total. `last` is the latest report, which the total
   * counts: by default what the total grew by, or all of it when it started over.
   */
  usage(total: Record<string, number>, last?: Record<string, number>): this {
    // bb keeps only the latest usage event per thread.
    const index = this.events.findIndex((event) => event.type === "thread/tokenUsage/updated");
    if (index !== -1) this.events.splice(index, 1);
    const previous = this.lastTotal;
    const grew = previous && Object.keys(total).every((key) => (total[key] ?? 0) >= (previous[key] ?? 0));
    const report =
      last ??
      (previous && grew
        ? Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value - (previous[key] ?? 0)]))
        : total);
    this.lastTotal = total;
    this.push("thread/tokenUsage/updated", { tokenUsage: { total, last: report } });
    return this;
  }

  /** A running cost, as ACP agents that report no tokens put on the context window event. */
  cost(amount: number, currency = "USD"): this {
    this.push("thread/contextWindowUsage/updated", {
      contextWindowUsage: { usedTokens: 1_000, modelContextWindow: 200_000, cost: { amount, currency } },
    });
    return this;
  }
}

type ListArgs = {
  threadId: string;
  afterSeq?: string;
  beforeSeq?: string;
  limit?: string;
  order?: "asc" | "desc";
  types?: readonly string[];
};

/** `bb.sdk.threads.events.list` over in-memory histories, with the same paging. */
export function eventsList(histories: Record<string, History>) {
  return async ({ threadId, afterSeq, beforeSeq, limit, order, types }: ListArgs) => {
    // As bb does: a larger page is an error, not a shorter answer.
    if (Number(limit ?? 100) > 100) throw new Error("HTTP 400: limit cannot exceed 100 events per request");
    const after = Number(afterSeq ?? 0);
    const before = beforeSeq === undefined ? Number.POSITIVE_INFINITY : Number(beforeSeq);
    const rows = (histories[threadId]?.events ?? [])
      .filter((event) => event.seq > after && event.seq < before && (!types || types.includes(event.type)))
      .map((event) => ({ ...event, id: `evt-${event.seq}`, threadId }));
    if (order === "desc") rows.reverse();
    return rows.slice(0, Number(limit ?? 100));
  };
}

/**
 * `bb.sdk.threads.events.wait`: the first event of the type after `afterSeq`,
 * or null as when the wait runs out. What `later` held back is written first.
 */
export function eventsWait(histories: Record<string, History>) {
  return async ({ threadId, afterSeq, type }: { threadId: string; afterSeq?: string; type: string }) => {
    const history = histories[threadId];
    history?.flushLater();
    const after = Number(afterSeq ?? 0);
    const event = history?.events.find((row) => row.seq > after && row.type === type);
    return event ? { ...event, id: `evt-${event.seq}`, threadId } : null;
  };
}

/**
 * The words that Sentry's default server-side data scrubbing looks for in a
 * key: an attribute whose key holds one is dropped, unless it is one of
 * Sentry's own conventions that it leaves alone, such as the token counts.
 * https://docs.sentry.io/security-legal-pii/scrubbing/server-side-scrubbing/
 */
const SCRUBBED_WORDS = [
  "password",
  "secret",
  "passwd",
  "api_key",
  "apikey",
  "auth",
  "credentials",
  "mysql_pwd",
  "privatekey",
  "private_key",
  "token",
  "bearer",
];
const SCRUBBING_EXEMPT = /^gen_ai\.(usage|cost)\./;

export function scrubbedBySentry(key: string): boolean {
  const lower = key.toLowerCase();
  return !SCRUBBING_EXEMPT.test(key) && SCRUBBED_WORDS.some((word) => lower.includes(word));
}

/** A span as a Sentry project with default data scrubbing keeps it. */
function storedBySentry(span: OtlpSpan): OtlpSpan {
  return { ...span, attributes: span.attributes.filter((attribute) => !scrubbedBySentry(attribute.key)) };
}

export function attr(span: OtlpSpan, key: string): string | number | boolean | undefined {
  const value = span.attributes.find((attribute) => attribute.key === key)?.value;
  if (!value) return undefined;
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return value.doubleValue;
  return value.boolValue;
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: OtlpTraces;
  spans: OtlpSpan[];
}

/** A `fetch` that records what was posted and answers with `status`. */
export function fakeFetch(respond: () => number | Error = () => 200) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const answer = respond();
    if (answer instanceof Error) throw answer;
    const body = JSON.parse(init?.body as string) as OtlpTraces;
    if (answer >= 200 && answer < 300) {
      sent.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body,
        spans: body.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
      });
    }
    return new Response(answer === 200 ? "{}" : "nope", { status: answer });
  }) as typeof fetch;
  const spans = () => sent.flatMap((request) => request.spans);
  return { fetchImpl, sent, spans, stored: () => spans().map(storedBySentry) };
}

export const DSN = "https://0123456789abcdef0123456789abcdef@o42.ingest.us.sentry.io/4500000000000001";
