import { createFileRoute } from "@tanstack/react-router";

import { VoiceOracleSettingsPanel } from "../components/settings/VoiceOracleSettingsPanel";

export const Route = createFileRoute("/_chat/settings/voice-oracle")({
  component: VoiceOracleSettingsPanel,
});
