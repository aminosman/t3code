import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

import { useProjects, useServerConfigs, useQuietThreadShells } from "~/state/entities";

const trimSlash = (path: string) => path.replace(/\/+$/, "");

/** `environmentId:projectId` of each server's Meetings project. */
function useMeetingsProjectKeys(): ReadonlySet<string> {
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  return new Set(
    projects
      .filter((project) => {
        const root = serverConfigs.get(project.environmentId)?.meetingsWorkspaceRoot;
        return root !== undefined && trimSlash(project.workspaceRoot) === trimSlash(root);
      })
      .map((project) => `${project.environmentId}:${project.id}`),
  );
}

/**
 * The projects the sidebar lists: everything but each server's Meetings project. Its chats live
 * on the meetings they are about (and the Meetings home), so in the sidebar they would be a
 * second, stranger copy.
 */
export function useSidebarProjects(): ReadonlyArray<EnvironmentProject> {
  const projects = useProjects();
  const hidden = useMeetingsProjectKeys();
  return hidden.size === 0
    ? projects
    : projects.filter((project) => !hidden.has(`${project.environmentId}:${project.id}`));
}

/** The threads the sidebar lists: everything outside each server's Meetings project. */
export function useSidebarThreadShells(live = false): ReadonlyArray<EnvironmentThreadShell> {
  const threads = useQuietThreadShells(live);
  const hidden = useMeetingsProjectKeys();
  return hidden.size === 0
    ? threads
    : threads.filter((thread) => !hidden.has(`${thread.environmentId}:${thread.projectId}`));
}
