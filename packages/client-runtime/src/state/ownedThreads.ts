// A subagent, or a task a linked environment delegated here, is owned by the thread that started
// it. Forks remain top-level threads. Shared by desktop and phone thread lists.
interface OwnableThread {
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
    readonly sideChat?: boolean | undefined;
    readonly workflowStep?: boolean | undefined;
  };
  readonly delegatedFrom?:
    | { readonly environmentId: string; readonly threadId: string }
    | null
    | undefined;
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
  readonly runtime?: { readonly status: string } | null | undefined;
}

export interface OwnedThreadRow<T> {
  readonly thread: T;
  readonly depth: number;
  /** Owned children of this thread in the list, whether shown or not. */
  readonly childCount: number;
  readonly expanded: boolean;
}

/** Thread ids are only unique within an environment. The format matches `scopedThreadKey`. */
export function ownedThreadKey(thread: {
  readonly id: string;
  readonly environmentId?: string | undefined;
}): string {
  return `${thread.environmentId ?? ""}:${thread.id}`;
}

/** True for a subagent or a delegated task; forks are not owned. */
export function isOwnedThread(thread: OwnableThread): boolean {
  if (thread.lineage.relationshipToParent === "subagent") {
    return thread.lineage.parentThreadId !== null;
  }
  return thread.lineage.relationshipToParent === null && thread.delegatedFrom != null;
}

function ownerIn<T extends OwnableThread>(
  thread: T,
  byKey: ReadonlyMap<string, T>,
): { readonly key: string; readonly thread: T | undefined } | null {
  const { lineage, delegatedFrom } = thread;
  if (!isOwnedThread(thread)) return null;
  if (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
    const key = ownedThreadKey({
      id: lineage.parentThreadId,
      environmentId: thread.environmentId,
    });
    return { key, thread: byKey.get(key) };
  }
  // A fork copies its source's `delegatedFrom`, so only an unrelated thread is a delegated task.
  if (lineage.relationshipToParent !== null || delegatedFrom == null) return null;
  const key = ownedThreadKey({
    id: delegatedFrom.threadId,
    environmentId: delegatedFrom.environmentId,
  });
  return { key, thread: byKey.get(key) };
}

const LIVE_RUNTIME = new Set(["running", "waiting", "preparing", "starting", "queued"]);

/** Working, or stopped on the user: worth seeing without a click. */
export function isLiveThread(thread: OwnableThread): boolean {
  return (
    thread.hasPendingApprovals === true ||
    thread.hasPendingUserInput === true ||
    (thread.runtime != null && LIVE_RUNTIME.has(thread.runtime.status))
  );
}

/**
 * Top-level threads and each owner's children, in the given order. A child whose owner is not in
 * the list is top level. `childrenByOwner` is keyed by `ownedThreadKey`. Side chats, workflow steps and what they started are not listed.
 */
export function groupOwnedThreads<T extends OwnableThread>(
  threads: readonly T[],
): { topLevel: T[]; childrenByOwner: ReadonlyMap<string, T[]> } {
  const byKey = new Map(threads.map((thread) => [ownedThreadKey(thread), thread] as const));
  const listed = threads.filter((thread) => {
    const seen = new Set<string>();
    for (let next: T | undefined = thread; next !== undefined && !seen.has(ownedThreadKey(next));) {
      if (next.lineage.sideChat === true || next.lineage.workflowStep === true) return false;
      seen.add(ownedThreadKey(next));
      next = ownerIn(next, byKey)?.thread;
    }
    return true;
  });
  // An owner chain that never reaches the top would hide every thread on it.
  const reachesTop = (thread: T): boolean => {
    const seen = new Set([ownedThreadKey(thread)]);
    for (let owner = ownerIn(thread, byKey); owner !== null;) {
      if (owner.thread === undefined) return true;
      if (seen.has(owner.key)) return false;
      seen.add(owner.key);
      owner = ownerIn(owner.thread, byKey);
    }
    return true;
  };
  const topLevel: T[] = [];
  const childrenByOwner = new Map<string, T[]>();
  for (const thread of listed) {
    const owner = ownerIn(thread, byKey);
    if (owner === null || owner.thread === undefined || !reachesTop(thread)) {
      topLevel.push(thread);
      continue;
    }
    const siblings = childrenByOwner.get(owner.key);
    if (siblings) siblings.push(thread);
    else childrenByOwner.set(owner.key, [thread]);
  }
  return { topLevel, childrenByOwner };
}

/**
 * The rows to draw under the given top-level threads. An owner's children are
 * shown when the user opened them, or — until the user says otherwise — when
 * one of them is live or is the thread on screen.
 */
export function flattenOwnedThreads<T extends OwnableThread>(input: {
  readonly roots: readonly T[];
  readonly childrenByOwner: ReadonlyMap<string, T[]>;
  readonly expandedByThreadId: Readonly<Record<string, boolean>>;
  readonly activeThreadId: string | null;
}): OwnedThreadRow<T>[] {
  const { childrenByOwner, expandedByThreadId, activeThreadId } = input;
  const holdsAttention = new Map<string, boolean>();
  const descendantHoldsAttention = (ownerKey: string, seen: Set<string>): boolean => {
    const known = holdsAttention.get(ownerKey);
    if (known !== undefined) return known;
    let result = false;
    for (const child of childrenByOwner.get(ownerKey) ?? []) {
      const childKey = ownedThreadKey(child);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      if (
        child.id === activeThreadId ||
        isLiveThread(child) ||
        descendantHoldsAttention(childKey, seen)
      ) {
        result = true;
        break;
      }
    }
    holdsAttention.set(ownerKey, result);
    return result;
  };

  const rows: OwnedThreadRow<T>[] = [];
  const visit = (thread: T, depth: number, seen: Set<string>) => {
    const key = ownedThreadKey(thread);
    const children = childrenByOwner.get(key) ?? [];
    const expanded =
      children.length > 0 &&
      (expandedByThreadId[thread.id] ?? descendantHoldsAttention(key, new Set([key])));
    rows.push({ thread, depth, childCount: children.length, expanded });
    if (!expanded) return;
    for (const child of children) {
      const childKey = ownedThreadKey(child);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      visit(child, depth + 1, seen);
    }
  };
  for (const root of input.roots) visit(root, 0, new Set([ownedThreadKey(root)]));
  return rows;
}
