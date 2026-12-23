import { buildNestedThreadListItems } from "@t3tools/client-runtime/state/owned-thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-10-07T12:00:00.000Z";

function thread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id, ...overrides });
}

function ownedBy(parent: string): Partial<EnvironmentThreadShell> {
  return {
    lineage: {
      rootThreadId: ThreadId.make(parent),
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent",
    },
  };
}

const running = {
  status: "running",
  activeRunId: "r",
} as unknown as EnvironmentThreadShell["runtime"];

describe("buildNestedThreadListItems — Roost sorting and nesting", () => {
  it("orders the active block by the latest user message when asked, like a messages app", () => {
    const layout = buildNestedThreadListItems({
      threads: [
        thread("old-but-busy", {
          createdAt: "2026-10-01T00:00:00.000Z",
          latestUserMessageAt: "2026-10-07T11:00:00.000Z",
        }),
        thread("new-and-quiet", {
          createdAt: "2026-10-06T00:00:00.000Z",
          latestUserMessageAt: "2026-10-06T00:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      activeSortOrder: "updated_at",
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual(["old-but-busy", "new-and-quiet"]);
  });

  it("draws owned threads under their owner instead of hiding them, opened while one is working", () => {
    const layout = buildNestedThreadListItems({
      threads: [
        thread("owner"),
        thread("idle-child", ownedBy("owner")),
        thread("busy-child", { ...ownedBy("owner"), runtime: running }),
        thread("grandchild", ownedBy("busy-child")),
        thread("other"),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      activeSortOrder: "created_at",
    });
    const rows = layout.items.map((item) => [item.thread.id, item.ownedDepth ?? 0] as const);
    expect(rows).toContainEqual(["owner", 0]);
    expect(rows).toContainEqual(["idle-child", 1]);
    expect(rows).toContainEqual(["busy-child", 1]);
    const owner = layout.items.find((item) => item.thread.id === "owner");
    expect(owner?.ownedChildCount).toBe(2);
    expect(owner?.ownedExpanded).toBe(true);
    // The owner comes before its children, and nothing owned stands at the top level.
    const ownerIndex = rows.findIndex(([id]) => id === "owner");
    expect(rows.findIndex(([id]) => id === "idle-child")).toBeGreaterThan(ownerIndex);
  });

  it("keeps owned threads folded when nothing under the owner is live, until opened", () => {
    const base = {
      threads: [thread("owner"), thread("child", ownedBy("owner"))],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    } as const;
    const folded = buildNestedThreadListItems(base);
    expect(folded.items.map((item) => item.thread.id)).toEqual(["owner"]);
    expect(folded.items[0]?.ownedChildCount).toBe(1);
    const opened = buildNestedThreadListItems({
      ...base,
      ownedExpandedByThreadId: { owner: true },
    });
    expect(opened.items.map((item) => item.thread.id)).toEqual(["owner", "child"]);
  });

  it("gives a child its own actions, not those of a settled or snoozed owner", () => {
    const layout = buildNestedThreadListItems({
      threads: [
        thread("owner", { settledOverride: "settled", settledAt: NOW }),
        thread("open-child", ownedBy("owner")),
        thread("settled-child", { ...ownedBy("owner"), settledOverride: "settled" }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      ownedExpandedByThreadId: { owner: true },
    });
    const variants = Object.fromEntries(layout.items.map((item) => [item.thread.id, item.variant]));
    expect(variants).toEqual({ owner: "slim", "open-child": "card", "settled-child": "slim" });
  });

  it("keeps shelves and headings on their rows when children are drawn in between", () => {
    const layout = buildNestedThreadListItems({
      threads: [
        thread("pinned", { pinnedAt: NOW }),
        thread("pinned-child", ownedBy("pinned")),
        thread("done", { settledOverride: "settled", settledAt: NOW }),
        thread("done-child", ownedBy("done")),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      ownedExpandedByThreadId: { pinned: true, done: true },
    });
    expect(layout.items.map((item) => [item.thread.id, item.pinned])).toEqual([
      ["pinned", true],
      ["pinned-child", false],
      ["done", false],
      ["done-child", false],
    ]);
    expect(layout.settledShelfHeaderIndex).toBe(2);
    expect(layout.settledCount).toBe(1);
  });

  it("finds children in a search and leaves out side chats and what they started", () => {
    const layout = buildNestedThreadListItems({
      threads: [
        thread("owner"),
        thread("audit child", ownedBy("owner")),
        thread("audit side chat", {
          lineage: {
            rootThreadId: ThreadId.make("owner"),
            parentThreadId: ThreadId.make("owner"),
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ],
      environmentId: null,
      searchQuery: "audit",
      now: NOW,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual(["audit child"]);
  });
});
