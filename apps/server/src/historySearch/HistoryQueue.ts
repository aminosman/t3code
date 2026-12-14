// @effect-diagnostics nodeBuiltinImport:off -- these connections belong to the indexer process.
import type * as NodeSqlite from "node:sqlite";

const sources = [
  {
    table: "orchestration_v2_projection_messages",
    key: "message_id",
    stream: "streaming",
    kind: "message",
  },
  {
    table: "projection_thread_messages",
    key: "message_id",
    stream: "is_streaming",
    kind: "message",
  },
  { table: "orchestration_v2_projection_threads", key: "thread_id", stream: null, kind: "title" },
] as const;

type Key = { kind: "message" | "title"; doc_key: string };
type Pending = Key & { revision: number };
const batchSize = 32;

function transaction<T>(db: NodeSqlite.DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function installQueue(db: NodeSqlite.DatabaseSync) {
  return transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS roost_history_queue (
      kind TEXT NOT NULL, doc_key TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(kind, doc_key))`);
    const available = sources.filter(({ table }) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table),
    );
    for (const { table, key, stream, kind } of available) {
      for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
        const row = event === "DELETE" ? "OLD" : "NEW";
        // Inserts/deletes can hide or reveal a legacy row with the same ID.
        // Skip only intermediate streaming deltas.
        const when = stream
          ? event === "UPDATE"
            ? `OLD.${stream}=0 OR NEW.${stream}=0`
            : "1"
          : event === "UPDATE"
            ? "OLD.title IS NOT NEW.title"
            : "1";
        db.exec(`CREATE TRIGGER IF NOT EXISTS roost_queue_${table}_${event}
          AFTER ${event} ON ${table} WHEN ${when}
          BEGIN INSERT INTO roost_history_queue(kind,doc_key) VALUES ('${kind}', ${row}.${key})
            ON CONFLICT(kind,doc_key) DO UPDATE SET revision=revision+1;
          END`);
      }
    }
    return available;
  });
}

export function pendingBatch(db: NodeSqlite.DatabaseSync) {
  return db
    .prepare("SELECT kind, doc_key, revision FROM roost_history_queue ORDER BY rowid LIMIT ?")
    .all(batchSize) as Pending[];
}

export function acknowledge(db: NodeSqlite.DatabaseSync, rows: Pending[]) {
  if (!rows.length) return;
  const remove = db.prepare(
    "DELETE FROM roost_history_queue WHERE kind=? AND doc_key=? AND revision=?",
  );
  transaction(db, () => {
    for (const row of rows) remove.run(row.kind, row.doc_key, row.revision);
  });
}

/** Runs in the child. Only queue installation and conditional acknowledgement need the source writer. */
export function makeDrain(source: NodeSqlite.DatabaseSync, index: NodeSqlite.DatabaseSync) {
  const tables = installQueue(source);
  index.exec(`CREATE TABLE IF NOT EXISTS roost_history_backfill (
    table_name TEXT PRIMARY KEY, last_key TEXT NOT NULL, done INTEGER NOT NULL)`);
  const exists = (name: string) =>
    source.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name);
  const hasLegacy = tables.some(({ table }) => table === "projection_thread_messages");
  const message =
    source.prepare(`SELECT thread_id AS container, message_id AS ref, role, created_at AS at,
    updated_at AS version, CASE WHEN streaming=0 AND role IN ('user','assistant')
    THEN json_extract(payload_json,'$.text') END AS text FROM orchestration_v2_projection_messages WHERE message_id=?`);
  const legacy = hasLegacy
    ? source.prepare(`SELECT thread_id AS container, message_id AS ref, role, created_at AS at,
    updated_at AS version, CASE WHEN is_streaming=0 THEN text END AS text FROM projection_thread_messages WHERE message_id=?`)
    : null;
  const title =
    source.prepare(`SELECT thread_id AS container, NULL AS ref, 'title' AS role, NULL AS at,
    title AS version, title AS text FROM orchestration_v2_projection_threads WHERE thread_id=?`);
  const existing = index.prepare("SELECT id FROM roost_history_docs WHERE kind=? AND doc_key=?");
  const sameDocument = index.prepare(`SELECT 1 FROM roost_history_search s
    JOIN roost_history_docs d ON d.id=s.rowid
    WHERE s.rowid=? AND d.version=? AND s.text=? AND s.container_id=?
      AND s.ref IS ? AND s.role=? AND s.at IS ?`);
  const remove = [
    "roost_history_search WHERE rowid",
    "roost_history_vectors WHERE doc_id",
    "roost_history_docs WHERE id",
  ].map((clause) => index.prepare(`DELETE FROM ${clause}=?`));
  const add = index.prepare(
    "INSERT INTO roost_history_docs(kind,doc_key,version,indexed) VALUES(?,?,?,1)",
  );
  const addText = index.prepare(
    "INSERT INTO roost_history_search(rowid,text,source,container_id,ref,role,at) VALUES(?,?,'thread',?,?,?,?)",
  );
  // Reuse existing embeddings during the move when both the model and the original text match.
  const oldVector =
    exists("roost_history_vectors") &&
    exists("roost_history_search") &&
    exists("roost_history_docs")
      ? source.prepare(`SELECT v.model,v.vector FROM roost_history_docs d JOIN roost_history_vectors v ON v.doc_id=d.id
        JOIN roost_history_search s ON s.rowid=d.id WHERE d.kind=? AND d.doc_key=? AND d.version=? AND s.text=?`)
      : null;
  const addVector = index.prepare(
    "INSERT INTO roost_history_vectors(doc_id,model,vector) VALUES(?,?,?)",
  );
  const markEmbedded = index.prepare("UPDATE roost_history_docs SET embedded=1 WHERE id=?");
  function apply({ kind, doc_key }: Key, model: string) {
    const row =
      kind === "title" ? title.get(doc_key) : (message.get(doc_key) ?? legacy?.get(doc_key));
    const old = existing.get(kind, doc_key);
    if (old) {
      // A retried acknowledgement or a V1 import can deliver the same document again.
      // Keep its existing rowid and embedding when the searchable fields still match.
      if (
        row?.text &&
        sameDocument.get(
          old.id!,
          row.version!,
          row.text,
          row.container!,
          row.ref!,
          row.role!,
          row.at!,
        )
      )
        return;
      for (const stmt of remove) stmt.run(old.id!);
    }
    if (!row || !row.text) return;
    const id = add.run(kind, doc_key, row.version!).lastInsertRowid;
    addText.run(id, row.text, row.container!, row.ref!, row.role!, row.at!);
    const vector = oldVector?.get(kind, doc_key, row.version!, row.text);
    if (vector?.model === model) {
      addVector.run(id, model, vector.vector!);
      markEmbedded.run(id);
    }
  }
  const progress = index.prepare(
    "SELECT last_key,done FROM roost_history_backfill WHERE table_name=?",
  );
  const save = index.prepare("INSERT OR REPLACE INTO roost_history_backfill VALUES (?,?,?)");
  return (model: string) => {
    const pending = pendingBatch(source);
    if (pending.length) {
      transaction(index, () => {
        for (const row of pending) apply(row, model);
      });
      acknowledge(source, pending);
    }
    // Backfill one keyset page per tick, alongside new work. Commit progress with its documents.
    for (const { table, key, kind } of tables) {
      const cursor = progress.get(table);
      if (cursor?.done) continue;
      const rows = source
        .prepare(`SELECT ${key} AS id FROM ${table} WHERE ${key}>? ORDER BY ${key} LIMIT ?`)
        .all(cursor?.last_key ?? "", batchSize);
      transaction(index, () => {
        for (const row of rows) {
          const id = String(row.id);
          if (!existing.get(kind, id)) apply({ kind, doc_key: id }, model);
        }
        save.run(table, rows.at(-1)?.id ?? "", Number(rows.length < batchSize));
      });
      return true;
    }
    return pending.length > 0;
  };
}
