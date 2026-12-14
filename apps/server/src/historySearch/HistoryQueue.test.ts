// @effect-diagnostics nodeBuiltinImport:off -- real SQLite transactions exercise the triggers.
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { installQueue, pendingBatch, acknowledge } from "./HistoryQueue.ts";

it("coalesces finished messages transactionally and retains a racing edit after acknowledgement", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_v2_projection_messages(message_id TEXT PRIMARY KEY, streaming INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, title TEXT);`);
  installQueue(db);
  db.exec("INSERT INTO orchestration_v2_projection_messages VALUES ('a',1,'draft')");
  acknowledge(db, pendingBatch(db));
  db.exec("UPDATE orchestration_v2_projection_messages SET payload_json='delta'");
  expect(pendingBatch(db)).toEqual([]);
  db.exec("UPDATE orchestration_v2_projection_messages SET streaming=0");
  const first = pendingBatch(db);
  expect(first).toHaveLength(1);
  db.exec("BEGIN; DELETE FROM orchestration_v2_projection_messages; ROLLBACK");
  expect(pendingBatch(db)).toEqual(first);
  db.exec("DELETE FROM orchestration_v2_projection_messages");
  acknowledge(db, first);
  const deletion = pendingBatch(db);
  expect(deletion).toHaveLength(1);
  acknowledge(db, deletion);
  expect(pendingBatch(db)).toEqual([]);
});
