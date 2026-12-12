import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { modelStretches } from "../src/core/breakdown.js";
import { attributes, hexId, span as otlpSpan, spanIdFor, traceIdFor } from "../src/core/otlp.js";
import { Exporter } from "../src/export/exporter.js";
import { recap, rescrub, scrub, scrubLine, scrubTail } from "../src/core/scrub/cut.js";
import * as secrets from "../src/core/scrub/secrets.js";
import { rescrubText, scrubText, scrubValue } from "../src/core/scrub/value.js";
import { batches, MAX_REQUEST_BYTES, MAX_SPANS_PER_REQUEST, parseDsn, sendSpans } from "../src/sentry.js";
import { conversationUrl, parseOrganization } from "../src/links.js";
import { buildViewInSentryAction, readLinkActionData } from "../src/app.js";
import { syntheticSpans } from "../src/synthetic.js";
import { TraceBuilder } from "../src/core/trace/builder.js";
import { readRateLimit } from "../src/core/rate-limit.js";
import { isEmptyUsage, parseRawUsage, readTotal, toSentryUsage, usageDelta } from "../src/core/usage.js";
import { toThreadInfo } from "../src/thread.js";
import { VERSION } from "../src/version.js";
import { MAX_INPUT, type Span, type Turn } from "../src/core/trace/types.js";
import { turnSpans } from "../src/export/spans.js";
import { callAt } from "../src/core/trace/links.js";
import { type CatalogEntry, checkModel, invalidModelPatterns, modelPatterns, pricingName, providerName } from "../src/core/model.js";
import { MODEL_NAMESPACES } from "../src/core/model-namespaces.js";
import { ModelCatalog, savedCatalog, vouchedBy } from "../src/export/models.js";
import { ProviderStore } from "../src/integrations/providers/store.js";
import { acceptedSpans } from "../src/export/store.js";
import type { ThreadInfo } from "../src/thread.js";
import { attr, DSN, fakeFetch, History, SECRETS, SLOW_PATH_MS } from "./helpers.js";

const { scrubSecrets } = secrets;
const KEY_BODY = "MIIEowIBAAKCAQEA".repeat(200);
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${KEY_BODY}\n-----END RSA PRIVATE KEY-----`;
const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const BEGIN = "-----BEGIN PRIVATE KEY-----";

/** The item at `index`; the test fails when there is none. */
function itemAt<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) throw new Error(`no item at index ${index}`);
  return item;
}

describe("version", () => {
  it("matches package.json", () => {
    const manifest = z
      .object({ version: z.string() })
      .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));
    expect(VERSION).toBe(manifest.version);
  });

  it("has release notes in CHANGELOG.md", () => {
    const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
    expect(changelog.split("\n")).toContain(`## ${VERSION}`);
  });
});

describe("toThreadInfo", () => {
  it("reads the fork source, environment provider and workspace kind when bb has them", () => {
    const info = toThreadInfo({
      id: "thr_1",
      sourceThreadId: "thr_source",
      environmentProviderId: "git-worktree",
      environmentWorkspaceDisplayKind: "unmanaged-worktree",
    });
    expect(info.sourceThreadId).toBe("thr_source");
    expect(info.environmentProviderId).toBe("git-worktree");
    expect(info.workspaceKind).toBe("unmanaged-worktree");
  });

  it("leaves them null on an older bb, or when they are not strings", () => {
    for (const thread of [
      { id: "thr_1" },
      { id: "thr_1", sourceThreadId: null, environmentProviderId: 7, environmentWorkspaceDisplayKind: {} },
    ]) {
      const info = toThreadInfo(thread);
      expect(info.sourceThreadId).toBeNull();
      expect(info.environmentProviderId).toBeNull();
      expect(info.workspaceKind).toBeNull();
    }
  });
});

describe("parseDsn", () => {
  it("derives the OTLP endpoint and auth header", () => {
    const parsed = parseDsn(DSN);
    expect(parsed).toEqual({
      ok: true,
      target: {
        endpoint:
          "https://o42.ingest.us.sentry.io/api/4500000000000001/integration/otlp/v1/traces",
        authHeader: "sentry sentry_key=0123456789abcdef0123456789abcdef",
        host: "o42.ingest.us.sentry.io",
        projectId: "4500000000000001",
      },
    });
  });

  it("keeps a self-hosted path prefix in front of /api", () => {
    const parsed = parseDsn("https://key@sentry.example.com/prefix/7");
    expect(parsed.ok && parsed.target.endpoint).toBe(
      "https://sentry.example.com/prefix/api/7/integration/otlp/v1/traces",
    );
  });

  it.each([
    ["", "No DSN is set."],
    [undefined, "No DSN is set."],
    ["not a url", "The DSN is not a URL."],
    ["ftp://key@host/1", "The DSN must start with https:// or http://."],
    ["https://host/1", "The DSN has no public key before the @."],
    ["https://key@host/", "The DSN does not end with a project id."],
  ])("rejects %j", (dsn, reason) => {
    expect(parseDsn(dsn)).toEqual({ ok: false, reason });
  });

  it.each(["abc%0Adef", "pub,sentry_secret=x", "abc%09def", "abc%0A"])(
    "refuses a DSN with unsafe key characters (%s) without echoing it", (key) => {
      expect(parseDsn(`https://${key}@host/42`)).toEqual({
        ok: false,
        reason: "The DSN's public key is not valid.",
      });
    },
  );

  it("refuses a DSN whose key does not decode instead of throwing", () => {
    expect(parseDsn("https://abc%E0@o1.ingest.sentry.io/1")).toEqual({
      ok: false,
      reason: "The DSN's public key is not valid.",
    });
  });
});

describe("parseOrganization", () => {
  it.each([
    ["acme", "https://acme.sentry.io"],
    [" Acme-Labs_2 ", "https://acme-labs_2.sentry.io"],
    ["https://acme.sentry.io/issues/?project=1", "https://acme.sentry.io"],
    ["https://sentry.io/organizations/acme/issues/", "https://acme.sentry.io"],
    ["https://us.sentry.io/organizations/acme/", "https://acme.sentry.io"],
    ["https://sentry.example.com/organizations/acme/issues/", "https://sentry.example.com/organizations/acme"],
    ["http://localhost:9000/sentry/organizations/acme/", "http://localhost:9000/sentry/organizations/acme"],
  ])("reads %j", (value, base) => {
    expect(parseOrganization(value)).toEqual({ ok: true, base });
  });

  it.each([
    ["", /No Sentry organization is set/],
    ["12345", /Not an organization slug/],
    ["acme corp", /Not an organization slug/],
    ["https://us.sentry.io/", /does not name an organization/],
    ["https://o42.ingest.us.sentry.io/4500000000000001", /does not name an organization/],
    ["https://sentry.example.com/issues/", /\/organizations\/<slug>\//],
    ["ftp://acme.sentry.io/", /https:\/\//],
  ])("refuses %j", (value, reason) => {
    const result = parseOrganization(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  it("refuses a DSN without echoing its key", () => {
    const result = parseOrganization(DSN);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("DSN");
    expect(JSON.stringify(result)).not.toContain("0123456789abcdef");
  });

  it("puts the thread id in the path, escaped", () => {
    expect(conversationUrl("https://acme.sentry.io", "thr_q9")).toBe(
      "https://acme.sentry.io/explore/conversations/thr_q9/",
    );
    expect(conversationUrl("https://acme.sentry.io", "a/b?c")).toBe(
      "https://acme.sentry.io/explore/conversations/a%2Fb%3Fc/",
    );
  });
});

describe("View in Sentry thread action", () => {
  const thread = { id: "thr_q9", projectId: "proj_1" };

  it("hides when organization is unset or invalid", () => {
    const opened: string[] = [];
    const nav = { openUrl: (url: string) => (opened.push(url), true) };
    expect(buildViewInSentryAction(thread, readLinkActionData(undefined), nav)).toBeNull();
    expect(buildViewInSentryAction(thread, readLinkActionData({ organization: "" }), nav)).toBeNull();
    expect(buildViewInSentryAction(thread, readLinkActionData({ organization: "12345" }), nav)).toBeNull();
    expect(opened).toEqual([]);
  });

  it("hides for threads in excluded projects", () => {
    const data = readLinkActionData({ organization: "acme", excludedProjects: "proj_0, proj_1" });
    const nav = { openUrl: () => true };
    expect(buildViewInSentryAction(thread, data, nav)).toBeNull();
    expect(buildViewInSentryAction({ id: "thr_q9", projectId: "proj_2" }, data, nav)).not.toBeNull();
  });

  it("opens the conversation URL when activated", () => {
    const opened: string[] = [];
    const nav = { openUrl: (url: string) => (opened.push(url), true) };
    const data = readLinkActionData({ organization: "https://sentry.example.com/organizations/acme/issues/" });
    const action = buildViewInSentryAction(thread, data, nav);
    expect(action).not.toBeNull();
    expect(action?.label).toBe("View in Sentry");
    expect(action?.icon).toBe("sentry-traces/sentry");
    void action?.run({ requestRename: () => {} });
    expect(opened).toEqual(["https://sentry.example.com/organizations/acme/explore/conversations/thr_q9/"]);
  });
});

describe("ids", () => {
  it("are stable, the right length, and differ by key", () => {
    expect(traceIdFor("a")).toBe(traceIdFor("a"));
    expect(traceIdFor("a")).toMatch(/^[0-9a-f]{32}$/);
    expect(spanIdFor("a")).toMatch(/^[0-9a-f]{16}$/);
    expect(traceIdFor("a")).not.toBe(traceIdFor("b"));
    expect(hexId("x", 8)).not.toMatch(/^0+$/);
  });
});

describe("attributes", () => {
  it("drops empty values and types the rest", () => {
    expect(
      attributes({ a: "x", b: 3, c: 1.5, d: true, e: null, f: undefined, g: "", h: Number.NaN }),
    ).toEqual([
      { key: "a", value: { stringValue: "x" } },
      { key: "b", value: { intValue: "3" } },
      { key: "c", value: { doubleValue: 1.5 } },
      { key: "d", value: { boolValue: true } },
    ]);
  });

  it("serializes safe integers as intValue, non-safe finite numbers as doubleValue, and drops infinities", () => {
    expect(
      attributes({
        zero: 0,
        neg: -42,
        maxSafe: Number.MAX_SAFE_INTEGER,
        minSafe: Number.MIN_SAFE_INTEGER,
        aboveSafe: Number.MAX_SAFE_INTEGER + 1,
        huge: 1e19,
        exp: 1e25,
        negExp: -1e25,
        posInf: Number.POSITIVE_INFINITY,
        negInf: Number.NEGATIVE_INFINITY,
      }),
    ).toEqual([
      { key: "zero", value: { intValue: "0" } },
      { key: "neg", value: { intValue: "-42" } },
      { key: "maxSafe", value: { intValue: String(Number.MAX_SAFE_INTEGER) } },
      { key: "minSafe", value: { intValue: String(Number.MIN_SAFE_INTEGER) } },
      { key: "aboveSafe", value: { doubleValue: Number.MAX_SAFE_INTEGER + 1 } },
      { key: "huge", value: { doubleValue: 1e19 } },
      { key: "exp", value: { doubleValue: 1e25 } },
      { key: "negExp", value: { doubleValue: -1e25 } },
    ]);
  });
});

describe("token usage", () => {
  // Real totals from a Claude Code thread: input excludes cache reads and writes.
  const claude = parseRawUsage({
    totalTokens: 6_658_803,
    inputTokens: 72,
    cachedInputTokens: 6_614_941,
    cacheReadInputTokens: 6_341_125,
    cacheWriteInputTokens: 273_816,
    outputTokens: 43_790,
    reasoningOutputTokens: 0,
  })!;

  it("adds cached tokens to an input that excludes them", () => {
    expect(toSentryUsage(claude)).toEqual({
      inputTokens: 6_615_013,
      outputTokens: 43_790,
      totalTokens: 6_658_803,
      cacheReadTokens: 6_341_125,
      cacheWriteTokens: 273_816,
      reasoningTokens: 0,
    });
  });

  it("leaves an input that already includes cached tokens alone", () => {
    const codex = parseRawUsage({
      totalTokens: 1_500,
      inputTokens: 1_000,
      cachedInputTokens: 800,
      outputTokens: 500,
      reasoningOutputTokens: 200,
    })!;
    expect(toSentryUsage(codex)).toEqual({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      reasoningTokens: 200,
    });
  });

  it("adds reasoning tokens to an output that excludes them", () => {
    const usage = parseRawUsage({
      totalTokens: 1_700,
      inputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 500,
      reasoningOutputTokens: 200,
    })!;
    expect(toSentryUsage(usage)).toMatchObject({ outputTokens: 700, reasoningTokens: 200 });
  });

  it("falls back to comparing cached and input when there is no usable total", () => {
    const usage = parseRawUsage({ inputTokens: 10, cachedInputTokens: 900, outputTokens: 5 })!;
    expect(toSentryUsage(usage).inputTokens).toBe(910);
  });

  it("takes the difference between two totals, and all of a total that started over", () => {
    const earlier = { ...claude, totalTokens: 5_000_000, cachedInputTokens: 4_956_138 };
    const delta = usageDelta(claude, earlier);
    expect(delta.totalTokens).toBe(1_658_803);
    expect(delta.inputTokens).toBe(0);
    // Went backwards: bb or the session restarted, and counts from 0 again.
    expect(usageDelta(earlier, claude)).toEqual(earlier);
    expect(usageDelta(claude, null)).toEqual(claude);
  });

  it("knows a total that grew by less than its own latest report started over", () => {
    const base = { cacheReadInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: 0 };
    const stored = { ...base, totalTokens: 1_000_000, inputTokens: 100, cachedInputTokens: 990_000, outputTokens: 9_900 };
    const earlier = { ...stored, latest: 100_000 };
    // Restarted, then one report of 1.2M: every field is larger than before, but by too little.
    const now = { ...base, totalTokens: 1_200_000, inputTokens: 200, cachedInputTokens: 1_188_000, outputTokens: 11_800, latest: 1_200_000 };
    expect(usageDelta(now, earlier)).toMatchObject({ totalTokens: 1_200_000, outputTokens: 11_800 });
    expect(usageDelta(now, earlier)).not.toHaveProperty("latest");
    // The same total grown by a report it holds is a plain difference.
    const grown = { ...now, latest: 150_000 };
    expect(usageDelta(grown, earlier)).toMatchObject({ totalTokens: 200_000, outputTokens: 1_900 });
    // Nothing new since: no usage, not a restart.
    expect(isEmptyUsage(usageDelta({ ...earlier, latest: 50_000 }, earlier))).toBe(true);
  });

  it("does not read a total stored without its latest report as started over", () => {
    const base = { cacheReadInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: 0 };
    // Stored by a version that kept no latest report, for a provider whose report is its whole total.
    const stored = { ...base, totalTokens: 1_200, inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 200 };
    const now = { ...base, totalTokens: 1_320, inputTokens: 1_100, cachedInputTokens: 0, outputTokens: 220, latest: 1_320 };
    expect(usageDelta(now, stored)).toMatchObject({ totalTokens: 120, inputTokens: 100, outputTokens: 20 });
    // A total that went backwards still started over.
    expect(usageDelta({ ...now, totalTokens: 300, inputTokens: 250, outputTokens: 50, latest: 300 }, stored)).toMatchObject({ totalTokens: 300 });
  });

  it("never charges the whole total to a provider whose latest report is its whole total", () => {
    const base = { cacheReadInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: 0 };
    const earlier = { ...base, totalTokens: 1_000, inputTokens: 100, cachedInputTokens: 800, outputTokens: 100, latest: 1_000 };
    const now = { ...base, totalTokens: 1_500, inputTokens: 150, cachedInputTokens: 1_200, outputTokens: 150, latest: 1_500 };
    expect(usageDelta(now, earlier)).toMatchObject({ totalTokens: 500, inputTokens: 50, outputTokens: 50 });
  });

  it("ignores malformed usage", () => {
    expect(parseRawUsage({ inputTokens: "many" })).toBeNull();
  });

  it("does not count a whole cache total as one stretch's when the earlier total had no split", () => {
    const base = {
      totalTokens: 1_000,
      inputTokens: 100,
      cachedInputTokens: 800,
      outputTokens: 100,
      reasoningOutputTokens: 0,
    };
    const earlier = { ...base, cacheReadInputTokens: null, cacheWriteInputTokens: null };
    const now = {
      ...base,
      totalTokens: 2_000,
      cachedInputTokens: 1_600,
      inputTokens: 200,
      outputTokens: 200,
      cacheReadInputTokens: 1_500,
      cacheWriteInputTokens: 100,
    };
    const delta = usageDelta(now, earlier);
    expect(delta.cacheReadInputTokens).toBeNull();
    expect(delta.cacheWriteInputTokens).toBeNull();
    expect(toSentryUsage(delta).cacheReadTokens).toBe(800);
  });

  it("takes a delta when a cache split first appears even if the latest report includes it", () => {
    const previous = { ...parseRawUsage({ inputTokens: 100, outputTokens: 50 })!, latest: 60 };
    const current = {
      ...previous, inputTokens: 110, outputTokens: 60, cacheReadInputTokens: 5_000, latest: 5_020,
    };
    expect(usageDelta(current, previous)).toMatchObject({
      inputTokens: 10, outputTokens: 10, cacheReadInputTokens: null,
    });
  });

  it("clamps a corrected breakdown counter without charging the whole total again", () => {
    const previous = {
      ...parseRawUsage({
        totalTokens: 150, inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 20, reasoningOutputTokens: 9,
      })!,
      latest: 30,
    };
    const current = {
      ...previous, totalTokens: 180, inputTokens: 120, outputTokens: 60, cacheReadInputTokens: 18, reasoningOutputTokens: 4,
    };
    expect(usageDelta(current, previous)).toMatchObject({
      totalTokens: 30, inputTokens: 20, outputTokens: 10, cacheReadInputTokens: 0, reasoningOutputTokens: 0,
    });
  });

  it("separates one corrected counter from a restart when the reported total is missing", () => {
    const earlier = parseRawUsage({ inputTokens: 100, outputTokens: 50 })!;
    const corrected = { ...earlier, inputTokens: 90, outputTokens: 55 };
    expect(usageDelta(corrected, earlier)).toMatchObject({ inputTokens: 0, outputTokens: 5 });
    const restarted = { ...earlier, inputTokens: 5, outputTokens: 6 };
    expect(usageDelta(restarted, earlier)).toEqual(restarted);
  });

  it("counts split-only cache tokens in emptiness, latest size, and restart detection", () => {
    const empty = parseRawUsage({
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    })!;
    expect(isEmptyUsage(empty)).toBe(true);

    const splitOnly = parseRawUsage({
      totalTokens: 600,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheReadInputTokens: 500,
      cacheWriteInputTokens: 100,
      outputTokens: 0,
    })!;
    expect(isEmptyUsage(splitOnly)).toBe(false);
    expect(toSentryUsage(splitOnly)).toEqual({
      inputTokens: 600,
      outputTokens: 0,
      totalTokens: 600,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      reasoningTokens: 0,
    });

    const earlier = readTotal({
      tokenUsage: {
        total: splitOnly,
        last: { inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 150, cacheWriteInputTokens: 50, outputTokens: 0 },
      },
    })!;
    expect(earlier.latest).toBe(200);

    const grown = readTotal({
      tokenUsage: {
        total: { totalTokens: 750, inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 650, cacheWriteInputTokens: 100, outputTokens: 0 },
        last: { inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 150, cacheWriteInputTokens: 0, outputTokens: 0 },
      },
    })!;
    expect(grown.latest).toBe(150);
    const grownDelta = usageDelta(grown, earlier);
    expect(isEmptyUsage(grownDelta)).toBe(false);
    expect(grownDelta).toMatchObject({ totalTokens: 150, cacheReadInputTokens: 150, cacheWriteInputTokens: 0 });

    const restarted = readTotal({
      tokenUsage: {
        total: { totalTokens: 750, inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 650, cacheWriteInputTokens: 100, outputTokens: 0 },
        last: { inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 650, cacheWriteInputTokens: 100, outputTokens: 0 },
      },
    })!;
    expect(restarted.latest).toBe(750);
    expect(usageDelta(restarted, earlier)).toMatchObject({
      totalTokens: 750,
      cacheReadInputTokens: 650,
      cacheWriteInputTokens: 100,
    });
  });
});

describe("readRateLimit", () => {
  const AT = 1_000_000;
  const window = (status: string, providerKey: string | null, resetsAtMs: number | null) => ({
    label: null,
    providerKey,
    resetsAtMs,
    status,
  });

  it("names the tightest window that is not allowed: blocked first, then the soonest reset", () => {
    const read = (windows: unknown[]) =>
      readRateLimit({ rateLimits: { status: "warning", kind: "subscription-window", overageStatus: null, windows } }, AT);
    expect(
      read([window("allowed", "seven_day", AT + 10), window("warning", "five_hour", AT + 5_000), window("warning", "weekly_opus", AT + 2_000)]),
    ).toEqual({
      status: "warning",
      kind: "subscription-window",
      overageStatus: null,
      window: { key: "weekly_opus", status: "warning", resetsInMs: 2_000 },
    });
    expect(read([window("warning", "five_hour", AT + 1_000), window("blocked", "seven_day", AT + 90_000)])?.window).toEqual({
      key: "seven_day",
      status: "blocked",
      resetsInMs: 90_000,
    });
    // A reset that has passed is 0, and a window without a reset or a key still counts.
    expect(read([window("warning", null, AT - 500)])?.window).toEqual({ key: null, status: "warning", resetsInMs: 0 });
    expect(read([window("blocked", "credits", null)])?.window).toEqual({ key: "credits", status: "blocked", resetsInMs: null });
    expect(read([window("allowed", "five_hour", AT + 1_000), window("unknown", "x", AT)])?.window).toBeNull();
  });

  it("reads a status with nothing else, and nothing without a status", () => {
    expect(readRateLimit({ rateLimits: { status: "allowed" } }, AT)).toEqual({
      status: "allowed",
      kind: null,
      overageStatus: null,
      window: null,
    });
    expect(readRateLimit({ rateLimits: { windows: [window("blocked", "five_hour", AT)] } }, AT)).toBeNull();
    expect(readRateLimit(null, AT)).toBeNull();
  });
});

describe("scrubSecrets", () => {
  it("replaces known secret shapes and keeps the rest", () => {
    const text = [
      "Deploy notes",
      "export API_KEY=abc123",
      "token ghp_abcdefghijklmnopqrstuvwxyz0123",
      "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwx'",
      "postgres://admin:hunter2@db.internal/app",
      DSN,
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const scrubbed = scrubSecrets(text);
    expect(scrubbed).toContain("Deploy notes");
    for (const secret of ["abc123", "ghp_", "abcdefghijklmnopqrstuvwx", "hunter2", "MIIabc"]) {
      expect(scrubbed).not.toContain(secret);
    }
    expect(scrubbed).not.toContain("0123456789abcdef0123456789abcdef");
  });

  it("leaves ordinary lines that only look like credentials alone", () => {
    const text = "Author: Ada Lovelace\ninput_tokens: 500\nSESSION_ID=abc";
    expect(scrubSecrets(text)).toBe("Author: Ada Lovelace\ninput_tokens: 500\nSESSION_ID=[redacted]");
  });

  it("redacts a private key whose end or start was cut off", () => {
    expect(scrubSecrets(PEM.slice(0, 1_000))).not.toContain("MIIEow");
    expect(scrubSecrets(PEM.slice(-1_000))).not.toContain("MIIEow");
  });

  it("scrubs before it cuts, so a cut cannot hide a secret", () => {
    const text = `output:\n${PEM}\nmore`;
    expect(scrub(text, 500)).not.toContain("MIIEow");
    expect(scrubTail(text, 500)).not.toContain("MIIEow");
    const token = `ghp_${"a".repeat(36)}`;
    // Cut inside the token: the part kept is still recognized as one.
    expect(scrub(`x ${token}`, 15)).not.toContain("ghp_aaaa");
    expect(scrubLine(`curl -H "Authorization: Bearer ${"b".repeat(40)}"`, 40)).not.toContain("bbbb");
    expect(scrub("short", 100)).toBe("short");
    expect(scrub("a".repeat(30), 10)).toBe(`${"a".repeat(10)}\n[… 20 more characters cut]`);
    expect(scrubTail("a".repeat(30), 10)).toBe(`[… 20 earlier characters cut]\n${"a".repeat(10)}`);
  });

  it("redacts quoted credential fields, but not look-alikes", () => {
    expect(scrubSecrets('{"api_key": "abcd1234supersecret", "name": "x"}')).toBe(
      '{"api_key": "[redacted]", "name": "x"}',
    );
    expect(scrubSecrets("{'clientSecret': 'hunter2'}")).toBe("{'clientSecret': '[redacted]'}");
    expect(scrubSecrets('{"Authorization": "Basic dXNlcjpwYXNz"}')).toBe('{"Authorization": "[redacted]"}');
    expect(scrubSecrets("AUTHORIZATION=Basic dXNlcjpwYXNz")).toBe("AUTHORIZATION=[redacted]");
    expect(scrubSecrets('{"author": "Ada", "max_tokens": "100"}')).toBe('{"author": "Ada", "max_tokens": "100"}');
  });

  it("redacts credentials assigned inline, as in a command inside one-line JSON", () => {
    const args = JSON.stringify({ command: "STRIPE_SECRET_KEY=rk_live_abc123 npm start" });
    expect(scrubSecrets(args)).toBe('{"command":"STRIPE_SECRET_KEY=[redacted] npm start"}');
    expect(scrubSecrets("cd app && API_KEY=s3cr3t ./run.sh")).toBe("cd app && API_KEY=[redacted] ./run.sh");
    expect(scrubSecrets('x; export GH_TOKEN="two words" && y')).toBe("x; export GH_TOKEN=[redacted] && y");
    const quoted = JSON.stringify({ command: 'DB_PASSWORD="hunter two" psql' });
    expect(scrubSecrets(quoted)).not.toContain("hunter");
    // Comparisons and look-alikes stay.
    expect(scrubSecrets("if (token===x) max_tokens=100 author=ada")).toBe(
      "if (token===x) max_tokens=100 author=ada",
    );
  });

  it("keeps text that only mentions a private key marker", () => {
    const code = 'if (line === "-----END PRIVATE KEY-----") done();\nconst next = 1;';
    expect(scrubSecrets(`const header = 1;\n${code}`)).toBe(`const header = 1;\n${code}`);
    const begin = 'write("-----BEGIN PRIVATE KEY-----");\nwrite(body);';
    expect(scrubSecrets(begin)).toBe(begin);
  });

  it("redacts a cut-off key with header lines or a note after it, and keeps what follows", () => {
    const encrypted = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABC\n\n${BODY}\n${BODY}`;
    expect(scrubSecrets(encrypted)).toBe("[redacted]");
    const noted = `cat key.pem\n-----BEGIN PRIVATE KEY-----\n${BODY}\n${BODY}\n...(output truncated)`;
    expect(scrubSecrets(noted)).toBe("cat key.pem\n[redacted]\n...(output truncated)");
    const before = `(earlier output cut)\n${BODY}\nQ2==\n-----END PRIVATE KEY-----\ndone`;
    expect(scrubSecrets(before)).toBe("(earlier output cut)\n[redacted]\ndone");
    // A tool result as JSON: its line breaks are `\n` written out.
    const json = JSON.stringify({ output: `-----BEGIN PRIVATE KEY-----\n${BODY}\n${BODY}` });
    expect(scrubSecrets(json)).not.toContain("MIIEvQ");
  });

  it("redacts the whole of an inline value with a backslash or an unclosed quote", () => {
    expect(scrubSecrets("cd x && PASSWORD=ab\\cdsecret npm start")).toBe(
      "cd x && PASSWORD=[redacted] npm start",
    );
    expect(scrubSecrets('TOKEN="abc def npm start\nnext line')).toBe("TOKEN=[redacted]\nnext line");
    // An escaped quote that closes a JSON string stays.
    expect(scrubSecrets(JSON.stringify({ command: 'echo "API_KEY=abc"' }))).toBe(
      '{"command":"echo \\"API_KEY=[redacted]\\""}',
    );
  });

  it("redacts a cut-off key whose lines end in spaces, or that sits on one line", () => {
    expect(scrubSecrets(`${BEGIN}\n${BODY} \n${BODY}\t\n${BODY} `)).toBe("[redacted] ");
    expect(scrubSecrets(`${BEGIN} ${BODY} ${BODY}`)).toBe("[redacted]");
    expect(scrubSecrets(`${BODY} ${BODY} Q2== -----END PRIVATE KEY-----`)).toBe("[redacted]");
  });

  it("keeps the text that follows a cut-off key", () => {
    expect(scrubSecrets(`${BEGIN}\n${BODY}\nexit code 0\nnext`)).toBe("[redacted]\nexit code 0\nnext");
    expect(scrubSecrets(`key: |\n  ${BEGIN}\n  ${BODY}\nnext: 1`)).toBe("key: |\n  [redacted]\nnext: 1");
    // One word alone on the line right after the key could be its last line, so it goes too.
    expect(scrubSecrets(`${BEGIN}\n${BODY}\ndone\nok\nfine\nreally fine`)).toBe(
      "[redacted]\nok\nfine\nreally fine",
    );
    // The short last line of a key is still part of it.
    expect(scrubSecrets(`${BEGIN}\n${BODY}\nQ2==\nexit`)).toBe("[redacted]\nexit");
  });

  it("redacts the rest of the line when a quote after a credential name may open a value", () => {
    // Nothing says for certain that these quotes close a string, so the doubt redacts.
    expect(scrubSecrets("grep -rn 'API_KEY=' src && echo done")).toBe("grep -rn 'API_KEY=[redacted]");
    expect(scrubSecrets("if (arg.startsWith('--password=')) { run(arg); }")).toBe(
      "if (arg.startsWith('--password=[redacted]",
    );
    // In a structured value the loss stays inside the one string.
    expect(scrubValue({ command: "grep -rn 'API_KEY=' .", timeout: 5000 }, 4_000)).toBe(
      `{"command":"grep -rn 'API_KEY=[redacted]","timeout":5000}`,
    );
    // A quote that clearly opens a value has just that value redacted, an apostrophe before it or not.
    expect(scrubSecrets("Here's how: TOKEN='abc def' then run")).toBe("Here's how: TOKEN=[redacted] then run");
    expect(scrubSecrets(`echo "x" && TOKEN="a b" run`)).toBe(`echo "x" && TOKEN=[redacted] run`);
    expect(scrubSecrets(JSON.stringify({ command: 'DB_PASSWORD="hunter two" psql' }))).toBe(
      '{"command":"DB_PASSWORD=[redacted] psql"}',
    );
  });

  it("scrubs output of one long token per line without slowing down", () => {
    const text = Array.from({ length: 2_000 }, (_, index) =>
      (index.toString(16).padStart(8, "0") + "0123456789abcdef").repeat(2).slice(0, 40),
    ).join("\n");
    const started = performance.now();
    for (let run = 0; run < 5; run++) scrub(text, 16_000);
    expect(performance.now() - started).toBeLessThan(SLOW_PATH_MS);
  });

  it("redacts a credential that follows a quoted credential name on the same line", () => {
    expect(scrubSecrets('grep "API_KEY=" .env && PASSWORD=hunter2 psql -c "select 1"')).not.toContain("hunter2");
    expect(scrubSecrets("grep 'API_KEY=' .env; SECRET=abc123 run 'x'")).not.toContain("abc123");
    expect(scrubSecrets("grep 'API_KEY=' .env && SECRET=abc123 run")).toBe("grep 'API_KEY=[redacted]");
  });

  it("redacts a quoted value that is not closed on its line", () => {
    expect(scrubSecrets('cd app && API_KEY="sk_live_abc def')).toBe("cd app && API_KEY=[redacted]");
    expect(scrubSecrets("run && TOKEN='abcdef ghijkl")).toBe("run && TOKEN=[redacted]");
    expect(scrubSecrets('cd app && SECRET="line one\nline two" npm start')).toBe(
      "cd app && SECRET=[redacted] npm start",
    );
    expect(scrubValue({ command: 'cd app && API_KEY="sk_live_abc def' }, 4_000)).toBe(
      '{"command":"cd app && API_KEY=[redacted]"}',
    );
  });

  it("redacts a quoted value whatever it starts with and whatever quotes come before it", () => {
    const json = `{"note":"Don't forget","command":"PASSWORD=':s3cr3t!' ./run"}`;
    expect(scrubSecrets(json)).toBe(`{"note":"Don't forget","command":"PASSWORD=[redacted] ./run"}`);
    expect(scrubSecrets("it's fine: PASSWORD=' leading space pw' go")).toBe("it's fine: PASSWORD=[redacted] go");
  });

  it("redacts a cut-off key's short last line even when it looks like a word", () => {
    for (const last of ["abcdefgh", "QWERTYUI", "Abcdefgh"]) {
      expect(scrubSecrets(`${BEGIN}\n${BODY}\n${last}\nexit`)).toBe("[redacted]\nexit");
      expect(scrubSecrets(`${BODY}\n${last}\n-----END PRIVATE KEY-----`)).toBe("[redacted]");
    }
  });

  it("scrubs a long line of quoted credential names without slowing down", () => {
    const command = JSON.stringify({ command: 'grep "TOKEN=" . '.repeat(3_000) });
    expect(command.length).toBeGreaterThan(48_000);
    const started = performance.now();
    for (let run = 0; run < 3; run++) scrubSecrets(command);
    expect(performance.now() - started).toBeLessThan(SLOW_PATH_MS);
  });

  it("redacts a quoted secret that follows a quoted credential name on the same line", () => {
    expect(scrubSecrets("grep 'API_KEY=' .env; SECRET='abc123'")).toBe("grep 'API_KEY=[redacted]");
    expect(scrubSecrets('echo "PASSWORD=" && TOKEN="abc def" run')).toBe('echo "PASSWORD=[redacted]');
    expect(scrubSecrets("grep 'API_KEY=' x; SECRET='abc' # don't")).toBe("grep 'API_KEY=[redacted]");
    // A later apostrophe does not make the value's own quotes look like a closed string.
    expect(scrubSecrets(`TOKEN='abc' git commit -m "don't break"`)).toBe("TOKEN=[redacted]");
    expect(scrubSecrets(`cd x && TOKEN='abc' git commit -m "don't break"`)).toBe("cd x && TOKEN=[redacted]");
    const args = scrubValue({ command: "grep 'API_KEY=' . && PASSWORD='hunter2' run", cwd: "/app" }, 4_000);
    expect(args).toBe(`{"command":"grep 'API_KEY=[redacted]","cwd":"/app"}`);
  });

  it("redacts a quoted value that runs over several lines or starts with a space", () => {
    expect(scrubSecrets('PASSWORD=" leading space\nmore" x')).toBe("PASSWORD=[redacted]");
    expect(scrubSecrets('x && PASSWORD=" spacey secret')).toBe("x && PASSWORD=[redacted]");
    expect(scrubSecrets("run && SECRET='\nline two\nline three' && next")).toBe("run && SECRET=[redacted] && next");
  });

  it("keeps a word after a cut-off key that is not alone on its line", () => {
    expect(scrubSecrets(`${BEGIN}\n${BODY}\nok!\nnext`)).toBe("[redacted]\nok!\nnext");
    expect(scrubSecrets(`${BEGIN}\n${BODY}\ndone.\nnext`)).toBe("[redacted]\ndone.\nnext");
  });

  it("redacts a cut-off key's short last line at the end of a JSON string", () => {
    const output = `${BEGIN}\n${BODY}\nabcdefgh`;
    expect(scrubValue({ output }, 4_000)).toBe('{"output":"[redacted]"}');
    expect(scrubSecrets(JSON.stringify({ output }))).toBe('{"output":"[redacted]"}');
  });
});

describe("truncation", () => {
  it("scrubs only near the retained ends of large output", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const middle = "ordinary command output\n".repeat(500_000);
    const value = `start ${token}\n${middle}\n${token} end`;
    const first = scrub(value, 4_000);
    const last = scrubTail(value, 4_000);
    const label = scrubLine(value, 160);
    expect(first.startsWith("start [redacted]\n")).toBe(true);
    expect(first).toMatch(/more characters cut\]$/);
    expect(last).toMatch(/^\[… \d+ earlier characters cut\]/);
    expect(last.endsWith("[redacted] end")).toBe(true);
    expect(label).toMatch(/^start \[redacted\] .*…$/);
  });

  const log = "line of log output\n".repeat(90_000);

  it.each([
    {
      name: "an authorization header in the middle",
      value: log + "Authorization: Bearer synthetic-token-1234567890\n" + log,
      extra: 65_536,
    },
    {
      name: "a long JSON line",
      value: JSON.stringify({ output: "ordinary output ".repeat(150_000) }),
      extra: 1_048_576,
    },
  ])("bounds the work for $name", ({ value, extra }) => {
    const max = 4_000;
    const scrubbed = vi.spyOn(secrets, "scrubSecrets");
    try {
      expect(scrub(value, max)).toMatch(/more characters cut/);
      expect(scrubLine(value, max)).toMatch(/…$/);
      expect(scrubTail(value, max)).toMatch(/earlier characters cut/);
      expect(scrubbed).toHaveBeenCalled();
      for (const [input] of scrubbed.mock.calls) {
        expect(input.length).toBeLessThanOrEqual(max + extra);
      }
    } finally {
      scrubbed.mockRestore();
    }
  });

  it("keeps the end of a long single word with no credential prefix", () => {
    const value = "a".repeat(1_100_000) + "END";
    expect(scrubTail(value, 6)).toBe("[… 1099997 earlier characters cut]\naaaEND");
  });

  it("scrubs credentials near the end of minified JSON before keeping its tail", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const value = JSON.stringify({ records: Array(250_000).fill("ordinary"), password: "synthetic-value", token });
    const cut = scrubTail(value, 100);
    expect(cut).toMatch(/^\[… \d+ earlier characters cut\]/);
    expect(cut).toContain('"password":"[redacted]","token":"[redacted]"');
    expect(cut).not.toMatch(/synthetic-value|ghp_/);
  });

  it("keeps a safe prefix when a long credential could cross the tail boundary", () => {
    const value = `safe output ${"a".repeat(40_000)} PASSWORD="${"secret material ".repeat(90_000)}"`;
    const cut = scrubTail(value, 100);
    expect(cut).toMatch(/^safe output .*\n\[… \d+ more characters cut\]$/);
    expect(rescrub(cut, 100, "end")).toBe(cut);
    expect(cut).not.toContain("secret material");
  });

  it("keeps a safe prefix for JSON beyond the tail context limit", () => {
    const value = JSON.stringify({ password: "synthetic-value", output: "ordinary".repeat(750_000) });
    const cut = scrubTail(value, 100);
    expect(cut).toMatch(/^\{"password":"\[redacted\]","output":"ordinary.*\n\[… \d+ more characters cut\]$/);
    expect(cut).not.toContain("synthetic-value");
  });

  it.each([
    `ghp_${"a".repeat(80_000)}`,
    `{"password":"${"synthetic material ".repeat(4_300)}"}`,
    `Bearer ${"a".repeat(80_000)}`,
    `Basic ${" ".repeat(80_000)}${btoa("example:password")}`,
    `${BEGIN}\n${"MIIEow".repeat(14_000)}\n-----END PRIVATE KEY-----`,
  ])("agrees with full scrubbing across the window edge (%#)", (secret) => {
    const max = 100;
    const value = `before ${secret} after`;
    const clean = scrubSecrets(value);
    expect(clean).toContain("[redacted]");
    expect(scrub(value, max)).toBe(scrub(clean, max));
    expect(scrubTail(value, max)).toBe(scrubTail(clean, max));
    expect(scrubLine(value, max)).toBe(scrubLine(clean, max));
  });

  it("withholds a secret when its required context lies beyond the wider window", () => {
    const body = "MIIEow".repeat(190_000);
    const pem = `${BEGIN}\n${body}\n-----END PRIVATE KEY-----`;
    const withheld = "[… content withheld: unsafe to cut]";
    expect(scrub(pem, 100)).toBe(withheld);
    expect(scrubTail(pem, 100)).toBe(withheld);
    expect(scrubTail(`Bearer${" ".repeat(1_100_000)}synthetic-token-1234567890`, 100)).toBe(withheld);
    expect(rescrub(withheld, 12, "end")).toBe(withheld);
  });

  it("redacts secrets whose labels or key markers are outside the scrub window", () => {
    const body = "MIIEow".repeat(8_000);
    const pem = `${BEGIN}\n${body}\n-----END PRIVATE KEY-----`;
    expect(scrub(pem, 100)).toBe("[redacted]");
    expect(scrubTail(pem, 100)).toBe("[redacted]");
    expect(scrubTail(`password="${"secret ".repeat(8_000)}"`, 100)).not.toContain("secret");
    expect(scrubTail(`ghp_${"a".repeat(50_000)}`, 100)).toBe("[redacted]");
  });

  it("does not bring a partial multiline password into a label when whitespace collapses", () => {
    const value = `${" ".repeat(32_800)}PASSWORD="begin\nhidden\nend"${" filler".repeat(1_000)}`;
    expect(scrubLine(value, 100)).not.toContain("hidden");
  });

  it("never exposes a fragment when earlier redactions shrink a cut window", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64).concat("\n").repeat(252)}-----END PRIVATE KEY-----`;
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    for (let size = 65; size <= 120; size++) {
      const value = `${pem}\n${".".repeat(20)} ${token}`;
      for (const output of [scrub(value, size), scrubLine(value, size), scrubValue({ output: value }, size)]) {
        expect(output, `head cap ${size}`).not.toMatch(/ghp_|abcdefghijkl/);
      }
      const output = scrubTail(`${token} ${".".repeat(20)}\n${pem}`, size);
      expect(output, `tail cap ${size}`).not.toMatch(/0123456789|ghp_/);
    }
  });

  it("does not cut text again that was already cut to the cap", () => {
    const reply = `${"a".repeat(20_000)}THE-END`;
    const kept = scrubTail(reply, 16_000);
    expect(rescrub(kept, 16_000, "end")).toBe(kept);
    const args = scrub("b".repeat(6_000), 4_000);
    expect(rescrub(args, 4_000)).toBe(args);
    expect(rescrub("c".repeat(9_000), 4_000)).toBe(scrub("c".repeat(9_000), 4_000));
  });

  it("cuts text that is over the cap and was never cut, however little it is over", () => {
    const text = "d".repeat(4_010);
    expect(rescrub(text, 4_000)).toBe(scrub(text, 4_000));
    expect(rescrub(text, 4_000, "end")).toBe(scrubTail(text, 4_000));
    expect(rescrub("short", 4_000)).toBe("short");
  });
});

describe("credential shapes in tool content", () => {
  it.each([
    [["--token", "abc123secret"], '["--token","[redacted]"]'],
    [["curl", "-u", "bob:pw"], '["curl","-u","[redacted]"]'],
    [{ key: "X-Api-Key", value: "abc123secret" }, '{"key":"X-Api-Key","value":"[redacted]"}'],
    [{ key: "Content-Type", value: "application/json" }, '{"key":"Content-Type","value":"application/json"}'],
  ])("scrubs structured credentials in %j", (value, expected) => {
    expect(scrubValue(value, 4_000)).toBe(expected);
  });

  it("scrubs an unquoted credential field in an inline object literal", () => {
    expect(scrubSecrets('config = { password: "a password", retries: 3 }'))
      .toBe('config = { password: "[redacted]", retries: 3 }');
  });
});

describe("structured values", () => {
  it("scrubs each string of a structured value on its own, so JSON's quotes are never a command's", () => {
    for (const value of [
      { command: "grep -r TOKEN=", description: "find tokens" },
      { pattern: "API_KEY=", path: "src" },
      ["--password=", "next"],
    ]) {
      expect(scrubValue(value, 4_000)).toBe(JSON.stringify(value));
    }
    expect(scrubValue({ api_key: "abcd1234", name: "x", nested: { clientSecret: "hunter2" } }, 4_000)).toBe(
      '{"api_key":"[redacted]","name":"x","nested":{"clientSecret":"[redacted]"}}',
    );
    expect(scrubValue({ author: "Ada", max_tokens: "100", n: 3, ok: true, none: null }, 4_000)).toBe(
      '{"author":"Ada","max_tokens":"100","n":3,"ok":true,"none":null}',
    );
    expect(scrubValue("plain TOKEN=abc text", 4_000)).toBe("plain TOKEN=[redacted] text");
    expect(scrubValue(undefined, 4_000)).toBe("");
    // The same rule for text that is JSON, as a provider's message content is.
    const messages = JSON.stringify([{ role: "user", content: "run grep 'API_KEY=' src", id: 7 }]);
    expect(scrubText(messages, 8_000)).toBe(
      `[{"role":"user","content":"run grep 'API_KEY=[redacted]","id":7}]`,
    );
    expect(scrubText("{not json TOKEN=abc", 8_000)).toBe("{not json TOKEN=[redacted]");
  });

  it("caps a structured value with the true size of the cut, and leaves it alone on its way out", () => {
    const args = scrubValue({ query: "q".repeat(6_000) }, 4_000);
    expect(args).toMatch(/\[… 2012 more characters cut\]$/);
    expect(recap(args, 4_000)).toBe(args);
    const json = `{"pattern":"API_KEY=","path":"src"}`;
    expect(recap(json, 4_000)).toBe(json);
    expect(recap("x".repeat(4_010), 4_000)).toBe(`${"x".repeat(4_000)}\n[… 10 more characters cut]`);
    // A secret past the cut is scrubbed before the cut, not split by it.
    const token = `ghp_${"a".repeat(36)}`;
    expect(scrubValue({ a: "x".repeat(3_980), b: token }, 4_000)).not.toContain("ghp_aaaa");
  });

  it("rescrubText keeps existing cut markers while scrubbing fresh text and valid JSON", () => {
    const plainCut = scrubText("a".repeat(13_000), 8_000);
    expect(plainCut).toBe(`${"a".repeat(8_000)}\n[… 5000 more characters cut]`);
    expect(rescrubText(plainCut, 8_000)).toBe(plainCut);

    const rawJson = JSON.stringify([{ role: "user", content: "b".repeat(13_000) }]);
    const jsonCut = scrubText(rawJson, 8_000);
    expect(jsonCut).toMatch(/\[… \d+ more characters cut\]$/);
    expect(rescrubText(jsonCut, 8_000)).toBe(jsonCut);

    const freshLong = `token ghp_abcdefghijklmnopqrstuvwxyz0123 ${"c".repeat(10_000)}`;
    expect(rescrubText(freshLong, 8_000)).toBe(scrub(freshLong, 8_000));

    const freshJson = JSON.stringify({ api_key: "abcd1234", text: "ok" });
    expect(rescrubText(freshJson, 8_000)).toBe('{"api_key":"[redacted]","text":"ok"}');

    expect(rescrubText("postgres://admin:hunter2@db.internal/app", 8_000)).toBe(
      scrub("postgres://admin:hunter2@db.internal/app", 8_000),
    );
  });
});

describe("syntheticSpans", () => {
  const NOW = 1_800_000_000_000;
  const { traceId, spans } = syntheticSpans(NOW, "nonce");
  const byKey = (key: string) => {
    const found = spans.find((s) => s.spanId === spanIdFor(`test/nonce/${key}`));
    if (!found) throw new Error(`missing synthetic span ${key}`);
    return found;
  };
  const root = byKey("turn");
  const chat0 = byKey("chat:0");
  const chat1 = byKey("chat:1");
  const tool = byKey("tool");
  const helper = byKey("helper");
  const child = byKey("child");
  const childChat = byKey("child/chat:0");
  const wake = byKey("wake");
  const wakeTool = byKey("wake/tool");
  const linked = byKey("linked");
  const hasUsage = (s: (typeof spans)[number]) => s.attributes.some((a) => a.key.startsWith("gen_ai.usage."));

  it("puts input messages on the first chat span and output messages with usage on the last", () => {
    expect(attr(chat0, "gen_ai.input.messages")).toBeTypeOf("string");
    expect(attr(chat0, "gen_ai.output.messages")).toBeUndefined();
    expect(hasUsage(chat0)).toBe(false);

    expect(attr(chat1, "gen_ai.output.messages")).toBeTypeOf("string");
    expect(attr(chat1, "gen_ai.usage.input_tokens")).toBe(1_200);
    expect(attr(chat1, "gen_ai.usage.cache_read.input_tokens")).toBe(1_000);
    expect(attr(chat1, "gen_ai.usage.output_tokens")).toBe(80);
    expect(attr(chat1, "gen_ai.usage.total_tokens")).toBe(1_280);
    expect(attr(chat1, "gen_ai.input.messages")).toBeUndefined();
  });

  it("sets bb.agent.role on invoke_agent spans only and gen_ai.response.model on root and chat spans", () => {
    expect(root.name).toBe("invoke_agent bb-sentry-traces-test");
    expect(attr(root, "bb.agent.role")).toBe("turn");
    expect(attr(root, "gen_ai.response.model")).toBe("claude-sonnet-4-5");

    expect(helper.name).toBe("invoke_agent bb-sentry-traces-test-helper");
    expect(attr(helper, "gen_ai.agent.name")).toBe("bb-sentry-traces-test-helper");
    expect(attr(helper, "bb.agent.role")).toBe("subagent");
    expect(attr(helper, "gen_ai.response.model")).toBeUndefined();

    expect(attr(chat0, "gen_ai.response.model")).toBe("claude-sonnet-4-5");
    expect(attr(chat1, "gen_ai.response.model")).toBe("claude-sonnet-4-5");

    const nonAgent = spans.filter((s) => !s.name.startsWith("invoke_agent "));
    expect(nonAgent).toHaveLength(8);
    for (const s of nonAgent) {
      expect(attr(s, "bb.agent.role"), s.name).toBeUndefined();
    }
  });

  it("puts the turn a person started, the thread it spawned and the wake-up turn in one trace", () => {
    expect(root.traceId).toBe(traceId);
    expect(root.parentSpanId).toBeUndefined();
    const inTrace = spans.filter((s) => s.traceId === traceId);
    expect(inTrace).toHaveLength(spans.length - 1);
    expect(inTrace.filter((s) => s.parentSpanId === undefined)).toEqual([root]);

    // The spawned thread's turn hangs under the call that spawned it, as its own conversation.
    expect(child.name).toBe("invoke_agent bb-sentry-traces-test-child");
    expect(child.traceId).toBe(traceId);
    expect(child.parentSpanId).toBe(tool.spanId);
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(attr(child, "gen_ai.conversation.id")).toBe("bb-sentry-traces-test-nonce-child");
    expect(childChat.parentSpanId).toBe(child.spanId);
    expect(attr(childChat, "gen_ai.conversation.id")).toBe("bb-sentry-traces-test-nonce-child");

    // The wake-up turn is the first thread's again, under the turn the person started.
    expect(wake.name).toBe("invoke_agent bb-sentry-traces-test");
    expect(wake.traceId).toBe(traceId);
    expect(wake.parentSpanId).toBe(root.spanId);
    expect(attr(wake, "gen_ai.conversation.id")).toBe(attr(root, "gen_ai.conversation.id"));
    expect(byKey("wake/chat:0").parentSpanId).toBe(wake.spanId);
    expect(wakeTool.parentSpanId).toBe(wake.spanId);
    expect(byKey("wake/chat:1").parentSpanId).toBe(wake.spanId);
  });

  it("lets the spawned thread's turn outlive the root, and starts the wake-up turn after it", () => {
    const at = (value: string) => BigInt(value);
    expect(at(child.startTimeUnixNano)).toBeGreaterThan(at(tool.startTimeUnixNano));
    expect(at(child.startTimeUnixNano)).toBeLessThan(at(tool.endTimeUnixNano));
    expect(at(child.endTimeUnixNano)).toBeGreaterThan(at(root.endTimeUnixNano));
    expect(at(wake.startTimeUnixNano)).toBeGreaterThan(at(child.endTimeUnixNano));

    const now = BigInt(NOW) * 1_000_000n;
    for (const s of spans) {
      expect(at(s.startTimeUnixNano), s.name).toBeLessThanOrEqual(at(s.endTimeUnixNano));
      expect(at(s.endTimeUnixNano), s.name).toBeLessThanOrEqual(now);
    }
  });

  it("says why each turn is where it is, on every span of the turn", () => {
    const causes = (turnKey: string) => {
      const ids = new Set([spanIdFor(`test/nonce/${turnKey}`)]);
      // Spans are listed parent first, so one pass finds a turn's whole subtree but not a nested turn's.
      const own = spans.filter((s) => {
        const isTurn = s.spanId === spanIdFor(`test/nonce/${turnKey}`);
        const nested = attr(s, "bb.agent.role") === "turn" && !isTurn;
        if (!isTurn && (nested || !s.parentSpanId || !ids.has(s.parentSpanId))) return false;
        ids.add(s.spanId);
        return true;
      });
      return own.map((s) => attr(s, "bb.turn.cause"));
    };
    expect(causes("turn")).toEqual(Array.from({ length: 6 }, () => "user"));
    expect(causes("child")).toEqual(["spawn", "spawn"]);
    expect(causes("wake")).toEqual(Array.from({ length: 4 }, () => "system"));
    expect(attr(linked, "bb.turn.cause")).toBeUndefined();
    for (const s of spans) {
      expect(attr(s, "bb.trace.root_thread_id"), s.name).toBeUndefined();
    }
  });

  it("counts usage once in each turn", () => {
    const withUsage = spans.filter(hasUsage).map((s) => s.spanId);
    expect(withUsage).toEqual([chat1.spanId, childChat.spanId, byKey("wake/chat:1").spanId]);
  });

  it("links only the call and the turn that are in different traces, both ways", () => {
    expect(linked.traceId).not.toBe(traceId);
    expect(linked.parentSpanId).toBeUndefined();
    expect(wakeTool.links).toEqual([
      {
        traceId: linked.traceId,
        spanId: linked.spanId,
        attributes: [{ key: "sentry.link.type", value: { stringValue: "spawned_thread" } }],
        flags: 0x101,
      },
    ]);
    expect(linked.links).toEqual([
      {
        traceId: wakeTool.traceId,
        spanId: wakeTool.spanId,
        attributes: [{ key: "sentry.link.type", value: { stringValue: "spawn_origin" } }],
        flags: 0x101,
      },
    ]);
    expect(attr(linked, "gen_ai.conversation.id")).toBe("bb-sentry-traces-test-nonce-linked");
    const others = spans.filter((s) => s !== wakeTool && s !== linked);
    for (const s of others) {
      expect(s.links ?? [], s.name).toEqual([]);
    }
  });

  it("marks every span as synthetic", () => {
    expect(spans).toHaveLength(13);
    for (const s of spans) {
      expect(attr(s, "bb.synthetic"), s.name).toBe(true);
    }
  });
});

describe("sendSpans", () => {
  const target = (() => {
    const parsed = parseDsn(DSN);
    if (!parsed.ok) throw new Error("bad test DSN");
    return parsed.target;
  })();
  const { spans } = syntheticSpans(1_800_000_000_000, "t");

  it("posts JSON with the DSN's key and reports what it sent", async () => {
    const { fetchImpl, sent } = fakeFetch();
    const result = await sendSpans(target, spans, { pluginVersion: "1", environment: "dev" }, fetchImpl);
    expect(result).toMatchObject({ ok: true, spans: spans.length });
    expect(sent).toHaveLength(1);
    const request = itemAt(sent, 0);
    expect(request.url).toBe(target.endpoint);
    expect(request.headers).toEqual({
      "content-type": "application/json",
      "x-sentry-auth": target.authHeader,
    });
    expect(itemAt(request.body.resourceSpans, 0).resource.attributes).toContainEqual({
      key: "deployment.environment.name",
      value: { stringValue: "dev" },
    });
  });

  it("splits a large export into several requests", async () => {
    const { fetchImpl, sent } = fakeFetch();
    const many = Array.from({ length: MAX_SPANS_PER_REQUEST + 5 }, () => itemAt(spans, 0));
    const result = await sendSpans(target, many, { pluginVersion: "1" }, fetchImpl);
    expect(result.spans).toBe(many.length);
    expect(sent.map((request) => request.spans.length)).toEqual([MAX_SPANS_PER_REQUEST, 5]);
  });

  it("stops a multi-request send when its shared deadline expires", async () => {
    const controller = new AbortController();
    const { fetchImpl, sent } = fakeFetch(() => {
      controller.abort();
      return 200;
    });
    const many = Array.from({ length: MAX_SPANS_PER_REQUEST + 1 }, () => itemAt(spans, 0));
    const result = await sendSpans(target, many, { pluginVersion: "1" }, fetchImpl, controller.signal);
    expect(result).toMatchObject({ ok: false, retryable: true, spans: MAX_SPANS_PER_REQUEST });
    expect(sent).toHaveLength(1);
  });

  it("marks a rejected key as not worth retrying, and an outage as retryable", async () => {
    const rejected = await sendSpans(target, spans, { pluginVersion: "1" }, fakeFetch(() => 401).fetchImpl);
    expect(rejected).toMatchObject({ ok: false, status: 401, retryable: false });
    const down = await sendSpans(target, spans, { pluginVersion: "1" }, fakeFetch(() => 503).fetchImpl);
    expect(down).toMatchObject({ ok: false, status: 503, retryable: true });
    const offline = await sendSpans(
      target,
      spans,
      { pluginVersion: "1" },
      fakeFetch(() => new Error("ECONNREFUSED")).fetchImpl,
    );
    expect(offline).toMatchObject({ ok: false, status: null, retryable: true });
    expect(offline.message).not.toContain("0123456789abcdef");
  });

  it.each([408, 425])("retries HTTP %s", async (status) => {
    const result = await sendSpans(target, spans, { pluginVersion: "1" }, async () => new Response(null, { status }));
    expect(result).toMatchObject({ status, retryable: true, payloadRejected: false });
  });

  it.each([
    { partialSuccess: { rejectedSpans: "2", errorMessage: target.authHeader } },
    { partial_success: { rejected_spans: 2, error_message: target.authHeader } },
  ])("counts only accepted spans on partial success and does not retry the batch", async (body) => {
    const result = await sendSpans(target, spans, { pluginVersion: "1" }, async () => Response.json(body));
    expect(result).toMatchObject({ ok: false, spans: spans.length - 2, retryable: false, payloadRejected: true });
    expect(result.message).not.toContain(target.authHeader);
  });

  it("counts a partial-success warning with zero rejected spans as sent", async () => {
    const result = await sendSpans(target, spans, { pluginVersion: "1" }, async () =>
      Response.json({ partialSuccess: { rejectedSpans: "0", errorMessage: "warning" } }),
    );
    expect(result).toMatchObject({ ok: true, spans: spans.length });
  });

  it.each(["120", "Tue, 14 Nov 2023 22:15:20 GMT"])("reads Retry-After (%s) on HTTP 429", async (retryAfter) => {
    const result = await sendSpans(target, spans, { pluginVersion: "1" }, async () =>
      new Response(null, { status: 429, headers: { "retry-after": retryAfter } }),
      undefined,
      () => 1_700_000_000_000,
    );
    expect(result).toMatchObject({ retryable: true, retryAfterMs: 120_000 });
  });

  it("omits a reflected DSN key from transport errors and HTTP diagnostics", async () => {
    const key = "0123456789abcdef0123456789abcdef";
    const reflected = await sendSpans(target, spans, { pluginVersion: "1" }, async () =>
      new Response(`Invalid sentry_key=${key}`, { status: 401 }),
    );
    const failed = await sendSpans(target, spans, { pluginVersion: "1" }, () =>
      Promise.reject(new Error(`Invalid header ${target.authHeader}`)),
    );
    expect(reflected.message).not.toContain(key);
    expect(failed.message).not.toContain(key);
  });

  it("keeps the shortened HTTP error body valid Unicode", async () => {
    const result = await sendSpans(target, spans, { pluginVersion: "1" }, async () =>
      new Response(`${"a".repeat(199)}😀`, { status: 403 }),
    );
    expect(result.message).toMatch(/a{199}$/u);
  });

  it("splits requests by size as well as by count", () => {
    const big = (index: number) =>
      otlpSpan({
        traceId: traceIdFor("t"),
        spanId: spanIdFor(`s${index}`),
        name: "big",
        start: 0,
        end: 1,
        attributes: { blob: "x".repeat(30_000) },
      });
    const spans = Array.from({ length: 200 }, (_, index) => big(index));
    const split = batches(spans);
    expect(split.flat()).toEqual(spans);
    for (const batch of split) {
      expect(batch.length).toBeLessThanOrEqual(MAX_SPANS_PER_REQUEST);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_REQUEST_BYTES + 1_000);
    }
    expect(split.length).toBeGreaterThan(1);
  });
});

describe("TraceBuilder", () => {
  it("keeps a queued thread-scoped accept across an unseen subagent completion", () => {
    const history = new History();
    history.request("req", "prompt", "gpt-5");
    const request = itemAt(history.events, 0);
    history.push("turn/input/accepted", { clientRequestId: "req" });
    history.complete("subagent").start("t1").complete("t1");

    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(itemAt(builder.snapshot(), 0)).toMatchObject({
      requestSeq: request.seq,
      requestedAt: request.createdAt,
      model: "gpt-5",
    });
  });

  it("scrubs steered prompts and caps their combined input", () => {
    const history = new History();
    const secret = "sk-proj-abc123XYZ".repeat(4);
    history.request("first", "initial input").start("t1", "first");
    history.request("steer", `OPENAI_API_KEY=${secret}\n${"😀".repeat(MAX_INPUT)}`);
    history.push("turn/input/accepted", { clientRequestId: "steer" }, "t1");
    const withContent = new TraceBuilder({ content: true });
    withContent.apply(history.events);
    const input = itemAt(withContent.snapshot(), 0).input!;
    expect(input).toContain("initial input\n\nOPENAI_API_KEY=[redacted]");
    expect(input).not.toContain(secret);
    expect(input).toMatch(/more characters cut\]$/);
    expect(input.length).toBeLessThan(MAX_INPUT + 64);
    expect(input).not.toMatch(/[\uD800-\uDFFF]/u);

    const withoutContent = new TraceBuilder({ content: false });
    withoutContent.apply(history.events);
    expect(itemAt(withoutContent.snapshot(), 0).input).toBeNull();
    expect(withoutContent.earliestRequestToResume(0)).toBeNull();
  });

  it("keeps repeated item IDs separate across turns without changing their span IDs", () => {
    const history = new History();
    history.start("t1");
    history.item("t1", { type: "commandExecution", id: "call_0", command: "ls" });
    history.complete("t1").start("t2");
    history.item("t2", { type: "commandExecution", id: "call_0", command: "git status" });
    history.complete("t2");
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(builder.snapshot().map((turn) => turn.spans.map((span) => [span.id, span.program?.name])))
      .toEqual([[["call_0", "ls"]], [["call_0", "git"]]]);
  });

  it("closes an item whose completion still says pending", () => {
    const history = new History();
    history.start("t1");
    history.item("t1", { type: "commandExecution", id: "call_0", command: "ls" }, 20, { status: "pending" });
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(itemAt(itemAt(builder.snapshot(), 0).spans, 0)).toMatchObject({
      end: history.events.at(-1)!.createdAt,
      status: "completed",
    });
  });

  it("treats inherited object keys in item types as tools", () => {
    const history = new History();
    history.start("t1").item("t1", { type: "constructor", id: "call_0" }).complete("t1");
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(itemAt(builder.snapshot(), 0)).toMatchObject({
      activity: [],
      spans: [{ kind: "tool", id: "call_0" }],
    });
  });

  it("keeps a subagent turn's context window, model and fallback off the turn that started it", () => {
    const history = new History();
    const snapshot = (usedTokens: number, model: string) => ({
      contextWindowUsage: { snapshot: { usedTokens, contextWindowTokens: 200_000, model } },
    });
    history.start("t1");
    history.push("thread/contextWindowUsage/updated", snapshot(150_000, "claude-opus-5-5"), "t1");
    history.push("item/started", { item: { type: "toolCall", id: "c1", tool: "spawn_agent", status: "pending" } }, "t1");
    history.push("turn/started", { parentToolCallId: "c1" }, "sub");
    history.push("thread/contextWindowUsage/updated", snapshot(5_000, "claude-haiku-4-5"), "sub");
    history.push("provider/modelFallback", { fallbackModel: "claude-sonnet-5", reason: "overloaded" }, "sub");
    history.push("provider/rateLimits/updated", { rateLimits: { status: "warning" } }, "sub");
    history.complete("sub");
    history.push("item/completed", { item: { type: "toolCall", id: "c1", tool: "spawn_agent", status: "completed" } }, "t1");
    history.complete("t1");
    history.start("t2");
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const [t1, t2] = builder.snapshot(history.now);
    expect(t1).toMatchObject({
      model: "claude-opus-5-5",
      context: { usedTokens: 150_000, windowTokens: 200_000 },
      fallback: null,
      // A rate limit is the account's, whichever agent ran into it.
      rateLimit: { status: "warning" },
    });
    expect(t2?.model).toBe("claude-opus-5-5");
  });

  it("folds a turn with its model, calls and timing", () => {
    const history = new History();
    history.turn();
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const turn = itemAt(builder.snapshot(history.now), 0);
    expect(turn).toMatchObject({
      id: "turn-1",
      index: 1,
      model: "claude-fable-5-2",
      reasoningLevel: "high",
      serviceTier: "default",
      status: "completed",
      input: null,
      replies: [],
      thoughts: [],
    });
    expect(turn.spans.map((span) => [span.kind, span.toolName, span.status])).toEqual([
      ["command", "shell", "completed"],
      ["tool", "mcp__docs__search", "completed"],
      ["read", "Read", "completed"],
    ]);
    expect(itemAt(turn.spans, 0).exitCode).toBe(0);
    expect(turn.activity.map((activity) => activity.kind)).toEqual(["thinking", "writing"]);
    expect(modelStretches(turn, history.now).length).toBeGreaterThan(1);
  });

  it("keeps nothing the user or model wrote when content is off", () => {
    const history = new History();
    history.turn();
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const kept = JSON.stringify(builder.snapshot(history.now));
    for (const secret of Object.values(SECRETS)) expect(kept).not.toContain(secret);
  });

  it("keeps the prompt, replies, arguments and outputs when content is on", () => {
    const history = new History();
    history.turn();
    const builder = new TraceBuilder({ content: true });
    builder.apply(history.events);
    const turn = itemAt(builder.snapshot(history.now), 0);
    expect(turn.input).toBe(SECRETS.prompt);
    expect(turn.replies).toEqual([{ at: expect.any(Number) as number, text: SECRETS.reply }]);
    expect(turn.thoughts).toEqual([{ at: expect.any(Number) as number, text: SECRETS.thought }]);
    expect(itemAt(turn.spans, 0)).toMatchObject({
      toolName: "shell",
      args: "deploy-acme-prod.sh --token [redacted]",
      result: SECRETS.output,
    });
    expect(itemAt(turn.spans, 1)).toMatchObject({
      args: JSON.stringify({ query: SECRETS.toolArg }),
      result: SECRETS.toolResult,
    });
  });

  it("nests a subagent's calls under it and marks failures", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push(
      "item/started",
      {
        item: {
          type: "toolCall",
          id: "agent-1",
          tool: "Agent",
          arguments: { description: SECRETS.label, subagent_type: "Explore" },
          status: "pending",
        },
      },
      "turn-1",
    );
    history.push("turn/started", { parentToolCallId: "agent-1" }, "sub-turn");
    history.item(
      "sub-turn",
      { type: "commandExecution", id: "sub-cmd", command: "false" },
      200,
      { status: "failed", exitCode: 1, error: SECRETS.toolError },
    );
    history.push("turn/completed", { status: "completed" }, "sub-turn");
    history.push(
      "item/completed",
      { item: { type: "toolCall", id: "agent-1", tool: "Agent", arguments: {}, status: "completed" } },
      "turn-1",
    );
    history.complete("turn-1", "failed", "overloaded");

    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const turns = builder.snapshot(history.now);
    expect(turns).toHaveLength(1);
    const turnSpans = itemAt(turns, 0).spans;
    const agent = itemAt(turnSpans, 0);
    const command = itemAt(turnSpans, 1);
    // The kind of agent is kept; the task it was given is not.
    expect(agent).toMatchObject({
      kind: "subagent",
      toolName: "Agent",
      agent: "Explore",
      detail: "",
    });
    expect(agent.callEnd).toBeGreaterThan(agent.start);
    expect(JSON.stringify(turns)).not.toContain(SECRETS.label);
    expect(command).toMatchObject({
      parentId: "agent-1",
      status: "failed",
      exitCode: 1,
      errorType: "tool_error",
      error: null,
    });
    expect(turns[0]).toMatchObject({ status: "failed", error: "overloaded" });
  });

  it("refuses free text as a subagent's kind", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.item("turn-1", {
      type: "toolCall",
      id: "agent-1",
      tool: "Task",
      arguments: { subagent_type: `do ${SECRETS.label} now` },
    });
    history.complete("turn-1");
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(itemAt(itemAt(builder.snapshot(history.now), 0).spans, 0)).toMatchObject({
      toolName: "Task",
      agent: "subagent",
    });
  });

  it("continues numbering from an offset and reports a prompt no turn accepted yet", () => {
    const history = new History();
    history.turn();
    history.request("queued");
    const builder = new TraceBuilder({ content: false, indexOffset: 4 });
    builder.apply(history.events);
    expect(itemAt(builder.snapshot(history.now), 0).index).toBe(5);
    const queued = history.events.at(-1)!;
    expect(builder.earliestRequestToResume(0)).toBe(queued.seq);
    expect(builder.earliestRequestToResume(queued.createdAt + 1)).toBeNull();
  });

  it("does not let detached subagent turns become active, absorb thread events, or skew startup", () => {
    const history = new History();
    history.push("turn/started", { parentToolCallId: "missing-1" }, "sub-1");
    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    expect(builder.runningTurn).toBeNull();
    expect(builder.isRunning("sub-1")).toBe(false);

    history.push("provider/error", { message: "overloaded_error" });
    history.push("thread/contextWindowUsage/updated", {
      contextWindowUsage: { usedTokens: 500, modelContextWindow: 1_000 },
    });
    history.push("provider/rateLimits/updated", { rateLimits: { status: "warning" } });
    history.push("provider/modelFallback", { fallbackModel: "claude-sonnet-5", reason: "overloaded" });
    history.push("turn/started", { parentToolCallId: "missing-2" }, "sub-2");
    history.item("sub-2", { type: "commandExecution", id: "sub2-cmd", command: "ls" }, 50);
    builder.apply(history.events);
    expect(builder.runningTurn).toBeNull();

    const requestedAt = history.now;
    history.request("req-1");
    history.wait(1_000);
    history.complete("sub-1");
    history.complete("sub-2");
    history.wait(100);
    const startedAt = history.now;
    history.start("turn-1", "req-1");
    builder.apply(history.events);
    expect(builder.runningTurn).toBe("turn-1");
    expect(builder.isRunning("turn-1")).toBe(true);

    history.complete("turn-1");
    builder.apply(history.events);
    expect(builder.runningTurn).toBeNull();

    const turns = builder.snapshot(history.now);
    expect(turns.map((turn) => [turn.id, turn.index])).toEqual([["turn-1", 1]]);
    const turn1 = itemAt(turns, 0);
    expect(turn1).toMatchObject({
      context: null,
      rateLimit: null,
      fallback: null,
    });
    expect(turn1.spans).toHaveLength(1);
    expect(itemAt(turn1.spans, 0)).toMatchObject({
      id: "startup:turn-1",
      kind: "startup",
      start: requestedAt,
      end: startedAt,
    });
    expect(turn1.start).toBe(requestedAt);
  });

  it("ignores a detached subagent's completion when bounding a queued turn's startup after an earlier turn", () => {
    const history = new History();
    history.request("req-0").start("turn-0", "req-0");
    history.wait(200);
    const turn0End = history.now;
    history.complete("turn-0");
    // Prompt queued right as turn-0 ended, while a detached subagent finishes much later.
    const requestedAt = history.now;
    history.request("req-1");
    history.push("turn/started", { parentToolCallId: "missing-1" }, "sub-1");
    history.wait(2_000);
    history.complete("sub-1");
    history.wait(200);
    const startedAt = history.now;
    history.start("turn-1", "req-1").complete("turn-1");

    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const turns = builder.snapshot(history.now);
    const turn1 = itemAt(turns, 1);
    expect(turn1.id).toBe("turn-1");
    expect(itemAt(turn1.spans, 0)).toMatchObject({
      id: "startup:turn-1",
      kind: "startup",
      start: Math.max(requestedAt, turn0End),
      end: startedAt,
    });
  });

  it("deduplicates repeated item/completed events for replies and thoughts by item id", () => {
    const history = new History();
    history.request("req-1").start("turn-1", "req-1");
    history.push("item/started", { item: { type: "reasoning", id: "r1", summary: [], content: [] } }, "turn-1");
    history.push("item/completed", { item: { type: "reasoning", id: "r1", summary: [], content: ["draft thought"] } }, "turn-1");
    const r1UpdatedAt = history.now;
    history.push("item/completed", { item: { type: "reasoning", id: "r1", summary: [], content: ["final thought"] } }, "turn-1");
    const r2At = history.now;
    history.push("item/completed", { item: { type: "reasoning", id: "r2", summary: [], content: ["second thought"] } }, "turn-1");

    history.push("item/started", { item: { type: "agentMessage", id: "m1", text: "" } }, "turn-1");
    history.push("item/completed", { item: { type: "agentMessage", id: "m1", text: "draft reply" } }, "turn-1");
    const m1UpdatedAt = history.now;
    history.push("item/completed", { item: { type: "agentMessage", id: "m1", text: "final reply" } }, "turn-1");
    const m2At = history.now;
    history.push("item/completed", { item: { type: "agentMessage", id: "m2", text: "second reply" } }, "turn-1");
    history.complete("turn-1");

    const withContent = new TraceBuilder({ content: true });
    withContent.apply(history.events);
    const turn = itemAt(withContent.snapshot(history.now), 0);
    expect(turn.thoughts).toEqual([
      { at: r1UpdatedAt, text: "final thought" },
      { at: r2At, text: "second thought" },
    ]);
    expect(turn.replies).toEqual([
      { at: m1UpdatedAt, text: "final reply" },
      { at: m2At, text: "second reply" },
    ]);

    const withoutContent = new TraceBuilder({ content: false });
    withoutContent.apply(history.events);
    const redacted = itemAt(withoutContent.snapshot(history.now), 0);
    expect(redacted.thoughts).toEqual([]);
    expect(redacted.replies).toEqual([]);
  });

  it.each([
    ["local_agent", "item/started"],
    ["local_subagent", "item/started"],
    ["local_agent", "item/backgroundTask/progress"],
    ["local_subagent", "item/backgroundTask/progress"],
  ] as const)(
    "completes a %s backgroundTask (%s) when later events omit parentToolCallId and taskType",
    (taskType, startEvent) => {
      const history = new History();
      history.request("req-1").start("t1", "req-1");
      history.push(
        "item/started",
        { item: { type: "toolCall", id: "agent-1", tool: "Agent", arguments: { subagent_type: "Explore" }, status: "pending" } },
        "t1",
      );
      history.push(
        startEvent,
        { item: { type: "backgroundTask", id: "task-1", taskType, parentToolCallId: "agent-1", status: "pending" } },
        "t1",
      );
      history.push(
        "item/completed",
        { item: { type: "toolCall", id: "agent-1", tool: "Agent", arguments: {}, status: "completed" } },
        "t1",
      );
      history.complete("t1");
      history.wait(5_000);
      history.push("item/backgroundTask/progress", {
        item: { type: "backgroundTask", id: "task-1", status: "pending", usage: { totalTokens: 800 } },
      });
      history.wait(5_000);
      const completedAt = history.now;
      history.push("item/backgroundTask/completed", {
        item: { type: "backgroundTask", id: "task-1", status: "completed", usage: { totalTokens: 1_500 } },
      });

      const builder = new TraceBuilder({ content: false });
      builder.apply(history.events);
      const turn = itemAt(builder.snapshot(history.now), 0);
      expect(turn.spans).toHaveLength(1);
      expect(itemAt(turn.spans, 0)).toMatchObject({
        id: "agent-1",
        kind: "subagent",
        background: true,
        status: "completed",
        end: completedAt,
        tokens: 1_500,
      });
    },
  );

  it("keeps a non-agent backgroundTask as its own background span without promoting its command", () => {
    const history = new History();
    history.request("req-1").start("t1", "req-1");
    history.push("item/started", { item: { type: "commandExecution", id: "cmd-1", command: "npm run dev", status: "pending" } }, "t1");
    history.push(
      "item/started",
      { item: { type: "backgroundTask", id: "bg-1", taskType: "local_bash", parentToolCallId: "cmd-1", status: "pending" } },
      "t1",
    );
    history.push("item/completed", { item: { type: "commandExecution", id: "cmd-1", command: "npm run dev", status: "completed" } }, "t1");
    history.complete("t1");
    history.wait(1_000);
    const doneAt = history.now;
    history.push("item/backgroundTask/completed", { item: { type: "backgroundTask", id: "bg-1", status: "completed" } });

    const builder = new TraceBuilder({ content: false });
    builder.apply(history.events);
    const turn = itemAt(builder.snapshot(history.now), 0);
    expect(turn.spans.find((span) => span.id === "cmd-1")).toMatchObject({ kind: "command" });
    expect(turn.spans.find((span) => span.id === "bg-1")).toMatchObject({
      kind: "background",
      parentId: null,
      status: "completed",
      end: doneAt,
    });
  });
});

describe("export stats", () => {
  it("counts every success when many land at once", async () => {
    // Storage that yields between a read and a write, as a real one does.
    const rows = new Map<string, string>();
    const later = () => new Promise((resolve) => setTimeout(resolve, 0));
    const kv = {
      get: async <T>(key: string) => {
        await later();
        const raw = rows.get(key);
        return raw === undefined ? undefined : (JSON.parse(raw) as T);
      },
      set: async (key: string, value: unknown) => {
        await later();
        rows.set(key, JSON.stringify(value));
      },
      delete: async (key: string) => void rows.delete(key),
      list: async (prefix?: string) => [...rows.keys()].filter((key) => !prefix || key.startsWith(prefix)),
    };
    const log = { debug: () => undefined, warn: () => undefined, info: () => undefined, error: () => undefined };
    const exporter = new Exporter({
      bb: { sdk: {}, log, storage: { kv } } as never,
      settings: async () => ({ dsn: DSN, enabled: true, captureContent: false, environment: "", providers: [] }),
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        index % 2 === 0 ? exporter.recordSuccess({ turns: 1, spans: 3 }) : exporter.recordFailure("nope"),
      ),
    );
    const stats = await exporter.stats();
    expect(stats.turnsSent).toBe(10);
    expect(stats.spansSent).toBe(30);
    expect(stats.failures).toBe(10);
  });
});
describe("turn dimensions and rollups", () => {
  const T = 1_800_000_000_000;
  const thread: ThreadInfo = {
    id: "thr_roll",
    title: null,
    projectId: "proj_1",
    providerId: "claude-code",
    parentThreadId: null,
    sourceThreadId: null,
    lifecycleOwnerThreadId: null,
    originKind: "plugin",
    originPluginId: null,
    visibility: "hidden",
    environmentId: null,
    hostId: null,
    isWorktree: null,
    environmentProviderId: null,
    workspaceKind: null,
    branch: null,
  };
  const span = (id: string, kind: Span["kind"], from: number, to: number, more: Partial<Span> = {}): Span => ({
    id,
    parentId: null,
    kind,
    toolName: kind === "subagent" ? "Agent" : kind,
    detail: "",
    start: T + from,
    end: T + to,
    status: "completed",
    background: false,
    tokens: null,
    agent: kind === "subagent" ? "Explore" : null,
    callEnd: null,
    exitCode: null,
    program: null,
    subcommand: null,
    chain: null,
    errorType: null,
    error: null,
    args: null,
    result: null,
    seq: 0,
    endSeq: null,
    ...more,
  });
  // Times in ms from the turn's start; the turn runs 10 s.
  const turn: Turn = {
    id: "turn-1",
    index: 1,
    sender: null,
    model: "claude-fable-5-2",
    modelSource: "request",
    reports: [],
    reasoningLevel: "high",
    serviceTier: "default",
    permissionMode: "auto",
    initiator: "user",
    source: "spawn",
    fallback: null,
    rateLimit: null,
    context: null,
    input: null,
    prompts: [],
    replies: [],
    thoughts: [],
    start: T,
    startedAt: T,
    end: T + 10_000,
    status: "completed",
    error: null,
    spans: [
      // Two calls in parallel: 1-4 s of tool time, not 4 s.
      span("c1", "command", 1_000, 3_000),
      span("t1", "tool", 2_000, 4_000, { status: "failed", errorType: "tool_error" }),
      span("e1", "edit", 4_000, 4_500),
      // A call held up by a question it raised: the question's second is waiting, not tools.
      span("t2", "tool", 4_800, 6_500),
      span("w1", "waiting", 5_000, 6_000),
      // A subagent's own command counts as a call, but not as the turn's tool time.
      span("a1", "subagent", 7_000, 9_000),
      span("s1", "command", 7_500, 8_000, { parentId: "a1" }),
      // Background work runs alongside: a call, but no tool time.
      span("b1", "background", 0, 10_000, { background: true }),
      span("k1", "compaction", 9_000, 9_500),
      span("i1", "tool", 9_600, 9_700, { status: "interrupted", errorType: "interrupted" }),
    ],
    activity: [],
    requestSeq: null,
    requestedAt: null,
    firstSeq: 1,
    lastSeq: 2,
  };
  const usage = new Map([["turn-1", { usage: null, turns: 1, costUsd: 0.5 }]]);
  const spans = turnSpans(turn, { thread, captureContent: false, now: T + 20_000, trace: null, usage });
  const root = spans[0]!;
  const rollups = [
    "bb.turn.tool_calls",
    "bb.turn.tool_errors",
    "bb.turn.edits",
    "bb.turn.commands",
    "bb.turn.subagents",
    "bb.turn.compactions",
    "bb.turn.model_ms",
    "bb.turn.tool_ms",
    "bb.turn.wait_ms",
  ];

  it("puts the turn's dimensions on every span of it, the usage span too", () => {
    const usageSpan = spans.find((s) => attr(s, "gen_ai.cost.total_tokens") !== undefined)!;
    expect(usageSpan).toBeDefined();
    for (const s of spans) {
      expect(attr(s, "bb.turn.status"), s.name).toBe("completed");
      expect(attr(s, "bb.turn.initiator"), s.name).toBe("user");
      expect(attr(s, "bb.turn.source"), s.name).toBe("spawn");
      expect(attr(s, "bb.permission_mode"), s.name).toBe("auto");
      expect(attr(s, "bb.service_tier"), s.name).toBe("default");
      expect(attr(s, "bb.thread.origin"), s.name).toBe("plugin");
      expect(attr(s, "bb.thread.hidden"), s.name).toBe(true);
    }
  });

  it("claims the turn's reasoning level for its own agent and chat spans only", () => {
    for (const s of spans) {
      const kind = s.name.split(" ")[0];
      const turnOwn = s === root || kind === "chat";
      expect(attr(s, "gen_ai.request.reasoning.level"), s.name).toBe(turnOwn ? "high" : undefined);
    }
    const sub = spans.find((s) => s.name === "invoke_agent Explore")!;
    expect(attr(sub, "gen_ai.request.reasoning.level")).toBeUndefined();
    expect(attr(root, "gen_ai.request.reasoning.level")).toBe("high");
    expect(spans.filter((s) => s.name.startsWith("chat")).length).toBeGreaterThan(0);
  });

  it("does not let a trace provider's shared reasoning level reach a subagent's run, tools or waits", () => {
    const trace = {
      provider: "example-provider",
      traceKey: "run_1",
      endedAt: null,
      parentKey: "root",
      agentId: null,
      agentName: null,
      model: null,
      pipeline: null,
      traceAttributes: { "gen_ai.request.reasoning.level": "minimal" },
      attributes: { "gen_ai.request.reasoning.level": "low" },
    };
    const all = turnSpans(turn, { thread, captureContent: false, now: T + 20_000, trace, usage });
    for (const s of all) {
      const turnOwn = s === all[0] || s.name.startsWith("chat ");
      expect(attr(s, "gen_ai.request.reasoning.level"), s.name).toBe(turnOwn ? "high" : undefined);
    }
    expect(attr(all.find((s) => s.name === "invoke_agent Explore")!, "gen_ai.request.reasoning.level")).toBeUndefined();
    expect(attr(all.find((s) => s.name === "wait waiting")!, "gen_ai.request.reasoning.level")).toBeUndefined();
    expect(attr(all.find((s) => s.name.startsWith("execute_tool"))!, "gen_ai.request.reasoning.level")).toBeUndefined();
    expect(attr(all.find((s) => s.name === "compaction")!, "gen_ai.request.reasoning.level")).toBeUndefined();

    const noLevel = turnSpans({ ...turn, reasoningLevel: null }, {
      thread,
      captureContent: false,
      now: T + 20_000,
      trace,
      usage,
    });
    for (const s of noLevel) {
      expect(attr(s, "gen_ai.request.reasoning.level"), s.name).toBeUndefined();
    }
  });

  it("sums the turn up on its root span only", () => {
    expect(Object.fromEntries(rollups.map((key) => [key, attr(root, key)]))).toEqual({
      "bb.turn.tool_calls": 7,
      "bb.turn.tool_errors": 1,
      "bb.turn.edits": 1,
      "bb.turn.commands": 2,
      "bb.turn.subagents": 1,
      "bb.turn.compactions": 1,
      // 0-1 s, 4.5-5 s, 6.5-7 s and 9.7-10 s; 9.5-9.6 s is too short to be a model request.
      "bb.turn.model_ms": 2_100,
      "bb.turn.tool_ms": 4_300,
      "bb.turn.wait_ms": 1_000,
    });
    const chatMs = spans
      .filter((s) => s.name.startsWith("chat"))
      .reduce((total, s) => total + (Number(s.endTimeUnixNano) - Number(s.startTimeUnixNano)) / 1e6, 0);
    expect(attr(root, "bb.turn.model_ms")).toBe(chatMs);
    for (const s of spans.slice(1)) {
      for (const key of rollups) {
        expect(attr(s, key), `${s.name} ${key}`).toBeUndefined();
      }
    }
    // Never a name Sentry adds up across a trace.
    expect(root.attributes.some((a) => /^gen_ai\.(usage|cost)\./.test(a.key))).toBe(false);
  });

  it("says which agent runs are the turn and which are subagents", () => {
    const agents = spans.filter((s) => s.name.startsWith("invoke_agent"));
    expect(agents.map((s) => [s.name, attr(s, "bb.agent.role")])).toEqual([
      ["invoke_agent claude-code", "turn"],
      ["invoke_agent Explore", "subagent"],
    ]);
    for (const s of spans) if (!s.name.startsWith("invoke_agent")) expect(attr(s, "bb.agent.role")).toBeUndefined();
  });

  it("counts no model time for the chat span that only carries a turn's usage", () => {
    const busy: Turn = { ...turn, spans: [span("c1", "command", 0, 10_000)] };
    const all = turnSpans(busy, { thread, captureContent: false, now: T + 20_000, trace: null, usage });
    expect(all.filter((s) => s.name.startsWith("chat"))).toHaveLength(1);
    expect(attr(all[0]!, "bb.turn.model_ms")).toBe(0);
    expect(attr(all[0]!, "bb.turn.tool_ms")).toBe(10_000);
  });

  it("keeps the same span ids", () => {
    const again = turnSpans(turn, { thread, captureContent: false, now: T + 99_000, trace: null, usage });
    expect(again.map((s) => s.spanId)).toEqual(spans.map((s) => s.spanId));
  });
});

describe("callAt", () => {
  const T = 1_800_000_000_000;
  const call = (id: string, from: number, to: number | null, more: Partial<Span> = {}): Span => ({
    id,
    parentId: null,
    kind: "command",
    toolName: "shell",
    detail: "",
    start: T + from,
    end: to === null ? null : T + to,
    status: "completed",
    background: false,
    tokens: null,
    agent: null,
    callEnd: null,
    exitCode: null,
    program: { name: "cat", category: "file" },
    subcommand: null,
    chain: null,
    errorType: null,
    error: null,
    args: null,
    result: null,
    seq: 0,
    endSeq: null,
    ...more,
  });
  const turnWith = (id: string, from: number, to: number | null, spans: Span[]) =>
    ({ id, start: T + from, startedAt: T + from, end: to === null ? null : T + to, spans }) as Turn;

  it("finds the turn running at the time, and the call in it that ran `bb thread`", () => {
    const spawn = call("spawn", 1_000, 2_000, { program: { name: "bb", category: "agent" }, subcommand: "bb thread spawn" });
    const other = call("other", 500, 1_600, { program: { name: "bb", category: "agent" } });
    const longer = call("watch", 0, 9_000, { program: { name: "npm", category: "package" } });
    const turns = [turnWith("t1", 0, 500, []), turnWith("t2", 600, 10_000, [longer, other, spawn])];
    expect(callAt(turns, T + 1_500)).toMatchObject({ turn: { id: "t2" }, span: { id: "spawn" } });
    // Without a `bb thread` call, another `bb` call takes precedence.
    expect(callAt(turns, T + 800)?.span?.id).toBe("other");
    expect(callAt(turns, T + 5_000)?.span?.id).toBe("watch");
  });

  it("finds `bb thread` in a line that writes the prompt file first", () => {
    const spawn = call("spawn", 1_000, 3_000, { chain: "cat,bb thread spawn" });
    const watch = call("watch", 1_500, 2_000, { program: { name: "bb", category: "agent" }, subcommand: "bb status" });
    expect(callAt([turnWith("t1", 0, 10_000, [spawn, watch])], T + 1_800)?.span?.id).toBe("spawn");
  });

  it("takes a call of any program when it is the only one running, as a prompt written by `cat` first", () => {
    const turns = [turnWith("t1", 0, null, [call("cat", 100, null)])];
    expect(callAt(turns, T + 50_000)?.span?.id).toBe("cat");
  });

  it("gives the turn alone when no call ran then, and nothing when no turn did", () => {
    const subagent = call("agent", 0, 5_000, { kind: "subagent", program: null });
    const turns = [turnWith("t1", 0, 5_000, [subagent, call("early", 0, 100)])];
    expect(callAt(turns, T + 1_000)).toMatchObject({ turn: { id: "t1" }, span: null });
    expect(callAt(turns, T + 6_000)).toBeNull();
  });
});

describe("model names", () => {
  // Public ids from provider docs, OpenRouter, models.dev, LiteLLM and Hugging Face.
  const REAL = [
    "claude-opus-4-1",
    "claude-sonnet-4-20250514",
    "claude-opus-4@20250514",
    "claude-sonnet-4-5@20250929",
    "claude-opus-4-6[1m]",
    "gpt-5",
    "gpt-4o-mini-2024-07-18",
    "o3",
    "o3-pro-2025-06-10",
    "gpt-oss:20b",
    "deepseek-chat",
    "mistral-large-latest",
    "grok-4-0709",
    "llama3.1:8b",
    "qwen2.5-coder:32b-instruct-q4_K_M",
    "gemini-2.5-pro",
    "hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M",
    "openai/gpt-5",
    "anthropic/claude-sonnet-4.5",
    "google/gemini-2.5-pro",
    "x-ai/grok-4",
    "deepseek/deepseek-r1:nitro",
    "meta-llama/llama-3.3-70b-instruct:free",
    "Qwen/Qwen2.5-Coder-32B-Instruct",
    "moonshotai/Kimi-K2-Instruct",
    "~anthropic/claude-opus-latest",
    "openrouter/~anthropic/claude-opus-latest",
    "openrouter/anthropic/claude-sonnet-4",
    "groq/openai/gpt-oss-120b",
    "vercel/openai/gpt-5",
    "groq/meta-llama/llama-4-scout-17b-16e-instruct",
    "lmstudio/openai/gpt-oss-20b",
    "together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo",
    "fireworks_ai/accounts/fireworks/models/llama-v3p3-70b-instruct",
    "accounts/fireworks/models/qwen3-coder-480b-a35b-instruct",
    "nebius/Qwen/Qwen3-235B-A22B",
    "deepinfra/meta-llama/Meta-Llama-3.1-70B-Instruct",
    "bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0",
    "vertex_ai/gemini-2.5-pro",
    "anthropic.claude-sonnet-4-20250514-v1:0",
    "us.anthropic.claude-sonnet-4-20250514-v1:0",
    "zai-coding-plan/glm-4.6",
    "cerebras/gpt-oss-120b",
    "minimax/MiniMax-M2",
    "mistralai/devstral-small-2505",
    "azure/gpt-4o",
    "gemini-2.5-flash@eu",
    "gpt-4.1",
    "qwen3.5-coder",
    "glm-5.3",
    "MiniMax-M3.1-Flash",
    "minimax/MiniMax-M3.1-Flash",
    "deepseek-r1:8b",
    "openrouter/openai/gpt-4o:extended",
  ];
  // Paths, files, hosts, addresses, secrets and free words that must never pass as a model.
  const ADVERSARIAL = [
    "/Users/bob/models/acme.gguf",
    "~/models/llama.gguf",
    "../acquire-acme/model",
    "C:\\Users\\bob\\model.bin",
    "C:/Users/bob/model",
    "Desktop/acquire-acme-corp",
    "bob/salary-2027",
    "notes/merger-with-globex",
    "drafts/press-release",
    "hello/world",
    "summarize/secret",
    "public/plan",
    "acme/layoffs-2027",
    "Documents/layoffs-q3",
    "src/index.ts",
    "a/b/c/d",
    "please/rewrite/the/auth/module",
    "random/openai/whatever",
    "openrouter/bob/salary-2027",
    "vercel/acme/layoff-list",
    "report.final.pdf",
    "secrets.env",
    "weights.safetensors",
    "acme-corp.internal",
    "db.acme.internal:5432",
    "db01.prod.acme-internal.com",
    "192.168.0.10:11434/llama3",
    "localhost:11434/llama3",
    "john@acme.com",
    "user@host",
    "claude-opus-4@20250514@001",
    "https://api.acme.com/v1/models",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "openai/sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    "fix the login bug in auth.ts",
    "gateway/accounts/team/models/x.gguf",
    "line\nbreak",
    "x".repeat(129),
    // Hosts under any top-level domain, host and port, and IPv6.
    "gitlab.acme.de",
    "build-01.acme.de:11434",
    "build-01.acme.de:11434/llama3",
    "nas.fritz.box",
    "intranet.acme.co.uk",
    "acme.xyz",
    "openai/gitlab.acme.de",
    "myserver:11434/llama3",
    "fd00:1:2:3",
    "fd00::1",
    "[fd00::1]:11434/llama3",
  ];

  it.each(REAL)("sends the public model id %s", (id) => {
    expect(checkModel(id), id).toMatchObject({ id: id.replace(/\[1m\]$/, "") });
  });

  it.each(ADVERSARIAL)("withholds %j", (text) => {
    expect(checkModel(text)).toBe("withheld");
  });

  it("vouches only for ids that pass the basic checks, whatever the catalog or setting says", () => {
    const everything = { catalog: () => ({ route: null, alias: false }), allowed: modelPatterns("bob/*") };
    expect(checkModel("bob/salary-2027", everything)).toMatchObject({ id: "bob/salary-2027" });
    for (const text of ["/Users/bob/model.gguf", "db.acme.internal", "bob/plan.pdf", "192.168.0.1"]) {
      expect(checkModel(text, everything), text).toBe("withheld");
    }
    expect(checkModel("")).toBeNull();
    expect(checkModel(null)).toBeNull();
  });

  it.each([
    ["claude-opus-5-5[1m]", "claude-opus-5-5"],
    ["openrouter/z-ai/glm-4.6", "glm-4.6"],
    ["openrouter/~anthropic/claude-opus-latest", "claude-opus-latest"],
    ["openrouter/deepseek/deepseek-r1:nitro", "deepseek-r1"],
    ["openrouter/openai/gpt-5:online:nitro", "gpt-5"],
    // Priced on its own, as :free, :batch and :tee are.
    ["openrouter/openai/gpt-4o:extended", "gpt-4o:extended"],
    ["deepseek/deepseek-r1:thinking", "deepseek-r1"],
    // Priced on their own, so kept.
    ["meta-llama/llama-3.3-70b-instruct:free", "llama-3.3-70b-instruct:free"],
    ["openai/gpt-5:batch", "gpt-5:batch"],
    ["example/model-1:tee", "model-1:tee"],
    // Names that carry a meaning are never rewritten.
    ["claude-opus-4-7-thinking", "claude-opus-4-7-thinking"],
    ["example-coder-fast", "example-coder-fast"],
    ["gpt-5-mini", "gpt-5-mini"],
    ["gemini-2.5-flash@eu", "gemini-2.5-flash@eu"],
    ["hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", "Llama-3.2-3B-Instruct-GGUF:Q4_K_M"],
    ["us.anthropic.claude-sonnet-4-20250514-v1:0", "us.anthropic.claude-sonnet-4-20250514-v1:0"],
  ])("prices %s as %s", (id, name) => {
    expect(pricingName(id)).toBe(name);
  });

  it.each([
    ["openrouter/anthropic/claude-opus-5-5", "claude-code", "openrouter"],
    ["zai-coding-plan/glm-4.6", "acp-opencode", "zai-coding-plan"],
    ["venice/qwen3-235b", "acp-opencode", "venice"],
    ["x-ai/grok-4", null, "x_ai"],
    ["xai/grok-4", null, "x_ai"],
    ["mistralai/devstral-small-2505", null, "mistral"],
    ["moonshotai/Kimi-K2-Instruct", null, "moonshot_ai"],
    ["google/gemini-2.5-pro", null, "gcp.gemini"],
    ["vertex/gemini-2.5-pro", null, "gcp.vertex_ai"],
    ["google-vertex/gemini-2.5-pro", null, "gcp.vertex_ai"],
    ["bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0", null, "aws.bedrock"],
    ["amazon-bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0", null, "aws.bedrock"],
    ["azure/gpt-4o", null, "azure.ai.openai"],
    ["azure-openai/gpt-4o", null, "azure.ai.openai"],
    ["claude-opus-5-5", "acp-opencode", "anthropic"],
    ["us.anthropic.claude-sonnet-4-20250514-v1:0", null, "anthropic"],
    ["gpt-5", null, "openai"],
    ["mistral-large-latest", null, "mistral"],
    ["llama3.1:8b", "pi", "pi"],
    ["hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", "pi", "pi"],
    ["accounts/fireworks/models/qwen3-coder-480b-a35b-instruct", "pi", "pi"],
  ])("names the provider of %s (bb provider %s) %s", (id, providerId, name) => {
    const model = checkModel(id);
    expect(model).not.toBe("withheld");
    expect(providerName(model === "withheld" ? null : model, providerId)).toBe(name);
  });

  it("prefers the route bb's catalog names, and says nothing of a withheld model", () => {
    const routed = checkModel("glm-4.6", { catalog: () => ({ route: "zai-coding-plan", alias: false }) });
    expect(providerName(routed === "withheld" ? null : routed, "acp-opencode")).toBe("zai-coding-plan");
    expect(providerName(null, "claude-code")).toBe("anthropic");
    expect(providerName(null, "not a plain id")).toBeNull();
  });

  it("keeps a bundled namespace list that is sorted, lower case, and free of common words", () => {
    const names = [...MODEL_NAMESPACES];
    expect(names).toEqual([...names].sort());
    expect(names.length).toBeGreaterThan(300);
    for (const name of names) expect(name, name).toMatch(/^[a-z][a-z0-9_-]{1,39}$/);
    const common = `public private auto pro prime acme notes note src models model data default free latest
      desktop documents downloads drafts draft home users user tmp temp test tests docs lib bin app api chat
      secret secrets team work project projects config scripts code dev local internal recursive orca particle
      quartz sparrow topaz tee`.split(/\s+/);
    for (const word of common) expect(MODEL_NAMESPACES.has(word), word).toBe(false);
    const vendors = ["openai", "anthropic", "openrouter", "zai-coding-plan", "groq", "vercel", "mistral", "meta-llama"];
    // Provider keys stay though they are words, and so do vendors named in several parts.
    const words = ["meta", "kilo", "poe", "merge-gateway", "aleph-alpha", "cline-pass", "io-net", "amazon", "writer"];
    for (const vendor of [...vendors, "together-ai", "cohere", "perplexity", "amazon-bedrock", ...words]) {
      expect(MODEL_NAMESPACES.has(vendor), vendor).toBe(true);
    }
  });

  it("withholds an id that starts with an English word no registry names as a provider", () => {
    for (const id of ["recursive/merger-plan", "orca/q3-layoffs", "particle/acme-deal", "notes/review"]) {
      expect(checkModel(id), id).toBe("withheld");
    }
    // `meta` is a provider key in LiteLLM, so `meta/<anything>` reads as a vendor's model, as
    // `openai/<anything>` does: a residual docs/limits.md names.
    expect(checkModel("meta/llama-4-maverick")).toMatchObject({ price: "llama-4-maverick", route: null });
    expect(checkModel("meta/review-notes")).toMatchObject({ id: "meta/review-notes" });
    expect(checkModel("meta-llama/llama-4-maverick")).toMatchObject({ id: "meta-llama/llama-4-maverick" });
  });

  it("reads the modelIds setting: ids, prefixes and pricing names that read as model ids", () => {
    const patterns = modelPatterns("my-deployment, myproxy/* my-orchestrator=gpt-5");
    expect(checkModel("my-deployment!x", { allowed: patterns })).toBe("withheld");
    expect(checkModel("myproxy/coder-2", { allowed: patterns })).toMatchObject({ id: "myproxy/coder-2", price: "coder-2" });
    expect(checkModel("myproxy", { allowed: patterns })).toMatchObject({ id: "myproxy" });
    expect(checkModel("otherproxy/coder-2", { allowed: patterns })).toBe("withheld");
    expect(checkModel("my-orchestrator", { allowed: patterns })).toMatchObject({ price: "gpt-5" });
    expect(invalidModelPatterns("ok-model, ../x, a=notes/plan, b=gpt-5=x, c/*=gpt-5, d=gpt-5")).toEqual([
      "../x",
      "a=notes/plan",
      "b=gpt-5=x",
      "c/*=gpt-5",
    ]);
    // A prefix no id under it could ever pass.
    expect(invalidModelPatterns("notes/*, src/*, Desktop/*, projects/*, myproxy/*")).toEqual([
      "notes/*",
      "src/*",
      "Desktop/*",
      "projects/*",
    ]);
    // Invalid entries never match.
    expect(modelPatterns("../x a=notes/plan")).toEqual([]);
  });

  it("marks Claude Code's aliases, and those bb's catalog calls aliases", () => {
    expect(checkModel("opus")).toMatchObject({ alias: true });
    expect(checkModel("claude-opus-5-5")).toMatchObject({ alias: false });
    expect(checkModel("best-model", { catalog: () => ({ route: null, alias: true }) })).toMatchObject({ alias: true });
  });
});

describe("bb's model catalog", () => {
  const answer = (ids: string[]) => ({
    modelLoadError: null,
    models: ids.map((id) => ({ id, model: id, displayName: id })),
    providers: [{ id: "codex", capabilities: { modelCatalogScope: "host" } }],
  });

  it("reads a saved catalog by its own entries only", () => {
    const vouched = new Map([["__proto__", { route: null, alias: false }]]);
    const saved = JSON.parse(JSON.stringify(savedCatalog(vouched))) as Record<string, CatalogEntry>;
    const lookup = vouchedBy(saved);
    expect(lookup("__proto__")).toEqual({ route: null, alias: false });
    for (const id of ["constructor", "toString", "hasOwnProperty", "valueOf"]) expect(lookup(id), id).toBeNull();
    expect(vouchedBy({})("__proto__")).toBeNull();
    expect(vouchedBy(undefined)("constructor")).toBeNull();
  });

  it("gives up after two seconds and leaves the name check to decide", async () => {
    vi.useFakeTimers();
    try {
      const models = vi.fn(() => new Promise(() => undefined));
      const catalog = new ModelCatalog({ sdk: { providers: { models } }, log: { debug: () => undefined } } as never, Date.now);
      const lookup = catalog.lookup({ providerId: "codex" }, ["myproxy/x"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await lookup)("myproxy/x")).toBeNull();
      expect(catalog.status()).toEqual({ state: "unavailable", unavailable: ["codex"] });
      // The abort reached bb.
      expect((models.mock.calls[0] as unknown as [{ signal: AbortSignal }])[0].signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one read, and at most one fresh read, among lookups that overlap", async () => {
    const models = vi.fn(async ({ preferCached }: { preferCached: boolean }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return answer(preferCached ? ["gpt-5"] : ["gpt-5", "myproxy/new"]);
    });
    const catalog = new ModelCatalog({ sdk: { providers: { models } }, log: { debug: () => undefined } } as never, () => 0);
    const scope = { providerId: "codex", hostId: "host_1" };
    const lookups = await Promise.all(Array.from({ length: 5 }, () => catalog.lookup(scope, ["myproxy/new"])));
    for (const lookup of lookups) expect(lookup("myproxy/new")).toEqual({ route: null, alias: false });
    expect(models.mock.calls.map(([options]) => options.preferCached)).toEqual([true, false]);
  });

  it("keeps lists by host for host-wide catalogs, and asks again after a failure only a minute later", async () => {
    let now = 0;
    let fail = true;
    const models = vi.fn(async () => {
      if (fail) throw new Error("down");
      return answer(["gpt-5"]);
    });
    const catalog = new ModelCatalog({ sdk: { providers: { models } }, log: { debug: () => undefined } } as never, () => now);
    const scope = { providerId: "codex", environmentId: "env_1", hostId: "host_1" };
    await catalog.lookup(scope, ["gpt-5"]);
    await catalog.lookup(scope, ["gpt-5"]);
    expect(models).toHaveBeenCalledTimes(1);
    fail = false;
    now = 61_000;
    expect((await catalog.lookup(scope, ["gpt-5"]))("gpt-5")).toEqual({ route: null, alias: false });
    expect(catalog.status().state).toBe("ok");
    // Another environment on the same host shares the host's list.
    const calls = models.mock.calls.length;
    await catalog.lookup({ ...scope, environmentId: "env_2" }, ["gpt-5"]);
    expect(models).toHaveBeenCalledTimes(calls);
  });

  it("keeps at most 50 lists, and none past their ten minutes", async () => {
    let now = 0;
    // A workspace's catalog is kept by environment, so worktree threads each add one.
    const models = vi.fn(async () => ({ ...answer(["gpt-5"]), providers: [{ id: "codex", capabilities: { modelCatalogScope: "workspace" } }] }));
    const catalog = new ModelCatalog({ sdk: { providers: { models } }, log: { debug: () => undefined } } as never, () => now);
    const kept = () => (catalog as unknown as { listings: Map<string, unknown> }).listings.size;
    const lookup = (env: number) => catalog.lookup({ providerId: "codex", environmentId: `env_${env}` }, ["gpt-5"]);
    for (let env = 0; env < 60; env++) await lookup(env);
    expect(kept()).toBe(50);
    // The oldest went first, so it is read again; a recent one is not.
    const calls = models.mock.calls.length;
    await lookup(59);
    expect(models).toHaveBeenCalledTimes(calls);
    await lookup(0);
    expect(models).toHaveBeenCalledTimes(calls + 1);
    now = 10 * 60_000;
    await lookup(100);
    expect(kept()).toBe(1);
  });
});

describe("sent-trace receipts", () => {
  const DAY = 24 * 60 * 60_000;
  function memoryKv() {
    const map = new Map<string, unknown>();
    const kv = {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      set: async (key: string, value: unknown) => void map.set(key, value),
      delete: async (key: string) => void map.delete(key),
      list: async (prefix = "") => [...map.keys()].filter((key) => key.startsWith(prefix)),
    };
    return { map, kv };
  }

  /** Prunes once a day for `days` days, as the exporter does. */
  async function pruneDaily(store: ProviderStore, clock: { now: number }, days: number) {
    for (let day = 0; day < days; day++) {
      clock.now += DAY;
      await store.pruneReceipts(68 * DAY);
    }
  }

  it("deletes a bounded number of expired receipts per prune, and goes on after a restart", async () => {
    const clock = { now: 1_800_000_000_000 };
    const { map, kv } = memoryKv();
    for (let n = 0; n < 6_000; n++) await new ProviderStore(kv, () => clock.now).retireSnapshot("p", `k${n}`);
    let store = new ProviderStore(kv, () => clock.now);
    await store.pruneReceipts(68 * DAY);
    await pruneDaily(store, clock, 68);
    expect(await kv.list("trace-sent:")).toHaveLength(6_000);
    const deletes = vi.spyOn(kv, "delete");
    await pruneDaily(store, clock, 1);
    // At most 5,000 receipts a prune, each with its index entry.
    expect(deletes.mock.calls.length).toBe(10_000);
    expect((await kv.list("trace-sent:")).length).toBeGreaterThan(0);
    // A new store, as after bb restarts, carries on from what is stored.
    store = new ProviderStore(kv, () => clock.now);
    await pruneDaily(store, clock, 1);
    expect(await kv.list("trace-sent:")).toEqual([]);
    expect(await kv.list("trace-sent-at:")).toEqual([]);
    expect([...map.keys()]).toEqual(["trace-sent-clock"]);
  });

  it("expires nothing early when the clock jumps ahead, and nothing at all when it jumps back", async () => {
    const clock = { now: 1_800_000_000_000 };
    const { kv } = memoryKv();
    const store = new ProviderStore(kv, () => clock.now);
    await store.pruneReceipts(68 * DAY);
    await store.retireSnapshot("p", "k");
    clock.now += 365 * DAY;
    await store.pruneReceipts(68 * DAY);
    expect(await store.traceWasSent("p", "k")).toBe(true);
    clock.now -= 365 * DAY;
    await pruneDaily(store, clock, 60);
    expect(await store.traceWasSent("p", "k")).toBe(true);
    await pruneDaily(store, clock, 10);
    expect(await store.traceWasSent("p", "k")).toBe(false);
  });

  it("dates a receipt kept before receipts were indexed, and expires it in its turn", async () => {
    const clock = { now: 1_800_000_000_000 };
    const { kv } = memoryKv();
    const store = new ProviderStore(kv, () => clock.now);
    await kv.set("trace-sent:legacy-true", true);
    await kv.set("trace-sent:legacy-dated", { sentAt: clock.now - 400 * DAY });
    await store.pruneReceipts(68 * DAY);
    expect(await kv.list("trace-sent-at:")).toHaveLength(2);
    await pruneDaily(store, clock, 67);
    expect(await kv.list("trace-sent:")).toHaveLength(2);
    await pruneDaily(store, clock, 3);
    expect(await kv.list("trace-sent:")).toEqual([]);
  });

  it("keeps a receipt younger than the time given, and still knows the trace was sent", async () => {
    let now = 1_800_000_000_000;
    const { kv } = memoryKv();
    const store = new ProviderStore(kv, () => now);
    const clock = { get now() { return now; }, set now(value: number) { now = value; } };
    await store.pruneReceipts(68 * DAY);
    await store.retireSnapshot("p", "k");
    await pruneDaily(store, clock, 67);
    expect(await store.traceWasSent("p", "k")).toBe(true);
    await pruneDaily(store, clock, 2);
    expect(await store.traceWasSent("p", "k")).toBe(false);
  });
});

describe("spans a send had accepted", () => {
  const spans = [1, 2, 3].map((n) => otlpSpan({ traceId: "a".repeat(32), spanId: String(n).repeat(16), name: "x", start: 1, end: 2, attributes: {} }));
  const result = { status: 200, message: "", retryable: false, payloadRejected: false };
  it("are all of them, the first ones before a retryable failure, and none known after a partial success", () => {
    expect(acceptedSpans(spans, { ...result, ok: true, spans: 3 })).toEqual(spans);
    expect(acceptedSpans(spans, { ...result, ok: false, retryable: true, spans: 2 })).toEqual(spans.slice(0, 2));
    expect(acceptedSpans(spans, { ...result, ok: false, payloadRejected: true, spans: 2 })).toEqual([]);
  });
});
