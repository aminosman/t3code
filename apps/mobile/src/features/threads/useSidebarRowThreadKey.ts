import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { isOwnedThread } from "@t3tools/client-runtime/state/ownedThreads";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadShells } from "../../state/threads";

const NULL_ROW_KEY_ATOM = Atom.make<string | null>(null);

// Deriving the resolved key inside an atom family avoids subscribing to the full shell list when
// no row is selected (phone portrait) and avoids re-rendering on shell frames that do not change
// the open thread's listed ancestor row.
const sidebarRowThreadKeyAtom = Atom.family((openThreadKey: string) =>
  Atom.make((get): string | null => {
    const openThreadRef = parseScopedThreadKey(openThreadKey);
    if (openThreadRef === null) return openThreadKey;
    const threads = get(environmentThreadShells.quietThreadShellsAtom);
    // Roost lists a subagent or delegated task under its owner, so it has its own row.
    const open = threads.find(
      (thread) =>
        thread.id === openThreadRef.threadId &&
        thread.environmentId === openThreadRef.environmentId,
    );
    if (
      open !== undefined &&
      open.archivedAt === null &&
      open.lineage.sideChat !== true &&
      open.lineage.workflowStep !== true &&
      isOwnedThread(open)
    ) {
      return openThreadKey;
    }
    const rowRef = resolveListedAncestorThreadRef(openThreadRef, threads);
    return scopedThreadKey(rowRef.environmentId, rowRef.threadId);
  }),
);

/** An open side chat, workflow step or archived child has no row; its listed ancestor's row is selected. */
export function useSidebarRowThreadKey(openThreadKey: string | null): string | null {
  return useAtomValue(
    openThreadKey === null ? NULL_ROW_KEY_ATOM : sidebarRowThreadKeyAtom(openThreadKey),
  );
}
