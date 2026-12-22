/**
 * Roost's own RPCs, kept out of ws.ts so upstream's handlers merge untouched.
 *
 * Their names and payloads are used by the shipped phone app and by Tui: never rename one.
 */
import { HistoryApiError, WS_METHODS, WsRpcGroup } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { RpcGroup } from "effect/rpc";
import * as HistorySearch from "./historySearch/HistorySearch.ts";
import * as Meetings from "./historySearch/Meetings.ts";
import * as MeetingsProject from "./historySearch/MeetingsProject.ts";
import * as PhoneMeetings from "./historySearch/PhoneMeetings.ts";
import * as McpConnectionService from "./mcp/connections/McpConnectionService.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as PushDeviceRegistry from "./push/PushDeviceRegistry.ts";
import * as PushNotifier from "./push/PushNotifier.ts";
import { listPushDevices, removePushDevice } from "./push/pushDevices.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as TuiInbox from "./tuiInbox/TuiInbox.ts";
import * as TuiScreen from "./tuiScreen/TuiScreen.ts";

export const ROOST_WS_RPC_TAGS = [
  WS_METHODS.tuiInboxConnect,
  WS_METHODS.tuiInboxPost,
  WS_METHODS.tuiInboxSend,
  WS_METHODS.tuiInboxSubscribe,
  WS_METHODS.tuiInboxControl,
  WS_METHODS.tuiScreenConnect,
  WS_METHODS.tuiScreenFrame,
  WS_METHODS.tuiScreenStatus,
  WS_METHODS.tuiScreenSubscribe,
  WS_METHODS.tuiScreenControl,
  WS_METHODS.tuiScreenResolve,
  WS_METHODS.pushListDevices,
  WS_METHODS.pushRemoveDevice,
  WS_METHODS.pushTestDevice,
  WS_METHODS.historySearch,
  WS_METHODS.historyMeetingList,
  WS_METHODS.historyMeetingRead,
  WS_METHODS.historyThreadMessages,
  WS_METHODS.historyMeetingNotesWrite,
  WS_METHODS.historyPhoneMeetingUploadUrl,
  WS_METHODS.historyPhoneMeetingImport,
  WS_METHODS.historyMeetingsProject,
  WS_METHODS.historyAskMeetings,
  WS_METHODS.mcpConnectionsUpsert,
  WS_METHODS.mcpConnectionsRemove,
  WS_METHODS.mcpConnectionsSetBearerToken,
  WS_METHODS.mcpConnectionsConnect,
  WS_METHODS.mcpConnectionsDisconnect,
  WS_METHODS.mcpConnectionsTest,
  WS_METHODS.mcpConnectionsSubscribe,
] as const;

const InstrumentedWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
type WsRpc = RpcGroup.Rpcs<typeof InstrumentedWsRpcGroup>;
type RoostWsRpc = Extract<WsRpc, { readonly _tag: (typeof ROOST_WS_RPC_TAGS)[number] }>;
const roostTags = new Set<string>(ROOST_WS_RPC_TAGS);

export const RoostWsRpcGroup = RpcGroup.make(
  ...Array.from(InstrumentedWsRpcGroup.requests.values()).filter((rpc): rpc is RoostWsRpc =>
    roostTags.has(rpc._tag),
  ),
);

export const layerRoostWsRpc = RoostWsRpcGroup.toLayer(
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const projectService = yield* ProjectService.ProjectService;
    const tuiInbox = yield* TuiInbox.TuiInbox;
    const tuiScreen = yield* TuiScreen.TuiScreen;
    const pushRegistry = yield* PushDeviceRegistry.PushDeviceRegistry;
    const pushNotifier = yield* PushNotifier.PushNotifier;
    const settingsForPush = yield* ServerSettings.ServerSettingsService;
    const mcpConnections = yield* McpConnectionService.McpConnectionService;
    const history = yield* HistorySearch.HistorySearch;
    const withPushServices = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        PushDeviceRegistry.PushDeviceRegistry | ServerSettings.ServerSettingsService
      >,
    ) =>
      effect.pipe(
        Effect.provideService(PushDeviceRegistry.PushDeviceRegistry, pushRegistry),
        Effect.provideService(ServerSettings.ServerSettingsService, settingsForPush),
      );
    const historyFailed = (error: HistorySearch.HistorySearchError) =>
      new HistoryApiError({ message: error.reason });

    return RoostWsRpcGroup.of({
      [WS_METHODS.mcpConnectionsUpsert]: (input) => mcpConnections.upsert(input.id, input.config),
      [WS_METHODS.mcpConnectionsRemove]: (input) => mcpConnections.remove(input.id),
      [WS_METHODS.mcpConnectionsSetBearerToken]: (input) =>
        mcpConnections.setBearerToken(input.id, input.projectId, input.token),
      [WS_METHODS.mcpConnectionsConnect]: (input) => mcpConnections.startOAuth(input),
      [WS_METHODS.mcpConnectionsDisconnect]: (input) =>
        mcpConnections.disconnect(input.id, input.projectId),
      [WS_METHODS.mcpConnectionsTest]: (input) => mcpConnections.test(input.id, input.projectId),
      [WS_METHODS.mcpConnectionsSubscribe]: () => mcpConnections.subscribeStatuses,
      [WS_METHODS.tuiInboxConnect]: (input) => Stream.unwrap(tuiInbox.connect(input)),
      [WS_METHODS.tuiInboxPost]: (input) => tuiInbox.post(input),
      [WS_METHODS.tuiInboxSend]: (input) => tuiInbox.send(input),
      [WS_METHODS.tuiInboxSubscribe]: (_input) => Stream.unwrap(tuiInbox.subscribe),
      [WS_METHODS.tuiInboxControl]: (input) => tuiInbox.control(input),
      [WS_METHODS.tuiScreenConnect]: (input) => Stream.unwrap(tuiScreen.connect(input)),
      [WS_METHODS.tuiScreenFrame]: (input) => tuiScreen.frame(input),
      [WS_METHODS.tuiScreenStatus]: (input) => tuiScreen.status(input),
      [WS_METHODS.tuiScreenSubscribe]: (_input) => Stream.unwrap(tuiScreen.subscribe),
      [WS_METHODS.tuiScreenControl]: (input) => tuiScreen.control(input),
      [WS_METHODS.tuiScreenResolve]: (input) => tuiScreen.resolve(input),
      [WS_METHODS.pushListDevices]: (_input) => withPushServices(listPushDevices),
      [WS_METHODS.pushRemoveDevice]: (input) =>
        withPushServices(removePushDevice(input.installationId)),
      [WS_METHODS.pushTestDevice]: (input) => pushNotifier.sendTest(input.installationId),
      [WS_METHODS.historySearch]: (input) =>
        history.search(input).pipe(Effect.mapError(historyFailed)),
      [WS_METHODS.historyMeetingList]: (input) =>
        history.listMeetings(input).pipe(
          Effect.map((meetings) => ({ meetings })),
          Effect.mapError(historyFailed),
        ),
      [WS_METHODS.historyMeetingRead]: (input) =>
        history.readMeeting(input).pipe(Effect.mapError(historyFailed)),
      [WS_METHODS.historyThreadMessages]: (input) =>
        history.readMessages(input).pipe(Effect.mapError(historyFailed)),
      [WS_METHODS.historyMeetingNotesWrite]: (input) =>
        history.writeMyNotes(input).pipe(Effect.mapError(historyFailed)),
      [WS_METHODS.historyPhoneMeetingUploadUrl]: (input) =>
        Meetings.configuredDir.pipe(
          Effect.flatMap((dir) => PhoneMeetings.issueAudioUploadUrl(dir, input)),
          Effect.mapError((error) => new HistoryApiError({ message: error.reason })),
        ),
      [WS_METHODS.historyPhoneMeetingImport]: (input) =>
        Meetings.configuredDir.pipe(
          Effect.flatMap((dir) => PhoneMeetings.importPhoneMeeting(dir, input)),
          Effect.mapError((error) => new HistoryApiError({ message: error.reason })),
        ),
      [WS_METHODS.historyMeetingsProject]: () =>
        MeetingsProject.ensureMeetingsProject.pipe(
          Effect.provideService(ProjectService.ProjectService, projectService),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.mapError((error) => new HistoryApiError({ message: error.message })),
        ),
      [WS_METHODS.historyAskMeetings]: (input) =>
        MeetingsProject.askMeetings(input).pipe(
          Effect.provideService(ProjectService.ProjectService, projectService),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(ThreadLaunchService.ThreadLaunchService, threadLaunch),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
          Effect.mapError((error) => new HistoryApiError({ message: error.message })),
        ),
    });
  }),
);
