/**
 * Storage keys and limits of the export: how much is read, how often a retry
 * waits, and how long finished runs are kept.
 */

import { SEND_TIMEOUT_MS } from "../sentry.js";

export const THREAD_KEY = "thread:";
/** One key per entry, so concurrent writers never overwrite each other's entries. */
export const RETRY_PREFIX = "retry:";
export const TRACE_PREFIX = "trace:";
export const WORKFLOW_PREFIX = "workflow:";
export const STATS_KEY = "stats";
/**
 * When sending last became possible after it was not: export turned on, or a
 * DSN set. What was remembered of a thread before then is from before the gap.
 */
export const SENDING_SINCE_KEY = "sendingSince";
/**
 * When a project was last taken off the projects not to send. What a thread
 * of such a project remembered before then is from before its gap.
 */
export const INCLUDED_SINCE_KEY = "includedSince";
/** When storage was last pruned of threads long untouched. */
export const PRUNED_AT_KEY = "prunedAt";
/** Where 0.1.0 kept the same entries as one map per kind; moved over once. */
export const LEGACY_KEYS = { retry: RETRY_PREFIX, traces: TRACE_PREFIX, workflows: WORKFLOW_PREFIX } as const;

export const PAGE_SIZE = 100;
/** One read covers at most this many pages of matching events. */
export const MAX_PAGES = 400;
/**
 * A read that ends inside a turn goes on to that turn's end, up to this many
 * pages in all: a turn longer than one read would otherwise never be seen
 * finished, and would hold back every turn after it.
 */
export const MAX_PAGES_LONG_TURN = 4_000;
/**
 * A thread never sent before starts with its newest turn. When its history is
 * longer than one read, an export reads on through at most this many more
 * before it leaves the rest to the next export.
 */
export const MAX_CATCH_UP_READS = 4;
/**
 * `bb sentry-traces export` reads a thread's whole history, through at most
 * this many reads; past that it says its newest turns may be missing.
 */
export const MAX_PREVIEW_READS = 25;
/** Ids kept for a turn cut short; past this, a few of its spans may be sent twice. */
export const MAX_PARTIAL_IDS = 4_000;
/** After a long gap, only the newest turns are sent. */
export const MAX_TURNS_PER_EXPORT = 25;
export const MAX_RETRY_ATTEMPTS = 8;
export const MAX_RETRY_ENTRIES = 200;
export const MAX_RUN_ENTRIES = 200;
export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 60 * 60_000;
/** An unanswered prompt older than this no longer holds the read position back. */
export const REQUEST_WINDOW_MS = 24 * 60 * 60_000;
export const SENT_RUN_KEEP_MS = 24 * 60 * 60_000;
export const OPEN_RUN_KEEP_MS = 30 * 24 * 60 * 60_000;
/**
 * A provider that has not reported for this long is taken to be gone: its
 * claims are let go, and `status` no longer lists it.
 */
export const PROVIDER_QUIET_MS = 30 * 24 * 60 * 60_000;
/**
 * How long a finished workflow waits for a span of its provider's trace to
 * name it. A provider may only learn that when it handles the workflow's result.
 */
export const WORKFLOW_LINK_WAIT_MS = 10 * 60_000;
/**
 * How long a finished turn waits for a background subagent it started. Its
 * agent's end comes in after the turn's, and a sent turn is never read again.
 */
export const BACKGROUND_AGENT_WAIT_MS = 2 * 60 * 60_000;
/** How often a waiting turn is looked at again: sooner while its wait is young. */
export const WAIT_CHECK_MIN_MS = 60_000;
/**
 * How long a turn that spawned a thread waits for that thread to start, so
 * the call that spawned it can link to its first turn. A worktree being made
 * or a queue can take minutes; a thread scheduled for later is not waited for.
 */
export const CHILD_START_WAIT_MS = 15 * 60_000;
export const WAIT_CHECK_MAX_MS = 15 * 60_000;
/**
 * How long an export waits for a turn's context window reading that comes in
 * after the turn ended, as Claude Code's does, up to a second later. Only a
 * turn that ended this recently, with no reading yet, waits.
 */
export const LATE_CONTEXT_WAIT_MS = 3_000;
export const LATE_CONTEXT_FRESH_MS = 30_000;
/** At most this many waiting turns are remembered per thread. */
export const MAX_WAITING_TURNS = 50;
/**
 * Bytes of span keys remembered as sent for a provider trace still open.
 * Storage takes 256KB per value; past this, the rest waits for the trace's end.
 */
export const MAX_SENT_KEYS_BYTES = 96 * 1024;
/** What is kept of a thread untouched for this long, and without a retry, is dropped. */
export const THREAD_KEEP_MS = 90 * 24 * 60 * 60_000;
export const PRUNE_EVERY_MS = 24 * 60 * 60_000;
/** Give an in-flight send its full deadline, with time to save the result. */
export const DISPOSE_WAIT_MS = SEND_TIMEOUT_MS + 5_000;
/**
 * A turn bb started joins the trace of the thread's latest turn that bb did
 * not start, unless that one began longer ago than this: a thread woken days
 * later starts a trace of its own.
 */
export const MAX_TRACE_MS = 24 * 60 * 60_000;
/** How far a turn's trace is followed up through the turns that caused it. */
export const MAX_TRACE_HOPS = 12;
/** How long a turn waits to be sent when the threads that say where it goes cannot be read. */
export const PLACE_WAIT_MS = 15 * 60_000;
