import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

// These in-memory limits prevent runaway agent loops, not ordinary delegation.
// Both reset when the server restarts.
export const STARTS_PER_HOUR = 200;
export const MAX_DEPTH = 50;
const HOUR_MS = 3_600_000;

export class AgentStartGuard extends Context.Service<
  AgentStartGuard,
  {
    /**
     * Counts `count` more starts for this caller, or refuses when they would pass either limit.
     * They are counted before they run, so starts made at once cannot pass the limit together.
     */
    readonly admit: (
      callerId: ThreadId,
      count?: number,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    /**
     * Names what the admitted starts set working. A retry names one that is already known, and
     * its start is given back.
     */
    readonly record: (callerId: ThreadId, started: ReadonlyArray<string>) => Effect.Effect<void>;
    /**
     * Admits `count` starts, then runs `start`, which names each as it happens. Those a failed
     * `start` never named are given back.
     */
    readonly run: <A, E, R>(
      callerId: ThreadId,
      count: number,
      start: (onStarted: (id: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OrchestratorMcpFailure, R>;
  }
>()("t3/mcp/AgentStartGuard") {}

const make = Effect.gen(function* () {
  const depthByThread = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const startsByCaller = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<number>>>(new Map());

  const admit = Effect.fn("AgentStartGuard.admit")(function* (callerId: ThreadId, count = 1) {
    if (count <= 0) return;
    const depth = (yield* Ref.get(depthByThread)).get(callerId) ?? 0;
    if (depth >= MAX_DEPTH) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          `This thread is ${MAX_DEPTH} layers of agent-started threads below the user, the most ` +
          "allowed; report back in your reply and let the thread that asked decide.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const refusedAt = yield* Ref.modify(startsByCaller, (map) => {
      const recent = (map.get(callerId) ?? []).filter((at) => now - at < HOUR_MS);
      if (recent.length + count > STARTS_PER_HOUR) return [recent.length, map] as const;
      const starts = [...recent, ...Array.from({ length: count }, () => now)];
      return [null, new Map([...map, [callerId, starts]])] as const;
    });
    if (refusedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          `This thread has started ${refusedAt} agents in the last hour and may start ` +
          `${STARTS_PER_HOUR}; ask the user before starting more.`,
      });
    }
  });

  const giveBack = (callerId: ThreadId, count: number) =>
    count === 0
      ? Effect.void
      : Ref.update(
          startsByCaller,
          (map) => new Map([...map, [callerId, (map.get(callerId) ?? []).slice(0, -count)]]),
        );

  const record = Effect.fn("AgentStartGuard.record")(function* (
    callerId: ThreadId,
    started: ReadonlyArray<string>,
  ) {
    const repeated = yield* Ref.modify(depthByThread, (known) => {
      const depth = (known.get(callerId) ?? 0) + 1;
      const fresh = started.filter((id) => !known.has(id));
      return [
        started.length - fresh.length,
        fresh.length === 0
          ? known
          : new Map([...known, ...fresh.map((id) => [id, depth] as const)]),
      ] as const;
    });
    yield* giveBack(callerId, repeated);
  });

  const run = Effect.fn("AgentStartGuard.run")(function* <A, E, R>(
    callerId: ThreadId,
    count: number,
    start: (onStarted: (id: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
  ) {
    yield* admit(callerId, count);
    let named = 0;
    return yield* start((id) => {
      named += 1;
      return record(callerId, [id]);
    }).pipe(Effect.onError(() => giveBack(callerId, Math.max(0, count - named))));
  });

  return AgentStartGuard.of({ admit, record, run });
});

export const layer: Layer.Layer<AgentStartGuard> = Layer.effect(AgentStartGuard, make);
