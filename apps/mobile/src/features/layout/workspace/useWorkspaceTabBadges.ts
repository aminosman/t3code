import { useMemo } from "react";

import { useNowMinuteMs } from "../../../lib/clock";
import { useThreadShells } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { buildShelves, SHELF_ORDER, shelfNeedsUser } from "../../home/shelves";
import { useMeetingsEnvironment } from "../../meetings/use-meetings-environment";

/** What the tab bar marks: a meeting being recorded, and a thread that needs the user. */
export function useWorkspaceTabBadges() {
  const now = useNowMinuteMs();
  const threads = useThreadShells();
  const needsYou = useMemo(() => {
    const shelves = buildShelves(threads, now);
    return SHELF_ORDER.some((kind) => shelfNeedsUser(kind) && shelves[kind].length > 0);
  }, [threads, now]);
  const environmentId = useMeetingsEnvironment();
  const meetings = useEnvironmentQuery(
    environmentId ? serverEnvironment.meetingList({ environmentId, input: { limit: 10 } }) : null,
  ).data?.meetings;
  return { needsYou, meetingLive: meetings?.some((meeting) => meeting.live) === true };
}
