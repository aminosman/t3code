import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Roost: tool output is most of an old database, and is rarely read again. Long after a thread's
 * last activity only the start and end of each output are worth keeping. Messages, reasoning,
 * commands, tool inputs, exit codes and file changes are never touched.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** Output up to this long stays whole: cutting it would save nothing worth the loss. */
const KEEP_WHOLE_CHARS = 4_000;
const KEEP_HEAD_CHARS = 1_200;
const KEEP_TAIL_CHARS = 1_200;
const PAGE_SIZE = 50;
/** `last_sequence` holds the newest cutoff (epoch ms) a finished pass covered. */
export const TOOL_OUTPUT_TRIMMED_THROUGH = "tool-output-trimmed-through";

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function excerpt(text: string, days: number): string {
  if (text.length <= KEEP_WHOLE_CHARS) return text;
  let head = text.slice(0, KEEP_HEAD_CHARS);
  let tail = text.slice(-KEEP_TAIL_CHARS);
  // Never leave half of a surrogate pair at either cut.
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  const removed = (text.length - head.length - tail.length).toLocaleString("en-US");
  return `${head}\n\n[${removed} characters removed after ${days} days]\n\n${tail}`;
}

/** Keeps the shape of a structured result, so readers still find its text where they look. */
function excerptValue(value: unknown, days: number): unknown {
  if (typeof value === "string") return excerpt(value, days);
  if (Array.isArray(value)) return value.map((entry) => excerptValue(entry, days));
  if (!isRecord(value)) return value;
  // Cut image data cannot be drawn.
  if (value.type === "image" && JSON.stringify(value).length > KEEP_WHOLE_CHARS) {
    return { type: "text", text: `[Image removed after ${days} days]` };
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, excerptValue(entry, days)]),
  );
}

/** Returns the stored item with its long output cut, or undefined when there is nothing to cut. */
export function trimStoredToolOutput(payloadJson: string, days: number): string | undefined {
  let item: unknown;
  try {
    item = JSON.parse(payloadJson);
  } catch {
    return undefined;
  }
  if (!isRecord(item)) return undefined;
  const { output } = item;
  if (item.type === "command_execution") {
    if (typeof output !== "string" || output.length <= KEEP_WHOLE_CHARS) return undefined;
    // Without an exit code the text decides whether the command failed; settle that first.
    const failed = commandIndicatesFailure(
      item as unknown as Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
    );
    return JSON.stringify({
      ...item,
      output: excerpt(output, days),
      ...(failed ? { outputIndicatesFailure: true } : {}),
    });
  }
  if (item.type !== "dynamic_tool" || output === undefined || output === null) return undefined;
  const size = (typeof output === "string" ? output : JSON.stringify(output)).length;
  if (size <= KEEP_WHOLE_CHARS) return undefined;
  let next = excerptValue(output, days);
  // Many small values, such as a long list, only shrink as one text.
  if (typeof next !== "string") {
    const text = JSON.stringify(next);
    if (text.length > 4 * KEEP_WHOLE_CHARS) next = excerpt(text, days);
  }
  const trimmed = JSON.stringify({ ...item, output: next });
  return trimmed.length < payloadJson.length ? trimmed : undefined;
}

/**
 * Trims every thread whose last activity is older than `days`. A finished pass records its cutoff,
 * so the next one reads only threads that aged out since; new activity gives a thread a new date.
 */
export const trimOldToolOutput = Effect.fn("toolOutputRetention.trimOldToolOutput")(function* (
  days: number,
  now: number,
  stillWanted: Effect.Effect<boolean> = Effect.succeed(true),
) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = now - days * DAY_MS;
  const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoff));
  const [mark] = yield* sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${TOOL_OUTPUT_TRIMMED_THROUGH}
  `.pipe(NodeSqliteClient.readOnly);
  const through = DateTime.formatIso(DateTime.makeUnsafe(mark?.last_sequence ?? 0));
  const result = { threads: 0, items: 0, bytes: 0 };
  if (through >= cutoffIso) return result;
  const threads = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE updated_at >= ${through} AND updated_at < ${cutoffIso}
  `.pipe(NodeSqliteClient.readOnly);
  for (const { thread_id: threadId } of threads) {
    let afterRowid = 0;
    let trimmedInThread = 0;
    while (true) {
      if (!(yield* stillWanted)) return result;
      // inline_work_output marks results the thread still renders, such as pages and MCP apps.
      const rows = yield* sql<{ readonly row_id: number; readonly payload_json: string }>`
        SELECT rowid AS row_id, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND rowid > ${afterRowid}
          AND type IN ('command_execution', 'dynamic_tool')
          AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
          AND inline_work_output <> 1
          AND length(payload_json) > ${KEEP_WHOLE_CHARS}
        ORDER BY rowid
        LIMIT ${PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const trimmed = trimStoredToolOutput(row.payload_json, days);
        if (trimmed === undefined) continue;
        // The date check drops the write when the thread woke up after it was read.
        const changed = yield* sql<{ readonly row_id: number }>`
          UPDATE orchestration_v2_projection_turn_items SET payload_json = ${trimmed}
          WHERE rowid = ${row.row_id} AND payload_json = ${row.payload_json}
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads thread
              WHERE thread.thread_id = ${threadId} AND thread.updated_at < ${cutoffIso}
            )
          RETURNING rowid AS row_id
        `;
        if (changed.length === 0) continue;
        trimmedInThread++;
        result.items++;
        result.bytes += Buffer.byteLength(row.payload_json) - Buffer.byteLength(trimmed);
      }
      // Leave the writer to the threads in use.
      yield* Effect.sleep(5);
      if (rows.length < PAGE_SIZE) break;
      afterRowid = rows.at(-1)!.row_id;
    }
    if (trimmedInThread > 0) result.threads++;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    ) VALUES (
      ${TOOL_OUTPUT_TRIMMED_THROUGH},
      ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
      ${cutoff},
      ${DateTime.formatIso(DateTime.makeUnsafe(now))}
    )
    ON CONFLICT(projection_name) DO UPDATE SET
      last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
  `;
  return result;
});
