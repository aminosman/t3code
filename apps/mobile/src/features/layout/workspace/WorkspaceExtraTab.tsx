import type { ReactNode } from "react";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { MeetingsScreen } from "../../meetings/MeetingsScreen";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";

/** The one-page tabs: Meetings under its own page header, the others under the workspace's. */
export function WorkspaceExtraTab(props: {
  readonly tab: Extract<NavigationTab, "meetings" | "usage" | "workflows">;
  readonly headerTrailing?: ReactNode;
}) {
  if (props.tab === "meetings") {
    return (
      <>
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <MeetingsScreen embedded />
      </>
    );
  }
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
