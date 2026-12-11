/**
 * bb's own model catalog, as a voucher for model names: a model bb lists for
 * a provider is one the user picked or configured, so it may be sent even
 * when its name alone would not pass (a user's own `myproxy/model`).
 *
 * Only the export reads it, never an event handler. Each read asks for bb's
 * stored list and waits at most a couple of seconds; lists are kept for ten
 * minutes, by host for providers whose catalog is the machine's and by
 * environment for those whose catalog is the workspace's, at most 50 at once. A model the list
 * lacks gets one fresh read per list in that time, for a model added since.
 * Any failure leaves the name check to decide.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type CatalogEntry, modelPatterns, type ModelPolicy, safeModel } from "../core/model.js";
import { errorMessage, plainId } from "../core/text.js";

/** How long bb's list is kept, and how often a miss may ask bb for a fresh one. */
const LIST_KEEP_MS = 10 * 60_000;
/** Lists kept at most: one per environment can otherwise grow without end. */
const MAX_LISTINGS = 50;
/** How long after a failed read the next one is tried. */
const RETRY_AFTER_MS = 60_000;
/** How long the export waits for bb to answer. */
const READ_TIMEOUT_MS = 2_000;

/** Where a model ran, as far as the catalog needs to know. */
export interface CatalogScope {
  providerId: string | null;
  environmentId?: string | null;
  hostId?: string | null;
}

interface Listing {
  entries: Map<string, CatalogEntry> | null;
  readAt: number;
  /** When bb was last asked for a fresh list rather than its stored one. */
  refreshedAt: number | null;
  failedAt: number | null;
}

/** The catalog's state as `status` shows it. */
export interface CatalogStatus {
  state: "ok" | "unavailable" | "unread";
  /** Providers whose latest read failed. */
  unavailable: string[];
}

export class ModelCatalog {
  private readonly listings = new Map<string, Listing>();
  /** Whether each provider's catalog is the host's or the workspace's, once bb has said. */
  private readonly scopes = new Map<string, "host" | "workspace">();
  /** Each provider's latest read: whether it worked. */
  private readonly outcomes = new Map<string, boolean>();
  /** Reads under way, shared by lookups that overlap: one read per list at a time. */
  private readonly pending = new Map<string, Promise<Listing | null>>();

  constructor(
    private readonly bb: Pick<BbPluginApi, "sdk" | "log">,
    private readonly now: () => number,
  ) {}

  status(): CatalogStatus {
    const unavailable = [...this.outcomes].filter(([, ok]) => !ok).map(([provider]) => provider).sort();
    if (unavailable.length > 0) return { state: "unavailable", unavailable };
    return { state: this.outcomes.size > 0 ? "ok" : "unread", unavailable };
  }

  /**
   * What the catalog says of each of `models`, as a synchronous lookup for the
   * span builders. Never throws; with no catalog the lookup finds nothing.
   */
  async lookup(scope: CatalogScope, models: ReadonlyArray<string | null | undefined>): Promise<(id: string) => CatalogEntry | null> {
    const none = () => null;
    const providerId = plainId(scope.providerId);
    const ids = [...new Set(models.map((model) => model?.trim().replace(/\[\d+[km]\]$/i, "") ?? ""))].filter(
      (id) => id && safeModel(id),
    );
    if (!providerId || ids.length === 0) return none;
    let listing = await this.listing(providerId, scope, false);
    if (listing?.entries && ids.some((id) => !listing!.entries!.has(id))) {
      const now = this.now();
      const due = listing.refreshedAt === null || now - listing.refreshedAt >= LIST_KEEP_MS;
      const refreshing = this.pending.get(`${this.key(providerId, scope)}|fresh`);
      if (due || refreshing) {
        // Marked before the read, so a lookup that overlaps it waits for it instead of asking again.
        if (due) listing.refreshedAt = now;
        listing = (await (refreshing ?? this.listing(providerId, scope, true))) ?? listing;
      }
    }
    const entries = listing?.entries;
    return entries ? (id) => entries.get(id) ?? null : none;
  }

  private key(providerId: string, scope: CatalogScope): string {
    const where =
      this.scopes.get(providerId) === "host"
        ? `host:${scope.hostId ?? "local"}`
        : `env:${scope.environmentId ?? scope.hostId ?? "local"}`;
    return `${where}/${providerId}`;
  }

  private listing(providerId: string, scope: CatalogScope, fresh: boolean): Promise<Listing | null> {
    const key = `${this.key(providerId, scope)}|${fresh ? "fresh" : "kept"}`;
    const pending = this.pending.get(key);
    if (pending) return pending;
    const read = this.load(providerId, scope, fresh).finally(() => this.pending.delete(key));
    this.pending.set(key, read);
    return read;
  }

  private async load(providerId: string, scope: CatalogScope, fresh: boolean): Promise<Listing | null> {
    const now = this.now();
    const kept = this.listings.get(this.key(providerId, scope));
    if (!fresh) {
      if (kept && kept.failedAt !== null && now - kept.failedAt < RETRY_AFTER_MS) return kept;
      if (kept?.entries && now - kept.readAt < LIST_KEEP_MS) return kept;
    }
    const entries = await this.read(providerId, scope, fresh);
    // The scope may be known only now: the list goes where the next lookup looks.
    const key = this.key(providerId, scope);
    const previous = this.listings.get(key) ?? kept;
    const listing: Listing = entries
      ? { entries, readAt: now, refreshedAt: fresh ? now : (previous?.refreshedAt ?? null), failedAt: null }
      : {
          entries: previous?.entries ?? null,
          readAt: previous?.readAt ?? 0,
          refreshedAt: fresh ? now : (previous?.refreshedAt ?? null),
          failedAt: now,
        };
    this.keep(key, listing, now);
    return listing;
  }

  /** Saves a list, dropping those past their keep time and, past the cap, the least recently saved. */
  private keep(key: string, listing: Listing, now: number): void {
    for (const [other, kept] of this.listings) {
      if (now - Math.max(kept.readAt, kept.failedAt ?? 0) >= LIST_KEEP_MS) this.listings.delete(other);
    }
    this.listings.delete(key);
    this.listings.set(key, listing);
    for (const other of this.listings.keys()) {
      if (this.listings.size <= MAX_LISTINGS) break;
      this.listings.delete(other);
    }
  }

  private async read(providerId: string, scope: CatalogScope, fresh: boolean): Promise<Map<string, CatalogEntry> | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const where = scope.environmentId
        ? { environmentId: scope.environmentId }
        : scope.hostId
          ? { hostId: scope.hostId }
          : {};
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, READ_TIMEOUT_MS);
      });
      const result: unknown = await Promise.race([
        Promise.resolve().then(() =>
          this.bb.sdk.providers.models({ ...where, providerId, preferCached: !fresh, signal: controller.signal }),
        ),
        timeout,
      ]);
      const entries = result ? parseCatalog(result, providerId, this.scopes) : null;
      this.outcomes.set(providerId, entries !== null);
      return entries;
    } catch (cause) {
      this.bb.log.debug(`Could not read bb's models for ${providerId}: ${errorMessage(cause)}`);
      this.outcomes.set(providerId, false);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** bb's answer as ids and what it says of them; null when it has no list for the provider. */
function parseCatalog(
  result: unknown,
  providerId: string,
  scopes: Map<string, "host" | "workspace">,
): Map<string, CatalogEntry> | null {
  const fields = result as { models?: unknown; providers?: unknown; modelLoadError?: unknown };
  const models = Array.isArray(fields.models) ? (fields.models as Array<Record<string, unknown>>) : [];
  const providers = Array.isArray(fields.providers) ? (fields.providers as Array<Record<string, unknown>>) : [];
  const provider = providers.find((entry) => entry["id"] === providerId);
  const capabilities = provider?.["capabilities"] as Record<string, unknown> | undefined;
  const scope = capabilities?.["modelCatalogScope"];
  if (scope === "host" || scope === "workspace") scopes.set(providerId, scope);
  if (models.length === 0 && fields.modelLoadError) return null;
  const entries = new Map<string, CatalogEntry>();
  for (const model of models) {
    const route = typeof model["routeProviderId"] === "string" ? plainId(model["routeProviderId"]) : null;
    const displayName = typeof model["displayName"] === "string" ? model["displayName"] : "";
    const entry: CatalogEntry = { route, alias: /\balias$/i.test(displayName) };
    for (const name of [model["id"], model["model"]]) {
      if (typeof name === "string" && name) entries.set(name, entry);
    }
  }
  return entries;
}

/**
 * Everything that vouches for the models of one thread or call: bb's catalog
 * for its provider, and the `modelIds` setting.
 */
export async function modelPolicy(
  catalog: ModelCatalog,
  scope: CatalogScope,
  models: ReadonlyArray<string | null | undefined>,
  modelIds: string | undefined,
): Promise<ModelPolicy> {
  return { catalog: await catalog.lookup(scope, models), allowed: modelPatterns(modelIds) };
}

/** What bb's catalog said of the models a send named, kept when it stopped part way. */
export interface CatalogSaid {
  /** The entries that vouched for a model. */
  catalog?: Record<string, CatalogEntry>;
  /** Models it was asked about and did not vouch for, or could not be read for. */
  unvouched?: string[];
}

/** At most this many unvouched models are kept: a send names only a few. */
const MAX_UNVOUCHED = 100;

/**
 * A catalog lookup that says again what `said` records, so a retry names
 * each model as the spans already sent did, falling back on `live` for one
 * not asked about before. `said()` is what it has said, for the next retry.
 */
export function sayingAgain(
  live: ((id: string) => CatalogEntry | null) | undefined,
  earlier: CatalogSaid | undefined,
): { lookup: (id: string) => CatalogEntry | null; said: () => CatalogSaid } {
  const vouchedThen = vouchedBy(earlier?.catalog);
  const refusedThen = new Set(earlier?.unvouched ?? []);
  const vouched = new Map<string, CatalogEntry>();
  const unvouched = new Set<string>();
  const lookup = (id: string) => {
    const entry = vouchedThen(id) ?? (refusedThen.has(id) ? null : (live?.(id) ?? null));
    if (entry) vouched.set(id, entry);
    else unvouched.add(id);
    return entry;
  };
  const said = (): CatalogSaid => ({
    ...(vouched.size > 0 ? { catalog: savedCatalog(vouched) } : {}),
    ...(unvouched.size > 0 ? { unvouched: [...unvouched].slice(0, MAX_UNVOUCHED) } : {}),
  });
  return { lookup, said };
}

/** The catalog entries that vouched for a turn, as saved with it: own keys only, `__proto__` included. */
export function savedCatalog(vouched: ReadonlyMap<string, CatalogEntry>): Record<string, CatalogEntry> {
  return Object.fromEntries(vouched);
}

/** A lookup in a saved catalog that never finds what an object inherits (`constructor`, `toString`). */
export function vouchedBy(saved: Record<string, CatalogEntry> | undefined): (id: string) => CatalogEntry | null {
  return (id) => (saved && Object.hasOwn(saved, id) ? (saved[id] ?? null) : null);
}
