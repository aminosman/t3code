// Helpers the legacy sidebar uses that upstream removed along with its own copy of that sidebar.
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  getThreadSortTimestamp,
  type ThreadSortInput,
} from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedProjectRef } from "@t3tools/contracts";
import type { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import { msg, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { isTerminalFocused } from "../lib/terminalFocus";
import { environmentThreadShells } from "../state/threads";
import type { ThreadStatusPill } from "./Sidebar.logic";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

function subscribeToTerminalFocusChanges(listener: () => void): () => void {
  window.addEventListener("focusin", listener, true);
  window.addEventListener("focusout", listener, true);
  return () => {
    window.removeEventListener("focusin", listener, true);
    window.removeEventListener("focusout", listener, true);
  };
}

export function useTerminalFocus(): boolean {
  return useSyncExternalStore(subscribeToTerminalFocusChanges, isTerminalFocused, () => false);
}

export function useThreadShellsForProjectRefs(
  refs: ReadonlyArray<ScopedProjectRef>,
): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(environmentThreadShells.threadShellsForProjectRefsAtom(refs));
}

/** The one status a collapsed project, or its hidden threads, show: the most urgent. */
const STATUS_PRIORITY = new Map<string, number>([
  [msg("Pending Approval"), 5],
  [msg("Needs you"), 4],
  [msg("Awaiting Input"), 4],
  [msg("Guest Request"), 3.75],
  [msg("Failed"), 3.5],
  [msg("Working"), 3],
  [msg("Connecting"), 3],
  [msg("Waiting"), 2.5],
  [msg("Plan Ready"), 2],
  [msg("Completed"), 1],
]);

export function resolveProjectStatusIndicator(
  statuses: ReadonlyArray<ThreadStatusPill | null>,
): ThreadStatusPill | null {
  const priority = (status: ThreadStatusPill) => STATUS_PRIORITY.get(status.label) ?? 0;
  let highest: ThreadStatusPill | null = null;
  for (const status of statuses) {
    if (status !== null && (highest === null || priority(status) > priority(highest))) {
      highest = status;
    }
  }
  return highest;
}

export function CompactThreadStatus({ status }: { readonly status: ThreadStatusPill }) {
  const label = useMessages()(status.label);
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={`inline-flex size-3.5 shrink-0 items-center justify-center ${status.colorClass}`}
        />
      }
      label={label}
    >
      <span
        className={`size-[9px] rounded-full ${status.dotClass} ${
          status.pulse ? "motion-safe:animate-status-pulse" : ""
        }`}
      />
    </SharedTooltipTrigger>
  );
}

interface SortableProject {
  readonly id: string;
  readonly title: string;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

/** Projects by their newest thread (or their own dates when empty); manual keeps the given order. */
export function sortProjectsForSidebar<
  TProject extends SortableProject,
  TThread extends { readonly projectId: string } & ThreadSortInput,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  if (sortOrder === "manual") return [...projects];
  const time = (value: string | undefined) => {
    const parsed = value === undefined ? Number.NaN : Date.parse(value);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  const newest = new Map<string, number>();
  for (const thread of threads) {
    const at = getThreadSortTimestamp(thread, sortOrder);
    newest.set(thread.projectId, Math.max(at, newest.get(thread.projectId) ?? at));
  }
  return projects
    .map((project) => ({
      project,
      at:
        newest.get(project.id) ??
        time(
          sortOrder === "created_at" ? project.createdAt : (project.updatedAt ?? project.createdAt),
        ),
    }))
    .sort((left, right) => {
      if (left.at !== right.at) return right.at > left.at ? 1 : -1;
      return (
        left.project.title.localeCompare(right.project.title) ||
        left.project.id.localeCompare(right.project.id)
      );
    })
    .map(({ project }) => project);
}

/** Archives entries in order and stops at the first that was not archived. */
export async function archiveSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
  TResult extends { readonly _tag: "Success" | "Failure" },
>(input: {
  entries: readonly TEntry[];
  archive: (entry: TEntry, onArchived: () => void) => Promise<TResult>;
}): Promise<{
  archivedThreadKeys: readonly string[];
  mutationFailure: Extract<TResult, { readonly _tag: "Failure" }> | null;
  followupFailures: readonly Extract<TResult, { readonly _tag: "Failure" }>[];
}> {
  const archivedThreadKeys: string[] = [];
  const followupFailures: Extract<TResult, { readonly _tag: "Failure" }>[] = [];
  for (const entry of input.entries) {
    let didArchive = false;
    const result = await input.archive(entry, () => {
      didArchive = true;
    });
    if (didArchive || result._tag === "Success") archivedThreadKeys.push(entry.threadKey);
    if (result._tag === "Success") continue;
    const failure = result as Extract<TResult, { readonly _tag: "Failure" }>;
    if (didArchive) {
      followupFailures.push(failure);
      continue;
    }
    return { archivedThreadKeys, mutationFailure: failure, followupFailures };
  }
  return { archivedThreadKeys, mutationFailure: null, followupFailures };
}
