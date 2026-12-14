// @effect-diagnostics nodeBuiltinImport:off -- standalone Node/Electron worker entry.
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Embedder from "./Embedder.ts";
import * as History from "./HistorySearch.ts";
import { makeDrain } from "./HistoryQueue.ts";
import type { Request, Reply } from "./HistoryProcess.ts";

export async function run(sourcePath: string) {
  if (!process.connected || !process.send || !sourcePath)
    throw new Error("History worker requires a server IPC channel and database path.");
  process.once("disconnect", () => process.exit(0));
  using source = new NodeSqlite.DatabaseSync(sourcePath);
  // The server owns WAL checkpoints on the chat database. A queue acknowledgement
  // should never initiate a checkpoint on the foreground writer's behalf.
  source.exec("PRAGMA busy_timeout=1000; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=NORMAL");
  const filename = sourcePath + ".history.sqlite";
  const services = History.layerWith({ sourcePath }).pipe(
    Layer.provide(Embedder.layerOllama),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeSqliteClient.layer({ filename })),
    Layer.provide(NodeServices.layer),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const history = yield* History.HistorySearch;
        using index = new NodeSqlite.DatabaseSync(filename);
        index.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL");
        const drain = makeDrain(source, index);
        const model = History.vectorSpace(
          process.env.ROOST_EMBED_MODEL?.trim() || "embeddinggemma",
        );
        const drainBatch = Effect.try({
          try: () => drain(model),
          catch: (cause) => new History.HistorySearchError({ reason: String(cause) }),
        });
        const flush = Effect.gen(function* () {
          while (yield* drainBatch) yield* Effect.yieldNow;
          return yield* history.refresh;
        });
        // Let user requests and other applications run between short indexing transactions.
        yield* drainBatch.pipe(
          Effect.catch((error) =>
            Effect.logWarning("History indexing will retry", error).pipe(Effect.as(false)),
          ),
          Effect.flatMap((busy) => Effect.sleep(busy ? "50 millis" : "2 seconds")),
          Effect.forever,
          Effect.forkScoped,
        );
        yield* Effect.sleep("1 minute").pipe(
          Effect.andThen(history.refresh),
          Effect.ignore,
          Effect.forever,
          Effect.forkScoped,
        );
        const runRequest = Effect.runPromiseWith(yield* Effect.context<never>());
        return yield* Effect.callback<never>(() => {
          const handle = async ({ id, method, input }: Request) => {
            let reply: Reply;
            try {
              const value = method === "refresh" ? flush : history[method](input as never);
              reply = {
                id,
                value: await runRequest(
                  value as Effect.Effect<unknown, History.HistorySearchError>,
                ),
              };
            } catch (error) {
              reply = { id, error: error instanceof Error ? error.message : String(error) };
            }
            if (process.connected) process.send?.(reply);
          };
          process.on("message", handle);
          process.send?.({ ready: true });
          return Effect.sync(() => {
            process.off("message", handle);
          });
        });
      }).pipe(Effect.provide(services)),
    ),
  );
}
