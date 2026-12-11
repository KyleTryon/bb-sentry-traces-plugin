/**
 * What started a turn: a person, another thread's call, or bb itself. It
 * decides which trace the turn goes in. Only ids and bb's fixed words are
 * read, never what a prompt says. Pure: no bb, no I/O.
 */
import { plainId, record, text } from "../text.js";

// Anyone can type this line, so only what reads as a thread id is taken for the sender.
const THREAD_MESSAGE_PREFIX = /^\s*\[bb message from thread:(thr_[A-Za-z0-9]{1,40})\]\s*/;
// bb's own notices, such as a spawned thread finishing, arrive as prompts too.
const SYSTEM_MESSAGE_PREFIX = /^\s*\[bb system\]\s*/;
/** The sender of a prompt that bb itself sent. */
const BB_SENDER = "bb";

/**
 * Why a turn is where it is in its trace: a person started it (`user`), a
 * call of another thread spawned its thread (`spawn`) or sent it a message
 * (`message`), bb started it, as when a child thread finishes (`system`), or
 * a bb Workflows call ran it in a worker thread (`workflow`).
 */
export type TurnCause = "user" | "spawn" | "message" | "system" | "workflow";

/** Who sent a prompt and how, as bb's `client/turn/requested` event records it. */
export interface PromptOrigin {
  /** The thread that sent it, or `bb` for bb's own notices; null when a person did. */
  sender: string | null;
  /** Who started the turn: `user`, `agent` or `system`. */
  initiator: string | null;
  /** How the prompt reached the thread, such as `spawn`. */
  source: string | null;
}

/** The origin of a prompt, from its event's data. bb prefixes messages from other threads and its own notices. */
export function promptOrigin(data: unknown): PromptOrigin {
  const fields = record(data);
  const input = Array.isArray(fields["input"]) ? fields["input"] : [];
  const first = input.map((part) => text(record(part)["text"])).find(Boolean) ?? "";
  const prefix = THREAD_MESSAGE_PREFIX.exec(first);
  const system = prefix ? null : SYSTEM_MESSAGE_PREFIX.exec(first);
  return {
    sender: text(fields["senderThreadId"]) || prefix?.[1] || (system ? BB_SENDER : null),
    initiator: text(fields["initiator"]) || null,
    source: text(fields["source"]) || null,
  };
}

/** A thread id, as bb writes one: a sender read from a prompt that is not one is not looked up. */
export function threadId(value: string | null | undefined): string | null {
  const id = plainId(value);
  return id && /^thr_[A-Za-z0-9]+$/.test(id) ? id : null;
}

/**
 * The thread whose call sent a turn's prompt, if one did: its sender, or, for
 * the prompt a thread was spawned with, its parent. bb records no sender for
 * a spawn, even when an agent ran it.
 */
export function sentBy(
  thread: { id: string; parentThreadId?: string | null },
  origin: PromptOrigin,
): { from: string; cause: "spawn" | "message" } | null {
  const sender = threadId(origin.sender);
  if (sender && sender !== thread.id) return { from: sender, cause: "message" };
  const parent = threadId(thread.parentThreadId);
  if (origin.source === "spawn" && !origin.sender && parent && parent !== thread.id) {
    return { from: parent, cause: "spawn" };
  }
  return null;
}

/** Whether bb itself started the turn, as it does when a child thread finishes or needs attention. */
export function startedByBb(origin: PromptOrigin): boolean {
  return origin.initiator === "system";
}
