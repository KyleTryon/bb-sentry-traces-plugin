/**
 * Links to a thread in Sentry. The DSN names the organization only by number,
 * and Sentry's pages need its slug, so the `organization` setting gives it.
 * Links are built here and printed; nothing is asked of Sentry.
 */

export type OrganizationResult =
  | {
      ok: true;
      /** The organization's root in Sentry, without a trailing slash: `https://acme.sentry.io`. */
      base: string;
    }
  | { ok: false; reason: string };

/** Sentry's organization slugs: lowercase letters, digits, `-` and `_`, not digits alone. */
const SLUG = /^(?![0-9]+$)[a-z0-9_-]{1,50}$/;
const MAX_URL = 2_000;

const SAAS_HOST = "sentry.io";
/** Hosts under sentry.io that are not an organization's own. */
const NOT_ORGANIZATIONS = new Set(["us", "de", "www", "api"]);

const EXAMPLE = "Give the organization's slug, such as acme, or the address of one of its pages in Sentry.";

function saas(slug: string): OrganizationResult {
  if (NOT_ORGANIZATIONS.has(slug)) {
    return { ok: false, reason: `That Sentry hostname does not name an organization. ${EXAMPLE}` };
  }
  return { ok: true, base: `https://${slug}.${SAAS_HOST}` };
}

/**
 * Reads the `organization` setting: a slug such as `acme`, or the address of
 * any page of the organization, such as `https://acme.sentry.io/issues/` or,
 * for a self-hosted Sentry, `https://sentry.example.com/organizations/acme/`.
 */
export function parseOrganization(raw: string | undefined | null): OrganizationResult {
  const value = (raw ?? "").trim();
  if (!value) return { ok: false, reason: "No Sentry organization is set." };
  const name = value.toLowerCase();
  const suffix = `.${SAAS_HOST}`;
  const bareSlug = name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  if (SLUG.test(bareSlug)) return saas(bareSlug);
  if (value.length > MAX_URL) return { ok: false, reason: `Use at most ${MAX_URL} characters.` };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: `Not an organization slug or a Sentry address. ${EXAMPLE}` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "The address must start with https:// or http://." };
  }
  // A DSN pasted here would put its key in every link printed.
  if (url.username || url.password) {
    return { ok: false, reason: `That looks like a DSN, which goes in the dsn setting. ${EXAMPLE}` };
  }

  const host = url.hostname.toLowerCase();
  const onSaas = host === SAAS_HOST || host.endsWith(`.${SAAS_HOST}`);
  const segments = url.pathname.split("/").filter(Boolean);
  const at = segments.indexOf("organizations");
  const pathSlug = at >= 0 ? segments[at + 1]?.toLowerCase() : undefined;
  if (pathSlug !== undefined && SLUG.test(pathSlug)) {
    if (onSaas) return saas(pathSlug);
    const prefix = segments.slice(0, at).map((segment) => `/${segment}`).join("");
    return { ok: true, base: `${url.protocol}//${url.host}${prefix}/organizations/${pathSlug}` };
  }
  if (onSaas) {
    const labels = host.split(".");
    const slug = labels[0] ?? "";
    // `<slug>.sentry.io`: longer hosts are ingest or region hosts, not an organization's.
    if (labels.length === 3 && SLUG.test(slug)) return saas(slug);
  }
  return {
    ok: false,
    reason: `The address does not name an organization. ${EXAMPLE} A self-hosted Sentry's pages are under /organizations/<slug>/.`,
  };
}

/** Sentry's page for a conversation: every turn of a thread, whatever trace it went to. */
export function conversationUrl(base: string, threadId: string): string {
  return `${base}/explore/conversations/${encodeURIComponent(threadId)}/`;
}

/** Sentry's list of conversations. */
export function conversationsUrl(base: string): string {
  return `${base}/explore/conversations/`;
}
