import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with browser and device tools", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true },
    );

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });
});

describe("Codex runtime context", () => {
  it("carries every runtime block, in order, across numbered entries", () => {
    const instructions = runtimeInstructions({ model: "gpt-6.1-sol" });
    const order = [
      "<runtime_info>",
      "<pull_request_linking>",
      "<history>",
      "- Owned: delegate_task.",
      "Picking the model:",
      "t3_any_thread_wait collects its reply",
    ].map((marker) => instructions.indexOf(marker));
    NodeAssert.ok(order.every((index) => index >= 0));
    NodeAssert.deepEqual(
      order,
      [...order].sort((left, right) => left - right),
    );
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return Object.entries(buildCodexAdditionalContext(runtime))
    .filter(([key]) => key.startsWith("t3_code_runtime_"))
    .map(([, entry]) => entry.value)
    .join("\n\n");
}
