// oxlint-disable effecttsgo/node-builtin-import -- A fixed loopback OAuth redirect is a Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import {
  MCP_CONNECTION_RESERVED_IDS,
  McpConnectionError,
  McpConnectionId,
  mcpConnectionIsUsable,
  ProjectId,
  type McpConnection,
  type McpConnectionConnectInput,
  type McpConnectionConnectResult,
  type McpConnectionHttpTransport,
  type McpConnectionStatus,
  type McpConnectionStatuses,
  type McpConnectionStdioTransport,
  type McpConnectionTestResult,
} from "@t3tools/contracts";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { mcpConnectionAuthSecretName as authSecretName } from "../../settingsSecrets.ts";
import { mcpConnectionCallbackResponse } from "./McpConnectionCallbackPage.ts";
import * as McpConnectionOAuth from "./McpConnectionOAuth.ts";
import { listUpstreamTools, serverNameOf, toolSummaries } from "./McpJsonRpc.ts";
import * as McpStdioHost from "./McpStdioHost.ts";

/**
 * Owns the user's MCP connections: their definitions in settings, their
 * sign-in state per project in the secret store, the OAuth dance, and the
 * credential the proxy puts on each upstream request. Everything that reaches
 * a client (status) or an agent (which servers a thread gets) comes from here.
 */

const OAuthProjectRecord = Schema.Struct({
  kind: Schema.Literal("oauth"),
  accessToken: Schema.String,
  refreshToken: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.String),
  resource: Schema.String,
  tokenEndpoint: Schema.String,
  revocationEndpoint: Schema.optionalKey(Schema.String),
  clientId: Schema.String,
  clientSecret: Schema.optionalKey(Schema.String),
  /** Set when the last refresh failed; the project needs a new sign-in. */
  error: Schema.optionalKey(Schema.String),
});
type OAuthProjectRecord = typeof OAuthProjectRecord.Type;

const BearerProjectRecord = Schema.Struct({
  kind: Schema.Literal("bearer"),
  token: Schema.String,
});

const ProjectAuthRecord = Schema.Union([OAuthProjectRecord, BearerProjectRecord]);
type ProjectAuthRecord = typeof ProjectAuthRecord.Type;

const ClientRecord = Schema.Struct({
  issuer: Schema.String,
  redirectUri: Schema.String,
  clientId: Schema.String,
  clientSecret: Schema.optionalKey(Schema.String),
});

const AuthRecord = Schema.Struct({
  version: Schema.Literal(1),
  client: Schema.optionalKey(ClientRecord),
  projects: Schema.Record(Schema.String, ProjectAuthRecord),
});
type AuthRecord = typeof AuthRecord.Type;

const AuthRecordJson = Schema.fromJsonString(AuthRecord);
const decodeAuthRecord = Schema.decodeUnknownEffect(AuthRecordJson);
const encodeAuthRecord = Schema.encodeEffect(AuthRecordJson);

const EMPTY_AUTH_RECORD: AuthRecord = { version: 1, projects: {} };

export const MCP_OAUTH_CALLBACK_PATH = "/oauth/mcp/callback";
const PENDING_FLOW_TTL_MS = 10 * 60 * 1_000;
// Long enough for the callback page to reach the browser before its listener closes.
const LOOPBACK_CLOSE_DELAY_MS = 1_000;

/** The addresses a fixed loopback redirect is served on; `localhost` may resolve to either. */
const loopbackListenHosts = (hostname: string): ReadonlyArray<string> =>
  hostname === "localhost" ? ["127.0.0.1", "::1"] : hostname === "[::1]" ? ["::1"] : [hostname];

const errnoCode = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

interface LoopbackListener {
  readonly scope: Scope.Closeable;
  /** The open sign-ins redirecting here; the listener closes when none are left. */
  readonly states: Set<string>;
}

interface PendingFlow {
  readonly connectionId: McpConnectionId;
  readonly projectId: ProjectId;
  readonly url: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly returnUrl?: string;
  readonly expiresAt: number;
}

export type McpConnectionUpstream =
  | { readonly kind: "http"; readonly url: string; readonly authorization?: string }
  | { readonly kind: "stdio"; readonly spec: McpStdioHost.McpStdioServerSpec };

export interface McpConnectionAgentServer {
  readonly id: McpConnectionId;
  readonly name: string;
  readonly projectId: ProjectId | null;
  readonly url?: string;
}

export interface McpConnectionCompletedOAuth {
  readonly connectionId: McpConnectionId;
  readonly name: string;
  readonly returnUrl?: string;
}

export interface McpConnectionServiceShape {
  readonly upsert: (
    id: McpConnectionId,
    config: McpConnection,
  ) => Effect.Effect<void, McpConnectionError>;
  readonly remove: (id: McpConnectionId) => Effect.Effect<void, McpConnectionError>;
  readonly setBearerToken: (
    id: McpConnectionId,
    projectId: ProjectId,
    token: string,
  ) => Effect.Effect<void, McpConnectionError>;
  readonly disconnect: (
    id: McpConnectionId,
    projectId: ProjectId,
  ) => Effect.Effect<void, McpConnectionError>;
  readonly startOAuth: (
    input: McpConnectionConnectInput,
  ) => Effect.Effect<McpConnectionConnectResult, McpConnectionError>;
  /** Handles the browser's redirect back; the result tells the page what to show. */
  readonly completeOAuth: (
    callbackUrl: URL,
  ) => Effect.Effect<McpConnectionCompletedOAuth, McpConnectionError>;
  readonly test: (
    id: McpConnectionId,
    projectId: ProjectId | null,
  ) => Effect.Effect<McpConnectionTestResult, McpConnectionError>;
  readonly statuses: Effect.Effect<McpConnectionStatuses>;
  readonly subscribeStatuses: Stream.Stream<McpConnectionStatuses>;
  /** The connections an agent working in `projectId` gets, in settings order. */
  readonly serversForProject: (
    projectId: ProjectId | null,
  ) => Effect.Effect<ReadonlyArray<McpConnectionAgentServer>>;
  /** What the proxy forwards to for one connection on behalf of one project. */
  readonly resolveUpstream: (
    id: McpConnectionId,
    projectId: ProjectId | null,
  ) => Effect.Effect<McpConnectionUpstream, McpConnectionError>;
  /**
   * After the upstream rejected `usedAuthorization`: a fresh credential when
   * one can be obtained (another request already refreshed, or a refresh
   * succeeds now), or none, in which case the project is marked as needing a
   * sign-in.
   */
  readonly recoverAfterRejection: (
    id: McpConnectionId,
    projectId: ProjectId | null,
    usedAuthorization: string | undefined,
  ) => Effect.Effect<Option.Option<string>>;
}

export class McpConnectionService extends Context.Service<
  McpConnectionService,
  McpConnectionServiceShape
>()("t3/mcp/connections/McpConnectionService") {}

const storageFailure = (cause: unknown) =>
  new McpConnectionError({
    reason: "storage_failed",
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const bearerHeader = (token: string) => (token.startsWith("Bearer ") ? token : `Bearer ${token}`);

/** The origin of an http(s) URL, or undefined for anything else. */
const httpOriginOf = (value: string): string | undefined => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stdioHost = yield* McpStdioHost.McpStdioHost;
  const statusPubSub = yield* PubSub.unbounded<McpConnectionStatuses>();
  const pendingFlows = new Map<string, PendingFlow>();
  const locks = new Map<string, Semaphore.Semaphore>();
  // The OAuth helpers need the HTTP client and crypto; capture exactly those
  // so the service's methods carry no requirements of their own.
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const httpServices = Context.make(HttpClient.HttpClient, httpClient).pipe(
    Context.add(SecureRandom.SecureRandom, random),
    Context.add(Digest.Digest, yield* Digest.Digest),
  );
  const provided =
    <Args extends ReadonlyArray<unknown>, A, E>(
      method: (
        ...args: Args
      ) => Effect.Effect<A, E, HttpClient.HttpClient | SecureRandom.SecureRandom | Digest.Digest>,
    ) =>
    (...args: Args) =>
      method(...args).pipe(Effect.provide(httpServices));
  const serviceScope = yield* Effect.scope;
  const loopbacks = new Map<string, LoopbackListener>();

  const lockFor = (id: string) =>
    Effect.suspend(() => {
      const existing = locks.get(id);
      if (existing) return Effect.succeed(existing);
      return Semaphore.make(1).pipe(Effect.tap((mutex) => Effect.sync(() => locks.set(id, mutex))));
    });
  const withLock = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
    lockFor(id).pipe(Effect.flatMap((mutex) => mutex.withPermits(1)(effect)));

  const readAuth = Effect.fn("McpConnectionService.readAuth")(function* (id: string) {
    const raw = yield* secrets.get(authSecretName(id)).pipe(Effect.mapError(storageFailure));
    if (Option.isNone(raw)) return EMPTY_AUTH_RECORD;
    return yield* decodeAuthRecord(Buffer.from(raw.value).toString("utf8")).pipe(
      Effect.orElseSucceed(() => EMPTY_AUTH_RECORD),
    );
  });

  const writeAuth = Effect.fn("McpConnectionService.writeAuth")(function* (
    id: string,
    record: AuthRecord,
  ) {
    if (record.client === undefined && Object.keys(record.projects).length === 0) {
      yield* secrets.remove(authSecretName(id));
      return;
    }
    const encoded = yield* encodeAuthRecord(record);
    yield* secrets.set(authSecretName(id), new TextEncoder().encode(encoded));
  }, Effect.mapError(storageFailure));

  const updateAuth = (id: string, update: (record: AuthRecord) => AuthRecord) =>
    withLock(id, readAuth(id).pipe(Effect.flatMap((record) => writeAuth(id, update(record)))));

  const connectionsFromSettings: Effect.Effect<Readonly<Record<string, McpConnection>>> =
    settings.getSettings.pipe(
      Effect.map((current): Readonly<Record<string, McpConnection>> => current.mcpConnections),
      Effect.orElseSucceed((): Readonly<Record<string, McpConnection>> => ({})),
    );

  const requireConnection = Effect.fn("McpConnectionService.requireConnection")(function* (
    id: McpConnectionId,
  ) {
    const connections = yield* connectionsFromSettings;
    const config = connections[id];
    if (config === undefined) {
      return yield* new McpConnectionError({
        reason: "not_found",
        detail: `No MCP connection named "${id}".`,
      });
    }
    return config;
  });

  // A sign-in that outlived a change of the connection's server must not be stored for the new one.
  const requireSameServer = Effect.fn("McpConnectionService.requireSameServer")(function* (
    id: McpConnectionId,
    url: string,
  ) {
    const current = (yield* connectionsFromSettings)[id];
    if (current?.transport.type !== "http" || current.transport.url !== url) {
      return yield* new McpConnectionError({
        reason: "needs_sign_in",
        detail: "This MCP server changed during sign-in. Sign in again.",
      });
    }
  });

  const projectState = (
    transport: McpConnectionHttpTransport,
    record: ProjectAuthRecord | undefined,
  ): Pick<McpConnectionStatus, "state" | "detail" | "expiresAt"> => {
    if (transport.auth === "none") return { state: "not_required" };
    if (record === undefined) return { state: "needs_sign_in" };
    if (record.kind === "bearer") {
      return transport.auth === "bearer" ? { state: "connected" } : { state: "needs_sign_in" };
    }
    if (transport.auth !== "oauth") return { state: "needs_sign_in" };
    if (record.error !== undefined) return { state: "needs_sign_in", detail: record.error };
    return {
      state: "connected",
      ...(record.expiresAt === undefined
        ? {}
        : { expiresAt: DateTime.formatIso(DateTime.makeUnsafe(record.expiresAt)) }),
    };
  };

  const statuses: McpConnectionServiceShape["statuses"] = Effect.gen(function* () {
    const connections = yield* connectionsFromSettings;
    const result: Array<McpConnectionStatus> = [];
    for (const [id, config] of Object.entries(connections)) {
      const connectionId = McpConnectionId.make(id);
      if (config.transport.type === "stdio" || config.transport.auth === "none") {
        result.push({ connectionId, projectId: null, state: "not_required" });
        continue;
      }
      const auth = yield* readAuth(id).pipe(Effect.orElseSucceed(() => EMPTY_AUTH_RECORD));
      for (const [projectId, record] of Object.entries(auth.projects)) {
        result.push({
          connectionId,
          projectId: ProjectId.make(projectId),
          ...projectState(config.transport, record),
        });
      }
    }
    return result;
  });

  const publishStatuses = statuses.pipe(
    Effect.flatMap((current) => PubSub.publish(statusPubSub, current)),
    Effect.asVoid,
  );

  // Definitions change through settings; the status list follows.
  yield* settings.streamChanges.pipe(
    Stream.runForEach(() => publishStatuses),
    Effect.ignore,
    Effect.forkScoped,
  );

  // Settings own the env secrets and drop sign-ins a changed server invalidates,
  // with the same rollback as any settings write.
  const upsert: McpConnectionServiceShape["upsert"] = Effect.fn("McpConnectionService.upsert")(
    function* (id, config) {
      if (MCP_CONNECTION_RESERVED_IDS.has(id)) {
        return yield* new McpConnectionError({
          reason: "reserved_id",
          detail: `"${id}" is the name of Roost's own MCP server; pick another.`,
        });
      }
      const previous = (yield* connectionsFromSettings)[id];
      yield* withLock(
        id,
        settings
          .updateSettings({ mcpConnections: { [id]: config } })
          .pipe(Effect.mapError(storageFailure)),
      );
      if (previous?.transport.type === "stdio") yield* stdioHost.stop(id);
      yield* publishStatuses;
    },
  );

  const remove: McpConnectionServiceShape["remove"] = Effect.fn("McpConnectionService.remove")(
    function* (id) {
      yield* withLock(
        id,
        settings
          .updateSettings({ mcpConnections: { [id]: null } })
          .pipe(Effect.mapError(storageFailure)),
      );
      yield* stdioHost.stop(id);
      yield* publishStatuses;
    },
  );

  const setBearerToken: McpConnectionServiceShape["setBearerToken"] = Effect.fn(
    "McpConnectionService.setBearerToken",
  )(function* (id, projectId, token) {
    const config = yield* requireConnection(id);
    if (config.transport.type !== "http" || config.transport.auth !== "bearer") {
      return yield* new McpConnectionError({
        reason: "invalid",
        detail: `"${config.name}" is not an API key connection.`,
      });
    }
    yield* updateAuth(id, (record) => ({
      ...record,
      projects: { ...record.projects, [projectId]: { kind: "bearer", token: token.trim() } },
    }));
    yield* publishStatuses;
  });

  const disconnect = Effect.fn("McpConnectionService.disconnect")(function* (
    id: McpConnectionId,
    projectId: ProjectId,
  ) {
    const auth = yield* readAuth(id);
    const record = auth.projects[projectId];
    if (record?.kind === "oauth" && record.revocationEndpoint !== undefined) {
      yield* McpConnectionOAuth.revokeToken({
        revocationEndpoint: record.revocationEndpoint,
        token: record.refreshToken ?? record.accessToken,
        clientId: record.clientId,
      });
    }
    yield* updateAuth(id, (current) => {
      const { [projectId]: _removed, ...projects } = current.projects;
      return { ...current, projects };
    });
    yield* publishStatuses;
  });

  const prunePendingFlows = (now: number) => {
    for (const [state, flow] of pendingFlows) {
      if (flow.expiresAt <= now) pendingFlows.delete(state);
    }
  };

  const releaseLoopback = (redirectUri: string, state: string) =>
    Effect.suspend(() => {
      const listener = loopbacks.get(redirectUri);
      if (listener === undefined) return Effect.void;
      listener.states.delete(state);
      if (listener.states.size > 0) return Effect.void;
      loopbacks.delete(redirectUri);
      return Scope.close(listener.scope, Exit.void);
    });

  /**
   * Serves a fixed loopback redirect for one sign-in: the browser lands on
   * this listener instead of Roost's own origin. Shared by sign-ins to the same
   * redirect; a port someone else holds fails the sign-in before it starts.
   */
  const listenLoopback = Effect.fn("McpConnectionService.listenLoopback")(function* (
    redirectUri: string,
    state: string,
  ) {
    const existing = loopbacks.get(redirectUri);
    if (existing !== undefined) {
      existing.states.add(state);
      return;
    }
    const target = new URL(redirectUri);
    const port = Number(target.port);
    const route = HttpRouter.add(
      "GET",
      `/${target.pathname.slice(1)}`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const callbackUrl = new URL(request.url, target.origin);
        const response = yield* mcpConnectionCallbackResponse(
          provided(completeOAuth)(callbackUrl),
          target.pathname,
        );
        yield* releaseLoopback(redirectUri, callbackUrl.searchParams.get("state") ?? "").pipe(
          Effect.delay(LOOPBACK_CLOSE_DELAY_MS),
          Effect.forkIn(serviceScope),
        );
        return response;
      }),
    );
    const scope = yield* Scope.fork(serviceScope, "sequential");
    for (const host of loopbackListenHosts(target.hostname)) {
      yield* HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host,
            port,
            disablePreemptiveShutdown: true,
          }),
        ),
        Layer.buildWithScope(scope),
        Effect.catchTags({
          ServeError: (error) => {
            const code = errnoCode(error.cause);
            // A machine without IPv6 loopback still answers `localhost` on 127.0.0.1.
            if (host === "::1" && target.hostname === "localhost" && code !== "EADDRINUSE") {
              return Effect.void;
            }
            return Effect.fail(
              new McpConnectionError({
                reason: "invalid",
                detail:
                  code === "EADDRINUSE"
                    ? `Port ${port} is already in use, so Roost cannot receive the sign-in at ${redirectUri}. Another app (Claude Code uses the same port for some servers) may be signing in; finish or close that and try again.`
                    : `Roost could not listen at ${redirectUri} for the sign-in: ${code ?? String(error.cause)}.`,
              }),
            );
          },
        }),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
    }
    loopbacks.set(redirectUri, { scope, states: new Set([state]) });
  });

  const startOAuth = Effect.fn("McpConnectionService.startOAuth")(function* (
    input: McpConnectionConnectInput,
  ) {
    const config = yield* requireConnection(input.id);
    if (config.transport.type !== "http" || config.transport.auth !== "oauth") {
      return yield* new McpConnectionError({
        reason: "invalid",
        detail: `"${config.name}" does not sign in with OAuth.`,
      });
    }
    const fixedRedirectUri = config.transport.oauthRedirectUri;
    const origin = httpOriginOf(input.callbackOrigin);
    if (fixedRedirectUri === undefined && origin === undefined) {
      return yield* new McpConnectionError({
        reason: "invalid",
        detail: "The callback origin must be an HTTP(S) URL.",
      });
    }
    const redirectUri = fixedRedirectUri ?? `${origin}${MCP_OAUTH_CALLBACK_PATH}`;
    const discovery = yield* McpConnectionOAuth.discover(config.transport.url);
    const metadata = discovery.authorizationServer;
    const issuer = metadata.issuer ?? "";
    const auth = yield* readAuth(input.id);
    const configuredClientId = config.transport.oauthClientId?.trim();
    const client: McpConnectionOAuth.OAuthClientRegistration =
      configuredClientId !== undefined && configuredClientId.length > 0
        ? { issuer, redirectUri, clientId: configuredClientId }
        : auth.client !== undefined &&
            auth.client.issuer === issuer &&
            auth.client.redirectUri === redirectUri
          ? auth.client
          : yield* McpConnectionOAuth.registerClient({ metadata, redirectUri }).pipe(
              Effect.tap((registration) =>
                updateAuth(input.id, (record) => ({ ...record, client: registration })),
              ),
            );
    const pkce = yield* McpConnectionOAuth.makePkce();
    const now = yield* Clock.currentTimeMillis;
    prunePendingFlows(now);
    const scope =
      config.transport.scopes !== undefined && config.transport.scopes.length > 0
        ? config.transport.scopes
        : discovery.scopesSupported.join(" ");
    pendingFlows.set(pkce.state, {
      connectionId: input.id,
      projectId: input.projectId,
      url: config.transport.url,
      verifier: pkce.verifier,
      redirectUri,
      resource: discovery.resource,
      tokenEndpoint: metadata.token_endpoint,
      ...(metadata.revocation_endpoint === undefined
        ? {}
        : { revocationEndpoint: metadata.revocation_endpoint }),
      clientId: client.clientId,
      ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
      ...(input.returnUrl === undefined ? {} : { returnUrl: input.returnUrl }),
      expiresAt: now + PENDING_FLOW_TTL_MS,
    });
    if (fixedRedirectUri !== undefined) {
      yield* listenLoopback(fixedRedirectUri, pkce.state).pipe(
        Effect.tapError(() => Effect.sync(() => pendingFlows.delete(pkce.state))),
      );
      yield* releaseLoopback(fixedRedirectUri, pkce.state).pipe(
        Effect.delay(PENDING_FLOW_TTL_MS),
        Effect.forkIn(serviceScope),
      );
    }
    return {
      authorizationUrl: McpConnectionOAuth.buildAuthorizationUrl({
        metadata,
        clientId: client.clientId,
        redirectUri,
        state: pkce.state,
        codeChallenge: pkce.challenge,
        resource: discovery.resource,
        ...(scope.length > 0 ? { scope } : {}),
      }),
    };
  });

  const completeOAuth = Effect.fn("McpConnectionService.completeOAuth")(function* (
    callbackUrl: URL,
  ) {
    const state = callbackUrl.searchParams.get("state") ?? "";
    const now = yield* Clock.currentTimeMillis;
    prunePendingFlows(now);
    const flow = pendingFlows.get(state);
    if (flow === undefined) {
      return yield* new McpConnectionError({
        reason: "exchange_failed",
        detail: "This sign-in link has expired or was already used. Start again from Settings.",
      });
    }
    pendingFlows.delete(state);
    const error = callbackUrl.searchParams.get("error");
    if (error !== null) {
      const description = callbackUrl.searchParams.get("error_description");
      return yield* new McpConnectionError({
        reason: "exchange_failed",
        detail: `The authorization server declined: ${error}${description ? ` - ${description}` : ""}.`,
      });
    }
    const code = callbackUrl.searchParams.get("code");
    if (code === null || code.length === 0) {
      return yield* new McpConnectionError({
        reason: "exchange_failed",
        detail: "The authorization server returned no code.",
      });
    }
    const tokens = yield* McpConnectionOAuth.exchangeCode({
      tokenEndpoint: flow.tokenEndpoint,
      clientId: flow.clientId,
      ...(flow.clientSecret === undefined ? {} : { clientSecret: flow.clientSecret }),
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.verifier,
      resource: flow.resource,
    });
    yield* requireSameServer(flow.connectionId, flow.url);
    yield* updateAuth(flow.connectionId, (record) => ({
      ...record,
      projects: {
        ...record.projects,
        [flow.projectId]: {
          kind: "oauth",
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
          ...(tokens.expiresAt === undefined ? {} : { expiresAt: tokens.expiresAt }),
          ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
          resource: flow.resource,
          tokenEndpoint: flow.tokenEndpoint,
          ...(flow.revocationEndpoint === undefined
            ? {}
            : { revocationEndpoint: flow.revocationEndpoint }),
          clientId: flow.clientId,
          ...(flow.clientSecret === undefined ? {} : { clientSecret: flow.clientSecret }),
        },
      },
    }));
    yield* publishStatuses;
    const config = (yield* connectionsFromSettings)[flow.connectionId];
    const returnUrl = providerAuthReturnUrl(flow.returnUrl);
    return {
      connectionId: flow.connectionId,
      name: config?.name ?? flow.connectionId,
      ...(returnUrl === undefined ? {} : { returnUrl }),
    };
  });

  /**
   * The access token for one project, refreshed when it is about to expire.
   * Serialized per connection so concurrent agent requests share one refresh.
   */
  const freshOAuthToken = (
    id: McpConnectionId,
    projectId: ProjectId,
    url: string,
    force: boolean,
  ) =>
    withLock(
      id,
      Effect.gen(function* () {
        const auth = yield* readAuth(id);
        const record = auth.projects[projectId];
        if (record === undefined || record.kind !== "oauth") {
          return yield* new McpConnectionError({
            reason: "needs_sign_in",
            detail: "This project has not signed in to this MCP server.",
          });
        }
        if (record.error !== undefined) {
          return yield* new McpConnectionError({ reason: "needs_sign_in", detail: record.error });
        }
        const now = yield* Clock.currentTimeMillis;
        const stale =
          force ||
          (record.expiresAt !== undefined &&
            record.expiresAt - McpConnectionOAuth.OAUTH_REFRESH_EARLY_MS <= now);
        if (!stale) return record.accessToken;
        if (record.refreshToken === undefined) {
          const detail = "The sign-in expired and the server issued no refresh token.";
          yield* writeAuth(id, {
            ...auth,
            projects: { ...auth.projects, [projectId]: { ...record, error: detail } },
          });
          return yield* new McpConnectionError({ reason: "needs_sign_in", detail });
        }
        const refreshed = yield* McpConnectionOAuth.refreshTokens({
          tokenEndpoint: record.tokenEndpoint,
          clientId: record.clientId,
          ...(record.clientSecret === undefined ? {} : { clientSecret: record.clientSecret }),
          refreshToken: record.refreshToken,
          resource: record.resource,
        }).pipe(
          Effect.tapError((error) =>
            writeAuth(id, {
              ...auth,
              projects: { ...auth.projects, [projectId]: { ...record, error: error.detail } },
            }),
          ),
        );
        yield* requireSameServer(id, url);
        yield* writeAuth(id, {
          ...auth,
          projects: {
            ...auth.projects,
            [projectId]: {
              ...record,
              accessToken: refreshed.accessToken,
              ...(refreshed.refreshToken === undefined
                ? {}
                : { refreshToken: refreshed.refreshToken }),
              ...(refreshed.expiresAt === undefined ? {} : { expiresAt: refreshed.expiresAt }),
              ...(refreshed.scope === undefined ? {} : { scope: refreshed.scope }),
            },
          },
        });
        return refreshed.accessToken;
      }),
    );

  // Settings hand back sensitive values already read from the secret store.
  const materializeStdio = (transport: McpConnectionStdioTransport) => {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined) env[name] = value;
    }
    for (const variable of transport.env) {
      // The connection editor stores plain values only, never a secret provider's reference.
      if (typeof variable.value !== "string") continue;
      if (variable.sensitive && variable.value.length === 0) continue;
      env[variable.name] = variable.value;
    }
    return {
      command: transport.command,
      args: transport.args,
      env,
    } satisfies McpStdioHost.McpStdioServerSpec;
  };

  const resolveUpstream = Effect.fn("McpConnectionService.resolveUpstream")(function* (
    id: McpConnectionId,
    projectId: ProjectId | null,
  ) {
    const config = yield* requireConnection(id);
    if (!config.enabled) {
      return yield* new McpConnectionError({
        reason: "not_found",
        detail: `"${config.name}" is turned off.`,
      });
    }
    if (config.transport.type === "stdio") {
      return { kind: "stdio", spec: materializeStdio(config.transport) } as const;
    }
    const { url, auth } = config.transport;
    if (auth === "none") return { kind: "http", url } as const;
    if (projectId === null) {
      return yield* new McpConnectionError({
        reason: "needs_sign_in",
        detail: "Sign in to this MCP server for a project first.",
      });
    }
    if (auth === "bearer") {
      const record = (yield* readAuth(id)).projects[projectId];
      if (record?.kind !== "bearer") {
        return yield* new McpConnectionError({
          reason: "needs_sign_in",
          detail: "No API key is set for this project.",
        });
      }
      return { kind: "http", url, authorization: bearerHeader(record.token) } as const;
    }
    const token = yield* freshOAuthToken(id, projectId, url, false);
    return { kind: "http", url, authorization: bearerHeader(token) } as const;
  });

  const recoverAfterRejection = Effect.fn("McpConnectionService.recoverAfterRejection")(function* (
    id: McpConnectionId,
    projectId: ProjectId | null,
    usedAuthorization: string | undefined,
  ) {
    if (projectId === null) return Option.none<string>();
    const config = yield* requireConnection(id).pipe(Effect.option);
    if (Option.isNone(config) || config.value.transport.type !== "http")
      return Option.none<string>();
    if (config.value.transport.auth !== "oauth") {
      // A static key the server no longer accepts: nothing to refresh.
      return Option.none<string>();
    }
    const url = config.value.transport.url;
    const current = yield* freshOAuthToken(id, projectId, url, false).pipe(Effect.option);
    if (Option.isSome(current) && bearerHeader(current.value) !== usedAuthorization) {
      return Option.some(bearerHeader(current.value));
    }
    const refreshed = yield* freshOAuthToken(id, projectId, url, true).pipe(Effect.option);
    yield* publishStatuses;
    return Option.map(refreshed, bearerHeader);
  });

  const serversForProject: McpConnectionServiceShape["serversForProject"] = Effect.fn(
    "McpConnectionService.serversForProject",
  )(function* (projectId) {
    const connections = yield* connectionsFromSettings;
    const result: Array<McpConnectionAgentServer> = [];
    for (const [rawId, config] of Object.entries(connections)) {
      if (!config.enabled) continue;
      const id = McpConnectionId.make(rawId);
      if (config.transport.type === "stdio") {
        result.push({ id, name: config.name, projectId: null });
        continue;
      }
      if (config.transport.auth === "none") {
        result.push({ id, name: config.name, projectId: null, url: config.transport.url });
        continue;
      }
      if (projectId === null) continue;
      const auth = yield* readAuth(rawId).pipe(Effect.orElseSucceed(() => EMPTY_AUTH_RECORD));
      const state = projectState(config.transport, auth.projects[projectId]).state;
      if (mcpConnectionIsUsable(state)) {
        result.push({ id, name: config.name, projectId, url: config.transport.url });
      }
    }
    return result;
  });

  const test = Effect.fn("McpConnectionService.test")(function* (
    id: McpConnectionId,
    projectId: ProjectId | null,
  ) {
    const upstream = yield* resolveUpstream(id, projectId);
    if (upstream.kind === "stdio") {
      const initializeResult = yield* stdioHost.initializeResult(id, upstream.spec);
      const listed = yield* stdioHost.request(id, upstream.spec, "tools/list", {});
      const serverName = serverNameOf(initializeResult);
      return {
        ...(serverName === undefined ? {} : { serverName }),
        tools: toolSummaries(listed),
      };
    }
    return yield* listUpstreamTools({
      url: upstream.url,
      ...(upstream.authorization === undefined ? {} : { authorization: upstream.authorization }),
    });
  });

  return McpConnectionService.of({
    upsert,
    remove,
    setBearerToken,
    disconnect: provided(disconnect),
    startOAuth: provided(startOAuth),
    completeOAuth: provided(completeOAuth),
    test: provided(test),
    statuses,
    subscribeStatuses: Stream.concat(Stream.fromEffect(statuses), Stream.fromPubSub(statusPubSub)),
    serversForProject,
    resolveUpstream: provided(resolveUpstream),
    recoverAfterRejection: provided(recoverAfterRejection),
  });
});

export const layer = Layer.effect(McpConnectionService, make);
