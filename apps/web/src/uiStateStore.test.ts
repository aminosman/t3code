import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createProjectSection,
  deleteProjectSection,
  moveProjectSection,
  moveProjectsToSection,
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  reorderProjects,
  type UiState,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    projectSections: [],
    projectSectionByProjectKey: {},
    sidebarExcludedEnvironmentIds: [],
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const group = (workspaceRoot: string, ...environments: string[]) => ({
      memberProjects: environments.map((env) => ({
        physicalProjectKey: `${env}:${workspaceRoot}`,
        workspaceRoot,
      })),
    });
    const groups = [group("a", "local", "remote"), group("b", "local"), group("c", "local")];

    const next = reorderProjects(makeUiState(), groups, 0, 2);

    expect(next.projectOrder).toEqual(["local:b", "local:c", "local:a", "remote:a"]);
  });
});

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      sidebarExcludedEnvironmentIds: ["studio", "", " ", "offline-host", "studio"],
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      projectSections: [],
      projectSectionByProjectKey: {},
      sidebarExcludedEnvironmentIds: ["studio", "offline-host"],
      pullRequestMergeMethod: "merge",
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps another tab's preferences and visits when flushing local changes", async () => {
    const tab = Object.assign(new EventTarget(), { localStorage: localStorageStub });
    vi.stubGlobal("window", tab);
    vi.resetModules();
    const { useUiStateStore } = await import("./uiStateStore");
    const local = useUiStateStore.getState();
    const earlier = "2026-02-25T12:30:00.000Z";
    const later = "2026-02-25T12:35:00.000Z";
    local.setProjectExpanded("local", false);
    local.markThreadVisited("local", earlier);
    local.markThreadVisited("shared", earlier);
    local.markThreadUnread("unread", earlier);

    persistState(
      makeUiState({
        pullRequestMergeMethod: "squash",
        projectExpandedById: { other: false },
        threadLastVisitedAtById: { other: later, shared: later, unread: later },
      }),
    );
    tab.dispatchEvent(new Event("beforeunload"));

    expect(JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY)!)).toMatchObject({
      pullRequestMergeMethod: "squash",
      projectExpandedById: { local: false, other: false },
      threadLastVisitedAtById: {
        local: earlier,
        other: later,
        shared: later,
        unread: "2026-02-25T12:29:59.999Z",
      },
    });
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("studio")],
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      projectSections: [],
      projectSectionByProjectKey: {},
      sidebarProjectScopeKey: null,
      sidebarExcludedEnvironmentIds: ["studio"],
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });
});

describe("project sections", () => {
  it("creates a section holding the given projects and moves them between sections", () => {
    const created = createProjectSection(makeUiState(), { id: "work", name: " Work " }, ["a", "b"]);
    expect(created.projectSections).toEqual([{ id: "work", name: "Work", collapsed: false }]);
    expect(created.projectSectionByProjectKey).toEqual({ a: "work", b: "work" });

    const withHome = createProjectSection(created, { id: "home", name: "Home" });
    const moved = moveProjectsToSection(withHome, ["b"], "home");
    expect(moved.projectSectionByProjectKey).toEqual({ a: "work", b: "home" });
    expect(moveProjectsToSection(moved, ["b"], "home")).toBe(moved);
    expect(moveProjectsToSection(moved, ["b"], "missing")).toBe(moved);
    expect(moveProjectsToSection(moved, ["a"], null).projectSectionByProjectKey).toEqual({
      b: "home",
    });
  });

  it("returns a deleted section's projects to the unsectioned list", () => {
    const state = createProjectSection(
      createProjectSection(makeUiState(), { id: "work", name: "Work" }, ["a"]),
      { id: "home", name: "Home" },
      ["b"],
    );
    const deleted = deleteProjectSection(state, "work");
    expect(deleted.projectSections.map((section) => section.id)).toEqual(["home"]);
    expect(deleted.projectSectionByProjectKey).toEqual({ b: "home" });
  });

  it("moves a section up and down within bounds", () => {
    const state = createProjectSection(
      createProjectSection(makeUiState(), { id: "work", name: "Work" }),
      { id: "home", name: "Home" },
    );
    expect(moveProjectSection(state, "home", -1).projectSections.map((s) => s.id)).toEqual([
      "home",
      "work",
    ]);
    expect(moveProjectSection(state, "home", 1)).toBe(state);
  });

  it("drops memberships that point at a section that no longer exists", () => {
    const parsed = parsePersistedState({
      projectSections: [
        { id: "work", name: "Work", collapsed: true },
        { id: "work", name: "Duplicate", collapsed: false },
      ],
      projectSectionByProjectKey: { a: "work", b: "gone" },
    });
    expect(parsed.projectSections).toEqual([{ id: "work", name: "Work", collapsed: true }]);
    expect(parsed.projectSectionByProjectKey).toEqual({ a: "work" });
  });
});
