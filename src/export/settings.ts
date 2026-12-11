/** Reads the export settings into what the export needs: the Sentry target and the resource. */
import { identifier } from "../core/text.js";
import { type ResourceInfo } from "../core/otlp.js";
import { type ExportContext, type ExportSettings } from "./types.js";
import { type SentryTarget, parseDsn } from "../sentry.js";
import { VERSION } from "../version.js";
import { type HostInfo } from "./host-info.js";

/** Empty, or a short environment identifier that Sentry accepts. */
export function environmentProblem(value: string): string | null {
  const name = value.trim();
  if (!name) return null;
  if (name.length > 64) return "Use at most 64 characters";
  if (/[\s/]/.test(name)) return "Sentry does not accept spaces or slashes in an environment name";
  if (name === "None") return "Sentry does not accept None as an environment name";
  if (!identifier(name) || name.includes("#")) return "Use an identifier with letters, numbers, dots, underscores or hyphens";
  return null;
}

export function resourceOf(settings: ExportSettings, host: HostInfo): ResourceInfo {
  const environment = settings.environment.trim();
  return {
    pluginVersion: VERSION,
    bbVersion: host.bbVersion,
    installKind: host.installKind,
    environment: environmentProblem(environment) === null ? environment || null : null,
  };
}

/** The Sentry target, or why there is none. Never includes the key in a message. */
export function targetOf(settings: ExportSettings): { target: SentryTarget } | { reason: string } {
  const parsed = parseDsn(settings.dsn);
  return parsed.ok ? { target: parsed.target } : { reason: parsed.reason };
}

/** The project ids a setting lists, comma or space separated. */
export function projectIds(value: string | undefined): string[] {
  return (value ?? "").split(/[\s,]+/).filter(Boolean);
}

/** Whether the settings keep a thread of this project from being sent. */
export function excludes(settings: ExportSettings, projectId: string | null): boolean {
  return projectId !== null && projectIds(settings.excludedProjects).includes(projectId);
}

/** Whether these setting values send anything: export turned on, with a DSN that reads. */
export function sends(values: { enabled?: unknown; dsn?: unknown }): boolean {
  return values.enabled === true && parseDsn(typeof values.dsn === "string" ? values.dsn : undefined).ok;
}

/**
 * The settings as they are now, while they still send to `target`. Null once
 * export was turned off, the plugin unloaded or the DSN changed: a long export
 * stops there rather than send on after it, or to a project it no longer should.
 */
export async function stillSending(ctx: ExportContext, target: SentryTarget): Promise<ExportSettings | null> {
  if (ctx.disposed) return null;
  const settings = await ctx.settings();
  if (!settings.enabled) return null;
  const current = targetOf(settings);
  if ("reason" in current) return null;
  const same = current.target.endpoint === target.endpoint && current.target.authHeader === target.authHeader;
  return same ? settings : null;
}
