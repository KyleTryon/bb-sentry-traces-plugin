import { errorMessage, record, type Json, text } from "./core/text.js";

/** What the exporter reads from a bb thread, beside its events. */
export interface ThreadInfo {
  id: string;
  title: string | null;
  projectId: string | null;
  providerId: string | null;
  parentThreadId: string | null;
  /** The thread this one was forked from. */
  sourceThreadId: string | null;
  /** The thread whose life this one is tied to, such as a workflow's origin thread. */
  lifecycleOwnerThreadId: string | null;
  /** How the thread came to be: by the user, a plugin, a fork, and so on. */
  originKind: string | null;
  originPluginId: string | null;
  visibility: string | null;
  environmentId: string | null;
  hostId: string | null;
  isWorktree: boolean | null;
  /** The environment provider's id, such as a local checkout or a container. Not yet checked as a name. */
  environmentProviderId: string | null;
  /** `managed-worktree`, `unmanaged-worktree` or `other`. Not yet checked as a name. */
  workspaceKind: string | null;
  /** bb names branches after the thread's title, so this is content. */
  branch: string | null;
}

/**
 * Reads a bb thread, as an event or the SDK gives it, into what the exporter
 * keeps. Older bb and thread events may lack any field but `id`, so each one
 * is read defensively and missing ones are null.
 */
export function toThreadInfo(thread: { id: string } & Json): ThreadInfo {
  const optional = (value: unknown) => text(value) || null;
  return {
    id: thread.id,
    title: optional(thread['title']),
    projectId: optional(thread['projectId']),
    providerId: optional(thread['providerId']),
    parentThreadId: optional(thread['parentThreadId']),
    sourceThreadId: optional(thread['sourceThreadId']),
    lifecycleOwnerThreadId: optional(thread['lifecycleOwnerThreadId']),
    originKind: optional(thread['originKind']),
    originPluginId: optional(thread['originPluginId']),
    visibility: optional(thread['visibility']),
    environmentId: optional(thread['environmentId']),
    hostId: optional(thread['environmentHostId']),
    isWorktree: typeof thread['environmentIsWorktree'] === "boolean" ? thread['environmentIsWorktree'] : null,
    environmentProviderId: optional(thread['environmentProviderId']),
    workspaceKind: optional(thread['environmentWorkspaceDisplayKind']),
    branch: optional(thread['environmentBranchName']),
  };
}

/**
 * Whether a failed read of a thread says the thread is gone, as bb's 404
 * does, rather than that bb could not answer this once.
 */
export function threadGone(cause: unknown): boolean {
  const fields = record(cause);
  const code = fields["code"];
  if (fields["status"] === 404 || (typeof code === "string" && /not_found$/.test(code))) return true;
  return /\b404\b|not found/i.test(errorMessage(cause));
}
