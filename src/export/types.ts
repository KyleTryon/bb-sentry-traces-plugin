/**
 * The shapes the export works with: settings, what is remembered per thread,
 * stats, the outcome of an export, and the context the export functions share.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type AttributeValue } from "../core/otlp.js";
import { TraceBuilder } from "../core/trace/builder.js";
import { type Turn } from "../core/trace/types.js";
import { type RawUsage } from "../core/usage.js";
import { type HostInfoReader } from "./host-info.js";
import { type CatalogSaid, type ModelCatalog } from "./models.js";
import { type ProviderStore } from "../integrations/providers/store.js";
import { WorkflowsClient } from "../integrations/workflows/client.js";
import { type Fetch } from "../sentry.js";

export interface ExportSettings {
  dsn: string | undefined;
  enabled: boolean;
  captureContent: boolean;
  environment: string;
  /** Program names added to the known ones for command spans, as the setting holds them. */
  commandPrograms?: string;
  /** Project ids whose threads are not sent, as the setting holds them. */
  excludedProjects?: string;
  /** Model ids, `prefix/*` or `id=pricing-name` to send besides those bb lists, as the setting holds them. */
  modelIds?: string;
}

/** What is remembered about a thread between exports. */
export interface ThreadState {
  /** The latest turn reached by export, or null when none has been. */
  sentTurn: number | null;
  /** Events at or below this sequence never need reading again. */
  resumeSeq: number;
  /** How many top-level turns started at or before `resumeSeq`. */
  turnsBefore: number;
  /** The model of the latest turn at or before `resumeSeq`, for a later turn without a prompt. */
  model?: string | null;
  /** The thread's running token total when it was last looked at. */
  usage: RawUsage | null;
  /** Whether `usage` was actually read, so a null means "none yet", not "unknown". */
  usageKnown: boolean;
  /** The thread's running cost in USD when it was last looked at, for agents that report no tokens. */
  cost?: number | null;
  /**
   * Turns at or before `sentTurn` that are not sent yet: held back for a
   * background subagent still at work, or waiting to be sent again.
   */
  waiting?: number[] | null;
  /** Turns sent since `usage` was read whose share of it was not sent yet. */
  usageTurns?: number;
  /**
   * A turn whose spans went out in several requests and stopped part way:
   * the ids of the spans Sentry already has, so they are not sent twice, and
   * what bb's catalog said of its models then, so a retry names them as the
   * spans already sent did, whatever the catalog says now.
   */
  partial?: PartialTurn | null;
  /**
   * Set while the thread's project is not sent. Once it is again, the turns
   * that finished in between are not owed, as after export was turned off.
   */
  excluded?: boolean;
  /** When a span of the thread last reached Sentry; unset until one does. Only for showing a link. */
  lastSentAt?: number | null;
  updatedAt: number;
}

export interface Stats {
  turnsSent: number;
  spansSent: number;
  spansDropped: number;
  /** Values sent as withheld because no safe place to cut them was found. */
  textWithheld: number;
  /** Provider traces whose own spans were sent. */
  tracesSent: number;
  workflowsSent: number;
  /** Turns sent with their model withheld: nothing vouched for its name. */
  modelsWithheld: number;
  failures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
}

export interface RetryEntry {
  attempts: number;
  nextAt: number;
  /** An idle event also waits when the scheduled retry follows a failed send. */
  sendBackoff?: true;
}
/** The part of a provider trace that outlives one export. */
export interface TraceRef {
  provider: string;
  traceKey: string;
  pipeline: string | null;
  traceAttributes: Record<string, AttributeValue>;
}

/** Failed sends of a trace or workflow run: how many, and when to try again. */
interface RunFailures {
  attempts: number;
  nextAt: number;
}

export interface RunEntry {
  firstSeenAt: number;
  /** Set while sending its spans fails, so the sweep backs off. */
  failures?: RunFailures | null;
  /** When all of the run's spans had been sent. */
  sentAt: number | null;
  /** When the exporter stopped with spans still unsent. */
  abandonedAt?: number;
}

/** A provider trace whose own spans still have to be sent when it ends. */
export interface TraceEntry extends TraceRef, RunEntry {
  /** Span keys already accepted by Sentry. */
  sentKeys?: string[] | null;
  /** Ending traces checkpoint span keys as fixed-size span IDs. */
  sentKeysAreIds?: true | null;
  /**
   * The snapshot version last looked at. Nothing about the trace changes
   * until its provider reports again, so the same version is not read twice.
   */
  seenVersion?: string | null;
}

/** The workflow's parent span and the root thread of its request. */
export interface WorkflowRequest {
  traceId: string;
  parentSpanId: string;
  rootThreadId: string;
}

/** A workflow run whose own spans still have to be sent when it ends. */
export interface WorkflowEntry extends RunEntry {
  originThreadId: string;
  /** Missing on legacy entries, whose workers have already used the old placement. */
  request?: WorkflowRequest | "pending" | null;
  /** The provider parent, fixed before the first send of the run's own spans. */
  providerParent?: string;
  /** Span IDs accepted before a later batch failed. */
  sentSpanIds?: string[] | null;
  /** What bb's catalog said of each provider's models then, so the retry names them alike. */
  catalogs?: Record<string, CatalogSaid> | null;
  /**
   * The provider trace the workflow belongs to, when it belongs to one, and
   * the span it hangs under when no span of that trace names it.
   */
  trace: (TraceRef & { fallbackParentKey: string }) | null;
}

/** What is kept of a finished workflow run once its entry is dropped: where its workers go. */
export interface WorkflowReceipt {
  request: WorkflowRequest | null;
  trace: WorkflowEntry["trace"];
  /** When the run was sent, or given up on. */
  sentAt: number;
}

export type ExportOutcome =
  | { kind: "disabled" | "not-configured" | "excluded" | "nothing" }
  | { kind: "sent"; turns: number; spans: number; traceIds: string[] }
  | { kind: "failed"; message: string; retryable: boolean };

export interface ExporterDeps {
  bb: Pick<BbPluginApi, "sdk" | "log" | "storage">;
  settings: () => Promise<ExportSettings>;
  fetch?: Fetch;
  now?: () => number;
}

/** A thread's turns and what the next export needs to know to continue from here. */
export interface Folded {
  turns: Turn[];
  builder: TraceBuilder;
  truncated: boolean;
}

/** What the export functions share: bb, what trace providers reported, and the clock. */
export interface ExportContext {
  bb: ExporterDeps["bb"];
  settings: () => Promise<ExportSettings>;
  fetch: Fetch | undefined;
  now: () => number;
  /** What trace providers reported: thread claims and trace snapshots. */
  providers: ProviderStore;
  workflows: WorkflowsClient;
  /** The bb this runs in, read once, for each request's resource. */
  host: HostInfoReader;
  /** bb's model catalog, read only here, for the names it vouches for. */
  models: ModelCatalog;
  /** Read-modify-write of a shared storage key, one at a time. */
  locks: Map<string, Promise<unknown>>;
  /** Whether 0.1.0's one-map-per-kind records have been moved over this run. */
  migrated: boolean;
  /** Set when the plugin unloads: work still running stops at its next turn or entry. */
  disposed: boolean;
}

/** What is kept of a turn that was sent part way. */
export interface PartialTurn extends CatalogSaid {
  turnId: string;
  spanIds: string[];
}
