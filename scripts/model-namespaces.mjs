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
import { readFileSync, writeFileSync } from "node:fs";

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
 * Which names are kept. A provider key (a models.dev provider id or a LiteLLM
 * `litellm_provider`) is a vendor by the registry's own account and is kept,
 * even when it is a word (`meta`, `concentrate`). So is a name of several
 * parts taken from a model id (`aleph-alpha`). A single word taken only from
 * the start of a model id (`recursive/...`, `orca/...`) may be a vendor or
 * an English word, and is kept only when it is on this list, checked by hand
 * against the registries. New ones are left out and printed for review, so
 * the same inputs give the same list on any machine. Anything left out still
 * gets through bb's catalog or the modelIds setting.
 */
const SEGMENT_VENDORS = new Set(
  `qwen mistralai inclusionai bytedance amazon minimaxai fireworks cf baidu spacexai microsoft bfl flexai
  canopywave runware thedrummer consensusprotocol fastino bailian xiaomimimo klingai zhipu relace kimi sao10k
  perceptron gryphe rekaai radixark meituan nousresearch nanogpt lyber ideogramai elorian quiverai greenference
  runpod mindlab steelskull routerhub ricursiveai grok writer baai paperinstruments cognitivecomputations
  dealignai unsloth tngtech vanchin intfloat lightonai subquadratic interfaze humansand callstack mixedbread
  paddlepaddle mindai sciforium regolo heabsy reka soob3123 speakleash hemmingway pqhaz astorias moondream
  aisingapore kt liquidai antdigital canopylabs intel kblab stabilityai lumalabs trytako poetools allenai
  opendatalab wanx heygen baichuan ornith mancer atlascloud coder3101 sicariussicariistuff readyart failspy
  jcartu inflatebot nothingiisreal hyperresearch yetalabs latitudegames abacusai mlabonne dphn coherelabs ibm`.split(/\s+/),
);
/**
 * Single words seen at the start of model ids and reviewed as English words
 * or folder names, not vendors: left out without a warning.
 */
const SEGMENT_WORDS = new Set(`creekside luminal orca particle quartz recursive sparrow tee topaz`.split(/\s+/));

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

/** @param {string} value */
const slug = (value) => {
  const name = value.replace(/^[~@]/, "").toLowerCase();
  // Plain slugs only: a region (`us-east-1`), a size or a dotted host is not a namespace.
  if (!/^[a-z][a-z0-9_-]{1,39}$/.test(name)) return null;
  if (/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(name) || COMMON.has(name)) return null;
  return name;
};

/** @type {Set<string>} */
const providers = new Set();
/** @type {Set<string>} */
const segments = new Set();
/** @param {Set<string>} into @param {string} value */
const add = (into, value) => {
  const name = slug(value);
  if (name) into.add(name);
};

for (const [providerId, provider] of Object.entries(modelsDev)) {
  add(providers, providerId);
  for (const modelId of Object.keys(record(record(provider)["models"]))) {
    // Fireworks' accounts/<account>/models/<model> has a shape of its own.
    if (modelId.includes("/") && !/(?:^|\/)accounts\//.test(modelId)) add(segments, modelId.split("/")[0] ?? "");
  }
}
for (const [key, entry] of Object.entries(litellm)) {
  if (key === "sample_spec") continue;
  const provider = record(entry)["litellm_provider"];
  if (typeof provider === "string") add(providers, provider);
  if (key.includes("/")) add(segments, key.split("/")[0] ?? "");
}

const names = new Set(providers);
/** @type {string[]} */
const unreviewed = [];
for (const name of segments) {
  if (providers.has(name) || /[-_]/.test(name) || SEGMENT_VENDORS.has(name)) names.add(name);
  else if (!SEGMENT_WORDS.has(name)) unreviewed.push(name);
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
if (unreviewed.length > 0) {
  process.stdout.write(
    `Left out, not reviewed yet (add each to SEGMENT_VENDORS or SEGMENT_WORDS): ${unreviewed.sort().join(" ")}\n`,
  );
}
