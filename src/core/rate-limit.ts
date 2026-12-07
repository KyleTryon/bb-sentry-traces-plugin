/**
 * A provider's rate limit state, from a `provider/rateLimits/updated` event.
 * bb reports where a provider stands (`allowed`, `warning`, `blocked`), what
 * kind of limit it is, and for each limit window when it resets. It reports no
 * share used, so none is sent.
 */
import { record, text } from "./text.js";

export interface RateLimit {
  /** The provider's overall status, such as `allowed`, `warning` or `blocked`. */
  status: string;
  /** What is limited: `subscription-window`, `credits`, `spend-control` or `unknown`. */
  kind: string | null;
  /** Whether the provider lets usage run over the limit, such as `allowed` or `rejected`. */
  overageStatus: string | null;
  /**
   * The tightest window that is not `allowed`: blocked before warning, then
   * the one that resets first. Null when every window is allowed.
   */
  window: { key: string | null; status: string; resetsInMs: number | null } | null;
}

const SEVERITY: Record<string, number> = { blocked: 2, warning: 1 };

/**
 * Reads the event's data. `at` is when the event was recorded, so the time to
 * a reset is the same however late the turn is sent.
 */
export function readRateLimit(data: unknown, at: number): RateLimit | null {
  const limits = record(record(data)['rateLimits']);
  const status = text(limits['status']);
  if (!status) return null;
  let window: RateLimit['window'] = null;
  let rank = 0;
  for (const entry of Array.isArray(limits['windows']) ? limits['windows'] : []) {
    const row = record(entry);
    const windowStatus = text(row['status']);
    const severity = SEVERITY[windowStatus] ?? 0;
    if (severity === 0) continue;
    const resetsAt = row['resetsAtMs'];
    const resetsInMs =
      typeof resetsAt === "number" && Number.isFinite(resetsAt) ? Math.max(0, Math.round(resetsAt - at)) : null;
    const sooner = window !== null && severity === rank && resetsInMs !== null &&
      (window.resetsInMs === null || resetsInMs < window.resetsInMs);
    if (severity > rank || sooner) {
      window = { key: text(row['providerKey']) || null, status: windowStatus, resetsInMs };
      rank = severity;
    }
  }
  return {
    status,
    kind: text(limits['kind']) || null,
    overageStatus: text(limits['overageStatus']) || null,
    window,
  };
}
