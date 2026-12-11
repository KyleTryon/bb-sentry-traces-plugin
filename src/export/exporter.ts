/**
 * The export loop: when a thread goes idle or fails, send the turns that
 * finished since the last export, once each.
 *
 * Each accepted turn is checkpointed in plugin storage. An export folds
 * history from the last saved cursor and skips turns already sent.
 * Exports of one thread run one at a time, and nothing here throws into bb.
 *
 * Exports of different threads and the periodic sweep run side by side, so
 * every retry, provider trace and workflow run is stored under a key of its
 * own, and the one shared record, the stats, is only changed under a lock.
 */
import { queue } from "../core/queue.js";
import { errorMessage } from "../core/text.js";
import { ProviderStore } from "../integrations/providers/store.js";
import { HostInfoReader } from "./host-info.js";
import { type CatalogStatus, ModelCatalog } from "./models.js";
import { WorkflowsClient } from "../integrations/workflows/client.js";
import {
  DISPOSE_WAIT_MS,
  INCLUDED_SINCE_KEY,
  OPEN_RUN_KEEP_MS,
  RECEIPT_KEEP_MS,
  PROVIDER_QUIET_MS,
  PRUNE_EVERY_MS,
  PRUNED_AT_KEY,
  RETRY_PREFIX,
  SENDING_SINCE_KEY,
  STATS_KEY,
  THREAD_KEEP_MS,
  THREAD_KEY,
  TRACE_PREFIX,
} from "./constants.js";
import { readCostTotal, readUsage } from "./read.js";
import { forgetPlacementRoots } from "./links.js";
import { clearRetry, retries, scheduleRetry } from "./retries.js";
import { previewThread, exportThread } from "./thread.js";
import { pruneWorkflowReceipts, runFinishedAt, sweepTraces, sweepWorkflows, traceEntries, workflowEntries } from "./runs.js";
import { excludes, resourceOf, targetOf } from "./settings.js";
import {
  emptyStats,
  flushThreadProgress,
  forgetThreadProgress,
  fromBeforeGap,
  kv,
  migrate,
  readThreadState,
  recordFailure,
  recordSuccess,
  threadSendingSince,
} from "./store.js";
import type { ExportContext, ExportOutcome, ExporterDeps, ExportSettings, RunEntry, Stats, ThreadState } from "./types.js";
import { type ResourceInfo } from "../core/otlp.js";
import { type SentryTarget } from "../sentry.js";
import { threadGone, toThreadInfo, type ThreadInfo } from "../thread.js";

/** Waits for `work`, but no longer than `ms`. */
async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work.then(() => undefined), timeout]);
  clearTimeout(timer);
}

export class Exporter {
  /** What trace providers reported. */
  readonly providers: ProviderStore;
  readonly workflows: WorkflowsClient;
  private readonly ctx: ExportContext;
  /** One export at a time per thread, so back-to-back events never send a turn twice. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The periodic work running now, which unloading waits for. */
  private ticking: Promise<void> = Promise.resolve();
  /** The noting of when sending was turned on, which an export waits for. */
  private noting: Promise<void> = Promise.resolve();

  constructor(deps: ExporterDeps) {
    const now = deps.now ?? Date.now;
    this.providers = new ProviderStore(deps.bb.storage.kv, now);
    this.workflows = new WorkflowsClient(deps.bb, now);
    this.ctx = {
      bb: deps.bb,
      settings: deps.settings,
      fetch: deps.fetch,
      now,
      providers: this.providers,
      workflows: this.workflows,
      host: new HostInfoReader(deps.bb, now),
      models: new ModelCatalog(deps.bb, now),
      locks: new Map(),
      migrated: false,
      disposed: false,
    };
  }

  /**
   * Stops all work at its next turn or entry, and waits a few seconds for what
   * is running to save what it sent: the instance that loads next exports the
   * same threads, and must not send those turns again.
   */
  async dispose(): Promise<void> {
    this.ctx.disposed = true;
    const running = [...this.chains.values(), this.ticking, this.noting];
    const settled = Promise.allSettled(running).then(() => flushThreadProgress(this.ctx));
    await atMost(DISPOSE_WAIT_MS, settled);
  }

  /**
   * Notes that sending just became possible after it was not: export turned
   * on, or a DSN set. Turning the plugin on sends the turns that finish from
   * then on, so what was remembered of a thread before is not built on.
   */
  noteSendingOn(): Promise<void> {
    const at = this.ctx.now();
    this.noting = this.noting
      .then(() => kv(this.ctx).set(SENDING_SINCE_KEY, at))
      .catch((cause: unknown) => {
        this.ctx.bb.log.warn(`Could not note that sending was turned on: ${errorMessage(cause)}`);
      });
    return this.noting;
  }

  /**
   * Notes that a project was taken off the projects not to send: its threads
   * send the turns that finish from then on, not those that finished before.
   */
  noteIncluded(): Promise<void> {
    const at = this.ctx.now();
    this.noting = this.noting
      .then(() => kv(this.ctx).set(INCLUDED_SINCE_KEY, at))
      .catch((cause: unknown) => {
        this.ctx.bb.log.warn(`Could not note that a project is sent again: ${errorMessage(cause)}`);
      });
    return this.noting;
  }

  /** Runs `work` after everything already queued for the thread. Never rejects. */
  private serialize<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    return queue(this.chains, threadId, work);
  }

  /** Queues an export of the thread. Safe to call from an event handler. */
  enqueue(thread: ThreadInfo): Promise<ExportOutcome> {
    return this.serialize(thread.id, async (): Promise<ExportOutcome> => {
      await this.noting;
      if (this.ctx.disposed) return { kind: "nothing" };
      try {
        return await exportThread(this.ctx, thread);
      } catch (cause) {
        const message = errorMessage(cause);
        this.ctx.bb.log.warn(`Could not export thread ${thread.id}: ${message}`);
        await recordFailure(this.ctx, message).catch(() => undefined);
        await scheduleRetry(this.ctx, thread.id).catch(() => undefined);
        return { kind: "failed", message, retryable: true };
      }
    });
  }

  /**
   * Remembers a thread's token total when a turn starts on a thread that has
   * never been exported, or not since sending was turned on, so the first
   * exported turn is not charged with the thread's history or the gap's.
   */
  noteActive(thread: ThreadInfo): Promise<void> {
    const threadId = thread.id;
    return this.serialize(threadId, async () => {
      await this.noting;
      if (this.ctx.disposed) return;
      try {
        const settings = await this.ctx.settings();
        if (!settings.enabled || "reason" in targetOf(settings)) return;
        if (excludes(settings, thread.projectId)) return;
        const state = await readThreadState(this.ctx, THREAD_KEY + threadId);
        if (state && !fromBeforeGap(state, await threadSendingSince(this.ctx, state))) return;
        // Where the read got to still holds: only what was sent is from before.
        await kv(this.ctx).set(THREAD_KEY + threadId, {
          sentTurn: null,
          resumeSeq: state?.resumeSeq ?? 0,
          turnsBefore: state?.turnsBefore ?? 0,
          model: state?.model ?? null,
          usage: await readUsage(this.ctx, threadId),
          cost: await readCostTotal(this.ctx, threadId),
          usageKnown: true,
          // Still owes nothing from before its project was sent again.
          ...(state?.excluded ? { excluded: true } : {}),
          lastSentAt: state?.lastSentAt ?? null,
          updatedAt: this.ctx.now(),
        } satisfies ThreadState);
      } catch (cause) {
        this.ctx.bb.log.debug(`Could not note the start of ${threadId}: ${errorMessage(cause)}`);
      }
    });
  }

  /** Drops what is kept about a deleted thread, after any export of it still running. */
  forget(threadId: string): Promise<void> {
    return this.serialize(threadId, async () => {
      try {
        forgetThreadProgress(this.ctx, THREAD_KEY + threadId);
        await kv(this.ctx).delete(THREAD_KEY + threadId);
        await kv(this.ctx).delete(RETRY_PREFIX + threadId);
        await forgetPlacementRoots(this.ctx, threadId);
        await this.providers.deleteClaim(threadId);
      } catch (cause) {
        this.ctx.bb.log.debug(`Could not forget ${threadId}: ${errorMessage(cause)}`);
      }
    });
  }

  /** The spans for a thread's turns, without sending anything or changing what is remembered. */
  preview(
    thread: ThreadInfo,
    options: { captureContent: boolean; turns: number | "all"; includeRunning?: boolean },
  ): ReturnType<typeof previewThread> {
    return previewThread(this.ctx, thread, options);
  }

  /** Periodic work: retry failed exports that are due, send runs that ended, and prune. */
  tick(): Promise<void> {
    const run = this.ticking.then(() => this.periodic());
    this.ticking = run;
    return run;
  }

  private async periodic(): Promise<void> {
    if (this.ctx.disposed) return;
    try {
      const settings = await this.ctx.settings();
      const resolved = targetOf(settings);
      if (settings.enabled && "target" in resolved) await this.send(resolved.target);
      // Providers report while export is off too, so storage is kept in check either way.
      await this.prune();
    } catch (cause) {
      this.ctx.bb.log.warn(`Periodic export work failed: ${errorMessage(cause)}`);
    }
  }

  /** Retries exports that are due, and sends what is due of provider traces and workflow runs. */
  private async send(target: SentryTarget): Promise<void> {
    await migrate(this.ctx);
    const queued = await retries(this.ctx);
    const now = this.ctx.now();
    for (const [threadId, entry] of Object.entries(queued)) {
      if (entry.nextAt > now || this.ctx.disposed) continue;
      let thread: ThreadInfo | null;
      try {
        thread = await this.threadInfo(threadId);
      } catch (cause) {
        // bb could not say: the thread may well be there, so its retry is
        // kept and tried later, counted so it cannot be tried for ever.
        this.ctx.bb.log.debug(`Could not read thread ${threadId} to retry it: ${errorMessage(cause)}`);
        await scheduleRetry(this.ctx, threadId);
        continue;
      }
      if (!thread) {
        await clearRetry(this.ctx, threadId);
        continue;
      }
      await this.enqueue(thread);
    }
    await sweepTraces(this.ctx, target);
    await sweepWorkflows(this.ctx, target);
  }

  /**
   * At most once a day, drops what is kept of threads untouched for months
   * and not waiting on a retry, and what providers reported that nothing
   * needs any more: storage otherwise only grows, since only a deleted thread
   * is forgotten. Such a thread used again starts afresh.
   */
  private async prune(): Promise<void> {
    const now = this.ctx.now();
    const last = await kv(this.ctx).get<number>(PRUNED_AT_KEY);
    if (last !== undefined && now - last < PRUNE_EVERY_MS) return;
    await kv(this.ctx).set(PRUNED_AT_KEY, now);
    await this.pruneThreads(now);
    await this.pruneClaims(now);
    await this.pruneSnapshots(now);
    await pruneWorkflowReceipts(this.ctx, now);
  }

  private async pruneThreads(now: number): Promise<void> {
    const retrying = new Set(await kv(this.ctx).list(RETRY_PREFIX));
    for (const key of await kv(this.ctx).list(THREAD_KEY)) {
      if (this.ctx.disposed) return;
      const threadId = key.slice(THREAD_KEY.length);
      if (retrying.has(RETRY_PREFIX + threadId)) continue;
      const state = await kv(this.ctx).get<ThreadState>(key);
      if (!state || now - state.updatedAt <= THREAD_KEEP_MS) continue;
      // After any export of it still running, which may have just used it.
      await this.serialize(threadId, async () => {
        const latest = await kv(this.ctx).get<ThreadState>(key);
        if (!latest || this.ctx.now() - latest.updatedAt <= THREAD_KEEP_MS) return;
        if ((await kv(this.ctx).get(RETRY_PREFIX + threadId)) !== undefined) return;
        await forgetPlacementRoots(this.ctx, threadId);
        await kv(this.ctx).delete(key);
      });
    }
  }

  /**
   * Drops the claims of a provider that has not reported for 30 days, such
   * as one that was removed: they would hold its threads from every other
   * provider for good. A claim made months ago, of a thread not exported
   * since, is dropped with the thread's state.
   */
  private async pruneClaims(now: number): Promise<void> {
    const reporters = await this.providers.reporters();
    for (const [threadId, claim] of await this.providers.claims()) {
      if (this.ctx.disposed) return;
      const heardAt = reporters.get(claim.context.provider)?.lastReportAt ?? claim.reportedAt;
      if (now - heardAt <= PROVIDER_QUIET_MS) {
        if (now - claim.reportedAt <= THREAD_KEEP_MS) continue;
        const state = await kv(this.ctx).get<ThreadState>(THREAD_KEY + threadId);
        if (state && now - state.updatedAt <= THREAD_KEEP_MS) continue;
      }
      await this.serialize(threadId, () => this.providers.deleteClaim(threadId, claim.reportedAt));
    }
  }

  /** Whether the export still needs a provider trace's snapshot: a turn was sent into the trace. */
  async tracksTrace(provider: string, traceKey: string): Promise<boolean> {
    return (await kv(this.ctx).get(`${TRACE_PREFIX}${provider}/${traceKey}`)) !== undefined;
  }

  /**
   * A snapshot of a trace no turn was ever sent into is dropped after the
   * time an open trace is kept, unless it was reported again meanwhile; so is
   * a provider not heard from in that time.
   */
  private async pruneSnapshots(now: number): Promise<void> {
    for (const head of await this.providers.heads()) {
      if (this.ctx.disposed) return;
      if (now - head.reportedAt <= OPEN_RUN_KEEP_MS) continue;
      if (!(await this.tracksTrace(head.provider, head.traceKey))) {
        await this.providers.deleteSnapshot(head.provider, head.traceKey, head.version);
      }
    }
    await this.providers.dropStrayParts();
    await this.providers.pruneReceipts(RECEIPT_KEEP_MS);
    for (const [provider, record] of await this.providers.reporters()) {
      if (now - record.lastReportAt > PROVIDER_QUIET_MS) await this.providers.forgetReporter(provider);
    }
  }

  /** What every request says about where it came from: this plugin, bb, the environment label. */
  async resource(settings: ExportSettings): Promise<ResourceInfo> {
    return resourceOf(settings, await this.ctx.host.get());
  }

  /** The thread, or null when bb has none with this id. Throws when bb could not answer. */
  async threadInfo(threadId: string): Promise<ThreadInfo | null> {
    try {
      return toThreadInfo(await this.ctx.bb.sdk.threads.get({ threadId }));
    } catch (cause) {
      if (threadGone(cause)) return null;
      throw cause;
    }
  }

  /**
   * When a span of the thread last reached Sentry, or null when none did as
   * far as this plugin remembers: it forgets a thread not exported for 90 days.
   */
  async lastSentAt(threadId: string): Promise<number | null> {
    const state = await kv(this.ctx).get<ThreadState>(THREAD_KEY + threadId);
    return state?.lastSentAt ?? null;
  }

  // --------------------------------------------------------------------- stats

  async stats(): Promise<Stats> {
    return { ...emptyStats(), ...((await kv(this.ctx).get<Stats>(STATS_KEY)) ?? {}) };
  }

  async queueSizes(): Promise<{ retries: number; openTraces: number; openWorkflows: number }> {
    const open = (entries: Record<string, RunEntry>) =>
      Object.values(entries).filter((entry) => runFinishedAt(entry) === null).length;
    return {
      retries: Object.keys(await retries(this.ctx)).length,
      openTraces: open(await traceEntries(this.ctx)),
      openWorkflows: open(await workflowEntries(this.ctx)),
    };
  }

  /**
   * The providers that reported in the last 30 days: how many threads each
   * claims, how many of its traces have not ended, and when it last reported.
   */
  async providerStatus(): Promise<
    Array<{ provider: string; claimedThreads: number; openTraces: number; lastReportAt: number }>
  > {
    const now = this.ctx.now();
    const claims = [...(await this.providers.claims()).values()];
    const heads = await this.providers.heads();
    return [...(await this.providers.reporters())]
      .filter(([, record]) => now - record.lastReportAt <= PROVIDER_QUIET_MS)
      .map(([provider, record]) => ({
        provider,
        claimedThreads: claims.filter((claim) => claim.context.provider === provider).length,
        openTraces: heads.filter((head) => head.provider === provider && !head.ended).length,
        lastReportAt: record.lastReportAt,
      }))
      .sort((a, b) => a.provider.localeCompare(b.provider));
  }

  /** Whether bb's model catalog could be read, as of the latest exports. */
  modelCatalog(): CatalogStatus {
    return this.ctx.models.status();
  }

  recordSuccess(sent: { turns: number; spans: number; traces?: number; workflows?: number; textWithheld?: number }): Promise<void> {
    return recordSuccess(this.ctx, sent);
  }

  recordFailure(message: string): Promise<void> {
    return recordFailure(this.ctx, message);
  }
}
