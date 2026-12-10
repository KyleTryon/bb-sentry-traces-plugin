/**
 * The plugin's settings as bb's settings page shows them: a short label, a
 * line of help under it, and a check that refuses a value that cannot work
 * when it is saved, rather than after.
 */
import type { PluginSettingDescriptors, StandardSchemaV1 } from "@get-bb/plugin-sdk";
import { invalidPrograms, programsMessage } from "./core/trace/programs.js";
import { projectIds } from "./export/settings.js";
import { parseOrganization } from "./links.js";
import { parseDsn } from "./sentry.js";

/** Settings above this many characters are refused. */
const MAX_LIST_SETTING = 4_000;
/** Sentry's limit on an environment name. */
const MAX_ENVIRONMENT = 64;

/**
 * A text setting's check: `problem` names what is wrong with a value, or
 * null. Written out rather than taken from zod, whose failure type does not
 * fit the SDK's `path?` under exactOptionalPropertyTypes.
 */
function textCheck(problem: (value: string) => string | null): StandardSchemaV1<string, string> {
  return {
    "~standard": {
      version: 1,
      vendor: "bb-sentry-traces",
      validate: (value) => {
        if (typeof value !== "string") return { issues: [{ message: "Expected text" }] };
        const message = problem(value);
        return message === null ? { value } : { issues: [{ message }] };
      },
    },
  };
}

const tooLong = (value: string) =>
  value.length > MAX_LIST_SETTING ? `Use at most ${MAX_LIST_SETTING} characters` : null;

/** Empty, or a DSN export can send to. Its reason never includes the key. */
function dsnProblem(value: string): string | null {
  if (value.trim() === "") return null;
  const dsn = parseDsn(value);
  return dsn.ok ? null : dsn.reason;
}

/** Empty, or a name Sentry accepts as an environment. */
function environmentProblem(value: string): string | null {
  const name = value.trim();
  if (name === "") return null;
  if (name.length > MAX_ENVIRONMENT) return `Use at most ${MAX_ENVIRONMENT} characters`;
  if (/[\s/]/.test(name)) return "Sentry does not accept spaces or slashes in an environment name";
  if (name === "None") return "Sentry does not accept None as an environment name";
  return null;
}

/** Empty, or an organization a link can be built for. */
function organizationProblem(value: string): string | null {
  if (value.trim() === "") return null;
  const organization = parseOrganization(value);
  return organization.ok ? null : organization.reason;
}

/** Plain program names, each with an optional `:category`. */
function programsProblem(value: string): string | null {
  const invalid = invalidPrograms(value);
  return tooLong(value) ?? (invalid.length === 0 ? null : programsMessage(invalid));
}

/** bb project ids, such as `proj_q9hkirwet6`. */
function projectsProblem(value: string): string | null {
  const invalid = projectIds(value).filter((id) => !/^[A-Za-z0-9_-]+$/.test(id));
  if (invalid.length === 0) return tooLong(value);
  return `Not a project id: ${invalid.slice(0, 3).join(", ")}. Run \`bb project list\` to see project ids.`;
}

export const SETTINGS = {
  dsn: {
    type: "string",
    label: "Sentry DSN",
    description: "In Sentry under Project settings > Client Keys (DSN). Stored as a secret.",
    secret: true,
    experimental_schema: textCheck(dsnProblem),
  },
  enabled: {
    type: "boolean",
    label: "Send traces to Sentry",
    description: "Sends turns that finish from now on. Earlier history is not sent.",
    default: false,
  },
  captureContent: {
    type: "boolean",
    label: "Send conversation content",
    description:
      "Adds prompts, replies, the model's thinking, tool arguments and outputs, error text, " +
      "thread titles and branch names, scrubbed of secrets. Off: names, timing, status and token counts only.",
    default: false,
  },
  environment: {
    type: "string",
    label: "Environment",
    description: "A name for Sentry's environment filter, such as laptop or dev.",
    default: "",
    experimental_schema: textCheck(environmentProblem),
  },
  excludedProjects: {
    type: "string",
    label: "Projects not to send",
    description:
      "bb project ids, comma or space separated. Nothing of these projects' threads is sent. " +
      "Run `bb project list` to see ids.",
    default: "",
    experimental_schema: textCheck(projectsProblem),
  },
  organization: {
    type: "string",
    label: "Sentry organization",
    description:
      "The organization's slug, such as acme, or the address of one of its pages in Sentry. " +
      "Used for the View in Sentry thread action and `bb sentry-traces link`; it is never sent.",
    default: "",
    experimental_schema: textCheck(organizationProblem),
  },
  commandPrograms: {
    type: "string",
    label: "Extra command programs",
    description:
      "Program names to report on shell commands, comma or space separated, such as deploy-tool. " +
      "Add :category to set its category, as in ship:deploy.",
    default: "",
    experimental_schema: textCheck(programsProblem),
  },
} as const satisfies PluginSettingDescriptors;
