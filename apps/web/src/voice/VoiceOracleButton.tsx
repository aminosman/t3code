import { AudioLinesIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

import { openVoiceMode } from "./voiceModeBus";

/** The chat header's way into the voice oracle. */
export function VoiceOracleButton() {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label="Talk to the voice oracle"
          onClick={() => openVoiceMode()}
        />
      }
      label="Voice oracle"
    >
      <AudioLinesIcon className="size-4" />
    </SharedTooltipTrigger>
  );
}
