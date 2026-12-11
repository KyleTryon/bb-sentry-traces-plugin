#!/usr/bin/env node
/**
 * Writes src/core/model-namespaces.ts: the provider and vendor names a model
 * id may start with, as the name check reads them. Run by hand before a
 * release, never at runtime:
 *
 *   node scripts/model-namespaces.mjs [models.dev api.json] [litellm prices json]
 *
 * With no files it downloads both. Sources, both MIT (see THIRD_PARTY_NOTICES.md):
 * - models.dev, https://models.dev/api.json
 * - LiteLLM, https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
 * OpenRouter's and Vercel's model lists are not used: their terms do not
 * clearly allow reuse, and models.dev lists their vendors anyway.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const MODELS_DEV = "https://models.dev/api.json";
const LITELLM =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const OUT = new URL("../src/core/model-namespaces.ts", import.meta.url);

/**
 * Words that name a folder, a placeholder or an everyday thing as well as a
 * vendor: `public/plan` or `notes/x` is more likely a path or a note than a
 * model. A real vendor among them still gets through bb's catalog or the
 * modelIds setting. Kept in step with the test in tests/units.test.ts.
 */
const COMMON = new Set(
  `about account accounts acme admin agent agents ai alpha api app apps archive assets auto backup beta bin
  bob alice build cache chat cloud code config core custom data default demo deploy desktop dev doc docs
  document documents download downloads draft drafts examples experimental files file free global home img
  images inbox internal lab labs latest legacy lib local main me misc model models my new notes note old
  org organization other out personal plan plans preview prime private pro prod production project projects
  public publishers routers scratch scripts secret secrets shared src staging team temp test tests tmp tools
  user users var work workspace above echo frequency high low max-x-max medium nan phase stealth standard
  synthetic transcribe`.split(/\s+/),
);

/**
 * English words (the system word list, when it exists) are left out too:
 * `recursive/merger-plan` or `inference/q3-notes` reads as a folder or a
 * note, not a model. So is a name made only of words (`stepping-stone`),
 * unless one part is `ai` or a vendor below. These vendors are well-known
 * enough to keep although their names are words. Anything left out still gets
 * through bb's catalog or the modelIds setting.
 */
const WORDS_FILE = "/usr/share/dict/words";
const VENDORS = new Set(
  `amazon anthropic azure bedrock cohere gemini hyperbolic meta-llama meta_llama mistral perplexity
  poolside replicate snowflake stability upstage venice voyage writer`.split(/\s+/),
);
if (!existsSync(WORDS_FILE)) throw new Error(`${WORDS_FILE} is needed to leave out English words`);
const WORDS = new Set(
  readFileSync(WORDS_FILE, "utf8")
    .split("\n")
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 1),
);
/** @param {string} name */
const everyday = (name) => {
  if (VENDORS.has(name)) return false;
  const parts = name.split(/[-_]/);
  if (parts.some((part) => part === "ai" || VENDORS.has(part))) return false;
  return parts.every((part) => WORDS.has(part));
};

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
const record = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : {};

/**
 * @param {string | undefined} path
 * @param {string} url
 * @returns {Promise<Record<string, unknown>>}
 */
async function load(path, url) {
  if (path) return record(/** @type {unknown} */ (JSON.parse(readFileSync(path, "utf8"))));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return record(/** @type {unknown} */ (await response.json()));
}

const [modelsDev, litellm] = await Promise.all([
  load(process.argv[2], MODELS_DEV),
  load(process.argv[3], LITELLM),
]);

/** @type {Set<string>} */
const names = new Set();
/** @param {string} value */
const add = (value) => {
  const name = value.replace(/^[~@]/, "").toLowerCase();
  // Plain slugs only: a region (`us-east-1`), a size or a dotted host is not a namespace.
  if (!/^[a-z][a-z0-9_-]{1,39}$/.test(name)) return;
  if (/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(name) || COMMON.has(name) || everyday(name)) return;
  names.add(name);
};

for (const [providerId, provider] of Object.entries(modelsDev)) {
  add(providerId);
  for (const modelId of Object.keys(record(record(provider)["models"]))) {
    // Fireworks' accounts/<account>/models/<model> has a shape of its own.
    if (modelId.includes("/") && !/(?:^|\/)accounts\//.test(modelId)) add(modelId.split("/")[0] ?? "");
  }
}
for (const [key, entry] of Object.entries(litellm)) {
  if (key === "sample_spec") continue;
  const provider = record(entry)["litellm_provider"];
  if (typeof provider === "string") add(provider);
  if (key.includes("/")) add(key.split("/")[0] ?? "");
}

const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const lines = [];
for (let line = ""; sorted.length > 0; ) {
  const next = JSON.stringify(sorted.shift());
  if (line.length + next.length + 2 > 100) {
    lines.push(line);
    line = "";
  }
  line += (line ? " " : "  ") + next + ",";
  if (sorted.length === 0) lines.push(line);
}

writeFileSync(
  OUT,
  `/**
 * Provider and vendor names a model id may start with, for the name check in
 * model.ts. Generated by scripts/model-namespaces.mjs from models.dev and
 * LiteLLM (both MIT, see THIRD_PARTY_NOTICES.md); do not edit by hand.
 */
export const MODEL_NAMESPACES: ReadonlySet<string> = new Set([
${lines.join("\n")}
]);
`,
);
process.stdout.write(`Wrote ${names.size} namespaces to ${OUT.pathname}\n`);
