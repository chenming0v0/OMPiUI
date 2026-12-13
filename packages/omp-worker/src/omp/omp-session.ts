import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import type {
  BranchSyncRequest,
  ImageInput,
  JsonObject,
  JsonValue,
  LiveToolOutputSnapshot,
  PiCommandParams,
  RegistrySnapshot,
  SessionActivityStatus,
  SubagentSteerParams,
} from "@ompiui/protocol";
import { isJsonObject, jsonByteSize, LIVE_TOOL_OUTPUT_MAX_BYTES, utf8Prefix, utf8Suffix } from "@ompiui/protocol";
import {
  entriesPageFromEntries,
  HistorySnapshot,
  imageAttachmentFromEntry,
  projectEntryAttachments,
  sessionHeadFromParts,
  type BranchCheckpoint,
  type EntriesPage,
  type LiveMessage,
  type SessionHead,
} from "../runtime/pagination.js";
import { buildSessionTreeFromEntries, sessionTreePage } from "../runtime/session-tree.js";
import { entryContentChunk } from "../runtime/entry-content.js";
import type { PiEventMeta, SessionRuntime, Unsubscribe } from "../runtime.js";
import {
  normalizeCwd,
  readChildSessionPreviewPage,
  resolveUserPath,
} from "./omp-catalog.js";
import { OmpExtensionUiBridge } from "./omp-extension-ui.js";
import { OMP_SDK_VERSION } from "./constants.js";
import {
  detectOmpVersion,
  compareOmpVersions,
  isOmpVersionSupported,
  ompTooOldError,
} from "./omp-version.js";
import {
  OmpRpcClient,
  OmpRpcError,
  unwrapResponse,
  type OmpRpcFrame,
} from "./rpc-client.js";
import { assertOmpSessionFile, backupOmpSession } from "./managed-sessions.js";
import { SubagentEventBuffer } from "./subagent-event-buffer.js";
import { EventSnapshotBuffer } from "./event-snapshot-buffer.js";
import { BranchPageReader } from "../runtime/branch-pages.js";
import { projectStateImages, projectSubagentPayload, projectToolUpdate } from "./event-payload.js";
import { MainMessageStream } from "./main-message-stream.js";
import { StableEntryAliases } from './stable-entry-aliases.js';
import { getPreviewSettings } from "./preview-settings.js";
import { projectPreviewMessage } from "./subagent-preview.js";
import { requireResourceList, registryFromResources, resourceDigest } from './resource-registry.js';
import { discoveredSkillDigests } from './omp-skill-details.js';
import { requestNativePromptAcceptance } from './native-rpc-prompt.js';
import { SUBAGENT_OBSERVATION_PREFIX } from './native-subagent-observation.js';
import { SESSION_TITLE_FAILURE_PREFIX, SESSION_TITLE_PREFIX } from './native-session-title.js';
import { sessionRedoPlanFromBranch } from './session-config.js';

/**
 * OmpRpcSession —— SessionRuntime 契约的 OMP 实现。
 *
 * 每个会话 runtime 对应一个 `omp --mode rpc` 子进程，
 * 通过官方 RPC 协议（docs/rpc.md）驱动，不在 worker 内加载 Agent SDK：
 *
 * - 事件：子进程 stdout 上的 AgentSessionEvent 帧原样转发为 pi.event，
 *   仅做 OMP↔Pi 命名适配（auto_compaction_* → compaction_*、
 *   session_settled → agent_settled），前端 store 零改动。
 * - 历史：get_entries 维护内存态 append-history（播种 + since 增量），
 *   branch 页 = 从 leafId 沿 parentId 回溯的活跃路径。
 * - 子代理：set_subagent_subscription events 订阅 subagent_* 帧，
 *   经 onSubagentFrame 抛给 worker 转发到 omp.subagent 通道。
 * - 扩展 UI：extension_ui_request 帧桥接到 OMPiUI 的 ExtensionUiDialogHost。
 */
export interface OmpSessionOptions {
  bin?: string;
}

interface EntryRecord {
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: JsonValue | undefined;
}


// goal 续跑循环的护栏：单个目标最多自动续跑轮数 / settle 后等 entries 落地的宽限

function toJson(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(
    JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint") return item.toString();
      if (typeof item === "function" || typeof item === "symbol")
        return undefined;
      if (item instanceof Error)
        return { name: item.name, message: item.message, stack: item.stack };
      return item;
    }),
  ) as JsonValue;
}

/** OMP model_change 条目用合并的 "provider/modelId"，Pi 前端读 provider+modelId —— 双写兼容 */
function adaptEntry(entry: JsonObject): JsonObject {
  if (entry.type === "model_change" && typeof entry.model === "string") {
    const slash = entry.model.indexOf("/");
    const provider = slash > 0 ? entry.model.slice(0, slash) : entry.model;
    const modelId = slash > 0 ? entry.model.slice(slash + 1) : entry.model;
    return { ...entry, provider, modelId };
  }
  // OMP 的 title/title_change/model_usage/session 条目是元数据噪声
  // （title_change 是 18.x 的自动标题写入，标题住在侧栏/session 列表；
  // session 头常见于子代理 jsonl 开头，get_entries 会原样返回），
  // Pi 前端会渲染成 unknown 行 —— 丢弃。保留 id/parentId 占位
  // （omp.dropped），分支回溯的父子链不断。
  if (
    entry.type === "title" ||
    entry.type === "title_change" ||
    entry.type === "model_usage" ||
    entry.type === "session" ||
    entry.type === "session_init"
  ) {
    return {
      type: "omp.dropped",
      id: String(entry.id ?? ""),
      parentId: (entry.parentId as string) ?? null,
      timestamp: String(entry.timestamp ?? ""),
      droppedType: entry.type as string,
    };
  }
  return entry;
}

function unsupported(action: string): never {
  throw Object.assign(new Error(`OMP RPC does not support ${action}`), {
    code: "CAPABILITY_DISABLED",
  });
}

export class OmpRpcSession implements SessionRuntime {
  private client!: OmpRpcClient;
  private readonly extensionUi = new OmpExtensionUiBridge();
  private ompOptions: OmpSessionOptions = {};
  /** 探测到的真实 omp 版本；探测失败时为 null（展示回退 OMP_SDK_VERSION） */
  private ompVersion: string | null = null;
  private nativeAskDialog = false;

  private sessionId = "";
  private sessionFile: string | undefined;
  private cwd = "";
  private sessionName: string | null = null;
  private sessionNameGeneration = 0;
  private closed = false;
  private protocolErrorWindowStart = 0;
  private protocolErrorCount = 0;

  private readonly piEventListeners = new Set<
    (event: JsonObject, meta: PiEventMeta) => void
  >();
  private readonly headListeners = new Set<(head: SessionHead) => void>();
  private readonly activityListeners = new Set<
    (status: SessionActivityStatus | null) => void
  >();
  private readonly subagentListeners = new Set<(event: JsonObject) => void>();
  private readonly subagentEvents = new SubagentEventBuffer((event) => {
    const payload = isJsonObject(event.payload) ? event.payload : undefined;
    if (typeof payload?.runId === "string" && !payload.runId.startsWith(`${this.eventEpoch}:`)) return;
    if (typeof payload?.id === "string" && typeof payload.runId === "string" &&
      this.subagentRuns.get(payload.id)?.runId !== payload.runId) return;
    if (typeof payload?.id === "string" && typeof payload.observationId === "string") {
      const current = this.subagentObservations.get(payload.id);
      if (current && (current.observationId !== payload.observationId || current.observationEpoch !== payload.observationEpoch)) return;
    }
    for (const listener of this.subagentListeners) listener(event);
  });
  private readonly messageStream = new MainMessageStream((event, live) =>
    this.publishPiEvent(event, live),
  );
  private readonly piEvents = new EventSnapshotBuffer<{
    event: JsonObject;
    live?: { id: string; revision: number };
    epoch: string;
    historyGeneration: number;
  }>((buffered) => {
    if (buffered.epoch === this.eventEpoch && buffered.historyGeneration === this.historyGeneration)
      this.messageStream.push(buffered.event, buffered.live);
  });
  private readonly extensionDiagnosticListeners = new Set<(event: JsonObject) => void>();
  private readonly titleFailureListeners = new Set<(failure: { stage: "generate" | "apply" }) => void>();
  private readonly crashListeners = new Set<(error: Error) => void>();
  private readonly closeListeners = new Set<() => void>();
  private outputPaused = false;

  // 历史条目（append 顺序）+ 活跃分支缓存
  private history = new HistorySnapshot<EntryRecord>([]);
  private activeBranch?: { leafId: string | null; snapshot: HistorySnapshot<EntryRecord> };

  private get entries(): readonly EntryRecord[] {
    return this.history.entries;
  }

  private set entries(entries: EntryRecord[]) {
    this.history = new HistorySnapshot(entries);
    this.activeBranch = undefined;
  }

  private readonly branchPages = new BranchPageReader<EntryRecord>();
  private readonly stableEntryAliases = new StableEntryAliases();
  private branchAliasFingerprint?: string;
  private leafId: string | null = null;
  private entriesSeeded = false;
  private syncInFlight: Promise<void> = Promise.resolve();
  private syncDirty = false;
  private historyGeneration = 0;
  private syncTimer: NodeJS.Timeout | undefined;

  private nativeRevision = 1;
  private nativeFingerprint = "";
  private eventEpoch = randomUUID();
  private eventSequence = 0;
  private liveMessage?: {
    value: LiveMessage;
    messageId: string | undefined;
    knownEntryIds: Set<string>;
    phase: "streaming" | "persisting";
  };

  private retryShadow: JsonObject = { phase: "idle" };
  private compactionShadow: JsonObject = {
    autoEnabled: null,
    operation: { type: "none" },
  };
  private contextMaintenance: JsonObject | null = null;
  private pruningRevision: string | undefined;
  private entryContentRevision = 0;
  // Queue execution and editing are native operations, never later prompts.
  private nativeQueue: { steering: JsonObject[]; followUp: JsonObject[] } = { steering: [], followUp: [] };
  private queueGeneration = 0;
  /** Shared display metadata only; execution and history stay native. */
  private readonly submittedQueueMessages = new Map<string, { record: JsonObject; historyEntryId?: string }>();
  /** Native async-work state; unknown until readback after an end event. */
  private pendingAsyncWork: boolean | undefined;
  private nativeSettled = true;
  private activityGeneration = 0;
  private readonly resourcesListeners = new Set<() => void>();
  private scopedModels: JsonValue[] = [];
  private scopedModelPatterns: string[] = [];
  private lastActivity = {
    streaming: false,
    retrying: false,
    compacting: false,
  };
  private abortIntentEpoch?: string;
  private toolInterruption?: JsonObject;
  private abortInFlight: Promise<JsonValue | undefined> | undefined;
  private relocationEpoch: string | undefined;
  private redoNavigationEpoch: string | undefined;
  private readonly submissionFlights = new Map<string, number>();

  private modelsCache: JsonObject[] = [];
  private modelsGeneration = 0;
  private thinkingLevelsCache: string[] = [];
  private thinkingLevelsGeneration = 0;
  private availableCommandsCache: JsonValue = [];

  private toolInteractionAvailable = false;
  private toolInteractionReason = "Tool interaction handshake has not completed";

  private constructor() {}

  async toolInteraction(params: JsonObject): Promise<JsonValue> {
    const channel = this.client.toolInteractionChannel;
    if (!channel || !this.toolInteractionAvailable) {
      if (params.operation === "list") return {
        protocolVersion: 1, runtimeId: channel?.runtimeId ?? "unavailable",
        available: false, reason: this.toolInteractionReason, executions: [],
      };
      throw Object.assign(new Error(this.toolInteractionReason), { code: "CAPABILITY_DISABLED" });
    }
    if (params.sessionId !== undefined && params.sessionId !== this.sessionId) {
      throw Object.assign(new Error("Tool interaction belongs to another session"), { code: "CAPABILITY_DISABLED" });
    }
    return channel.request({ ...params, sessionId: this.sessionId });
  }

  static async open(
    cwd: string,
    sessionFile?: string,
    options: OmpSessionOptions = {},
  ): Promise<OmpRpcSession> {
    const session = new OmpRpcSession();
    session.cwd = normalizeCwd(cwd);
    session.ompOptions = options;
    if (sessionFile) {
      session.sessionFile = resolveUserPath(sessionFile);
      assertOmpSessionFile(session.sessionFile);
      backupOmpSession(session.sessionFile);
    }
    await session.start();
    return session;
  }

  private async start(): Promise<void> {
    // 会话 cwd 可能已被清理（如 OMP 的子代理探针临时目录）：快速失败，给出可读错误
    if (!existsSync(this.cwd)) {
      throw Object.assign(
        new Error(`Session workspace no longer exists: ${this.cwd}`),
        { code: "SESSION_CWD_GONE" },
      );
    }
    // 版本探测与 RPC 进程拉起并行，不增加启动延迟；探测通常已被 worker
    // 启动时的同步探测填充缓存，直接命中
    const versionProbe = detectOmpVersion(this.ompOptions.bin);
    this.client = new OmpRpcClient({
      cwd: this.cwd,
      bin: this.ompOptions.bin,
      // 指定原文件在启动阶段直接恢复，避免先自动恢复另一个会话再切换。
      args: this.sessionFile ? ["--resume", this.sessionFile] : [],
      applyRuntimePolicy: true,
      env: { PIUI_EMBEDDED: "1" },
    });
    this.client.on("frame", (frame) => this.handleFrame(frame));
    // Local RPC protocol failures (chunk reassembly, decode) are otherwise only
    // visible in the exit stderr tail; forward them as events while the process
    // is still alive (#367). Bounded so an error storm cannot flood the UI.
    this.client.on("protocolError", (message: unknown, originalType?: string, kind?: "frame" | "stream") => {
      if (this.closed) return;
      const text = typeof message === "string" ? message : String(message);
      const now = Date.now();
      if (now - this.protocolErrorWindowStart > 60_000) {
        this.protocolErrorWindowStart = now;
        this.protocolErrorCount = 0;
      }
      this.protocolErrorCount += 1;
      if (this.protocolErrorCount > 20) return;
      this.emitPiEvent({
        // Stream-level failures (chunk loss/abort) mean reassembled message
        // data was lost; frame-level failures drop one frame only (#367).
        type: kind === "stream" ? "rpc_stream_error" : "rpc_frame_error",
        source: "OMP RPC",
        level: "error",
        error: text,
        ...(originalType !== undefined ? { originalType } : {}),
        text:
          this.protocolErrorCount === 20
            ? `${text} (further protocol errors suppressed for 60s)`
            : text,
      });
    });
    this.client.on("exit", () => {
      if (this.closed) return;
      this.extensionUi.cancelAll("runtime_crashed", false);
      this.nativeAskDialog = false;
      const error =
        this.client.exitInfo.error ??
        new Error("omp RPC process exited unexpectedly");
      for (const listener of this.crashListeners) listener(error);
      for (const listener of this.closeListeners) listener();
    });

    try {
      // ready 帧由协议保证是第一个 stdout 帧；协商 v2 以支持 >1MiB 分帧
      await this.client.waitForReady(30_000);
      // Older runtimes can resume queued steering from abort cleanup; require
      // the native client-owned continuation gate before opening a writable runtime.
      const detected = await versionProbe;
      if (detected && !isOmpVersionSupported(detected)) {
        throw ompTooOldError(detected);
      }
      this.ompVersion = detected;
      unwrapResponse(await this.client.request({
        type: "negotiate_protocol", protocolVersion: 2,
      }));
      // Opt in only on the proven official interface; older runtimes keep
      // their select/editor fallback. This never changes native ask settings.
      if (detected && detected.localeCompare("18.12.6", undefined, { numeric: true }) >= 0) {
        const ask = unwrapResponse<JsonObject>(await this.client.request({ type: "set_ask_dialog", enabled: true }));
        this.nativeAskDialog = ask?.enabled === true;
      }
      // 子代理帧：lifecycle + progress + 完整事件
      unwrapResponse(await this.client.request({
        type: "set_subagent_subscription", level: "events",
      }));
      await this.refreshIdentity();
      if (this.client.toolInteractionChannel) {
        try {
          const snapshot = await this.client.toolInteractionChannel.request({ operation: "list", sessionId: this.sessionId });
          this.toolInteractionAvailable = isJsonObject(snapshot) && snapshot.available === true;
          this.toolInteractionReason = isJsonObject(snapshot) && typeof snapshot.reason === "string"
            ? snapshot.reason : "Selected runtime has no supported tool interaction adapter";
        } catch {
          this.toolInteractionReason = "Tool interaction handshake failed in the selected runtime";
        }
      }
      this.extensionUi.bind(this.sessionId, (response) =>
        this.client.writeExtensionUiResponse(response),
      );
      await Promise.all([
        this.refreshModels(),
        this.refreshThinkingLevels(),
        this.refreshAvailableCommands(),
      ]);
      await this.syncEntriesNow();
      await this.getState();
    } catch (error) {
      // 启动中途失败：杀掉子进程，避免留下孤儿 omp 进程
      const stderr = this.client.stderrTail;
      this.client.kill("startup_failed");
      if (stderr) console.error(`[omp-worker] runtime startup failed: ${stderr}`);
      throw error;
    }
  }

  private async refreshIdentity(): Promise<void> {
    // Identity is the committed operation boundary. Projection read failures
    // must not hide a native switch that has already changed the writer's file.
    const identity = await this.client.requestRuntime("identity");
    if (!isJsonObject(identity) || typeof identity.sessionId !== "string" || typeof identity.cwd !== "string")
      throw new Error("Managed runtime returned an invalid session identity");
    if (identity.sessionId !== this.sessionId) this.sessionName = null;
    this.sessionId = identity.sessionId;
    this.sessionFile = typeof identity.sessionFile === "string" ? identity.sessionFile : undefined;
    this.cwd = identity.cwd;
  }

  private async fetchState(): Promise<JsonObject> {
    const response = await this.client.request({ type: "get_state" }, 30_000);
    const data = unwrapResponse<JsonObject>(response);
    return isJsonObject(data) ? data : {};
  }

  private async refreshModels(): Promise<void> {
    const generation = ++this.modelsGeneration;
    const epoch = this.eventEpoch;
    try {
      const response = await this.client.request(
        { type: "get_available_models" },
        60_000,
      );
      const data = unwrapResponse<JsonValue>(response);
      if (generation !== this.modelsGeneration || epoch !== this.eventEpoch) return;
      const list =
        isJsonObject(data) && Array.isArray(data.models)
          ? data.models
          : Array.isArray(data)
            ? data
            : [];
      this.modelsCache = list.filter(isJsonObject);
    } catch {
      if (generation !== this.modelsGeneration || epoch !== this.eventEpoch) return;
      this.modelsCache = [];
    }
  }

  private async refreshThinkingLevels(): Promise<void> {
    const generation = ++this.thinkingLevelsGeneration;
    const epoch = this.eventEpoch;
    const response = await this.client.request(
      { type: "get_available_thinking_levels" },
      30_000,
    );
    const data = unwrapResponse<JsonValue>(response);
    if (generation !== this.thinkingLevelsGeneration || epoch !== this.eventEpoch) return;
    this.thinkingLevelsCache = isJsonObject(data) && Array.isArray(data.levels)
      ? data.levels.filter((level): level is string => typeof level === "string")
      : [];
  }

  private async refreshAvailableCommands(): Promise<void> {
    const epoch = this.eventEpoch;
    const response = await this.client.request({ type: "get_available_commands" }, 30_000);
    const data = unwrapResponse<JsonValue>(response);
    this.assertEventEpoch(epoch);
    if (!isJsonObject(data) || !Array.isArray(data.commands)) {
      throw new OmpRpcError("Native command catalog is unavailable", "RESOURCE_UNAVAILABLE");
    }
    this.availableCommandsCache = data.commands.filter((command) => !isJsonObject(command) || command.name !== "ompiui-runtime");
  }

  // ------------------------------------------------------------------ events

  private handleFrame(frame: OmpRpcFrame): void {
    const type = frame.type;
    switch (type) {
      case "ready":
        return;
      case "message_start":
      case "message_update":
      case "message_end": {
        this.trackLiveMessage(frame);
        this.emitPiEvent(frame);
        if (type === "message_end") this.scheduleEntrySync();
        this.emitActivityIfChanged();
        return;
      }
      case "turn_start":
      case "turn_end":
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
      case "agent_start":
      case "agent_end":
      case "auto_retry_start":
      case "auto_retry_end":
      case "retry_fallback_applied":
      case "retry_fallback_succeeded":
      case "model_changed":
      case "thinking_level_changed":
      case "todo_reminder":
      case "todo_auto_clear":
      case "ttsr_triggered":
      case "irc_message":
      case "notice":
      case "goal_updated":
      case "bash_execution_update":
      case "session_info_changed":
      case "queue_update": {
        if (type === "agent_start") {
          this.activityGeneration += 1;
          this.currentStreaming = true;
          this.nativeSettled = false;
          this.pendingAsyncWork = undefined;
          this.abortIntentEpoch = undefined;
          this.toolInterruption = undefined;
        }
        if (type === "agent_end" && (frame.isTerminal !== false || frame.awaitingAsyncWork === true)) {
          this.activityGeneration += 1;
          this.currentStreaming = false;
          if (frame.awaitingAsyncWork === true) {
            this.nativeSettled = false;
            this.pendingAsyncWork = true;
          }
        }
        this.trackShadowState(frame);
        if (type === "queue_update") this.trackNativeQueue(frame);
        this.emitPiEvent(type === "queue_update"
          ? { ...frame, ...this.getNativeQueueSnapshot() }
          : frame);
        if (
          type === "agent_end" ||
          type === "turn_end" ||
          type === "irc_message"
        )
          this.scheduleEntrySync();
        this.emitActivityIfChanged();
        if (type === "model_changed") {
          void Promise.all([this.refreshModels(), this.refreshThinkingLevels()])
            .catch((error) => this.reportEntrySyncError(error));
        }
        if (type === "agent_end" && (frame.isTerminal !== false || frame.awaitingAsyncWork === true)) {
          void this.getState().catch((error) => this.reportEntrySyncError(error));
        }
        return;
      }
      // OMP 用 auto_compaction_*，Pi 前端监听 compaction_start/end —— 改名转发
      case "auto_compaction_start":
      case "auto_compaction_end": {
        this.trackShadowState({
          ...frame,
          type:
            type === "auto_compaction_start"
              ? "compaction_start"
              : "compaction_end",
        });
        this.emitPiEvent({
          ...frame,
          type:
            type === "auto_compaction_start"
              ? "compaction_start"
              : "compaction_end",
        });
        if (type === "auto_compaction_end") this.scheduleEntrySync();
        this.emitActivityIfChanged();
        return;
      }
      // OMP 的终态信号 → Pi 的 agent_settled（前端 idle/刷新依赖）
      case "session_settled": {
        this.activityGeneration += 1;
        // 终态时 omp 不再单独发 isStreaming=false 的状态帧：必须在事件侧复位，
        // 否则 activity 一直 busy，前端停止按钮要等下一次 state.get 轮询才解除
        this.currentStreaming = false;
        this.nativeSettled = true;
        this.pendingAsyncWork = false;
        this.scheduleEntrySync();
        if (isJsonObject(frame.toolInterruption)) this.toolInterruption = frame.toolInterruption;
        else if (this.abortIntentEpoch === this.eventEpoch) this.toolInterruption = { kind: 'cancelled', error: 'Stopped by the user before this tool returned a result' };
        this.emitPiEvent({ type: "agent_settled", ...(this.toolInterruption ? { toolInterruption: this.toolInterruption } : {}) });
        this.emitActivityIfChanged();
        return;
      }
      case "prompt_result": {
        if (frame.sessionSettled === true) this.activityGeneration += 1;
        if (frame.sessionSettled === true) {
          this.currentStreaming = false;
          this.nativeSettled = true;
          this.pendingAsyncWork = false;
        }
        this.emitPiEvent(frame);
        this.scheduleEntrySync();
        this.emitActivityIfChanged();
        return;
      }
      case "subagent_lifecycle":
      case "subagent_progress":
      case "subagent_event": {
        const kind =
          type === "subagent_lifecycle"
            ? "lifecycle"
            : type === "subagent_progress"
              ? "progress"
              : "event";
        // RPC 帧已是 JSON；不要对每个 token 再完整序列化一次累计消息。
        const raw = projectSubagentPayload(
          kind,
          isJsonObject(frame.payload) ? frame.payload : {},
        );
        const progress = isJsonObject(raw.progress) ? raw.progress : undefined;
        const payload =
          typeof raw.id !== "string" && typeof progress?.id === "string"
            ? { ...raw, id: progress.id }
            : raw;
        const tracked = this.trackSubagentFrame(kind, {
          ...payload,
          ...(isJsonObject(frame.payload) && frame.payload.parentToolCallId !== undefined
            ? { parentToolCallId: frame.payload.parentToolCallId } : {}),
          ...(isJsonObject(frame.payload) && frame.payload.runId !== undefined
            ? { runId: frame.payload.runId } : {}),
        });
        // Keep an in-flight message on its original source when a cross-thread
        // observer attaches; subscribing does not replay its queued boundaries.
        if (tracked && kind === "event" && typeof payload.id === "string" && isJsonObject(payload.event) &&
          !this.acceptSubagentEventSource(payload.id, payload.event, "native")) return;
        if (tracked) this.subagentEvents.push(kind, tracked);
        return;
      }
      case "extension_ui_request": {
        if (frame.method === "notify" && typeof frame.message === "string" && frame.message.startsWith(SESSION_TITLE_PREFIX)) {
          try {
            const update: unknown = JSON.parse(frame.message.slice(SESSION_TITLE_PREFIX.length));
            if (isJsonObject(update) && update.type === "session_info_update" && update.sessionId === this.sessionId) {
              this.handleFrame(update as OmpRpcFrame);
            }
          } catch { /* Malformed private title updates are not user notifications. */ }
          return;
        }
        if (frame.method === "notify" && typeof frame.message === "string" && frame.message.startsWith(SESSION_TITLE_FAILURE_PREFIX)) {
          // 自动标题失败的结构化诊断（元数据 only）；用户可见 toast 走原 warning 通知。
          try {
            const failure: unknown = JSON.parse(frame.message.slice(SESSION_TITLE_FAILURE_PREFIX.length));
            if (isJsonObject(failure) && (failure.stage === "generate" || failure.stage === "apply")) {
              for (const listener of this.titleFailureListeners) listener({ stage: failure.stage });
            }
          } catch { /* Malformed private diagnostics are not user notifications. */ }
          return;
        }
        if (frame.method === "notify" && typeof frame.message === "string" && frame.message.startsWith(SUBAGENT_OBSERVATION_PREFIX)) {
          try {
            const observation: unknown = JSON.parse(frame.message.slice(SUBAGENT_OBSERVATION_PREFIX.length));
            if (isJsonObject(observation)) this.trackSubagentObservation(observation);
          } catch { /* Invalid control traffic must not appear as a user notification. */ }
          return;
        }
        this.extensionUi.handleOmpRequest(frame);
        return;
      }
      case "extension_error": {
        // The official wire has no callback origin. Receipt-time session/epoch
        // must not turn a host error into a result belonging to the new session.
        for (const listener of this.extensionDiagnosticListeners) listener(frame);
        return;
      }
      case "session_info_update": {
        if (typeof frame.sessionId === "string" && frame.sessionId !== this.sessionId) return;
        if (typeof frame.title === "string") {
          this.sessionName = frame.title;
          this.sessionNameGeneration += 1;
        }
        this.emitPiEvent(frame);
        return;
      }
      case "available_commands_update":
      case "command_output":
      case "config_update":
      case "advisor_cost_changed":
      case "host_tool_call":
      case "host_tool_cancel":
      case "host_uri_request":
      case "host_uri_cancel":
      default: {
        // 未识别/宿主侧帧：统一透传（前端 switch 未命中即忽略）
        if (type === "available_commands_update") {
          this.availableCommandsCache = Array.isArray(frame.commands)
            ? frame.commands.filter((command) => !isJsonObject(command) || command.name !== "ompiui-runtime")
            : [];
          this.nativeFingerprint = ""; // 触发 head 刷新
        }
        this.emitPiEvent(type === "available_commands_update"
          ? { ...frame, commands: this.availableCommandsCache } : frame);
        return;
      }
    }
  }

  private readonly ordinaryToolOutputs = new Map<string, LiveToolOutputSnapshot["entries"][number] & { bytes: number }>();
  private ordinaryToolOutputBytes = 0;

  private trackToolOutput(raw: JsonObject, projected: JsonObject): void {
    const message = isJsonObject(raw.message) ? raw.message : undefined;
    const id = typeof raw.toolCallId === "string" ? raw.toolCallId : message?.toolCallId;
    if (raw.type === "agent_start" || raw.type === "agent_settled") {
      this.clearToolOutputs();
      return;
    }
    if (typeof id !== "string") return;
    if (raw.type === "tool_execution_start" || raw.type === "tool_execution_end" ||
        (raw.type === "message_end" && message?.role === "toolResult")) {
      this.removeToolOutput(id);
      return;
    }
    if (raw.type !== "tool_execution_update" || typeof raw.toolName !== "string") return;
    const partial = isJsonObject(raw.partialResult) ? raw.partialResult : undefined;
    const args = isJsonObject(raw.args) ? raw.args : undefined;
    // Interactive terminal data already has its own snapshot and replay stream.
    if ((raw.toolName === "bash" && args?.pty === true) ||
        (isJsonObject(partial?.details) && partial.details.toolInteraction)) {
      this.removeToolOutput(id);
      return;
    }
    const content = isJsonObject(projected.partialResult) ? projected.partialResult.content : undefined;
    const block = Array.isArray(content) ? content[0] : undefined;
    if (!isJsonObject(block) || block.type !== "text" || typeof block.text !== "string" || !block.text) return;
    const snapshot = { toolCallId: id, toolName: raw.toolName, text: block.text };
    let bytes = jsonByteSize(snapshot, LIVE_TOOL_OUTPUT_MAX_BYTES);
    if (bytes > LIVE_TOOL_OUTPUT_MAX_BYTES) {
      // Keep the usual tail length where possible, then account for JSON escaping.
      snapshot.text = utf8Suffix(snapshot.text, LIVE_TOOL_OUTPUT_MAX_BYTES - 1024);
      bytes = jsonByteSize(snapshot, LIVE_TOOL_OUTPUT_MAX_BYTES);
      if (bytes > LIVE_TOOL_OUTPUT_MAX_BYTES) {
        snapshot.text = utf8Suffix(snapshot.text, Math.floor((LIVE_TOOL_OUTPUT_MAX_BYTES - 1024) / 6));
        bytes = jsonByteSize(snapshot, LIVE_TOOL_OUTPUT_MAX_BYTES);
      }
    }
    this.removeToolOutput(id);
    // Bound the *whole* serialized snapshot, not just the size of each string.
    if (bytes > LIVE_TOOL_OUTPUT_MAX_BYTES) return;
    this.ordinaryToolOutputs.set(id, { ...snapshot, bytes });
    this.ordinaryToolOutputBytes += bytes;
    while (this.ordinaryToolOutputBytes > LIVE_TOOL_OUTPUT_MAX_BYTES || this.ordinaryToolOutputs.size > 64) {
      this.removeToolOutput(this.ordinaryToolOutputs.keys().next().value!);
    }
  }

  private removeToolOutput(id: string): void {
    const previous = this.ordinaryToolOutputs.get(id);
    if (!previous) return;
    this.ordinaryToolOutputBytes -= previous.bytes;
    this.ordinaryToolOutputs.delete(id);
  }

  private clearToolOutputs(): void {
    this.ordinaryToolOutputs.clear();
    this.ordinaryToolOutputBytes = 0;
  }

  private emitPiEvent(event: JsonObject): void {
    const projected = projectToolUpdate(event);
    this.trackToolOutput(event, projected);
    const update =
      event.type === "message_update"
        ? "message"
        : event.type === "tool_execution_update"
          ? `tool:${String(event.toolCallId ?? "")}`
          : undefined;
    this.piEvents.push(this.sessionId, update, {
      event: projected,
      epoch: this.eventEpoch,
      historyGeneration: this.historyGeneration,
      live: this.liveMessage
        ? {
            id: this.liveMessage.value.id,
            revision: this.liveMessage.value.revision,
          }
        : undefined,
    });
  }

  private publishPiEvent(
    event: JsonObject,
    live?: { id: string; revision: number },
  ): void {
    const meta: PiEventMeta = {
      epoch: this.eventEpoch,
      sequence: ++this.eventSequence,
      liveMessage:
        live ??
        (this.liveMessage
          ? {
              id: this.liveMessage.value.id,
              revision: this.liveMessage.value.revision,
            }
          : undefined),
    };
    for (const listener of this.piEventListeners) listener(event, meta);
    this.emitHeadIfChanged();
  }

  private trackLiveMessage(frame: OmpRpcFrame): void {
    const nativeMessage = isJsonObject(frame.message)
      ? frame.message
      : undefined;
    const role = nativeMessage?.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" &&
      role !== "developer" && role !== "custom" && role !== "hookMessage")
      return;
    const messageId =
      typeof frame.messageId === "string" ? frame.messageId : undefined;
    const isStart = frame.type === "message_start";
    const current = this.liveMessage;
    // 同一条消息（messageId 稳定）沿用 checkpoint，前端流式行不跳 key
    const reused =
      current &&
      !isStart &&
      isJsonObject(current.value.message) &&
      current.value.message.role === role &&
      (!messageId || !current.messageId || current.messageId === messageId);
    this.liveMessage = {
      value: {
        id: reused ? current.value.id : (messageId ?? randomUUID()),
        revision: reused ? current.value.revision + 1 : 1,
        phase: frame.type === "message_end" ? "persisting" : "streaming",
        message: nativeMessage ?? null,
        complete: true,
      },
      messageId,
      knownEntryIds: reused ? current.knownEntryIds : new Set(this.entries.map(entry => entry.id)),
      phase: frame.type === "message_end" ? "persisting" : "streaming",
    };
    if (frame.type === "message_end") {
      const pending = this.liveMessage;
      this.stableEntryAliases.completed(this.sessionId, pending.value.id, nativeMessage!, pending.knownEntryIds);
      const generation = this.historyGeneration;
      // 持久化交接：在 microtask 中刷新 branch，完成后再清除 live 行。
      queueMicrotask(() => {
        if (this.closed || generation !== this.historyGeneration) return;
        void this.syncEntriesNow()
          .then(() => {
            if (generation === this.historyGeneration && this.liveMessage === pending)
              this.liveMessage = undefined;
            this.emitHeadIfChanged();
          })
          .catch((error) => this.reportEntrySyncError(error));
      });
    }
    void isStart;
  }

  private trackShadowState(frame: OmpRpcFrame): void {
    switch (frame.type) {
      case "compaction_start": {
        this.compactionShadow = {
          autoEnabled: this.compactionShadow.autoEnabled,
          operation: {
            type: "compaction",
            phase: "running",
            reason: toJson(frame.reason) ?? null,
            method: toJson(frame.action ?? frame.mode) ?? null,
          },
          lastAborted: null,
          lastError: null,
          lastNotice: null,
        };
        break;
      }
      case "compaction_end": {
        if (!frame.aborted && !frame.errorMessage && !frame.notice) {
          // Native compaction may rewrite existing IDs before appending its marker.
          this.historyGeneration += 1;
          this.entriesSeeded = false;
          this.pruningRevision = undefined;
          this.branchPages.clear();
        }
        this.compactionShadow = {
          ...this.compactionShadow,
          operation: { type: "none" },
          lastResult:
            toJson(frame.result) ?? this.compactionShadow.lastResult ?? null,
          lastAborted: Boolean(frame.aborted),
          lastError: toJson(frame.errorMessage) ?? null,
          lastMethod: toJson(frame.action) ?? null,
          lastNotice: toJson(frame.notice) ?? null,
        };
        break;
      }
      case "auto_retry_start": {
        const delayMs = Number(frame.delayMs) || 0;
        this.retryShadow = {
          phase: "waiting",
          autoEnabled: true,
          attempt: Number(frame.attempt) || 1,
          maxAttempts: Number(frame.maxAttempts) || 0,
          delayMs,
          nextAttemptAt: new Date(Date.now() + delayMs).toISOString(),
          errorMessage: toJson(frame.errorMessage) ?? null,
        };
        break;
      }
      case "agent_start": {
        if (this.retryShadow.phase === "waiting") {
          this.retryShadow = { ...this.retryShadow, phase: "running" };
        } else if (this.retryShadow.phase === "finished") {
          this.retryShadow = { phase: "idle" };
        }
        break;
      }
      case "auto_retry_end": {
        this.retryShadow = {
          phase: "finished",
          success: Boolean(frame.success),
          attempt: Number(frame.attempt) || 0,
          finalError: toJson(frame.finalError) ?? null,
        };
        break;
      }

      default:
        break;
    }
  }

  private getNativeQueueSnapshot() {
    return {
      steering: this.nativeQueue.steering.map((entry) => String(entry.text ?? "")),
      followUp: this.nativeQueue.followUp.map((entry) => String(entry.text ?? "")),
      steeringEntries: this.nativeQueue.steering.map((entry) => structuredClone(entry)),
      followUpEntries: this.nativeQueue.followUp.map((entry) => structuredClone(entry)),
      editable: true,
      submittedMessages: this.getSubmittedQueueMessages(),
    };
  }

  private getSubmittedQueueMessages(): JsonObject[] {
    return [...this.submittedQueueMessages.values()].map(({ record }) => structuredClone(record));
  }

  private retireSubmittedQueueMessages(): void {
    for (const [id, submission] of this.submittedQueueMessages) {
      if (submission.historyEntryId && this.entries.some(entry => entry.id === submission.historyEntryId))
        this.submittedQueueMessages.delete(id);
    }
  }

  private trackNativeQueue(frame: JsonObject): void {
    if (Array.isArray(frame.submittedHistoryEntries)) {
      for (const identity of frame.submittedHistoryEntries) {
        if (!isJsonObject(identity) || typeof identity.queueEntryId !== "string" || typeof identity.historyEntryId !== "string") continue;
        const submission = this.submittedQueueMessages.get(identity.queueEntryId);
        if (submission) submission.historyEntryId = identity.historyEntryId;
      }
      this.retireSubmittedQueueMessages();
    }
    this.queueGeneration += 1;
    for (const kind of ["steering", "followUp"] as const) {
      const entries = frame[`${kind}Entries`];
      const values = Array.isArray(entries) ? entries : frame[kind];
      if (Array.isArray(values)) {
        this.nativeQueue[kind] = values.map((item) => typeof item === "string"
          ? { text: item }
          : isJsonObject(item) ? projectStateImages(item) : undefined).filter(isJsonObject);
      }
    }
  }

  private async refreshQueue(publish = true, native?: JsonObject): Promise<void> {
    const epoch = this.eventEpoch;
    const generation = ++this.queueGeneration;
    const state = native ?? await this.fetchState();
    // Extension commands are queued during native compaction. Its readonly
    // RPC state already exposes the queue; never submit a control prompt here.
    const value = state.isCompacting || (isJsonObject(this.compactionShadow.operation) && this.compactionShadow.operation.type === "compaction")
      ? state.queuedMessages
      : await this.client.requestRuntime("queue", {
        ...(this.pruningRevision ? { pruningRevision: this.pruningRevision } : {}),
        ...(this.submittedQueueMessages.size ? { submittedQueueEntryIds: [...this.submittedQueueMessages.keys()] } : {}),
      });
    if (epoch !== this.eventEpoch || generation !== this.queueGeneration) return;
    if (isJsonObject(value)) {
      this.applyContextMaintenance(value);
      this.trackNativeQueue(value);
      if (Array.isArray(value.scopedModels)) this.scopedModels = value.scopedModels;
      if (Array.isArray(value.scopedModelPatterns)) this.scopedModelPatterns = value.scopedModelPatterns.filter((pattern): pattern is string => typeof pattern === "string");
    }
    if (publish) this.emitPiEvent({ type: "queue_update", ...this.getNativeQueueSnapshot() });
  }

  private applyContextMaintenance(value: JsonObject): void {
    if (!isJsonObject(value.contextMaintenance)) return;
    this.contextMaintenance = value.contextMaintenance;
    this.pruningRevision = typeof value.contextMaintenance.pruningRevision === "string" ? value.contextMaintenance.pruningRevision : undefined;
    if (!Array.isArray(value.prunedEntries)) return;
    const replacements = new Map(value.prunedEntries.filter(isJsonObject).map(entry => [entry.id, entry]));
    let changed = false;
    this.entries = this.entries.map(entry => {
      const replacement = replacements.get(entry.id);
      if (!replacement || !isJsonObject(entry.message) || entry.message.role !== "toolResult" ||
        typeof replacement.prunedAt !== "number" || !Array.isArray(replacement.content)) return entry;
      if (entry.message.prunedAt === replacement.prunedAt &&
        JSON.stringify(entry.message.content) === JSON.stringify(replacement.content)) return entry;
      changed = true;
      return this.recordEntry({ ...entry, message: { ...entry.message, content: replacement.content, prunedAt: replacement.prunedAt } });
    });
    if (!changed) return;
    // 原地改写必须推进分支版本，旧分页游标不能继续返回清理前的工具内容。
    this.entryContentRevision += 1;
    this.branchPages.clear();
    this.emitHeadIfChanged();
  }

  private emitActivityIfChanged(): void {
    // Native isSettled also includes retained queues. Keep activity conservative
    // until readback, then show busy only for actual foreground or async work.
    let status: SessionActivityStatus | null = null;
    if (
      this.retryShadow.phase === "waiting" ||
      this.retryShadow.phase === "running"
    ) {
      const nextAtIso =
        typeof this.retryShadow.nextAttemptAt === "string"
          ? this.retryShadow.nextAttemptAt
          : undefined;
      const nextAt = nextAtIso ? Date.parse(nextAtIso) : 0;
      status = {
        type: "retry",
        attempt:
          typeof this.retryShadow.attempt === "number"
            ? this.retryShadow.attempt
            : 1,
        message:
          typeof this.retryShadow.errorMessage === "string"
            ? this.retryShadow.errorMessage
            : "",
        next: Number.isFinite(nextAt) ? nextAt : 0,
      };
    } else if (this.currentStreaming || (this.pendingAsyncWork ?? !this.nativeSettled)) {
      status = { type: "busy" };
    } else if (
      isJsonObject(this.compactionShadow.operation) &&
      this.compactionShadow.operation.type === "compaction"
    ) {
      status = { type: "compacting" };
    }
    const next = {
      streaming: status?.type === "busy",
      retrying: status?.type === "retry",
      compacting: status?.type === "compacting",
    };
    if (
      next.streaming === this.lastActivity.streaming &&
      next.retrying === this.lastActivity.retrying &&
      next.compacting === this.lastActivity.compacting
    ) {
      return;
    }
    this.lastActivity = next;
    for (const listener of this.activityListeners) listener(status);
  }

  private currentStreaming = false;

  // ---------------------------------------------------------------- entries

  private scheduleEntrySync(): void {
    this.syncDirty = true;
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      void this.syncEntriesNow().catch((error) =>
        this.reportEntrySyncError(error),
      );
    }, 150);
    this.syncTimer.unref?.();
  }

  private reportEntrySyncError(error: unknown): void {
    if (this.closed) return;
    if (error instanceof Error && "code" in error && error.code === "SESSION_REPLACED") return;
    console.error("Failed to synchronize OMP session history:", error);
    this.syncDirty = true;
  }

  private async syncEntriesNow(): Promise<void> {
    if (this.closed) return;
    this.syncDirty = false;
    this.syncInFlight = this.syncInFlight
      .catch(() => undefined)
      .then(() => this.doSyncEntries());
    await this.syncInFlight;
  }

  private async doSyncEntries(): Promise<void> {
    if (this.closed) return;
    const generation = this.historyGeneration;
    try {
      const command: JsonObject =
        this.entriesSeeded && this.entries.length > 0
          ? {
              type: "get_entries",
              since: this.entries[this.entries.length - 1]!.id,
            }
          : { type: "get_entries" };
      const response = await this.client.request(command, 120_000);
      const data = unwrapResponse<JsonObject>(response);
      if (generation !== this.historyGeneration) return;
      if (!isJsonObject(data) || !Array.isArray(data.entries)) return;
      const rawEntries = data.entries.filter(isJsonObject);
      if (!this.entriesSeeded) {
        this.entries = rawEntries.map((entry) => this.recordEntry(entry));
        this.entriesSeeded = true;
      } else if (rawEntries.length > 0) {
        const appended = new Map<string, EntryRecord>();
        for (const raw of rawEntries) {
          const record = this.recordEntry(raw);
          if (this.history.indexOf(record.id) < 0 && !appended.has(record.id))
            appended.set(record.id, record);
        }
        if (appended.size) this.entries = this.entries.concat([...appended.values()]);
      }
      this.stableEntryAliases.observe(this.sessionId, this.entries as unknown as JsonObject[]);
      if (typeof data.leafId === "string" || data.leafId === null) {
        const previousLeaf = this.leafId;
        this.leafId = data.leafId as string | null;
        if (previousLeaf && previousLeaf !== this.leafId &&
          this.branchSnapshot().indexOf(previousLeaf) < 0) {
          this.entryContentRevision += 1;
          this.branchPages.clear();
        }
      }
      // A queue can be drained before its native message reaches get_entries.
      // Resolve native identity only after history sync, and retain the display
      // record through that gap (including reconnects).
      if (this.submittedQueueMessages.size && rawEntries.length) {
        const submittedCount = this.submittedQueueMessages.size;
        await this.refreshQueue(false).catch(error => this.reportEntrySyncError(error));
        if (generation !== this.historyGeneration) return;
        if (submittedCount !== this.submittedQueueMessages.size)
          this.emitPiEvent({ type: "queue_update", ...this.getNativeQueueSnapshot() });
      }
      this.emitHeadIfChanged();
    } catch (error) {
      if (generation !== this.historyGeneration) return;
      if (error instanceof OmpRpcError && error.code === "unknown_since") {
        // 历史被改写（压缩/切换）：全量重播种
        this.entriesSeeded = false;
        this.entries = [];
        this.pruningRevision = undefined;
        this.entryContentRevision += 1;
        this.branchPages.clear();
        await this.doSyncEntries();
        return;
      }
      throw error;
    }
  }

  private recordEntry(entry: JsonObject): EntryRecord {
    const adapted = adaptEntry(entry);
    return {
      id: String(adapted.id ?? ""),
      parentId: typeof adapted.parentId === "string" ? adapted.parentId : null,
      timestamp: typeof adapted.timestamp === "string" ? adapted.timestamp : "",
      ...adapted,
    } as EntryRecord;
  }

  private branchSnapshot(): HistorySnapshot<EntryRecord> {
    if (this.activeBranch?.leafId === this.leafId) return this.activeBranch.snapshot;
    const positions: number[] = [];
    const seen = new Set<number>();
    let cursor: string | null = this.leafId;
    while (cursor) {
      const index = this.history.indexOf(cursor, true);
      if (index < 0 || seen.has(index)) break;
      seen.add(index);
      positions.push(index);
      cursor = this.entries[index]!.parentId;
    }
    // A linear history can share all its indexes. Other branches retain native append order.
    const snapshot = positions.length === this.entries.length
      ? this.history
      : new HistorySnapshot(positions.sort((a, b) => a - b).map(index => this.entries[index]!));
    this.activeBranch = { leafId: this.leafId, snapshot };
    return snapshot;
  }

  private getNativeFingerprint(): string {
    const last = this.entries.at(-1);
    return `${this.entries.length}:${this.leafId ?? ""}:${last?.id ?? ""}:${last?.timestamp ?? ""}:${this.entryContentRevision}`;
  }

  private emitHeadIfChanged(): void {
    const fingerprint = this.getNativeFingerprint();
    if (fingerprint === this.nativeFingerprint) return;
    this.nativeFingerprint = fingerprint;
    this.nativeRevision += 1;
    const head = this.getHead();
    for (const listener of this.headListeners) listener(head);
  }

  getHead(): SessionHead {
    const header: JsonObject = {
      version: 3,
      id: this.sessionId,
      cwd: utf8Prefix(this.cwd, 4096),
      name: utf8Prefix(this.sessionName ?? "", 1024),
    };
    return sessionHeadFromParts(
      {
        sdkVersion: this.ompVersion ?? OMP_SDK_VERSION,
        revision: this.nativeRevision,
        sessionFormatVersion: 3,
        header,
        leafId: this.leafId,
        entryCount: this.entries.length,
      },
      [this.sessionId, this.eventEpoch, this.historyGeneration, this.entryContentRevision],
    );
  }

  async ensureSynced(): Promise<void> {
    if (this.syncDirty || !this.entriesSeeded) await this.syncEntriesNow();
    await this.syncInFlight;
  }

  async getEntriesPage(
    cursor: string | undefined,
    limit: number,
    maxBytes: number,
  ): Promise<EntriesPage> {
    await this.ensureSynced();
    return entriesPageFromEntries(
      this.getHead(),
      this.entries,
      { cursor, limit, maxBytes, snapshot: this.history },
      entry => entry,
    );
  }

  async getBranchPage(
    cursor: string | undefined,
    limit: number,
    maxBytes: number,
    sync?: BranchSyncRequest,
  ): Promise<EntriesPage> {
    await this.ensureSynced();
    const checkpoint: BranchCheckpoint | undefined =
      cursor || (sync?.beforeId && !sync.syncCursor)
        ? undefined
        : {
            position: { epoch: this.eventEpoch, sequence: this.eventSequence },
            liveMessage: this.liveMessage?.value,
          };
    if (
      checkpoint?.liveMessage &&
      ((sync?.syncCursor && !sync.includeLiveMessage) ||
        Buffer.byteLength(JSON.stringify(checkpoint.liveMessage)) >
          maxBytes - 4096)
    ) {
      checkpoint.liveMessage = undefined;
      checkpoint.liveMessageOmitted = true;
    }
    const stableEntryIds = this.stableEntryAliases.snapshot(this.sessionId);
    const aliasFingerprint = `${this.sessionId}\0${JSON.stringify(stableEntryIds)}`;
    if (this.branchAliasFingerprint !== undefined && this.branchAliasFingerprint !== aliasFingerprint)
      this.branchPages.clear();
    this.branchAliasFingerprint = aliasFingerprint;
    const snapshot = this.branchSnapshot();
    return this.branchPages.read(
      this.getHead(),
      snapshot.entries,
      { cursor, limit, maxBytes, checkpoint, ...sync, snapshot, stableEntryIds },
      entry => entry,
    );
  }

  async getEntryContent(entryId: string, offset = 0, etag?: string): Promise<JsonObject> {
    await this.ensureSynced();
    const entry = this.entries[this.history.indexOf(entryId)];
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    return entryContentChunk(entry, () => projectEntryAttachments(entry, this.getHead()), offset, etag);
  }

  async getTree(params?: { cursor?: string; limit?: number; maxBytes?: number }): Promise<JsonValue> {
    await this.ensureSynced();
    if (params) return sessionTreePage(this.entries as unknown as JsonObject[], this.getHead(), params);
    // SDK getTree() 语义：整棵树（含所有分支）的嵌套 { entry, children }，
    // 前端 sessionTreeGraph 按该形状消费（issue #10）
    return buildSessionTreeFromEntries(
      this.entries as unknown as JsonObject[],
      true,
    );
  }

  async getAttachment(
    entryId: string,
    blockIndex: number,
    offset = 0,
    source: "content" | "details" = "content",
  ): Promise<JsonObject> {
    await this.ensureSynced();
    const entry = this.entries[this.history.indexOf(entryId)];
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    return imageAttachmentFromEntry(entry, blockIndex, offset, source);
  }

  private stateFlight: Promise<JsonObject> | undefined;

  async getState(): Promise<JsonObject> {
    if (this.stateFlight) return this.stateFlight;
    const flight = this.buildState().finally(() => {
      if (this.stateFlight === flight) this.stateFlight = undefined;
    });
    this.stateFlight = flight;
    return flight;
  }

  private async buildState(): Promise<JsonObject> {
    // A read opened by the source must never return target state to its caller.
    // Same-identity history/activity changes may retry; replacement must expire.
    const epoch = this.eventEpoch;
    const historyGeneration = this.historyGeneration;
    const modelsGeneration = this.modelsGeneration;
    const activityGeneration = this.activityGeneration;
    const sessionNameGeneration = this.sessionNameGeneration;
    const [native] = await Promise.all([
      this.fetchState(),
      this.ensureSynced(),
      this.listSubagents(),
    ]);
    this.assertEventEpoch(epoch);
    if (epoch !== this.eventEpoch || historyGeneration !== this.historyGeneration || modelsGeneration !== this.modelsGeneration || activityGeneration !== this.activityGeneration) return this.buildState();
    // A title event may arrive while get_state still holds the previous name.
    if (sessionNameGeneration === this.sessionNameGeneration) {
      this.sessionName = typeof native.sessionName === "string" ? native.sessionName : null;
    }
    this.currentStreaming = Boolean(native.isStreaming);
    this.nativeSettled = native.isSettled === true ||
      (native.isSettled === undefined && native.isStreaming === false &&
        !native.hasPendingAsyncWork && !native.queuedMessageCount);
    this.trackNativeQueue(native);
    await Promise.all([this.refreshQueue(false, native), this.refreshThinkingLevels()]);
    this.assertEventEpoch(epoch);
    if (epoch !== this.eventEpoch || historyGeneration !== this.historyGeneration || modelsGeneration !== this.modelsGeneration || activityGeneration !== this.activityGeneration) return this.buildState();
    const model = this.resolveModelDescriptor(native.model);
    const contextUsage = isJsonObject(native.contextUsage)
      ? native.contextUsage
      : null;
    let sessionStats: JsonValue = null;
    const statsEpoch = this.eventEpoch;
    try {
      const statsResponse = await this.client.request(
        { type: "get_session_stats" },
        15_000,
      );
      sessionStats =
        toJson(unwrapResponse<JsonValue>(statsResponse) ?? null) ?? null;
    } catch {
      /* stats 是增强信息 */
    }
    this.assertEventEpoch(epoch);
    if (statsEpoch !== this.eventEpoch || historyGeneration !== this.historyGeneration || modelsGeneration !== this.modelsGeneration || activityGeneration !== this.activityGeneration) return this.buildState();
    this.pendingAsyncWork = Boolean(native.hasPendingAsyncWork);
    this.emitActivityIfChanged();
    const activeTools = Array.isArray(native.dumpTools)
      ? native.dumpTools.filter(isJsonObject).map(tool => String(tool.name ?? "")).filter(Boolean)
      : [];
    const askAvailable = activeTools.includes("ask") && !this.client.hasExited;
    let interactions: JsonObject | undefined;
    if (this.toolInteractionAvailable) {
      try {
        const snapshot = await this.toolInteraction({ operation: "list" });
        if (isJsonObject(snapshot)) interactions = snapshot;
      } catch { /* The native streaming state remains authoritative if the optional channel is unavailable. */ }
    }
    this.assertEventEpoch(epoch);
    if (statsEpoch !== this.eventEpoch || historyGeneration !== this.historyGeneration || modelsGeneration !== this.modelsGeneration || activityGeneration !== this.activityGeneration) return this.buildState();
    const { submittedMessages, ...queue } = this.getNativeQueueSnapshot();
    const editorText = this.extensionUi.getEditorText();
    return {
      sessionId: this.sessionId,
      sessionFile: this.sessionFile ?? null,
      sessionName: this.sessionName,
      cwd: this.cwd,
      model: toJson(model) ?? null,
      thinkingLevel:
        typeof native.thinkingLevel === "string" ? native.thinkingLevel : "off",
      isStreaming: Boolean(native.isStreaming),
      isCompacting:
        Boolean(native.isCompacting) ||
        (isJsonObject(this.compactionShadow.operation) &&
          this.compactionShadow.operation.type === "compaction"),
      steeringMode:
        native.steeringMode === "all" || native.steeringMode === "one-at-a-time"
          ? native.steeringMode
          : null,
      followUpMode:
        native.followUpMode === "all" || native.followUpMode === "one-at-a-time"
          ? native.followUpMode
          : null,
      interruptMode: native.interruptMode === "immediate" || native.interruptMode === "wait" ? native.interruptMode : null,
      autoCompactionEnabled: Boolean(native.autoCompactionEnabled),
      autoRetryEnabled: true,
      messageCount:
        typeof native.messageCount === "number"
          ? native.messageCount
          : this.entries.length,
      pendingMessageCount:
        typeof native.queuedMessageCount === "number"
          ? native.queuedMessageCount
          : 0,
      availableThinkingLevels: [...this.thinkingLevelsCache],
      supportedThinkingLevels: [...this.thinkingLevelsCache],
      isSettled: this.nativeSettled,
      isIdle: this.nativeSettled,
      ...(this.toolInterruption ? { toolInterruption: this.toolInterruption } : {}),
      // 上游 get_state 的两个「还会被唤醒」信号，宿主回收空闲 runtime 时依赖：
      // hasPendingAsyncWork 覆盖后台 bash / async task / eval 尚未回灌的长尾，
      // isSettled 是 session_settled 的同一谓词。isBashRunning 在 OMP RPC 下
      // 恒为 false；后台作业通过 hasPendingAsyncWork 透出。
      hasPendingAsyncWork: Boolean(native.hasPendingAsyncWork),
      isBashRunning: false,
      toolInteraction: interactions ?? { protocolVersion: 1, available: false, reason: this.toolInteractionReason, executions: [] },
      activeToolInteractions: Array.isArray(interactions?.executions)
        ? interactions.executions.filter(value => isJsonObject(value) && value.status !== "exited").length : 0,
      hasPendingBashMessages: false,
      isRetrying:
        this.retryShadow.phase === "waiting" ||
        this.retryShadow.phase === "running",
      retryAttempt:
        typeof this.retryShadow.attempt === "number"
          ? this.retryShadow.attempt
          : 0,
      queue: {
        ...queue,
        steeringMode:
          native.steeringMode === "all" || native.steeringMode === "one-at-a-time"
            ? native.steeringMode
            : null,
        followUpMode:
          native.followUpMode === "all" || native.followUpMode === "one-at-a-time"
            ? native.followUpMode
            : null,
      },
      submittedMessages,
      pendingExtensionUiRequests: this.extensionUi.listPending(),
      extensionUiState: this.extensionUi.getStateMirror(),
      ...(editorText !== undefined ? { extensionEditorText: editorText } : {}),
      extensionTuiPanels: [],
      nativeAskDialog: this.nativeAskDialog && askAvailable,
      askUi: {
        available: askAvailable,
        surface: this.nativeAskDialog ? "ask" : "select/editor",
        ...(!askAvailable ? { reason: this.client.hasExited ? "runtime_unavailable" : "inactive" } : {}),
      },
      supportsThinking: this.resolveSupportsThinking(native.model),
      activeTools,
      scopedModels: this.scopedModels,
      scopedModelPatterns: this.scopedModelPatterns,
      contextUsage,
      sessionStats,
      retry: this.retryShadow,
      compaction: { ...this.compactionShadow, canAbort: false, streamingSupported: false, autoEnabled: typeof native.autoCompactionEnabled === "boolean" ? native.autoCompactionEnabled : null },
      contextMaintenance: this.contextMaintenance,
      head: this.getHead(),
      redoPlan: sessionRedoPlanFromBranch(this.entries, this.sessionId, this.leafId),
      liveToolOutput: {
        position: { epoch: this.eventEpoch, sequence: this.eventSequence },
        entries: [...this.ordinaryToolOutputs.values()].map(({ toolCallId, toolName, text }) => ({ toolCallId, toolName, text })),
      } satisfies LiveToolOutputSnapshot,
      // OMP 扩展：子代理注册表快照 + todo 阶段（前端子代理面板重连恢复用）
      subagents: this.getSubagentsSnapshot(),
      todoPhases: Array.isArray(native.todoPhases) ? native.todoPhases : [],
      goal: isJsonObject(native.goal) && isJsonObject(native.goal.goal) ? native.goal.goal : null,
      goalState: native.goal ?? null,
    };
  }

  private getSubagentsSnapshot(): JsonValue {
    // 同步快照：从 lifecycle/progress 帧累计的注册表（前端重连恢复用）。
    // 终态条目也保留一段时间供 HUD 恢复，但总量有界，避免 state.get 随会话寿命增长。
    return [...this.subagentRuns.values()];
  }

  private readonly subagentRuns = new Map<string, JsonObject>();
  private readonly subagentObservations = new Map<string, JsonObject>();
  private readonly subagentMessageSources = new Map<string, { timestamp: number; source: "native" | "observer" }>();
  private readonly retiredSubagentObservations = new Set<string>();
  private readonly supersededSubagentParents = new Map<string, Set<string>>();
  private subagentRunSequence = 0;
  private readonly MAX_SUBAGENT_RUNS = 200;

  private rememberSubagent(id: string, value: JsonObject): void {
    this.subagentRuns.set(id, value);
    while (this.subagentRuns.size > this.MAX_SUBAGENT_RUNS) {
      const removable = [...this.subagentRuns.entries()].find(([, item]) =>
        item.status === "completed" || item.status === "failed" || item.status === "aborted",
      );
      const id = removable?.[0] ?? this.subagentRuns.keys().next().value!;
      this.subagentRuns.delete(id);
      this.subagentMessageSources.delete(`${id}\0assistant`);
      this.subagentMessageSources.delete(`${id}\0user`);
      this.supersededSubagentParents.delete(id);
    }
  }

  private acceptSubagentEventSource(id: string, event: JsonObject, source: "native" | "observer"): boolean {
    const message = isJsonObject(event.message) ? event.message : undefined;
    if (message && (message.role === "assistant" || message.role === "user") &&
      typeof message.timestamp === "number" &&
      ["message_start", "message_update", "message_end"].includes(String(event.type))) {
      const key = `${id}\0${message.role}`;
      const previous = this.subagentMessageSources.get(key);
      if (previous?.timestamp === message.timestamp) return previous.source === source;
      if (previous && previous.timestamp > message.timestamp) return false;
      this.subagentMessageSources.set(key, { timestamp: message.timestamp, source });
      return true;
    }
    return source === "observer" || this.subagentObservations.get(id)?.eventsSubscribed !== true;
  }

  private trackSubagentFrame(kind: string, payload: JsonObject): JsonObject | undefined {
    const id = typeof payload.id === "string" ? payload.id : undefined;
    if (!id) return payload;
    const existing = this.subagentRuns.get(id);
    const parent = typeof payload.parentToolCallId === "string" ? payload.parentToolCallId : undefined;
    if (parent && this.supersededSubagentParents.get(id)?.has(parent) &&
      !(kind === "lifecycle" && payload.status === "started")) return;
    const parentChanged = typeof payload.parentToolCallId === "string" &&
      typeof existing?.parentToolCallId === "string" &&
      payload.parentToolCallId !== existing.parentToolCallId;
    const fileChanged = typeof payload.sessionFile === "string" && typeof existing?.sessionFile === "string" &&
      payload.sessionFile !== existing.sessionFile;
    if ((parentChanged || fileChanged) && !(kind === "lifecycle" && payload.status === "started")) return;
    const terminal = existing?.status === "completed" || existing?.status === "failed" || existing?.status === "aborted";
    if (typeof payload.runId === "string" && existing && payload.runId !== existing.runId) return;
    const started = kind === "lifecycle" && payload.status === "started";
    const restart = started && Boolean(existing && (existing.nativeStarted === true || parentChanged || fileChanged || terminal));
    const incomingStatus = kind === "progress" && isJsonObject(payload.progress) ? payload.progress.status : payload.status;
    if (fileChanged) {
      this.subagentObservations.delete(id);
      this.subagentMessageSources.delete(`${id}\0assistant`);
      this.subagentMessageSources.delete(`${id}\0user`);
    }
    const observed = this.subagentObservations.get(id);
    const observedIdle = observed?.activity === "idle" && observed.pendingAsync === false;
    if (!started && existing?.identityAmbiguous === true && typeof payload.runId !== "string" &&
      !observedIdle &&
      (incomingStatus === "completed" || incomingStatus === "failed" || incomingStatus === "aborted")) {
      const previous = Array.isArray(existing.unassignedTerminals) ? existing.unassignedTerminals : [];
      this.rememberSubagent(id, {
        ...existing,
        ...(!this.subagentObservations.has(id) ? { status: "unknown", activity: "unavailable" } : {}),
        unassignedTerminals: [...previous, { kind, payload }].slice(-8),
      });
      this.subagentEvents.push("unassigned", { id, kind, evidence: payload });
      return;
    }
    if (restart && parent) this.supersededSubagentParents.get(id)?.delete(parent);
    if (parentChanged && typeof existing?.parentToolCallId === "string") {
      const superseded = this.supersededSubagentParents.get(id) ?? new Set<string>();
      superseded.add(existing.parentToolCallId);
      if (superseded.size > this.MAX_SUBAGENT_RUNS) superseded.delete(superseded.values().next().value!);
      this.supersededSubagentParents.set(id, superseded);
    }
    const runId = !existing || restart
      ? `${this.eventEpoch}:${id}:${++this.subagentRunSequence}`
      : String(existing.runId);
    const tracked: JsonObject = { ...payload, runId };
    // 官方事件只有 id/event；沿用当前任务已确认的归属，供侧栏和 task 查看共同消费。
    for (const key of ["parentToolCallId", "sessionFile", "index", "agent", "detached"]) {
      if (tracked[key] === undefined && !restart && existing?.[key] !== undefined) tracked[key] = existing[key];
    }
    if (started) tracked.startToken = runId;
    if (kind === "event") {
      if (observed) {
        for (const key of ["observationEpoch", "observationId", "activityVersion", "observationSequence", "activity", "pendingAsync"]) tracked[key] = observed[key];
      }
      if (!existing) this.rememberSubagent(id, { id, runId });
      return tracked;
    }
    const merged: JsonObject = restart || !existing ? { id, runId } : { ...existing, runId };
    if (restart) merged.isFollowUp = typeof parent === "string" && parent === existing?.parentToolCallId &&
      typeof payload.sessionFile === "string" && payload.sessionFile === existing?.sessionFile;
    merged.identityAmbiguous = restart ? !parentChanged && !fileChanged : existing?.identityAmbiguous === true;
    if (observedIdle && ["completed", "failed", "aborted"].includes(String(incomingStatus))) {
      merged.identityAmbiguous = false;
      // Current idle + native terminal settles this monitor. Quarantined older
      // terminals are diagnostic evidence, never completion for the new run.
      delete merged.unassignedTerminals;
    }
    if (started) { merged.nativeStarted = true; merged.startToken = runId; }
    tracked.isFollowUp = merged.isFollowUp;
    tracked.identityAmbiguous = merged.identityAmbiguous;
    for (const key of ["agent", "agentSource", "description", "task", "assignment",
      "sessionFile", "parentToolCallId", "index", "detached"]) {
      if (payload[key] !== undefined) merged[key] = payload[key];
    }
    if (kind === "lifecycle" && typeof payload.status === "string") {
      const status = payload.status === "started" ? "running" : payload.status;
      if (!(terminal && !restart && (status === "running" || status === "pending"))) merged.status = status;
    } else if (kind === "progress" && isJsonObject(payload.progress)) {
      merged.progress = payload.progress;
      const status = payload.progress.status;
      if (typeof status === "string" && !(terminal && !restart && (status === "running" || status === "pending"))) {
        merged.status = status;
      }
    }
    if (observed && (!observed.sessionFile || !merged.sessionFile || observed.sessionFile === merged.sessionFile)) {
      this.applySubagentActivity(merged, observed);
      for (const key of ["observationEpoch", "observationId", "activityVersion", "observationSequence", "activity", "pendingAsync"]) tracked[key] = merged[key];
    }
    this.rememberSubagent(id, merged);
    return tracked;
  }

  private applySubagentActivity(run: JsonObject, observation: JsonObject): void {
    for (const key of ["observationEpoch", "observationId", "activityVersion", "observationSequence", "activity", "pendingAsync"]) {
      run[key] = observation[key];
    }
    const terminal = run.status === "completed" || run.status === "failed" || run.status === "aborted";
    if (observation.activity === "running") run.status = "running";
    else if (!terminal || run.identityAmbiguous === true) {
      run.status = observation.activity === "idle" && observation.pendingAsync === true ? "pending" : "unknown";
    }
  }

  private trackSubagentObservation(observation: JsonObject): void {
    if (observation.protocolVersion !== 1 || observation.rootSessionId !== this.sessionId ||
      observation.rootSessionFile !== (this.sessionFile ?? null) || typeof observation.id !== "string" ||
      typeof observation.observationEpoch !== "string" || typeof observation.observationId !== "string" ||
      !Number.isSafeInteger(observation.observationSequence) || Number(observation.observationSequence) < 1 ||
      !Number.isSafeInteger(observation.activityVersion) || Number(observation.activityVersion) < 1 ||
      !["running", "idle", "unavailable"].includes(String(observation.activity)) ||
      typeof observation.pendingAsync !== "boolean") return;
    const id = observation.id;
    const identity = `${observation.observationEpoch}:${observation.observationId}`;
    if (this.retiredSubagentObservations.has(identity)) return;
    const previous = this.subagentObservations.get(id);
    if (previous && Number(observation.observationSequence) <= Number(previous.observationSequence)) return;
    const previousIdentity = previous ? `${previous.observationEpoch}:${previous.observationId}` : undefined;
    if (identity === previousIdentity && Number(observation.activityVersion) <= Number(previous?.activityVersion)) return;
    const existing = this.subagentRuns.get(id);
    if (existing?.sessionFile && observation.sessionFile && existing.sessionFile !== observation.sessionFile) return;
    if (previousIdentity && previousIdentity !== identity) {
      this.retiredSubagentObservations.add(previousIdentity);
      if (this.retiredSubagentObservations.size > 512) this.retiredSubagentObservations.delete(this.retiredSubagentObservations.values().next().value!);
    }
    // 只在消息通道发送正文，状态快照不保留累计消息。
    const { event, ...activity } = observation;
    this.subagentObservations.set(id, activity);
    while (this.subagentObservations.size > this.MAX_SUBAGENT_RUNS) this.subagentObservations.delete(this.subagentObservations.keys().next().value!);
    const merged: JsonObject = {
      ...(existing ?? { id, runId: `${this.eventEpoch}:${id}:${++this.subagentRunSequence}`, status: "unknown" }),
      ...(typeof observation.sessionFile === "string" ? { sessionFile: observation.sessionFile } : {}),
    };
    this.applySubagentActivity(merged, observation);
    this.rememberSubagent(id, merged);
    if (isJsonObject(event)) {
      if (!this.acceptSubagentEventSource(id, event, "observer")) return;
      const tracked = this.trackSubagentFrame("event", {
        ...projectSubagentPayload("event", { id, event }), sessionFile: observation.sessionFile,
      });
      if (tracked) this.subagentEvents.push("event", tracked);
    } else {
      // runId 定位 UI 投影；观察器不声明原生 task 监视器的轮次。
      this.subagentEvents.push("observation", { ...activity, runId: merged.runId, status: merged.status, identityAmbiguous: merged.identityAmbiguous ?? false });
    }
  }

  private resolveModelDescriptor(
    model: JsonValue | undefined,
  ): JsonValue | undefined {
    if (!isJsonObject(model)) return undefined;
    const provider = typeof model.provider === "string" ? model.provider : "";
    const id = typeof model.id === "string" ? model.id : "";
    const found = this.modelsCache.find(
      (item) =>
        (item.provider === provider || item.provider === undefined) &&
        item.id === id,
    );
    if (found) return { ...found, ...model, provider: model.provider ?? found.provider };
    // get_state 的 model 没有完整描述符时，用缓存的最小形状补齐
    if (provider || id)
      return {
        ...model,
        provider,
        id,
        name: model.name ?? id,
        reasoning: model.reasoning ?? false,
        input: model.input ?? ["text"],
      };
    return undefined;
  }

  private resolveSupportsThinking(model: JsonValue | undefined): boolean {
    if (!isJsonObject(model)) return false;
    const provider = typeof model.provider === "string" ? model.provider : "";
    const id = typeof model.id === "string" ? model.id : "";
    const found = this.modelsCache.find(
      (item) =>
        (item.provider === provider || item.provider === undefined) &&
        item.id === id,
    );
    return Boolean(model.reasoning ?? found?.reasoning ?? false);
  }

  private async discoverResources(): Promise<JsonObject> {
    const value = await this.client.requestRuntime("resources", {}, 60_000);
    if (!isJsonObject(value)) throw Object.assign(new Error('Runtime resources are unavailable'), { code: 'RESOURCE_UNAVAILABLE' });
    return value;
  }

  async getAsyncJobs(): Promise<JsonValue> {
    return await this.client.requestRuntime("asyncJobs");
  }

  async inspectAsyncJob(id: string): Promise<JsonValue> {
    return await this.client.requestRuntime("inspectAsyncJob", { id });
  }

  async cancelAsyncJob(id: string): Promise<JsonValue> {
    return await this.client.requestRuntime("cancelAsyncJob", { id });
  }

  async listSkills(): Promise<JsonValue> {
    const resources = await this.discoverResources();
    return requireResourceList(resources, 'skills');
  }

  async listPrompts(): Promise<JsonValue> {
    const resources = await this.discoverResources();
    return requireResourceList(resources, 'prompts');
  }

  async listAgentsFiles(): Promise<JsonValue> {
    const resources = await this.discoverResources();
    return requireResourceList(resources, 'contextFiles');
  }

  async getRegistry(): Promise<RegistrySnapshot> {
    const resources = await this.discoverResources();
    // ExtensionAPI.getCommands excludes builtins and file commands. The RPC
    // catalog is the authoritative set dispatched by this running mode.
    return registryFromResources({ ...resources, commands: this.availableCommandsCache }, this.ompVersion ?? OMP_SDK_VERSION);
  }

  async getResourceVersions(): Promise<{ registry: string; resources: string }> {
    const epoch = this.eventEpoch;
    const cwd = this.getCwd();
    const resources = await this.discoverResources();
    const registry = resourceDigest(registryFromResources({ ...resources, commands: this.availableCommandsCache }, this.ompVersion ?? OMP_SDK_VERSION));
    const skillContents = await discoveredSkillDigests(cwd, resources.skills);
    this.assertEventEpoch(epoch);
    return { registry, resources: resourceDigest({ registry, skills: resources.skills, prompts: resources.prompts, contextFiles: resources.contextFiles, skillContents }) };
  }

  // ---------------------------------------------------------------- prompting

  /** Close admission before any await; Stop deliberately remains outside this gate. */
  private async withSubmissionAdmission(action: () => Promise<void>): Promise<void> {
    const epoch = this.eventEpoch;
    if (this.relocationEpoch === epoch || this.redoNavigationEpoch === epoch) {
      throw Object.assign(new Error("The native session is changing history or worktree; your message was not submitted"), { code: "SESSION_BUSY" });
    }
    this.submissionFlights.set(epoch, (this.submissionFlights.get(epoch) ?? 0) + 1);
    try { await action(); } finally {
      const remaining = (this.submissionFlights.get(epoch) ?? 1) - 1;
      if (remaining) this.submissionFlights.set(epoch, remaining);
      else this.submissionFlights.delete(epoch);
    }
  }

  async prompt(
    text: string,
    images?: ImageInput[],
    options: {
      expandPromptTemplates?: boolean;
      streamingBehavior?: "steer" | "followUp";
    } = {},
  ): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitPrompt(text, images, options));
  }

  private async submitPrompt(
    text: string,
    images?: ImageInput[],
    options: { streamingBehavior?: "steer" | "followUp" } = {},
    shouldSubmit?: () => boolean,
  ): Promise<void> {
    const epoch = this.eventEpoch;
    await this.abortInFlight;
    // 自动投递在等待期间可能已被暂停或清队列，写入 RPC 前重新确认。
    if (shouldSubmit && !shouldSubmit()) return;
    if (epoch !== this.eventEpoch) {
      if (shouldSubmit) return;
      throw Object.assign(new Error("Session replaced before prompt submission"), { code: "SESSION_REPLACED" });
    }
    await this.client.requestRuntime("resumeStoppedSession", {});
    const command: JsonObject = { type: "prompt", message: text };
    // Let the native session decide at dispatch time whether this starts a turn
    // or joins its queue; event-side streaming state can lag admitted prompts.
    if (options.streamingBehavior) command.streamingBehavior = options.streamingBehavior;
    if (images?.length)
      command.images = images.map((image) => ({
        type: "image",
        data: image.data,
        mimeType: image.mimeType,
      }));
    try {
      unwrapResponse(await (text.startsWith('/') ? requestNativePromptAcceptance(this.client, command, 300_000) : this.client.request(command, 30_000)));
      void this.refreshQueue().catch((error) => this.reportEntrySyncError(error));
    } finally {
      this.scheduleEntrySync();
    }
  }

  private async submitQueuedMessage(type: "steer" | "follow_up", text: string, images?: ImageInput[]): Promise<void> {
    const epoch = this.eventEpoch;
    await this.abortInFlight;
    if (epoch !== this.eventEpoch)
      throw Object.assign(new Error("Session replaced before queue submission"), { code: "SESSION_REPLACED" });
    await this.client.requestRuntime("resumeStoppedSession", {});
    const command: JsonObject = { type, message: text };
    if (images?.length) command.images = images.map((image) => ({ ...image }));
    unwrapResponse(await this.client.request(command, 60_000));
    await this.refreshQueue().catch(error => this.reportEntrySyncError(error));
    this.scheduleEntrySync();
  }

  async steer(text: string, images?: ImageInput[]): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitQueuedMessage("steer", text, images));
  }

  async followUp(text: string, images?: ImageInput[]): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitQueuedMessage("follow_up", text, images));
  }

  async sendUserMessage(
    text: string,
    images?: ImageInput[],
    deliverAs?: "steer" | "followUp",
  ): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitUserMessage(text, images, deliverAs));
  }

  private async submitUserMessage(text: string, images?: ImageInput[], deliverAs?: "steer" | "followUp"): Promise<void> {
    if (text.startsWith('/')) {
      await this.submitPrompt(text, images, { streamingBehavior: deliverAs ?? 'followUp' });
      return;
    }
    const epoch = this.eventEpoch;
    await this.abortInFlight;
    if (epoch !== this.eventEpoch) throw Object.assign(new Error('Session replaced before message submission'), { code: 'SESSION_REPLACED' });
    await this.client.requestRuntime('submitUserMessage', {
      text, deliverAs: deliverAs ?? 'followUp',
      ...(images?.length ? { images: images.map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType })) } : {}),
    });
    await this.refreshQueue().catch(error => this.reportEntrySyncError(error));
    this.scheduleEntrySync();
  }

  async sendQueuedMessage(kind: "steering" | "followUp", index: number, entryId: string, maxResultBytes?: number): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitNativeQueuedMessage(kind, index, entryId, maxResultBytes));
  }

  private async submitNativeQueuedMessage(kind: "steering" | "followUp", index: number, entryId: string, maxResultBytes?: number): Promise<void> {
    const epoch = this.eventEpoch;
    const historyGeneration = this.historyGeneration;
    await this.abortInFlight;
    if (epoch !== this.eventEpoch) throw Object.assign(new Error('Session replaced before queue submission'), { code: 'SESSION_REPLACED' });
    const result = await this.client.requestRuntime("sendQueuedMessage", {
      kind, index, entryId, ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    });
    this.assertEventEpoch(epoch);
    if (historyGeneration !== this.historyGeneration) return;
    if (isJsonObject(result) && isJsonObject(result.submittedMessage) && result.submittedMessage.queueEntryId === entryId) {
      this.submittedQueueMessages.set(entryId, { record: result.submittedMessage });
      // Publish acceptance even if the following readback fails; other clients
      // must not rely on this caller's optimistic timeline.
      this.emitPiEvent({ type: "queue_update", ...this.getNativeQueueSnapshot() });
    }
    await this.refreshQueue().catch(error => this.reportEntrySyncError(error));
    this.scheduleEntrySync();
  }

  // ---------------------------------------------------------------- goal

  /** Official GoalRuntime lifecycle; never infer an operation from cached goal state. */
  async manageGoal(params: PiCommandParams["goal"]): Promise<JsonObject> {
    const epoch = this.eventEpoch;
    if ("images" in params) throw Object.assign(new Error("The official goal runtime does not support image attachments on goals"), { code: "INVALID_REQUEST" });
    if (params.tokenBudget !== undefined && (!Number.isSafeInteger(params.tokenBudget) || params.tokenBudget <= 0)) throw Object.assign(new Error("Goal token budget must be a positive integer"), { code: "INVALID_REQUEST" });
    if (params.clearBudget && params.tokenBudget !== undefined) throw Object.assign(new Error("Specify a token budget or clearBudget, not both"), { code: "INVALID_REQUEST" });
    if ((params.op === "create" || params.op === "replace") && !params.objective?.trim()) throw Object.assign(new Error("Goal objective is required"), { code: "INVALID_REQUEST" });
    if (params.op === "budget" && params.tokenBudget === undefined && !params.clearBudget) throw Object.assign(new Error("Specify tokenBudget or clearBudget for budget"), { code: "INVALID_REQUEST" });
    let result: JsonValue | undefined;
    if (["get", "create", "pause", "resume", "drop"].includes(params.op)) {
      result = unwrapResponse(await this.client.request({ type: "goal", op: params.op,
        ...(params.objective === undefined ? {} : { objective: params.objective.trim() }),
        ...(params.tokenBudget === undefined ? {} : { token_budget: params.tokenBudget }),
      }));
    } else if (["replace", "complete", "budget"].includes(params.op)) {
      result = await this.client.requestRuntime("goal", {
        op: params.op,
        ...(params.objective === undefined ? {} : { objective: params.objective.trim() }),
        ...(params.tokenBudget === undefined ? {} : { tokenBudget: params.tokenBudget }),
        ...(params.clearBudget === undefined ? {} : { clearBudget: params.clearBudget }),
      });
    } else throw Object.assign(new Error("Invalid goal operation"), { code: "INVALID_REQUEST" });
    if (epoch !== this.eventEpoch) throw Object.assign(new Error("Session changed before goal operation completed"), { code: "SESSION_REPLACED" });
    this.scheduleEntrySync();
    if (!isJsonObject(result)) throw new OmpRpcError("Invalid native goal result", "OMP_PROTOCOL_ERROR");
    return result;
  }

  async abort(): Promise<JsonValue | undefined> {
    if (this.abortInFlight) return this.abortInFlight;
    const epoch = this.eventEpoch;
    this.abortIntentEpoch = epoch;
    const flight = (async () => {
      await this.client.requestRuntime("prepareStop", {});
      const result = unwrapResponse(
        await this.client.request({ type: "abort" }, 30_000),
      );
      if (epoch !== this.eventEpoch) return toJson(result) ?? undefined;
      // An abort ACK is not proof of full settle: async work and retained native
      // user queues still belong to the session. Only native settle emits it.
      await Promise.all([this.buildState(), this.syncEntriesNow()]);
      if (epoch === this.eventEpoch) this.emitActivityIfChanged();
      return toJson(result) ?? undefined;
    })();
    this.abortInFlight = flight;
    try {
      return await flight;
    } catch (error) {
      if (this.abortIntentEpoch === epoch) this.abortIntentEpoch = undefined;
      throw error;
    } finally {
      if (this.abortInFlight === flight) this.abortInFlight = undefined;
    }
  }

  async newSession(parentSession?: string): Promise<JsonObject> {
    const sourceSessionId = this.sessionId;
    const command: JsonObject = { type: "new_session" };
    if (parentSession) command.parentSession = parentSession;
    const result = unwrapResponse<JsonObject>(await this.client.request(command, 60_000));
    if (result?.cancelled === true) return { operation: "new", sourceSessionId, cancelled: true };
    await this.refreshIdentity();
    this.resetHistory();
    const projectionError = await this.restoreReplacementProjection();
    return {
      operation: "new",
      sourceSessionId,
      targetSessionId: this.sessionId,
      targetSessionFile: this.sessionFile ?? null,
      targetCwd: this.cwd,
      ...(projectionError === undefined ? {} : { projectionError }),
      cancelled: false,
    };
  }

  async moveSession(path: string): Promise<JsonObject> {
    const epoch = this.eventEpoch;
    if (this.relocationEpoch === epoch || this.submissionFlights.has(epoch)) {
      throw Object.assign(new Error("The native session has an admitted submission; nothing was moved"), { code: "SESSION_BUSY" });
    }
    this.relocationEpoch = epoch;
    try { return await this.moveSessionWithAdmissionClosed(path); } finally {
      if (this.relocationEpoch === epoch) this.relocationEpoch = undefined;
    }
  }

  private async moveSessionWithAdmissionClosed(path: string): Promise<JsonObject> {
    if (this.currentStreaming || this.pendingAsyncWork || this.lastActivity.retrying || this.lastActivity.compacting || this.nativeQueue.steering.length || this.nativeQueue.followUp.length) {
      throw Object.assign(new Error("The native session is busy; nothing was moved"), { code: "SESSION_BUSY" });
    }
    const sourceSessionId = this.sessionId;
    const latest = await this.client.requestRuntime("worktreeState", {}, 120_000);
    if (!isJsonObject(latest) || latest.sessionId !== sourceSessionId || typeof latest.sessionFileReady !== "boolean") throw new Error("Native worktree state returned an invalid identity");
    if (latest.sessionFileReady) {
      if (typeof latest.sessionFile !== "string") throw new Error("Native durable session did not return its journal path");
      backupOmpSession(latest.sessionFile);
    }
    const result = await this.client.requestRuntime("moveSession", { path }, 120_000);
    if (!isJsonObject(result) || result.sessionId !== sourceSessionId || typeof result.cwd !== "string" ||
        (typeof result.sessionFile !== "string" && result.sessionFile !== null)) {
      throw new Error("Native move returned an invalid authoritative identity");
    }
    this.cwd = result.cwd;
    this.sessionFile = typeof result.sessionFile === "string" ? result.sessionFile : undefined;
    // Same identity: keep queues, goals, native tasks, dialogs, and resources.
    // Invalidate only branch/history reads after native same-file reload.
    this.historyGeneration += 1;
    this.branchPages.clear();
    this.entriesSeeded = false;
    let projectionError = typeof result.projectionError === "string" ? result.projectionError : undefined;
    try { await this.syncEntriesNow(); } catch (error) {
      this.reportEntrySyncError(error);
      projectionError = [projectionError, String(error)].filter(Boolean).join("; ");
    }
    this.emitHeadIfChanged();
    return { ...result, operation: "move", sourceSessionId, targetSessionId: this.sessionId,
      targetSessionFile: this.sessionFile ?? null, targetCwd: this.cwd, cancelled: false,
      ...(projectionError ? { projectionError } : {}) };
  }

  async switchSession(
    sessionPath: string,
    _cwdOverride?: string,
  ): Promise<JsonObject> {
    const sourceSessionId = this.sessionId;
    const target = resolveUserPath(sessionPath);
    assertOmpSessionFile(target);
    backupOmpSession(target);
    const result = unwrapResponse<JsonObject>(await this.client.request(
      { type: "switch_session", sessionPath: target }, 120_000,
    ));
    if (result?.cancelled === true) return { operation: "switch", sourceSessionId, cancelled: true };
    await this.refreshIdentity();
    if (this.sessionId !== sourceSessionId) this.resetHistory();
    else this.resetHistoryProjection();
    const projectionError = await this.restoreReplacementProjection();
    return {
      operation: "switch",
      sourceSessionId,
      targetSessionId: this.sessionId,
      targetSessionFile: this.sessionFile ?? null,
      targetCwd: this.cwd,
      ...(projectionError === undefined ? {} : { projectionError }),
      cancelled: false,
    };
  }

  private async restoreReplacementProjection(): Promise<string | undefined> {
    const epoch = this.eventEpoch;
    let projectionError: string | undefined;
    try {
      await Promise.all([
        this.refreshModels(), this.refreshAvailableCommands(),
      ]);
      this.assertEventEpoch(epoch);
      await this.syncEntriesNow();
      await this.getState();
    } catch (error) {
      this.reportEntrySyncError(error);
      projectionError = error instanceof Error ? error.message : String(error);
    }
    this.assertEventEpoch(epoch);
    this.emitHeadIfChanged();
    for (const listener of this.resourcesListeners) listener();
    return projectionError;
  }

  private assertEventEpoch(epoch: string): void {
    if (epoch !== this.eventEpoch) {
      throw Object.assign(new Error("Session replaced while reading native state"), { code: "SESSION_REPLACED" });
    }
  }

  private resetHistoryProjection(): void {
    this.historyGeneration += 1;
    this.clearToolOutputs();
    this.submittedQueueMessages.clear();
    this.messageStream.clear();
    this.entries = [];
    this.entriesSeeded = false;
    this.pruningRevision = undefined;
    this.contextMaintenance = null;
    this.branchPages.clear();
    this.liveMessage = undefined;
    this.nativeFingerprint = "";
  }

  private resetHistory(): void {
    this.historyGeneration += 1;
    this.clearToolOutputs();
    this.thinkingLevelsGeneration += 1;
    this.abortIntentEpoch = undefined;
    this.abortInFlight = undefined;
    this.toolInterruption = undefined;
    this.entries = [];
    this.branchPages.clear();
    this.leafId = null;
    this.entriesSeeded = false;
    this.liveMessage = undefined;
    this.eventEpoch = randomUUID();
    this.eventSequence = 0;
    this.retryShadow = { phase: "idle" };
    this.compactionShadow = { autoEnabled: null, operation: { type: "none" } };
    this.contextMaintenance = null;
    this.pruningRevision = undefined;
    this.entryContentRevision = 0;
    this.nativeQueue = { steering: [], followUp: [] };
    this.submittedQueueMessages.clear();
    this.pendingAsyncWork = undefined;
    this.nativeSettled = true;
    this.currentStreaming = false;
    this.scopedModels = [];
    this.scopedModelPatterns = [];
    this.subagentRuns.clear();
    this.subagentObservations.clear();
    this.subagentMessageSources.clear();
    this.retiredSubagentObservations.clear();
    this.supersededSubagentParents.clear();
    this.subagentRunSequence = 0;
    this.subagentEvents.clear();
    this.messageStream.clear();
    this.modelsCache = [];
    this.modelsGeneration += 1;
    this.thinkingLevelsCache = [];
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.syncDirty = false;
    this.stateFlight = undefined;
    this.nativeFingerprint = "";
    this.lastActivity = { streaming: false, retrying: false, compacting: false };
    // Settle old dialogs with their original identity before publishing any
    // extension events from the refreshed session (including entry sync).
    this.extensionUi.cancelAll("session_replaced", false);
    this.extensionUi.bind(this.sessionId, (response) =>
      this.client.writeExtensionUiResponse(response),
    );
  }

  async fork(entryId: string, position: "before" | "at"): Promise<JsonObject> {
    if (position === "at" && (!this.ompVersion || compareOmpVersions(this.ompVersion, "18.12.6") < 0)) {
      throw Object.assign(new Error("Native inclusive message fork requires OMP 18.12.6 or newer"), { code: "CAPABILITY_DISABLED" });
    }
    const sourceSessionId = this.sessionId;
    const value = await this.client.requestRuntime("fork", { entryId, position }, 120_000);
    if (!isJsonObject(value)) throw new Error("Native fork returned an invalid operation receipt");
    const result = value;
    if (result.cancelled === true || result.aborted === true) return { ...result, operation: "fork", sourceSessionId };
    if (result.cancelled !== false || typeof result.sessionId !== "string" || typeof result.sessionFile !== "string" ||
      result.sessionId === sourceSessionId || result.sessionFile === this.sessionFile ||
      typeof result.cwd !== "string" || (typeof result.leafId !== "string" && result.leafId !== null))
      throw new Error("Native fork returned an invalid committed identity");
    // The native operation receipt is authoritative; a later read cannot undo
    // the file switch or turn it into a safely retriable operation failure.
    this.sessionId = result.sessionId;
    this.sessionFile = result.sessionFile;
    this.cwd = result.cwd;
    this.sessionName = null;
    this.resetHistory();
    this.leafId = result.leafId;
    const projectionError = await this.restoreReplacementProjection();
    return {
      ...result, operation: "fork", sourceSessionId,
      targetSessionId: this.sessionId,
      targetSessionFile: this.sessionFile ?? null,
      targetCwd: this.cwd,
      selectedText: result.selectedText ?? result.text ?? null,
      ...(projectionError === undefined ? {} : { projectionError }),
      cancelled: false,
    };
  }

  async importSession(
    _inputPath: string,
    _cwdOverride?: string,
  ): Promise<JsonObject> {
    unsupported("session import");
  }

  async setSessionName(name: string): Promise<void> {
    unwrapResponse(await this.client.request({ type: "set_session_name", name }, 30_000));
    this.sessionName = name;
    this.sessionNameGeneration += 1;
    this.nativeFingerprint = "";
    this.emitHeadIfChanged();
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    unwrapResponse(
      await this.client.request(
        { type: "set_model", provider, modelId },
        60_000,
      ),
    );
    await Promise.all([this.refreshModels(), this.refreshThinkingLevels()]);
  }

  async cycleModel(direction: "forward" | "backward" = "forward"): Promise<void> {
    await this.client.requestRuntime("cycleModel", { direction }, 60_000);
    await Promise.all([this.refreshModels(), this.refreshThinkingLevels()]);
  }

  async setScopedModels(patterns: string[]): Promise<JsonValue | undefined> {
    const epoch = this.eventEpoch;
    const result = await this.client.requestRuntime("setScopedModels", { patterns }, 60_000);
    if (epoch !== this.eventEpoch) return result;
    this.scopedModels = isJsonObject(result) && Array.isArray(result.scopedModels)
      ? result.scopedModels : [];
    this.scopedModelPatterns = isJsonObject(result) && Array.isArray(result.scopedModelPatterns)
      ? result.scopedModelPatterns.filter((pattern): pattern is string => typeof pattern === "string") : [];
    return result;
  }

  async setThinkingLevel(level: string): Promise<void> {
    unwrapResponse(
      await this.client.request({ type: "set_thinking_level", level }, 30_000),
    );
  }

  async cycleThinkingLevel(): Promise<JsonValue | undefined> {
    const response = await this.client.request(
      { type: "cycle_thinking_level" },
      30_000,
    );
    const data = unwrapResponse<JsonValue>(response);
    return data === undefined ? undefined : toJson(data);
  }

  private async setSessionMode(
    type: "set_steering_mode" | "set_follow_up_mode" | "set_interrupt_mode",
    field: "steeringMode" | "followUpMode" | "interruptMode",
    mode: "all" | "one-at-a-time" | "immediate" | "wait",
  ): Promise<void> {
    const epoch = this.eventEpoch;
    unwrapResponse(await this.client.request({ type, mode }, 30_000));
    this.assertEventEpoch(epoch);
    this.stateFlight = undefined;
    const native = await this.fetchState();
    this.assertEventEpoch(epoch);
    if (native[field] !== mode) throw Object.assign(new Error(`Native ${field} readback did not match the requested value`), { code: "SUBMISSION_NOT_ADMITTED" });
    this.emitPiEvent({ type: "session_modes_changed" });
  }

  async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.setSessionMode("set_steering_mode", "steeringMode", mode);
  }

  async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.setSessionMode("set_follow_up_mode", "followUpMode", mode);
  }

  async setInterruptMode(mode: "immediate" | "wait"): Promise<void> {
    await this.setSessionMode("set_interrupt_mode", "interruptMode", mode);
  }

  private interruptSubmissionEpoch: string | undefined;

  async abortAndPrompt(text: string, images?: ImageInput[]): Promise<void> {
    await this.withSubmissionAdmission(() => this.submitInterruptPrompt(text, images));
  }

  private async submitInterruptPrompt(text: string, images?: ImageInput[]): Promise<void> {
    if (this.interruptSubmissionEpoch === this.eventEpoch) throw Object.assign(new Error("An interrupt-and-prompt submission is already pending"), { code: "SESSION_BUSY" });
    const epoch = this.eventEpoch;
    this.interruptSubmissionEpoch = epoch;
    const assertIdentity = () => {
      if (epoch !== this.eventEpoch) throw Object.assign(new Error("Session replaced before interrupt submission"), { code: "SESSION_REPLACED" });
    };
    try {
      await this.abortInFlight;
      assertIdentity();
      const command: JsonObject = { type: "abort_and_prompt", message: text };
      if (images?.length) command.images = images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
      // The official ACK precedes prompt setup. Only this command's correlated
      // result can distinguish pre-agent rejection from an admitted turn.
      unwrapResponse(await requestNativePromptAcceptance(this.client, command, 300_000, assertIdentity));
      if (epoch === this.eventEpoch) await this.refreshQueue().catch(error => this.reportEntrySyncError(error));
    } finally {
      if (this.interruptSubmissionEpoch === epoch) this.interruptSubmissionEpoch = undefined;
      if (epoch === this.eventEpoch) this.scheduleEntrySync();
    }
  }

  async clearQueue(maxResultBytes?: number): Promise<JsonValue | undefined> {
    const epoch = this.eventEpoch;
    const result = await this.client.requestRuntime("clearQueue", {
      ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    });
    this.assertEventEpoch(epoch);
    // The native result lists only cancelled queue entries. Already-consumed
    // messages may still be awaiting history sync and must keep their projection.
    if (isJsonObject(result)) {
      for (const kind of ["steering", "followUp"] as const) {
        const removed = result[`${kind}Entries`];
        if (!Array.isArray(removed)) continue;
        for (const entry of removed) {
          if (isJsonObject(entry) && typeof entry.entryId === "string") this.submittedQueueMessages.delete(entry.entryId);
        }
      }
    }
    this.emitPiEvent({ type: "queue_update", ...this.getNativeQueueSnapshot() });
    await this.refreshQueue();
    return result;
  }

  async removeQueuedMessage(
    kind: "steering" | "followUp", index: number, entryId: string,
    maxResultBytes?: number, returnContent = true,
  ): Promise<JsonValue> {
    const epoch = this.eventEpoch;
    await this.abortInFlight;
    if (epoch !== this.eventEpoch) throw Object.assign(new Error('Session replaced before queue selection'), { code: 'SESSION_REPLACED' });
    const result = await this.client.requestRuntime("removeQueuedMessage", {
      kind, index, entryId, returnContent,
      ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    });
    this.assertEventEpoch(epoch);
    if (this.submittedQueueMessages.delete(entryId))
      this.emitPiEvent({ type: "queue_update", ...this.getNativeQueueSnapshot() });
    await this.refreshQueue().catch(error => this.reportEntrySyncError(error));
    return result;
  }

  async compact(customInstructions?: string, mode?: 'soft' | 'remote' | 'snapcompact'): Promise<JsonValue | undefined> {
    const publish = (frame: OmpRpcFrame) => {
      this.trackShadowState(frame);
      this.emitPiEvent(frame);
      this.emitActivityIfChanged();
    };
    publish({ type: "compaction_start", reason: "manual", ...(mode ? { mode } : {}) });
    try {
      const result = await this.client.requestRuntime("compact", {
        ...(customInstructions ? { customInstructions } : {}), ...(mode ? { mode } : {}),
      }, 15 * 60_000);
      publish({ type: "compaction_end", result: result ?? null, aborted: false,
        ...(isJsonObject(result) && typeof result.method === "string" ? { action: result.method } : {}) });
      this.scheduleEntrySync();
      return { status: "completed", result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const skipped = /nothing to compact|already compacted/i.test(message);
      publish({ type: "compaction_end", aborted: false, ...(skipped ? { notice: message } : { errorMessage: message }) });
      if (skipped) {
        return { status: "skipped", reason: "session_too_small", message };
      }
      throw error;
    }
  }

  async abortCompaction(): Promise<void> {
    // 原生方法存在，但 RPC 没有独立请求；扩展 prompt 会被压缩门禁排队。
    // 禁止回退到 abort，它会中止整个会话并改变队列续跑状态。
    unsupported("independent compaction cancellation (abort_compaction)");
  }

  async abortBranchSummary(): Promise<void> {
    await this.client.requestRuntime("abortBranchSummary");
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    unwrapResponse(await this.client.request({ type: "set_auto_compaction", enabled }, 30_000));
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    unwrapResponse(await this.client.request({ type: "set_auto_retry", enabled }, 30_000));
  }

  async abortRetry(): Promise<void> {
    unwrapResponse(await this.client.request({ type: "abort_retry" }, 30_000));
  }

  async bash(
    command: string,
    _excludeFromContext = false,
    clientId?: string,
  ): Promise<JsonValue | undefined> {
    const normalized = command.trim();
    if (!normalized)
      throw Object.assign(new Error("empty bash command"), {
        code: "INVALID_REQUEST",
      });
    try {
      const response = await this.client.request(
        { type: "bash", command: normalized },
        600_000,
      );
      return toJson(unwrapResponse(response)) ?? undefined;
    } finally {
      void clientId;
      this.scheduleEntrySync();
    }
  }

  async abortBash(): Promise<void> {
    unwrapResponse(await this.client.request({ type: "abort_bash" }, 30_000));
  }

  async setActiveTools(_toolNames: string[]): Promise<void> {
    unsupported("runtime tool activation");
  }

  async invokeTool(
    _name: string,
    _args?: JsonObject,
  ): Promise<JsonValue | undefined> {
    unsupported("direct tool invocation");
  }

  async invokeCommand(
    name: string,
    args?: string,
  ): Promise<JsonValue | undefined> {
    // OMP 的 slash 命令通过 prompt 触发；command_output 事件帧承载输出
    const message = args ? `/${name} ${args}` : `/${name}`;
    await this.prompt(message, undefined, { streamingBehavior: "followUp" });
    return undefined;
  }

  async getCommandCompletions(name: string, prefix: string): Promise<JsonValue | undefined> {
    const commands = Array.isArray(this.availableCommandsCache) ? this.availableCommandsCache.filter(isJsonObject) : [];
    const command = commands.find((item) => item.name === name ||
      (Array.isArray(item.aliases) && item.aliases.includes(name)));
    if (!Array.isArray(command?.subcommands)) return undefined;
    return command.subcommands.flatMap((item) => {
      const value = typeof item === "string" ? item : isJsonObject(item) ? item.name : undefined;
      if (typeof value !== "string" || !value.startsWith(prefix)) return [];
      return [{ value, label: value,
        ...(isJsonObject(item) && typeof item.description === "string" ? { description: item.description } : {}) }];
    });
  }

  async navigateTree(
    entryId: string,
    options: Omit<PiCommandParams["navigateTree"], "entryId"> = {},
  ): Promise<JsonObject> {
    if (!options.trackRedo && !options.redoPlanId) return this.navigateTreeOnce(entryId, options);
    const epoch = this.eventEpoch;
    if (this.redoNavigationEpoch === epoch || this.relocationEpoch === epoch || this.submissionFlights.has(epoch)) {
      throw Object.assign(new Error("Session is busy; nothing was moved"), { code: "SESSION_BUSY" });
    }
    this.redoNavigationEpoch = epoch;
    try { return await this.navigateTreeOnce(entryId, options); }
    finally { if (this.redoNavigationEpoch === epoch) this.redoNavigationEpoch = undefined; }
  }

  private async navigateTreeOnce(
    entryId: string,
    options: Omit<PiCommandParams["navigateTree"], "entryId">,
  ): Promise<JsonObject> {
    const sourceSessionId = this.sessionId;
    const value = await this.client.requestRuntime("navigateTree", { entryId, ...options }, 300_000);
    if (!isJsonObject(value)) throw new Error("Native navigation returned an invalid operation receipt");
    const result = value;
    if (result.cancelled === true || result.aborted === true) return result;
    if (result.cancelled !== false || result.sessionId !== sourceSessionId || result.sessionFile !== (this.sessionFile ?? null) ||
      (typeof result.leafId !== "string" && result.leafId !== null))
      throw new Error("Native navigation returned an invalid committed identity");
    if (result.noOp === true) return { ...result, sourceSessionId, targetSessionId: this.sessionId };
    // Navigation keeps the native file and identity; never implement it as branch.
    // Only invalidate the history projection. Native same-file navigation does
    // not replace the runtime's model scope, queues, subagents, or extension UI.
    this.resetHistoryProjection();
    this.leafId = result.leafId;
    let projectionError = typeof result.projectionError === "string" ? result.projectionError : undefined;
    try {
      await this.syncEntriesNow();
      await this.refreshQueue();
    } catch (error) {
      this.reportEntrySyncError(error);
      projectionError = [projectionError, error instanceof Error ? error.message : String(error)].filter(Boolean).join("; ");
    }
    this.emitHeadIfChanged();
    return { ...result, sourceSessionId, targetSessionId: this.sessionId,
      editorText: result.editorText ?? null, cancelled: false,
      aborted: false, summaryEntry: result.summaryEntry ?? null,
      ...(projectionError === undefined ? {} : { projectionError }) };
  }

  async setLabel(entryId: string, label?: string): Promise<void> {
    await this.client.requestRuntime("setLabel", { entryId, ...(label === undefined ? {} : { label }) });
    await this.syncEntriesNow();
  }

  async sendCustomMessage(
    customType: string,
    _content: never,
    _options: unknown,
  ): Promise<void> {
    void customType;
    unsupported("custom message delivery");
  }

  async appendCustomEntry(
    _customType: string,
    _data?: JsonValue,
  ): Promise<void> {
    unsupported("custom entry append");
  }

  async exportHtml(outputPath: string): Promise<JsonValue | undefined> {
    await this.waitForIdle();
    const response = await this.client.request(
      { type: "export_html", outputPath },
      120_000,
    );
    const data = unwrapResponse<JsonValue>(response);
    return toJson({
      path:
        isJsonObject(data) && typeof data.path === "string"
          ? data.path
          : outputPath,
    });
  }

  async exportJsonl(outputPath: string): Promise<JsonValue | undefined> {
    // 会话文件本身就是 JSONL：直接复制
    if (!this.sessionFile)
      throw Object.assign(new Error("session file not persisted yet"), {
        code: "NOT_FOUND",
      });
    await this.waitForIdle();
    await this.syncEntriesNow();
    copyFileSync(this.sessionFile, outputPath);
    return { path: outputPath };
  }

  async waitForIdle(): Promise<void> {
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      if (this.closed) throw new Error("Session closed before settling");
      const native = await this.fetchState();
      const settled = native.isSettled === true ||
        (native.isSettled === undefined && native.isStreaming === false &&
          !native.hasPendingAsyncWork && !native.queuedMessageCount);
      if (settled) return;
      await new Promise<void>(resolve => setTimeout(resolve, 300));
    }
    throw Object.assign(new Error("Session did not settle before the deadline"), { code: "SESSION_BUSY" });
  }

  async reload(): Promise<void> {
    await this.client.requestRuntime("reload", {}, 120_000);
    await Promise.all([this.refreshModels(), this.refreshThinkingLevels(), this.refreshAvailableCommands()]);
    this.nativeFingerprint = "";
    this.emitHeadIfChanged();
    for (const listener of this.resourcesListeners) listener();
  }

  respondExtensionUi(
    requestId: string,
    response: JsonObject,
  ): Promise<boolean> {
    return Promise.resolve(this.extensionUi.respond(requestId, response));
  }

  async setExtensionEditorState(_text: string): Promise<void> {
    // host→extension 编辑器状态在 OMP RPC 中无对应帧：no-op
  }

  extensionTuiInput(_data: string): void {
    /* offscreen 扩展 TUI 不支持 */
  }

  extensionTuiResize(_cols: number, _rows: number): void {
    /* offscreen 扩展 TUI 不支持 */
  }

  extensionTuiRedraw(): void {
    /* offscreen 扩展 TUI 不支持 */
  }

  // ---------------------------------------------------------------- subagents

  /** 子代理帧监听（worker 转发到 omp.subagent 通道） */
  onSubagentFrame(listener: (event: JsonObject) => void): Unsubscribe {
    this.subagentListeners.add(listener);
    return () => this.subagentListeners.delete(listener);
  }

  /** 自动标题失败监听（worker 转发到 omp.title_failed 诊断通道） */
  onTitleFailed(listener: (failure: { stage: "generate" | "apply" }) => void): Unsubscribe {
    this.titleFailureListeners.add(listener);
    return () => this.titleFailureListeners.delete(listener);
  }

  setOutputPaused(paused: boolean): void {
    this.outputPaused = paused;
    this.messageStream.setPaused(this.outputPaused);
    this.subagentEvents.setPaused(this.outputPaused);
    this.client.setOutputPaused?.(this.outputPaused);
  }

  async listSubagents(): Promise<JsonValue> {
    const epoch = this.eventEpoch;
    const observed = new Map(this.subagentRuns);
    try {
      const response = await this.client.request(
        { type: "get_subagents" },
        30_000,
      );
      const data = unwrapResponse<JsonValue>(response);
      if (epoch !== this.eventEpoch) throw new OmpRpcError("The native session was replaced", "SESSION_REPLACED");
      const list =
        isJsonObject(data) && Array.isArray(data.subagents)
          ? data.subagents
          : Array.isArray(data)
            ? data
            : [];
      for (const item of list) {
        if (isJsonObject(item) && typeof item.id === "string") {
          // A registry read can finish after a newer lifecycle/progress frame.
          // Preserve that generation rather than replaying its previous status.
          if (this.subagentRuns.get(item.id) !== observed.get(item.id)) continue;
          const existing = this.subagentRuns.get(item.id);
          const ownerChanged = existing && (
            (typeof item.parentToolCallId === "string" && typeof existing.parentToolCallId === "string" && item.parentToolCallId !== existing.parentToolCallId) ||
            (typeof item.sessionFile === "string" && typeof existing.sessionFile === "string" && item.sessionFile !== existing.sessionFile));
          const active = item.status === "running" || item.status === "pending";
          const terminal = existing?.status === "completed" || existing?.status === "failed" || existing?.status === "aborted";
          const restart = Boolean(existing && (ownerChanged || (terminal && active)));
          const runId = !existing || restart
            ? `${this.eventEpoch}:${item.id}:${++this.subagentRunSequence}` : existing.runId;
          const merged: JsonObject = {
            ...(!restart ? existing : undefined), ...item, runId,
            identityAmbiguous: restart ? !ownerChanged : existing?.identityAmbiguous === true,
            isFollowUp: restart ? !ownerChanged : existing?.isFollowUp,
          };
          const observation = this.subagentObservations.get(item.id);
          if (observation && (!observation.sessionFile || !merged.sessionFile || observation.sessionFile === merged.sessionFile)) this.applySubagentActivity(merged, observation);
          else if (merged.identityAmbiguous === true && (item.status === "completed" || item.status === "failed" || item.status === "aborted" || existing?.status === "unknown")) merged.status = "unknown";
          this.rememberSubagent(item.id, merged);
        }
      }
      return this.getSubagentsSnapshot();
    } catch (error) {
      if (epoch !== this.eventEpoch || (error instanceof OmpRpcError && error.code === "SESSION_REPLACED"))
        throw new OmpRpcError("The native session was replaced", "SESSION_REPLACED");
      return [...this.subagentRuns.values()];
    }
  }

  async steerSubagent(params: SubagentSteerParams): Promise<void> {
    await this.withSubmissionAdmission(async () => {
      const epoch = this.eventEpoch;
      if (params.sessionFile) {
        // Use the current native roster, not cached/projected observations: an
        // old tab's child id can now belong to a different transcript.
        const data = unwrapResponse<JsonObject>(await this.client.request({ type: "get_subagents" }, 30_000));
        this.assertEventEpoch(epoch);
        const child = Array.isArray(data?.subagents)
          ? data.subagents.find(item => isJsonObject(item) && item.id === params.subagentId)
          : undefined;
        if (!isJsonObject(child) || (child.status !== "running" && child.status !== "pending")) {
          throw new OmpRpcError(`Subagent not running: ${params.subagentId}`);
        }
        if (child.sessionFile !== params.sessionFile) {
          throw new OmpRpcError(`Subagent identity changed: ${params.subagentId}; reopen the current child before sending`, "SESSION_REPLACED");
        }
      }
      // Native admission records this as the child's user message and refuses
      // completed/non-owned children. Never resume or prompt the parent here.
      unwrapResponse(await this.client.request({
        type: "steer_subagent",
        subagentId: params.subagentId,
        message: params.message,
      }, 300_000));
    });
  }

  async getSubagentMessages(params: import("@ompiui/protocol").SubagentMessagesParams): Promise<JsonValue> {
    const knownFile = params.subagentId ? this.subagentRuns.get(params.subagentId)?.sessionFile : undefined;
    const sessionFile = params.sessionFile ?? (typeof knownFile === "string" ? knownFile : undefined);
    if (sessionFile) {
      try {
        return await readChildSessionPreviewPage(
          sessionFile,
          params.fromByte ?? 0,
          params.sync,
        );
      } catch (error) {
        if ((error as { code?: string }).code !== "NOT_FOUND") throw error;
      }
    }
    const command: JsonObject = { type: "get_subagent_messages" };
    if (params.subagentId) command.subagentId = params.subagentId;
    if (params.sessionFile) command.sessionFile = params.sessionFile;
    if (typeof params.fromByte === "number") command.fromByte = params.fromByte;
    try {
      const response = await this.client.request(command, 60_000);
      const result = unwrapResponse<JsonValue>(response) ?? {};
      const settings = getPreviewSettings();
      if (isJsonObject(result) && Array.isArray(result.messages))
        return {
          ...result,
          messages: result.messages
            .filter(isJsonObject)
            .map(
              (message) =>
                projectPreviewMessage(message, settings.subagentThinking)
                  .message,
            ),
        };
      return result;
    } catch (error) {
      // OMP 的子代理注册表是进程内的：worker/omp 重启后旧 run 的
      // sessionFile 一律 "Unknown subagent session file"。转录落盘在
      // 子会话 jsonl 里——读磁盘兜底（返回形状与 RPC 一致），重开
      // 会话/换实例后内联转录仍能回填。
      if (params.sessionFile) {
        return readChildSessionPreviewPage(
          params.sessionFile,
          params.fromByte ?? 0,
          params.sync,
        );
      }
      throw error;
    }
  }

  onCrash(listener: (error: Error) => void): Unsubscribe {
    this.crashListeners.add(listener);
    return () => this.crashListeners.delete(listener);
  }

  onClose(listener: () => void): Unsubscribe {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  getCwd(): string {
    return this.cwd;
  }

  /** 崩溃诊断用：omp 子进程 stderr 末尾 */
  get stderrTail(): string {
    return this.client?.stderrTail ?? "";
  }

  get runtimeExitInfo(): JsonObject {
    return this.client.runtimeExitInfo;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionFile(): string | undefined {
    return this.sessionFile;
  }

  onPiEvent(
    listener: (event: JsonObject, meta: PiEventMeta) => void,
  ): Unsubscribe {
    this.piEventListeners.add(listener);
    return () => this.piEventListeners.delete(listener);
  }

  onExtensionDiagnostic(listener: (event: JsonObject) => void): Unsubscribe {
    this.extensionDiagnosticListeners.add(listener);
    return () => this.extensionDiagnosticListeners.delete(listener);
  }

  onHead(listener: (head: SessionHead) => void): Unsubscribe {
    this.headListeners.add(listener);
    // 迟到订阅者立即拿到当前 head
    listener(this.getHead());
    return () => this.headListeners.delete(listener);
  }

  onActivity(
    listener: (status: SessionActivityStatus | null) => void,
  ): Unsubscribe {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  onExtensionUi(listener: (event: JsonObject) => void): Unsubscribe {
    return this.extensionUi.onEvent(listener as never);
  }

  onResourcesChanged(listener: () => void): Unsubscribe {
    this.resourcesListeners.add(listener);
    return () => this.resourcesListeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.clearToolOutputs();
    clearTimeout(this.syncTimer);
    this.extensionUi.cancelAll("runtime_disposed");
    this.piEvents.flush();
    this.piEventListeners.clear();
    this.extensionDiagnosticListeners.clear();
    this.titleFailureListeners.clear();
    this.messageStream.clear();
    this.headListeners.clear();
    this.activityListeners.clear();
    this.subagentEvents.dispose();
    this.subagentListeners.clear();
    this.crashListeners.clear();
    this.closeListeners.clear();
    this.resourcesListeners.clear();
    await this.client.close();
  }
}

export { OMP_SDK_VERSION };
