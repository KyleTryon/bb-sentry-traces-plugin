/**
 * Which model names may be sent, and under which names.
 *
 * Every source of a model string can carry other text: bb records the model a
 * user, a model or a custom agent asked for, workflow scripts name their own,
 * and trace providers send anything. So a model is sent only when something
 * vouches for it:
 *
 * 1. Basic checks, always: no path, file, host, address or secret shape.
 * 2. bb's own model catalog lists it (the export looks that up; see
 *    src/export/models.ts).
 * 3. The user listed it in the `modelIds` setting.
 * 4. It reads as a model id: a bare name, or one under provider and vendor
 *    names from a bundled list (model-namespaces.ts).
 *
 * Otherwise it is withheld: neither model attribute is sent, and the spans
 * say only that one was withheld. Never a hash or part of it: a hash of a
 * short text can be guessed, and is a stable pseudonym either way.
 */
import { scrubSecrets } from "./scrub/secrets.js";
import { MODEL_NAMESPACES } from "./model-namespaces.js";
import { plainId } from "./text.js";

/** The longest model id sent. */
const MAX_MODEL = 128;
/** What is kept of a model string as recorded, before it is checked: one line, capped. */
const MAX_RECORDED = 256;

const CONTEXT_SUFFIX = /\[\d+[km]\]$/i;
const FILE_EXTENSION =
  /\.(?:gguf|ggml|bin|safetensors|pt|pth|ckpt|onnx|h5|tflite|mlmodel|mlpackage|llamafile|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|json|ya?ml|toml|txt|md|pdf|docx?|xlsx?|pptx?|csv|log|sh|env|pem|key|html?|png|jpe?g|zip|tar|gz|sql)(?=[/:@[]|$)/i;
// Dotted namespaces that are not hosts to the reader, only to DNS.
const DOTTED_NAMESPACES = new Set(["hf.co", "inference.net"]);
const IP_ADDRESS = /(?:^|[^\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
// Groups of hex digits joined by three or more colons: an IPv6 address.
const IPV6 = /^\[?[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){3,}\]?$/i;

/**
 * Whether any part reads as a host name: dotted labels whose last label is
 * letters only, as every top-level domain is (`gitlab.acme.de`,
 * `nas.fritz.box`), not a list of known ones. A model's dots carry a version
 * (`gpt-4.1`, `MiniMax-M3.1-Flash`, `anthropic.claude-…-v1`), so its last
 * label has a digit or a hyphen.
 */
function hostLike(id: string): boolean {
  for (const part of id.split("/")) {
    if (DOTTED_NAMESPACES.has(part.toLowerCase())) continue;
    if (IPV6.test(part.replace(/\]:\d+$/, "]"))) return true;
    for (const piece of part.split(/[:@]/)) {
      const labels = piece.replace(/^~/, "").split(".");
      if (labels.length >= 2 && /^[A-Za-z]{2,24}$/.test(labels.at(-1) ?? "")) return true;
    }
  }
  return false;
}
const LOCAL_ROOT =
  /^(?:Users|home|root|mnt|media|Volumes|private|var|tmp|opt|etc|srv|usr|Library|Applications|Desktop|Documents|Downloads|src|notes|drafts|projects|workspace|repos|code)\//i;

/**
 * Checks that apply whatever vouches for a model, bb's catalog included: a
 * local agent's catalog can list a path to a file.
 */
export function safeModel(value: string): boolean {
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_MODEL) return false;
  // oxlint-disable-next-line no-control-regex -- control characters are what this refuses.
  if (/[\s\u0000-\u001f\u007f\\]/.test(id)) return false;
  if (/^(?:[./]|~\/|[A-Za-z]:)/.test(id) || id.includes("//") || id.includes("..")) return false;
  if (id.indexOf("@") !== id.lastIndexOf("@")) return false;
  if (FILE_EXTENSION.test(id) || IP_ADDRESS.test(id) || /(?:^|[/@])localhost(?=[/:@[]|$)/i.test(id)) return false;
  // A host, or a port before a path (`myserver:11434/llama3`).
  if (hostLike(id) || /:\d{1,5}\//.test(id)) return false;
  if (LOCAL_ROOT.test(id)) return false;
  return scrubSecrets(id) === id;
}

const SEG = String.raw`[A-Za-z0-9][\w-]*(?:\.[A-Za-z0-9][\w-]*)*`;
const TAG = String.raw`(?::[A-Za-z0-9][\w.-]*){0,3}`;
// A numeric or named revision, as Vertex (`@20250514`) and region routing (`@eu`) write it, never user@host.
const REVISION = String.raw`(?:@(?:\d+|v\d+(?:\.\d+){0,2}|default|latest|eu|us|apac|global|jp|au|in|ca|uk))?`;
const MODEL = String.raw`~?${SEG}${TAG}${REVISION}(?:\[\d+[km]\])?`;
const BARE = new RegExp(`^${MODEL}$`);
const FIREWORKS = new RegExp(String.raw`^(?:fireworks(?:[-_]ai)?/)?accounts/${SEG}/(?:models|routers)/${MODEL}$`, "i");
const HUGGING_FACE = new RegExp(String.raw`^hf\.co/${SEG}/${MODEL}$`, "i");

// The slugs with an OpenTelemetry name below are providers too.
const listed = (name: string) => {
  const slug = name.replace(/^~/, "").toLowerCase();
  return MODEL_NAMESPACES.has(slug) || Object.hasOwn(VENDOR_NAMES, slug);
};

/**
 * Whether an id reads as a model id on its own: a bare name, a name under a
 * listed provider or vendor, under a listed gateway and vendor, or in
 * Hugging Face's or Fireworks' own shape. Two free words joined by a slash
 * (`notes/merger-plan`) do not.
 */
function namedModel(value: string): boolean {
  const id = value.trim();
  if (FIREWORKS.test(id) || HUGGING_FACE.test(id)) return true;
  const parts = id.split("/");
  const last = parts.pop() ?? "";
  if (!BARE.test(last)) return false;
  if (parts.length === 0) return true;
  return parts.length <= 2 && parts.every(listed);
}

/**
 * One entry of the `modelIds` setting: an exact id, `prefix/*`, or
 * `id=pricing-name` to price a custom, orchestrator or reseller model as a
 * model Sentry knows.
 */
interface ModelPattern {
  pattern: string;
  price: string | null;
}

/** The `modelIds` setting's entries, comma or space separated. Entries that could never match are left out. */
export function modelPatterns(setting: string | null | undefined): ModelPattern[] {
  return (setting ?? "")
    .split(/[\s,]+/)
    .filter((entry) => entry && validPattern(entry))
    .map((entry) => {
      const [pattern = "", price = null] = entry.split("=", 2);
      return { pattern, price };
    });
}

function validPattern(entry: string): boolean {
  const [pattern = "", price, ...rest] = entry.split("=");
  if (rest.length > 0) return false;
  if (price !== undefined) return !pattern.endsWith("/*") && safeModel(pattern) && safeModel(price) && namedModel(price);
  // A prefix must let some id under it pass: `notes/*` never could.
  return pattern.endsWith("/*") ? safeModel(`${pattern.slice(0, -2)}/x`) : safeModel(pattern);
}

/** Entries of the `modelIds` setting that could never match, for the settings page to name. */
export function invalidModelPatterns(setting: string | null | undefined): string[] {
  return (setting ?? "").split(/[\s,]+/).filter((entry) => entry && !validPattern(entry));
}

function allowedBy(patterns: readonly ModelPattern[], id: string): ModelPattern | null {
  return (
    patterns.find(({ pattern }) =>
      pattern.endsWith("/*") ? id.startsWith(pattern.slice(0, -1)) && id.length > pattern.length - 1 : pattern === id,
    ) ?? null
  );
}

/** What bb's catalog says of an id it lists. */
export interface CatalogEntry {
  /** The gateway or provider it routes through, when bb says. */
  route: string | null;
  /** bb lists it as an alias of another model (Claude Code's `opus`). */
  alias: boolean;
}

/** What vouches for a model besides its shape. */
export interface ModelPolicy {
  /** bb's catalog for the model's thread or call: the entry for an id it lists, else null. */
  catalog?: ((id: string) => CatalogEntry | null) | undefined;
  /** The `modelIds` setting. */
  allowed?: readonly ModelPattern[] | undefined;
}

/** No catalog and no setting: the name check alone. */
export const NAME_CHECK: ModelPolicy = {};

/** A model as sent. */
export interface Model {
  /** The id as requested, without a context-window suffix such as `[1m]`: `gen_ai.request.model`. */
  id: string;
  /** The name Sentry prices it by: `gen_ai.response.model`. */
  price: string;
  /** The gateway or provider bb's catalog routes it through. */
  route: string | null;
  /** A name that stands for whichever model is current, such as `opus`. */
  alias: boolean;
}

/** A model string after the check: sent, withheld, or there was none. */
export type ModelVerdict = Model | "withheld" | null;

/** A model string as recorded, before it is checked: one line, capped, or null when empty. */
export function modelText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Control characters, line breaks and terminal escapes become a space; the check then refuses it.
  // oxlint-disable-next-line no-control-regex -- control characters are what this replaces.
  const text = value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return text ? text.slice(0, MAX_RECORDED) : null;
}

// Claude Code's aliases, which its catalog also marks as such.
const ALIAS = /^(?:opus|sonnet|haiku|fable)$/i;

/** Whether a model string may be sent under `policy`, and as what. */
export function checkModel(value: string | null | undefined, policy: ModelPolicy = NAME_CHECK): ModelVerdict {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (!safeModel(raw)) return "withheld";
  const id = raw.replace(CONTEXT_SUFFIX, "");
  const entry = policy.catalog?.(id) ?? null;
  const allowed = allowedBy(policy.allowed ?? [], id);
  if (!entry && !allowed && !namedModel(raw)) return "withheld";
  return {
    id,
    price: allowed?.price ?? pricingName(id),
    route: entry?.route ?? null,
    alias: (entry?.alias ?? false) || ALIAS.test(id),
  };
}

/** The id sent as `gen_ai.request.model`, or null when withheld or absent. */
export function modelName(value: string | null | undefined, policy: ModelPolicy = NAME_CHECK): string | null {
  const verdict = checkModel(value, policy);
  return verdict && verdict !== "withheld" ? verdict.id : null;
}

// OpenRouter routing choices that are not separately priced. `:free`,
// `:batch`, `:tee` and `:extended` are priced on their own, so they stay.
const ROUTING_SUFFIX = /:(?:nitro|floor|online|exacto|thinking)$/i;

/**
 * The name Sentry prices a model by (`gen_ai.response.model`): its pricing
 * table is keyed by bare model names, so a gateway or vendor prefix, an
 * OpenRouter `~` alias marker, a context-window suffix and routing-only
 * variants are dropped.
 */
export function pricingName(id: string): string {
  let name = id.slice(id.lastIndexOf("/") + 1).replace(/^~/, "").replace(CONTEXT_SUFFIX, "");
  while (ROUTING_SUFFIX.test(name)) name = name.replace(ROUTING_SUFFIX, "");
  return name;
}

/** bb providers whose vendor is known. */
const PROVIDER_NAMES: Record<string, string> = {
  "claude-code": "anthropic",
  codex: "openai",
};

/**
 * Slugs ids and catalogs write for a provider OpenTelemetry has a name for
 * (open-telemetry/semantic-conventions-genai, gen_ai.provider.name). Any
 * other gateway (openrouter, zai-coding-plan, venice) is sent as its own slug.
 */
const VENDOR_NAMES: Record<string, string> = {
  google: "gcp.gemini",
  "google-vertex": "gcp.vertex_ai",
  vertex: "gcp.vertex_ai",
  vertex_ai: "gcp.vertex_ai",
  xai: "x_ai",
  "x-ai": "x_ai",
  mistralai: "mistral",
  mistral_ai: "mistral",
  moonshot: "moonshot_ai",
  moonshotai: "moonshot_ai",
  "deepseek-ai": "deepseek",
  bedrock: "aws.bedrock",
  "amazon-bedrock": "aws.bedrock",
  azure: "azure.ai.openai",
  "azure-openai": "azure.ai.openai",
  azure_ai: "azure.ai.inference",
  watsonx: "ibm.watsonx.ai",
};

const FAMILIES: Array<[RegExp, string]> = [
  [/(?:^|[.:])claude/, "anthropic"],
  [/^(?:gpt|o\d|codex|chatgpt)/, "openai"],
  [/^gemini/, "gcp.gemini"],
  [/^grok/, "x_ai"],
  [/^(?:mistral|codestral|devstral|magistral)/, "mistral"],
  [/^deepseek/, "deepseek"],
  [/^kimi/, "moonshot_ai"],
  [/^command/, "cohere"],
];

/**
 * The provider in OpenTelemetry's names (`gen_ai.provider.name`): who the
 * request went to, as far as can be told. The gateway or provider an id is
 * routed through comes first (bb's catalog says, or the id's first part:
 * `openrouter/anthropic/x` went to OpenRouter), then the model's family, then
 * the bb provider, whose id names the agent CLI. A withheld model says nothing.
 */
export function providerName(model: Model | null, providerId: string | null): string | null {
  const route = model?.route ?? (model?.id.includes("/") ? model.id.split("/")[0] : null);
  const gateway = plainId(route?.replace(/^~/, "").toLowerCase());
  // `accounts/` is Fireworks' shape, not a provider.
  if (gateway && gateway !== "accounts") return VENDOR_NAMES[gateway] ?? gateway;
  const name = model ? pricingName(model.id).toLowerCase() : "";
  for (const [family, vendor] of FAMILIES) if (family.test(name)) return vendor;
  if (!providerId) return null;
  return PROVIDER_NAMES[providerId] ?? plainId(providerId);
}
