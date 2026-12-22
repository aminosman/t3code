import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  sharedSlotAbsentee,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("shows Roost's own tabs, and completes a saved order that names pull requests without them", () => {
    expect(visibleNavigationTabs(undefined, [])).toEqual(["home", "threads", "meetings", "usage"]);
    expect(resolveNavigationTabOrder(["pullRequests", "usage", "issues"])).toEqual([
      "usage",
      "home",
      "threads",
      "meetings",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["usage", "pullRequests"], "threads", "pullRequests"),
      ),
    ).toEqual(["home", "threads", "meetings"]);
  });

  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    expect(sharedSlotAbsentee("threads", "pullRequests", ["pullRequests"])).toBe("pullRequests");
    expect(sharedSlotAbsentee("issues", "issues", ["issues"])).toBe("issues");
    expect(sharedSlotAbsentee("threads", "issues", [])).toBe("pullRequests");
  });
});
