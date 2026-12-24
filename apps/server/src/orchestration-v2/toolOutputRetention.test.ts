import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import * as Fiber from "effect/Fiber";

import { runMigrations } from "../persistence/Migrations.ts";
import { trimOldToolOutput, trimStoredToolOutput } from "./toolOutputRetention.ts";

const NOW = Date.parse("2026-12-24T00:00:00.000Z");
const OLD = "2026-08-01T00:00:00.000Z";
const RECENT = "2026-12-01T00:00:00.000Z";
const LONG = `start ${"x".repeat(20_000)} end`;

const addThread = Effect.fnUntraced(function* (id: string, updatedAt: string) {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string; type: string; notnull: number; dflt_value: unknown }>`
    PRAGMA table_info(orchestration_v2_projection_threads)
  `;
  const known: Record<string, string> = {
    thread_id: id,
    updated_at: updatedAt,
    created_at: OLD,
    payload_json: "{}",
  };
  const row = Object.fromEntries(
    columns
      .filter((column) => column.name in known || (column.notnull && column.dflt_value === null))
      .map((column) => [
        column.name,
        known[column.name] ?? (column.type === "INTEGER" ? 0 : `${column.name}-value`),
      ]),
  );
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert(row)}`;
});

const addItem = Effect.fnUntraced(function* (
  id: string,
  threadId: string,
  item: Record<string, unknown> & { readonly type: string },
  options: { readonly inline?: boolean; readonly status?: string } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const status = options.status ?? "completed";
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
    ) VALUES (
      ${id}, ${threadId}, 1, ${item.type}, ${status}, ${OLD},
      ${JSON.stringify({ id, ...item })}, ${options.inline ? 1 : 0}
    )
  `;
});

const readItem = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${id}
  `;
  return JSON.parse(row!.payload_json) as Record<string, any>;
});

const trim = (now = NOW, stillWanted?: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const fiber = yield* trimOldToolOutput(90, now, stillWanted).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 hour");
    return yield* Fiber.join(fiber);
  });

const command = (output: string, extra: Record<string, unknown> = {}) => ({
  type: "command_execution",
  input: `run ${LONG}`,
  output,
  ...extra,
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("tool output retention", (it) => {
  it.effect("cuts only long tool output of threads quiet for the whole period", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* addThread("quiet", OLD);
      yield* addThread("busy", RECENT);
      yield* addItem("quiet-command", "quiet", command(LONG, { exitCode: 0 }));
      yield* addItem("quiet-short", "quiet", command("ok"));
      yield* addItem("quiet-running", "quiet", command(LONG), { status: "running" });
      yield* addItem(
        "quiet-page",
        "quiet",
        { type: "dynamic_tool", output: LONG },
        { inline: true },
      );
      yield* addItem("quiet-reply", "quiet", { type: "assistant_message", text: LONG });
      yield* addItem("quiet-thinking", "quiet", { type: "reasoning", text: LONG });
      yield* addItem("quiet-edit", "quiet", { type: "file_change", diffStr: LONG });
      yield* addItem("quiet-tool", "quiet", {
        type: "dynamic_tool",
        input: { text: LONG },
        output: { content: [{ type: "text", text: LONG }] },
      });
      yield* addItem("busy-command", "busy", command(LONG));

      const result = yield* trim();
      assert.deepStrictEqual([result.threads, result.items], [1, 2]);
      assert.isAbove(result.bytes, 30_000);

      const cut = yield* readItem("quiet-command");
      assert.match(
        cut.output,
        /^start x+\n\n\[[\d,]+ characters removed after 90 days\]\n\nx+ end$/,
      );
      assert.isBelow(cut.output.length, 3_000);
      assert.deepStrictEqual([cut.input, cut.exitCode], [`run ${LONG}`, 0]);

      const tool = yield* readItem("quiet-tool");
      assert.strictEqual(tool.input.text, LONG);
      assert.match(tool.output.content[0].text, /characters removed after 90 days/);

      assert.strictEqual((yield* readItem("quiet-short")).output, "ok");
      assert.strictEqual((yield* readItem("quiet-running")).output, LONG);
      assert.strictEqual((yield* readItem("quiet-page")).output, LONG);
      assert.strictEqual((yield* readItem("quiet-reply")).text, LONG);
      assert.strictEqual((yield* readItem("quiet-thinking")).text, LONG);
      assert.strictEqual((yield* readItem("quiet-edit")).diffStr, LONG);
      assert.strictEqual((yield* readItem("busy-command")).output, LONG);

      // Nothing aged out since, then the busy thread does.
      assert.strictEqual((yield* trim()).items, 0);
      assert.strictEqual((yield* trim(Date.parse("2027-04-01T00:00:00.000Z"))).items, 1);
      assert.match((yield* readItem("busy-command")).output, /characters removed/);
    }),
  );

  it.effect("stops, and finishes later, when the setting changes during a pass", () =>
    Effect.gen(function* () {
      const later = Date.parse("2028-01-01T00:00:00.000Z");
      yield* addThread("aged", "2027-06-01T00:00:00.000Z");
      yield* addItem("aged-command", "aged", command(LONG));
      assert.strictEqual((yield* trim(later, Effect.succeed(false))).items, 0);
      assert.strictEqual((yield* readItem("aged-command")).output, LONG);
      assert.strictEqual((yield* trim(later)).items, 1);
    }),
  );
});

it("keeps a failure that only the removed text showed", () => {
  const output = `${"x".repeat(5_000)}\nexit code 2\n${"y".repeat(5_000)}`;
  const before = trimStoredToolOutput(JSON.stringify(command(output)), 90)!;
  const failed = JSON.parse(before) as Record<string, unknown>;
  const plain = JSON.parse(
    trimStoredToolOutput(JSON.stringify(command("z".repeat(10_000))), 90)!,
  ) as Record<string, unknown>;
  assert.strictEqual(failed.outputIndicatesFailure, true);
  assert.strictEqual(plain.outputIndicatesFailure, undefined);
});

it("cuts long lists and images, and leaves broken rows alone", () => {
  const tool = (output: unknown) => JSON.stringify({ type: "dynamic_tool", output });
  const list = trimStoredToolOutput(tool(Array.from({ length: 5_000 }, (_, n) => ({ n }))), 90)!;
  assert.isBelow(list.length, 5_000);
  const image = trimStoredToolOutput(
    tool([{ type: "image", data: "A".repeat(9_000), mimeType: "image/png" }]),
    90,
  )!;
  assert.deepStrictEqual((JSON.parse(image) as { output: unknown }).output, [
    { type: "text", text: "[Image removed after 90 days]" },
  ]);
  assert.strictEqual(trimStoredToolOutput("{broken", 90), undefined);
});
