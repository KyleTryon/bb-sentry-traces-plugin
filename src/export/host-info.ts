/**
 * The bb this plugin runs in, for the resource of every request: its version
 * (`service.version`) and how it was installed (`bb.install_kind`).
 *
 * Read once through the SDK and kept: bb's version cannot change without
 * loading the plugin again. Only the export reads it, never an event handler,
 * and a read that fails or takes too long leaves both out of the request
 * rather than holding it up. A failed read is tried again after a while.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface HostInfo {
  bbVersion: string | null;
  installKind: string | null;
}

const NONE: HostInfo = { bbVersion: null, installKind: null };

/** How long the export waits for bb to answer. */
const READ_TIMEOUT_MS = 2_000;
/** How long after a failed read the next one is tried. */
const RETRY_AFTER_MS = 10 * 60_000;

const INSTALL_KINDS = new Set(["desktop", "npm", "source"]);

/** A version as bb writes one (`0.62.1`, `0.63.0-beta.2+abc`); anything else is left out. */
function versionOf(value: unknown): string | null {
  return typeof value === "string" && /^v?\d+(\.\d+){0,3}([-+][\w.+-]{1,40})?$/.test(value) ? value : null;
}

export class HostInfoReader {
  private known: HostInfo | null = null;
  private reading: Promise<HostInfo> | null = null;
  private failedAt: number | null = null;

  constructor(
    private readonly bb: Pick<BbPluginApi, "sdk">,
    private readonly now: () => number,
  ) {}

  /** What is known of bb; never throws, and waits at most a couple of seconds. */
  get(): Promise<HostInfo> {
    if (this.known) return Promise.resolve(this.known);
    if (this.failedAt !== null && this.now() - this.failedAt < RETRY_AFTER_MS) return Promise.resolve(NONE);
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<HostInfo> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
      });
      const result: unknown = await Promise.race([
        Promise.resolve().then(() => this.bb.sdk.system.version()),
        timeout,
      ]);
      const fields = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
      const kind = fields["installKind"];
      const info: HostInfo = {
        bbVersion: versionOf(fields["currentVersion"]),
        installKind: typeof kind === "string" && INSTALL_KINDS.has(kind) ? kind : null,
      };
      if (info.bbVersion === null) {
        this.failedAt = this.now();
        return NONE;
      }
      this.known = info;
      return info;
    } catch {
      this.failedAt = this.now();
      return NONE;
    } finally {
      clearTimeout(timer);
    }
  }
}
