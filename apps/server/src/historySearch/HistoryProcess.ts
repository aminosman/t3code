// oxlint-disable effecttsgo/node-builtin-import -- lifecycle of the dedicated history process.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { HistorySearch, HistorySearchError, type HistorySearchShape } from "./HistorySearch.ts";

export type Request = { id: number; method: keyof HistorySearchShape; input?: unknown };
export type Reply = { id: number; value?: unknown; error?: string };
type Output<K extends keyof HistorySearchShape> = Effect.Success<
  HistorySearchShape[K] extends (...args: never[]) => infer A ? A : HistorySearchShape[K]
>;

/**
 * A search answers in seconds. One that has not answered by now is waiting on
 * something that will not come (Dec 14 2026: a lock held behind a file read
 * that never returned stalled every search for fifteen hours), so the child is
 * restarted rather than left to hang every caller after it.
 */
const REQUEST_TIMEOUT = "60 seconds";
/** A refresh drains the whole queue first, which can take a while after a long pause. */
const REFRESH_TIMEOUT = "10 minutes";

export const layer = Layer.effect(
  HistorySearch,
  Effect.gen(function* () {
    // The child attaches the source only after the server's schema migrations have finished.
    yield* SqlClient.SqlClient;
    const { dbPath } = yield* ServerConfig;
    const exe = yield* HostProcess.ExecutablePath;
    const standalone = yield* HostProcess.IsExecutable;
    const env = yield* HostProcess.Environment;
    const entry = NodeURL.fileURLToPath(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    );
    const args = [...(standalone ? [] : [entry]), "__history-index", dbPath];
    let child: NodeChildProcess.ChildProcess | undefined;
    let ready = false;
    let nextId = 0;
    const waiting = new Map<number, (reply: Reply) => void>();
    const outgoing = new Map<number, () => void>();
    const supervise = Effect.callback<void>((resume) => {
      const proc = NodeChildProcess.spawn(exe, args, {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        windowsHide: true,
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      });
      child = proc;
      ready = false;
      proc.on("message", (reply: Reply | { ready: true }) => {
        if (child !== proc) return;
        if ("ready" in reply) {
          ready = true;
          for (const send of outgoing.values()) send();
          outgoing.clear();
        } else waiting.get(reply.id)?.(reply);
      });
      const stopped = () => {
        if (child !== proc) return;
        child = undefined;
        ready = false;
        outgoing.clear();
        for (const [id, finish] of waiting)
          finish({ id, error: "History indexer restarted. Retry the request." });
        resume(Effect.void);
      };
      proc.once("error", stopped);
      proc.once("exit", stopped);
      return Effect.sync(() => {
        if (proc.connected) proc.disconnect();
        if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      });
    });
    yield* supervise.pipe(
      Effect.andThen(Effect.sleep("3 seconds")),
      Effect.forever,
      Effect.forkScoped,
    );
    const request = <K extends keyof HistorySearchShape>(method: K, input?: unknown) =>
      Effect.callback<Output<K>, HistorySearchError>((resume) => {
        const id = ++nextId;
        const finish = (reply: Reply) => {
          if (!waiting.delete(id)) return;
          resume(
            reply.error !== undefined
              ? Effect.fail(new HistorySearchError({ reason: reply.error }))
              : Effect.succeed(reply.value as Output<K>),
          );
        };
        waiting.set(id, finish);
        const send = () =>
          child!.send({ id, method, input } satisfies Request, (error) => {
            if (error) finish({ id, error: error.message });
          });
        if (ready) send();
        else outgoing.set(id, send);
        return Effect.sync(() => {
          waiting.delete(id);
          outgoing.delete(id);
        });
      }).pipe(
        Effect.timeoutOrElse({
          duration: method === "refresh" ? REFRESH_TIMEOUT : REQUEST_TIMEOUT,
          orElse: () =>
            Effect.sync(() => child?.kill()).pipe(
              Effect.andThen(
                Effect.fail(
                  new HistorySearchError({
                    reason: "History indexer did not answer and was restarted. Retry the request.",
                  }),
                ),
              ),
            ),
        }),
      );
    return HistorySearch.of({
      search: Effect.fn("HistorySearch.search")((input) => request("search", input)),
      readMessages: Effect.fn("HistorySearch.readMessages")((input) =>
        request("readMessages", input),
      ),
      listMeetings: Effect.fn("HistorySearch.listMeetings")((input) =>
        request("listMeetings", input),
      ),
      readMeeting: Effect.fn("HistorySearch.readMeeting")((input) => request("readMeeting", input)),
      writeMyNotes: Effect.fn("HistorySearch.writeMyNotes")((input) =>
        request("writeMyNotes", input),
      ),
      recordOpen: Effect.fn("HistorySearch.recordOpen")((input) =>
        request("recordOpen", input).pipe(Effect.ignore),
      ),
      recordFeedback: Effect.fn("HistorySearch.recordFeedback")((input) =>
        request("recordFeedback", input).pipe(Effect.orElseSucceed(() => null)),
      ),
      refresh: request("refresh"),
    });
  }),
);
