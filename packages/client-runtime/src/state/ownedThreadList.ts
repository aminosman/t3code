import { flattenOwnedThreads, groupOwnedThreads, ownedThreadKey } from "./ownedThreads.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { buildThreadListItems, type ThreadListItem, type ThreadListLayout } from "./threadList.ts";

type LayoutInput = Parameters<typeof buildThreadListItems>[0];

/** The threads a list sorts and moves: every one that is not drawn under its owner. */
export function topLevelListThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): EnvironmentThreadShell[] {
  return groupOwnedThreads(threads.filter((thread) => thread.archivedAt === null)).topLevel;
}

/**
 * `buildThreadListItems` with each thread's subagents and delegated tasks drawn under it, instead
 * of left out. A search lists every match flat.
 */
export function buildNestedThreadListItems(
  input: LayoutInput & { readonly ownedExpandedByThreadId?: Readonly<Record<string, boolean>> },
): ThreadListLayout {
  const { ownedExpandedByThreadId = {}, ...layoutInput } = input;
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const { topLevel, childrenByOwner } = groupOwnedThreads(
    input.threads.filter(
      (thread) =>
        thread.archivedAt === null &&
        (input.environmentId === null || thread.environmentId === input.environmentId) &&
        (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
    ),
  );
  if (input.searchQuery.trim().length > 0) {
    const children = [...childrenByOwner.values()].flat();
    return buildThreadListItems({
      ...layoutInput,
      threads: [...topLevel, ...children],
      keepOwnedThreads: true,
    });
  }
  const selected = input.selectedThreadKey ?? null;
  const layout = buildThreadListItems({
    ...layoutInput,
    threads: topLevel,
    keepOwnedThreads: true,
    // A closed shelf or group keeps the selected row; for an owned thread that is its owner's.
    selectedThreadKey: selected === null ? null : rootKeyOf(selected, childrenByOwner),
  });
  if (childrenByOwner.size === 0) return layout;

  const items: ThreadListItem[] = [];
  // Where each row went, so the shelves and headings that point at rows still do.
  const movedTo: number[] = [];
  const activeThreadId = selected === null ? null : selected.slice(selected.indexOf(":") + 1);
  for (const item of layout.items) {
    movedTo.push(items.length);
    const rows = flattenOwnedThreads({
      roots: [item.thread],
      childrenByOwner,
      expandedByThreadId: ownedExpandedByThreadId,
      activeThreadId,
    });
    rows.forEach((row, index) => {
      const last = index === rows.length - 1;
      items.push({
        ...item,
        thread: row.thread,
        ownedDepth: row.depth,
        ownedChildCount: row.childCount,
        ownedExpanded: row.expanded,
        isLast: item.isLast && last,
        ...(row.depth === 0 ? {} : { ...ownState(row.thread, input), pinned: false, wokeAt: null }),
        ...(item.groupEnd === undefined ? {} : { groupEnd: last }),
      });
    });
  }
  movedTo.push(items.length);
  const moved = (index: number) => movedTo[index] ?? items.length;
  const movedHeader = (index: number | null) => (index === null ? null : moved(index));
  return {
    ...layout,
    items,
    workingShelfHeaderIndex: movedHeader(layout.workingShelfHeaderIndex),
    snoozedShelfHeaderIndex: movedHeader(layout.snoozedShelfHeaderIndex),
    settledShelfHeaderIndex: movedHeader(layout.settledShelfHeaderIndex),
    ...(layout.groupHeadings === undefined
      ? {}
      : {
          groupHeadings: layout.groupHeadings.map((placement) => ({
            ...placement,
            index: moved(placement.index),
          })),
        }),
    ...(layout.projectFolders == null
      ? {}
      : {
          projectFolders: layout.projectFolders.map((folder) => ({
            ...folder,
            startIndex: moved(folder.startIndex),
            rowCount: moved(folder.startIndex + folder.rowCount) - moved(folder.startIndex),
          })),
        }),
  };
}

/** A child sits in its owner's section, but its actions follow its own state. */
function ownState(
  thread: EnvironmentThreadShell,
  input: LayoutInput,
): Pick<ThreadListItem, "variant" | "snoozed"> {
  const snoozed = effectiveSnoozed(thread, { now: input.now });
  const settled =
    thread.settledOverride === "settled" &&
    input.queuedThreadKeys?.has(ownedThreadKey(thread)) !== true;
  return { variant: snoozed || settled ? "slim" : "card", snoozed };
}

/** The top-level row an owned thread is drawn under; the thread's own key otherwise. */
function rootKeyOf(
  selected: string,
  childrenByOwner: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>,
): string {
  const ownerByChildKey = new Map<string, string>();
  for (const [ownerKey, children] of childrenByOwner)
    for (const child of children) ownerByChildKey.set(ownedThreadKey(child), ownerKey);
  const seen = new Set<string>();
  let key = selected;
  while (!seen.has(key)) {
    seen.add(key);
    const owner = ownerByChildKey.get(key);
    if (owner === undefined) return key;
    key = owner;
  }
  return selected;
}
