/**
 * Frontend entry for bb's UI: adds a "View in Sentry" action to every thread
 * menu when the `organization` setting is configured and the thread's project
 * is not excluded from trace export.
 */
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  useSettings,
  type BbNavigate,
  type PluginSettingsState,
  type PluginThreadAction,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { conversationUrl, parseOrganization } from "./links.js";

/** Manifest-declared monochrome Sentry glyph (`bb.branding.experimental_icons`). */
const SENTRY_ICON = "sentry-traces/sentry";

export interface LinkActionData {
  /** Parsed Sentry organization root URL, or null when unset or invalid. */
  base: string | null;
  /** Project ids excluded from trace export. */
  excludedProjects: ReadonlySet<string>;
}

/** Reads the non-secret settings that control whether a thread links to Sentry. */
export function readLinkActionData(values: PluginSettingsState["values"]): LinkActionData {
  const rawOrg = typeof values?.["organization"] === "string" ? values["organization"] : undefined;
  const parsed = parseOrganization(rawOrg);
  const rawExcluded = typeof values?.["excludedProjects"] === "string" ? values["excludedProjects"] : "";
  return {
    base: parsed.ok ? parsed.base : null,
    excludedProjects: new Set(rawExcluded.split(/[\s,]+/).filter(Boolean)),
  };
}

/** Builds the "View in Sentry" menu item for one thread, or null to hide it. */
export function buildViewInSentryAction(
  thread: Pick<PluginThreadActionTarget, "id" | "projectId">,
  data: LinkActionData,
  navigate: Pick<BbNavigate, "openUrl">,
): PluginThreadAction | null {
  if (data.base === null) return null;
  if (data.excludedProjects.has(thread.projectId)) return null;
  const url = conversationUrl(data.base, thread.id);
  return {
    label: "View in Sentry",
    icon: SENTRY_ICON,
    run: () => {
      navigate.openUrl(url);
    },
  };
}

function useLinkActionData(): LinkActionData {
  return readLinkActionData(useSettings().values);
}

export default definePluginApp((app) => {
  app.slots.experimental_threadAction({
    id: "view-in-sentry",
    title: "View in Sentry",
    icon: SENTRY_ICON,
    group: experimental_THREAD_ACTION_GROUPS.open,
    useData: useLinkActionData,
    item: ({ thread, data, navigate }) => buildViewInSentryAction(thread, data, navigate),
  });
});
