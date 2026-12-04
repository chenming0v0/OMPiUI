import { randomUUID } from "node:crypto";
import { assertResultBudget } from "./result-budget.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  promises as fs,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { realpath } from "node:fs/promises";
import type {
  BranchSyncRequest,
  ImageInput,
  JsonObject,
  JsonValue,
  PiCommandParams,
  RegistrySnapshot,
} from "@ompiui/protocol";
import { isJsonObject } from "@ompiui/protocol";
import type {
  CatalogProvider,
  PiEventMeta,
  SessionRuntime,
  Unsubscribe,
} from "../runtime.js";
import type { PackagesGateway } from "../command-table.js";
import {
  entriesPageFromEntries,
  beforeEntryCursor,
  imageAttachmentFromEntry,
  sessionHeadFromParts,
  projectEntryAttachments,
  type EntriesPage,
  type LiveMessage,
  type SessionHead,
} from "./pagination.js";
import { entryContentChunk } from "./entry-content.js";
import { buildSessionTreeFromEntries, sessionTreePage } from "./session-tree.js";
import { copySessionFile } from "../omp/managed-sessions.js";
import { resourceDigest } from "../omp/resource-registry.js";

const MOCK_SDK_VERSION = "mock";

function mockHome(): string {
  return (
    process.env.OMPIUI_MOCK_DIR?.trim() || path.join(tmpdir(), "ompiui-mock")
  );
}

function sessionsDir(): string {
  return path.join(mockHome(), "sessions");
}

function nowIso(): string {
  return new Date().toISOString();
}

export class MockStore {
  list(): JsonObject[] {
    const dir = sessionsDir();
    if (!existsSync(dir)) return [];
    return readDirJsonl(dir);
  }

  open(sessionFile: string): {
    header: JsonObject | null;
    entries: JsonObject[];
  } {
    return readJsonlFile(sessionFile);
  }

  create(cwd: string): { sessionFile: string; sessionId: string } {
    const dir = sessionsDir();
    mkdirSync(dir, { recursive: true });
    const sessionId = randomUUID();
    const sessionFile = path.join(dir, `${sessionId}.jsonl`);
    const header: JsonObject = {
      type: "session",
      version: 1,
      id: sessionId,
      cwd,
      timestamp: nowIso(),
    };
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    return { sessionFile, sessionId };
  }

  async delete(sessionFile: string): Promise<void> {
    await fs.unlink(sessionFile);
  }
}

function readDirJsonl(dir: string): JsonObject[] {
  const result: JsonObject[] = [];
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    try {
      const { header, entries } = readJsonlFile(file);
      const id =
        typeof header?.id === "string"
          ? header.id
          : path.basename(name, ".jsonl");
      const messages = entries.filter((entry) => entry.type === "message");
      const firstUser = messages.find(
        (entry) => isJsonObject(entry.message) && entry.message.role === "user",
      );
      result.push({
        id,
        path: file,
        cwd: typeof header?.cwd === "string" ? header.cwd : "",
        name: typeof header?.name === "string" ? header.name : null,
        parentSessionPath:
          typeof header?.parentSession === "string"
            ? header.parentSession
            : null,
        created:
          typeof header?.timestamp === "string" ? header.timestamp : nowIso(),
        modified:
          lastTimestamp(entries) ??
          (typeof header?.timestamp === "string" ? header.timestamp : nowIso()),
        messageCount: messages.length,
        firstMessage:
          firstUser && isJsonObject(firstUser.message)
            ? textFromContent(firstUser.message.content).slice(0, 120)
            : "",
      });
    } catch {
      /* skip corrupted mock session files */
    }
  }
  result.sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
  return result;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readJsonlFile(file: string): {
  header: JsonObject | null;
  entries: JsonObject[];
} {
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim());
  let header: JsonObject | null = null;
  const entries: JsonObject[] = [];
  for (const line of lines) {
    const value = JSON.parse(line) as unknown;
    if (!isJsonObject(value)) continue;
    if (value.type === "session") header = value;
    else entries.push(value);
  }
  return { header, entries };
}

async function assertMockSessionFileInside(sessionFile: string): Promise<void> {
  const root = await realpath(sessionsDir());
  const target = await realpath(sessionFile);
  const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
  const targetKey =
    process.platform === "win32" ? target.toLowerCase() : target;
  if (targetKey !== rootKey && !targetKey.startsWith(rootKey + path.sep)) {
    throw Object.assign(
      new Error("Mock session file is outside the session directory"),
      { code: "PATH_OUTSIDE_WORKSPACE" },
    );
  }
}

function lastTimestamp(entries: JsonObject[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const ts = entries[index]?.timestamp;
    if (typeof ts === "string") return ts;
  }
  return undefined;
}

function textFromContent(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block) =>
        isJsonObject(block) &&
        block.type === "text" &&
        typeof block.text === "string",
    )
    .map((block) => String((block as JsonObject).text))
    .join("");
}

export class MockCatalog implements CatalogProvider, PackagesGateway {
  private readonly store = new MockStore();

  async listSessions(cwd: string): Promise<JsonValue> {
    return this.store.list().filter((info) => info.cwd === cwd || !cwd);
  }

  async listChildSessions(): Promise<JsonValue> {
    return [];
  }

  async findSessionById(): Promise<JsonObject | null> {
    return null;
  }

  async findSessionByFile(): Promise<JsonObject | null> {
    return null;
  }

  async listAllSessions(): Promise<JsonValue> {
    return this.store.list();
  }

  async createSession(cwd: string): Promise<JsonValue> {
    return { ...this.store.create(cwd), cwd };
  }

  async previewSession(
    cwd: string,
    sessionFile: string,
    params: BranchSyncRequest & {
      cursor?: string;
      limit?: number;
      maxBytes?: number;
    } = {},
  ): Promise<JsonValue> {
    const info = this.store.list().find((item) => item.path === sessionFile);
    if (!info)
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    const sessionId = typeof info.id === "string" ? info.id : "mock-session";
    const { header, entries } = readJsonlFile(sessionFile);
    const head = sessionHeadFromParts(
      {
        sdkVersion: MOCK_SDK_VERSION,
        revision: 0,
        header,
        leafId:
          typeof entries.at(-1)?.id === "string"
            ? String(entries.at(-1)?.id)
            : null,
        entryCount: entries.length,
      },
      sessionId,
    );
    const branch = entriesPageFromEntries(
      head,
      entries,
      {
        cursor:
          params.cursor ??
          (params.beforeId && !params.syncCursor
            ? beforeEntryCursor(head, params.beforeId)
            : undefined),
        limit: params.limit ?? 100,
        maxBytes: params.maxBytes ?? 2 * 1024 * 1024,
      },
      (entry) => entry,
    );
    return {
      state: {
        sessionId,
        sessionFile,
        readOnly: false,
        sessionName: null,
        cwd,
        model: null,
        thinkingLevel: "off",
        isStreaming: false,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        autoCompactionEnabled: true,
        autoRetryEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0,
        availableThinkingLevels: [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ],
        isIdle: true,
        isBashRunning: false,
        hasPendingBashMessages: false,
        isRetrying: false,
        retryAttempt: 0,
        queue: {
          steering: [],
          followUp: [],
          steeringEntries: [],
          followUpEntries: [],
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
        },
        supportsThinking: true,
        activeTools: [],
        scopedModels: [],
        sessionStats: {
          sessionFile: sessionFile,
          sessionId,
          userMessages: 0,
          assistantMessages: 0,
          toolCalls: 0,
          toolResults: 0,
          totalMessages: 0,
          tokens: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
          cost: 0,
        },
        contextUsage: { tokens: 0, contextWindow: 200000, percent: 0 },
        retry: null,
        compaction: null,
        head,
      },
      branch,
    };
  }

  async previewSessionById(
    sessionId: string,
    params: { cursor?: string; limit?: number; maxBytes?: number } = {},
  ): Promise<JsonValue> {
    const info = this.store.list().find((item) => item.id === sessionId);
    if (
      !info ||
      typeof info.path !== "string" ||
      typeof info.cwd !== "string"
    ) {
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    }
    return this.previewSession(info.cwd, info.path, params);
  }

  async readSession(
    sessionId: string,
    query: string,
    params: JsonObject = {},
  ): Promise<JsonValue> {
    const info = this.store.list().find((item) => item.id === sessionId);
    if (
      !info ||
      typeof info.path !== "string" ||
      typeof info.cwd !== "string"
    ) {
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    }
    const preview = await this.previewSession(info.cwd, info.path, params);
    if (!isJsonObject(preview)) throw new Error("Invalid session preview");
    if (query === "state.get") return preview.state!;
    if (query === "branch.get" || query === "entries.get")
      return preview.branch!;
    const { entries } = readJsonlFile(info.path);
    if (query === "entry.get") {
      const entry = entries.find(item => item.id === params.entryId);
      if (!entry) throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
      const head = (preview.branch as unknown as EntriesPage).head;
      return entryContentChunk(entry, projectEntryAttachments(entry, head),
        typeof params.offset === "number" ? params.offset : 0,
        typeof params.etag === "string" ? params.etag : undefined);
    }
    if (query === "tree.get") return sessionTreePage(entries, (preview.branch as unknown as EntriesPage).head, params);
    if (query === "attachment.get") {
      const entry = entries.find((item) => item.id === params.entryId);
      const content = isJsonObject(entry?.message)
        ? entry.message.content
        : undefined;
      const block = Array.isArray(content)
        ? content[Number(params.blockIndex)]
        : undefined;
      if (entry && isJsonObject(block) && block.type === "image")
        return imageAttachmentFromEntry(
          entry,
          Number(params.blockIndex),
          Number(params.offset ?? 0),
        );
      throw Object.assign(new Error("image block not found"), {
        code: "NOT_FOUND",
      });
    }
    throw Object.assign(new Error(`Unsupported disk query: ${query}`), {
      code: "CAPABILITY_DISABLED",
    });
  }

  async copySession(sessionId: string): Promise<JsonObject> {
    const info = this.store.list().find((item) => item.id === sessionId);
    if (!info || typeof info.path !== "string") {
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    }
    return copySessionFile(info.path, sessionsDir());
  }

  async deleteSession(_cwd: string, sessionFile: string): Promise<JsonObject | null> {
    const root = path.resolve(sessionsDir());
    const resolved = path.resolve(sessionFile);
    if (!existsSync(resolved))
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    const realRoot = await fs.realpath(root);
    const realTarget = await fs.realpath(resolved);
    const rootKey =
      process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const resolvedKey =
      process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    if (!resolvedKey.startsWith(rootKey + path.sep)) {
      throw Object.assign(
        new Error("session file is outside the mock session directory"),
        { code: "PATH_OUTSIDE_WORKSPACE" },
      );
    }
    const id = this.store.list().find(item => item.path === resolved)?.id;
    await this.store.delete(resolved);
    return { sessionId: id ?? null, sessionFile: resolved };
  }

  async listModels(): Promise<JsonValue> {
    return [
      {
        provider: "mock",
        id: "mock",
        name: "Mock",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ];
  }

  getSettings(cwd: string): JsonValue {
    return {
      workspacePath: cwd,
      projectTrusted: true,
      global: {},
      project: {},
      effective: {},
      errors: [],
    };
  }

  async patchSettings(cwd: string): Promise<JsonValue> {
    return this.getSettings(cwd);
  }

  getModelRoles(): JsonValue {
    return {};
  }

  async setModelRoles(roles: JsonObject): Promise<JsonValue> {
    return roles;
  }


  list(): JsonValue {
    return [];
  }

  async manage(): Promise<JsonValue> {
    return [];
  }

  async resolve(): Promise<JsonValue> {
    return { extensions: [], skills: [], prompts: [], themes: [] };
  }

  async resolveSources(): Promise<JsonValue> {
    return { extensions: [], skills: [], prompts: [], themes: [] };
  }

  async changeSource(): Promise<JsonValue> {
    return { changed: false, packages: [] };
  }

  installedPath(): JsonValue {
    return null;
  }

  async checkUpdates(): Promise<JsonValue> {
    return [];
  }
}

interface MockEntry extends JsonObject {}

type QueuedUserMessage = { entryId: string; text: string; images?: ImageInput[] };

type MockAsyncJob = {
  id: string;
  type: "bash" | "task";
  status: "running" | "completed" | "failed" | "cancelled";
  label: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  startTime: number;
  endTime?: number;
  output: string;
};

export class MockPiSession implements SessionRuntime {
  private header: JsonObject | null;
  private entries: MockEntry[];
  private revision = 0;
  private leafId: string | null = null;
  private streaming = false;
  private compacting = false;
  private timers: NodeJS.Timeout[] = [];
  private steeringQueue: QueuedUserMessage[] = [];
  private followUpQueue: QueuedUserMessage[] = [];
  /** 已受理但当前回合尚未消费的用户消息（立即提交/队列排空后本轮内消费） */
  private acceptedUserMessages: Array<Pick<QueuedUserMessage, "text" | "images">> = [];
  private steeringMode: "all" | "one-at-a-time" = "all";
  private followUpMode: "all" | "one-at-a-time" = "one-at-a-time";
  private thinkingLevel = "off";
  private activeTools = ["mock-tool"];
  private dynamicToolRegistered = false;
  private goal: {
    id: string;
    objective: string;
    tokenBudget?: number;
    status: string;
    tokensUsed: number;
    timeUsedSeconds: number;
    createdAt: number;
    updatedAt: number;
  } | null = null;
  private autoCompaction = true;
  private autoRetry = true;
  private eventEpoch = randomUUID();
  private eventSequence = 0;
  private liveMessage?: LiveMessage;
  private readonly piEventListeners = new Set<
    (event: JsonObject, meta: PiEventMeta) => void
  >();
  private readonly headListeners = new Set<(head: SessionHead) => void>();
  private readonly extensionUiListeners = new Set<
    (event: JsonObject) => void
  >();
  private readonly resourceListeners = new Set<() => void>();

  private constructor(
    private sessionFile: string | undefined,
    private readonly cwd: string,
    header: JsonObject | null,
    entries: MockEntry[],
  ) {
    this.header = header;
    this.entries = entries;
    this.leafId =
      typeof entries.at(-1)?.id === "string"
        ? (entries.at(-1)!.id as string)
        : null;
  }

  static async open(cwd: string, sessionFile?: string): Promise<MockPiSession> {
    const store = new MockStore();
    if (sessionFile) {
      if (!existsSync(sessionFile)) {
        throw Object.assign(new Error("mock session file no longer exists"), {
          code: "SESSION_NOT_FOUND",
        });
      }
      const root = await realpath(sessionsDir());
      const target = await realpath(path.resolve(sessionFile));
      const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
      const targetKey =
        process.platform === "win32" ? target.toLowerCase() : target;
      if (!targetKey.startsWith(rootKey + path.sep)) {
        throw Object.assign(
          new Error("mock session file is outside the session directory"),
          { code: "PATH_OUTSIDE_WORKSPACE" },
        );
      }
      const { header, entries } = store.open(sessionFile);
      return new MockPiSession(sessionFile, cwd, header, entries);
    }
    const created = store.create(cwd);
    const { header, entries } = store.open(created.sessionFile);
    return new MockPiSession(created.sessionFile, cwd, header, entries);
  }

  getSessionId(): string {
    return typeof this.header?.id === "string"
      ? this.header.id
      : "mock-session";
  }

  getSessionFile(): string | undefined {
    return this.sessionFile;
  }

  getCwd(): string {
    return this.cwd;
  }

  onPiEvent(
    listener: (event: JsonObject, meta: PiEventMeta) => void,
  ): Unsubscribe {
    this.piEventListeners.add(listener);
    return () => this.piEventListeners.delete(listener);
  }

  onHead(listener: (head: SessionHead) => void): Unsubscribe {
    this.headListeners.add(listener);
    return () => this.headListeners.delete(listener);
  }

  onExtensionUi(listener: (event: JsonObject) => void): Unsubscribe {
    this.extensionUiListeners.add(listener);
    return () => this.extensionUiListeners.delete(listener);
  }

  onResourcesChanged(listener: () => void): Unsubscribe {
    this.resourceListeners.add(listener);
    return () => this.resourceListeners.delete(listener);
  }

  private emitEvent(event: JsonObject): void {
    const meta: PiEventMeta = {
      epoch: this.eventEpoch,
      sequence: ++this.eventSequence,
    };
    if (this.liveMessage)
      meta.liveMessage = {
        id: this.liveMessage.id,
        revision: this.liveMessage.revision,
      };
    for (const listener of this.piEventListeners) listener(event, meta);
  }

  private emitHead(): void {
    const head = this.getHead();
    for (const listener of this.headListeners) listener(head);
  }

  private persist(entry: JsonObject): void {
    this.entries.push(entry);
    this.leafId = typeof entry.id === "string" ? entry.id : this.leafId;
    this.revision += 1;
    if (this.sessionFile)
      appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
    this.emitHead();
  }

  getHead(): SessionHead {
    return sessionHeadFromParts(
      {
        sdkVersion: MOCK_SDK_VERSION,
        revision: this.revision,
        header: this.header,
        leafId: this.leafId,
        entryCount: this.entries.length,
      },
      this.getSessionId(),
    );
  }

  getEntriesPage(
    cursor: string | undefined,
    limit: number,
    maxBytes: number,
  ): EntriesPage {
    return entriesPageFromEntries(
      this.getHead(),
      this.entries,
      { cursor, limit, maxBytes },
      (entry) => entry,
    );
  }

  getBranchPage(
    cursor: string | undefined,
    limit: number,
    maxBytes: number,
    sync?: BranchSyncRequest,
  ): EntriesPage {
    if (!cursor && sync?.beforeId && !sync.syncCursor)
      cursor = beforeEntryCursor(this.getHead(), sync.beforeId);
    const byId = new Map(
      this.entries.map((entry) => [String(entry.id), entry]),
    );
    const branch: MockEntry[] = [];
    const visited = new Set<string>();
    let id: string | null = this.leafId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const entry = byId.get(id);
      if (!entry) break;
      branch.unshift(entry);
      id = typeof entry.parentId === "string" ? entry.parentId : null;
    }
    const checkpoint = cursor
      ? undefined
      : {
          position: { epoch: this.eventEpoch, sequence: this.eventSequence },
          liveMessage: this.liveMessage,
        };
    return entriesPageFromEntries(
      this.getHead(),
      branch,
      { cursor, limit, maxBytes, checkpoint },
      (entry) => entry,
    );
  }

  getEntryContent(entryId: string, offset = 0, etag?: string): JsonObject {
    const entry = this.entries.find((item) => item.id === entryId);
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    return entryContentChunk(entry, projectEntryAttachments(entry, this.getHead()), offset, etag);
  }

  getTree(params?: { cursor?: string; limit?: number; maxBytes?: number }): JsonValue {
    if (params) return sessionTreePage(this.entries, this.getHead(), params);
    return buildSessionTreeFromEntries(this.entries, true);
  }

  getAttachment(entryId: string, blockIndex: number, offset = 0): JsonObject {
    const entry = this.entries.find((entry) => entry.id === entryId);
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    return imageAttachmentFromEntry(entry, blockIndex, offset);
  }

  getSubagentMessages(): JsonValue {
    return {
      sessionFile: null,
      fromByte: 0,
      nextByte: 0,
      reset: false,
      entries: [],
      messages: [],
    };
  }

  async steerSubagent(): Promise<void> {
    throw Object.assign(new Error("Subagent steering requires a running native OMP child"), { code: "CAPABILITY_DISABLED" });
  }

  getState(): JsonObject {
    return {
      sessionId: this.getSessionId(),
      sessionFile: this.sessionFile ?? null,
      sessionName:
        typeof this.header?.name === "string" ? this.header.name : null,
      cwd: this.cwd,
      model: { provider: "mock", id: "mock", name: "Mock" },
      thinkingLevel: this.thinkingLevel,
      isStreaming: this.streaming,
      isCompacting: this.compacting,
      steeringMode: this.steeringMode,
      followUpMode: this.followUpMode,
      autoCompactionEnabled: this.autoCompaction,
      autoRetryEnabled: this.autoRetry,
      messageCount: this.entries.length,
      pendingMessageCount:
        this.steeringQueue.length + this.followUpQueue.length,
      availableThinkingLevels: ["off", "minimal", "low", "medium", "high"],
      isIdle: !this.streaming,
      isSettled: !this.streaming && !this.compacting && this.steeringQueue.length === 0 && this.followUpQueue.length === 0,
      isBashRunning: false,
      hasPendingBashMessages: false,
      isRetrying: false,
      retryAttempt: 0,
      queue: {
        ...this.getQueueSnapshot(),
        steeringMode: this.steeringMode,
        followUpMode: this.followUpMode,
      },
      supportsThinking: true,
      activeTools: [...this.activeTools],
      scopedModels: [],
      // 与真实 SDK getSessionStats/getContextUsage 形状一致（mock 无真实消耗）
      sessionStats: {
        sessionFile: this.sessionFile ?? null,
        sessionId: this.getSessionId(),
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: this.entries.length,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
      },
      contextUsage: { tokens: 0, contextWindow: 200000, percent: 0 },
      retry: { phase: "idle", autoEnabled: this.autoRetry },
      compaction: {
        autoEnabled: this.autoCompaction,
        operation: { type: "none" },
      },
      goal: this.goal,
      goalState: this.goal ? { enabled: this.goal.status === "active" || this.goal.status === "budget-limited", mode: this.goal.status === "complete" ? "exiting" : "active", goal: this.goal } : null,
      head: this.getHead(),
    };
  }

  listSkills(): JsonValue {
    return [];
  }

  getAsyncJobs(): JsonValue {
    const jobs = this.mockAsyncJobs();
    const item = ({ output: _output, cwd: _cwd, ...job }: MockAsyncJob) => job;
    return {
      running: jobs.filter(job => job.status === "running").map(item),
      recent: jobs.filter(job => job.status !== "running").map(item),
    };
  }

  inspectAsyncJob(id: string): JsonValue {
    const job = this.mockAsyncJobs().find(entry => entry.id === id);
    if (!job) return null;
    return { command: job.command, cwd: job.cwd, pids: job.status === "running" ? [4242] : [], output: job.output };
  }

  cancelAsyncJob(id: string): JsonValue {
    const job = this.mockAsyncJobs().find(entry => entry.id === id);
    if (!job || job.status !== "running") return { cancelled: false };
    job.status = "cancelled";
    job.endTime = Date.now();
    return { cancelled: true };
  }

  toolInteraction(_params: JsonObject): JsonValue {
    return { protocolVersion: 1, runtimeId: "mock", available: false, reason: "Mock sessions do not own real tool PTYs", executions: [] };
  }

  private asyncJobs?: MockAsyncJob[];

  private mockAsyncJobs(): MockAsyncJob[] {
    if (!this.asyncJobs) {
      const now = Date.now();
      this.asyncJobs = [
        { id: "bg_1", type: "bash", status: "running", label: "node prototypes/serve.js", command: "node prototypes/serve.js", cwd: process.cwd(), startTime: now - 740_000, output: "Serving prototypes on http://127.0.0.1:4173\nGET / 200 3ms\n" },
        { id: "bg_2", type: "task", status: "running", label: "explore: map session storage layout", agentId: "explore-1", startTime: now - 95_000, output: "Reading packages/server/src/omp/session-host.ts\n" },
      ];
    }
    return this.asyncJobs;
  }

  listPrompts(): JsonValue {
    return [];
  }

  listAgentsFiles(): JsonValue {
    return [];
  }

  getResourceVersions() {
    const registry = resourceDigest(this.getRegistry());
    return { registry, resources: resourceDigest([registry, this.listSkills(), this.listPrompts(), this.listAgentsFiles()]) };
  }

  getRegistry(): RegistrySnapshot {
    const tools: RegistrySnapshot["tools"] = [
      {
        name: "mock-tool",
        description: "Mock tool for tests",
        parameters: {
          type: "object",
          properties: { echo: { type: "string" } },
        },
        sourceInfo: { source: "builtin" },
      },
    ];
    if (this.dynamicToolRegistered) {
      tools.push({
        name: "mock-dynamic-tool",
        description: "Mock dynamically registered tool",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
        },
        sourceInfo: { source: "dynamic" },
      });
    }
    return {
      sdkVersion: MOCK_SDK_VERSION,
      tools,
      activeTools: [...this.activeTools],
      commands: [
        {
          name: "mock-command",
          description: "Mock extension command",
          sourceInfo: { source: "builtin" },
        },
      ],
      extensions: [],
      eventHandlers: [],
    };
  }

  private schedule(fn: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers = this.timers.filter((item) => item !== timer);
      fn();
    }, delayMs);
    this.timers.push(timer);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private appendUserMessage(text: string, images?: ImageInput[]): JsonObject {
    const timestamp = Date.now();
    const content: JsonValue = images?.length
      ? [
          { type: "text", text },
          ...images.map((image) => ({
            type: "image",
            data: image.data,
            mimeType: image.mimeType,
          })),
        ]
      : text;
    const entry: JsonObject = {
      type: "message",
      id: `mock-user-${randomUUID()}`,
      parentId: this.leafId,
      timestamp: nowIso(),
      message: { role: "user", timestamp, content },
    };
    this.persist(entry);
    return entry;
  }

  private runMockTurn(userText: string): void {
    const full = `Mock reply to: ${userText}`;
    const chunks = [full.slice(0, Math.ceil(full.length / 2)), full];
    const messageId = randomUUID();
    this.streaming = true;
    this.emitEvent({ type: "agent_start" });
    this.schedule(() => {
      const message: JsonObject = {
        role: "assistant",
        timestamp: Date.now(),
        provider: "mock",
        model: "mock",
        stopReason: "stop",
        content: [{ type: "text", text: chunks[0] }],
      };
      this.liveMessage = {
        id: messageId,
        revision: 1,
        phase: "streaming",
        message,
      };
      this.emitEvent({ type: "message_start", message });
    }, 5);
    this.schedule(() => {
      const message: JsonObject = {
        role: "assistant",
        timestamp: Date.now(),
        provider: "mock",
        model: "mock",
        stopReason: "stop",
        content: [{ type: "text", text: chunks[1] ?? full }],
      };
      this.liveMessage = {
        id: messageId,
        revision: 2,
        phase: "streaming",
        message,
      };
      this.emitEvent({ type: "message_update", message });
    }, 15);
    this.schedule(() => {
      const message: JsonObject = {
        role: "assistant",
        timestamp: Date.now(),
        provider: "mock",
        model: "mock",
        stopReason: "stop",
        content: [{ type: "text", text: full }],
      };
      this.liveMessage = {
        id: messageId,
        revision: 3,
        phase: "persisting",
        message,
      };
      this.emitEvent({ type: "message_end", message });
      this.persist({
        type: "message",
        id: `mock-assistant-${randomUUID()}`,
        parentId: this.leafId,
        timestamp: nowIso(),
        message,
      });
      this.liveMessage = undefined;
      this.streaming = false;
      this.emitEvent({ type: "agent_end" });
      // 已受理消息（立即提交 / 队列排空）在当前回合结束后合并进同一条后续
      // 回复，而不是各自单开一回合——steering 的语义就是“本轮追加”。
      const accepted = this.acceptedUserMessages;
      this.acceptedUserMessages = [];
      if (accepted.length > 0) {
        const joined = accepted.map((item) => item.text).join("\n");
        this.runMockTurn(joined);
        return;
      }
      this.drainQueue();
    }, 25);
  }

  /**
   * 立即投递一条已受理的用户消息。会话忙碌时按真实 steering 语义追加到
   * 当前回合（本轮结束后合并成一条后续回复），空闲时直接开启新回合。
   */
  private deliverAcceptedUserMessage(
    text: string,
    images?: ImageInput[],
  ): void {
    const entry = this.appendUserMessage(text, images);
    if (!this.streaming) {
      this.runMockTurn(textFromContent((entry.message as JsonObject).content));
      return;
    }
    this.acceptedUserMessages.push({
      text,
      ...(images ? { images: structuredClone(images) } : {}),
    });
  }

  private drainQueue(): void {
    const next = this.steeringQueue.shift() ?? this.followUpQueue.shift();
    if (next !== undefined) {
      this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
      this.deliverAcceptedUserMessage(next.text, next.images);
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
    if (this.streaming) {
      if (!options.streamingBehavior) {
        throw Object.assign(new Error("mock session is already streaming"), {
          code: "SESSION_BUSY",
        });
      }
      if (options.streamingBehavior === "followUp")
        return this.followUp(text, images);
      return this.steer(text, images);
    }
    this.appendUserMessage(text, images);
    this.runMockTurn(text);
  }

  private getQueueSnapshot() {
    return {
      steering: this.steeringQueue.map((item) => item.text),
      followUp: this.followUpQueue.map((item) => item.text),
      steeringEntries: structuredClone(this.steeringQueue),
      followUpEntries: structuredClone(this.followUpQueue),
    };
  }

  async steer(text: string, images?: ImageInput[]): Promise<void> {
    if (!this.streaming)
      throw Object.assign(new Error("Cannot steer an idle mock session"), {
        code: "SESSION_CONFLICT",
      });
    this.steeringQueue.push({
      entryId: randomUUID(),
      text,
      ...(images ? { images: structuredClone(images) } : {}),
    });
    this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
  }

  async followUp(text: string, images?: ImageInput[]): Promise<void> {
    if (!this.streaming)
      throw Object.assign(
        new Error("Cannot queue a follow-up on an idle mock session"),
        { code: "SESSION_CONFLICT" },
      );
    this.followUpQueue.push({
      entryId: randomUUID(),
      text,
      ...(images ? { images: structuredClone(images) } : {}),
    });
    this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
  }

  async sendUserMessage(
    text: string,
    images?: ImageInput[],
    deliverAs?: "steer" | "followUp",
  ): Promise<void> {
    if (this.streaming) {
      if (deliverAs === "steer") return this.steer(text, images);
      return this.followUp(text, images);
    }
    return this.prompt(text, images);
  }

  async sendQueuedMessage(
    kind: "steering" | "followUp",
    index: number,
    entryId: string,
    maxResultBytes?: number,
  ): Promise<void> {
    const queue = kind === "steering" ? this.steeringQueue : this.followUpQueue;
    const entry = queue[index];
    if (!entry) {
      throw Object.assign(
        new Error(`no ${kind} message queued at index ${index}`),
        { code: "NOT_FOUND" },
      );
    }
    if (entry.entryId !== entryId) throw Object.assign(new Error('Queue selection changed'), { code: 'QUEUE_SELECTION_STALE' });
    assertResultBudget({ accepted: true }, maxResultBytes);
    // 先投递再出队：投递失败时队列保持原样，不会静默丢失。
    this.deliverAcceptedUserMessage(entry.text, entry.images);
    queue.splice(index, 1);
    this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
  }

  async removeQueuedMessage(
    kind: "steering" | "followUp",
    index: number,
    entryId: string,
    maxResultBytes?: number,
    returnContent = true,
  ): Promise<JsonValue> {
    const queue = kind === "steering" ? this.steeringQueue : this.followUpQueue;
    const entry = queue[index];
    if (!entry)
      throw Object.assign(new Error("queued message not found"), {
        code: "NOT_FOUND",
      });
    if (entry.entryId !== entryId) throw Object.assign(new Error('Queue selection changed'), { code: 'QUEUE_SELECTION_STALE' });
    const result = returnContent ? entry : { removed: true };
    assertResultBudget(result, maxResultBytes);
    queue.splice(index, 1);
    this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
    return result as unknown as JsonValue;
  }

  async abort(): Promise<JsonValue | undefined> {
    const cleared = this.getQueueSnapshot();
    this.steeringQueue = [];
    this.followUpQueue = [];
    this.acceptedUserMessages = [];
    this.clearTimers();
    if (this.streaming) {
      this.streaming = false;
      this.liveMessage = undefined;
      this.emitEvent({ type: "agent_end" });
    }
    return cleared;
  }

  async moveSession(_path: string): Promise<JsonObject> {
    throw Object.assign(new Error("Worktree relocation requires the official native runtime"), { code: "CAPABILITY_DISABLED" });
  }

  async newSession(parentSession?: string): Promise<JsonObject> {
    const sourceSessionId = this.getSessionId();
    const store = new MockStore();
    const created = store.create(this.cwd);
    const { header, entries } = store.open(created.sessionFile);
    if (parentSession) header!.parentSession = parentSession;
    this.header = header;
    this.entries = entries;
    this.sessionFileReplace(created.sessionFile);
    this.resetLive();
    this.emitHead();
    return {
      operation: "new",
      sourceSessionId,
      targetSessionId: this.getSessionId(),
      targetSessionFile: created.sessionFile,
      targetCwd: this.cwd,
      cancelled: false,
    };
  }

  async switchSession(sessionPath: string): Promise<JsonObject> {
    const sourceSessionId = this.getSessionId();
    const store = new MockStore();
    const targetPath = path.resolve(sessionPath);
    await assertMockSessionFileInside(targetPath);
    if (!existsSync(targetPath))
      throw Object.assign(new Error("mock session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    const { header, entries } = store.open(targetPath);
    this.header = header;
    this.entries = entries;
    this.sessionFileReplace(targetPath);
    this.resetLive();
    this.emitHead();
    return {
      operation: "switch",
      sourceSessionId,
      targetSessionId: this.getSessionId(),
      targetSessionFile: targetPath,
      targetCwd: this.cwd,
      cancelled: false,
    };
  }

  async fork(entryId: string): Promise<JsonObject> {
    const sourceSessionId = this.getSessionId();
    const store = new MockStore();
    const created = store.create(this.cwd);
    const index = this.entries.findIndex((entry) => entry.id === entryId);
    if (index < 0)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    const carried = this.entries.slice(0, index + 1);
    for (const entry of carried)
      appendFileSync(created.sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
    this.entries = carried.map((entry) => ({ ...entry }));
    this.header = {
      type: "session",
      version: 1,
      id: created.sessionId,
      cwd: this.cwd,
      timestamp: nowIso(),
      parentSession: this.sessionFile ?? null,
    };
    this.sessionFileReplace(created.sessionFile);
    this.resetLive();
    this.emitHead();
    return {
      operation: "fork",
      sourceSessionId,
      targetSessionId: this.getSessionId(),
      targetSessionFile: created.sessionFile,
      targetCwd: this.cwd,
      cancelled: false,
    };
  }

  async importSession(inputPath: string): Promise<JsonObject> {
    const sourceSessionId = this.getSessionId();
    if (!existsSync(inputPath))
      throw Object.assign(new Error("import file not found"), {
        code: "NOT_FOUND",
      });
    const store = new MockStore();
    const created = store.create(this.cwd);
    const content = readFileSync(inputPath, "utf8");
    writeFileSync(created.sessionFile, content, "utf8");
    const { header, entries } = store.open(created.sessionFile);
    this.header = header;
    this.entries = entries;
    this.sessionFileReplace(created.sessionFile);
    this.resetLive();
    this.emitHead();
    return {
      operation: "import",
      sourceSessionId,
      targetSessionId: this.getSessionId(),
      targetSessionFile: created.sessionFile,
      targetCwd: this.cwd,
      cancelled: false,
    };
  }

  private sessionFileReplace(next: string): void {
    this.sessionFile = next;
  }

  private resetLive(): void {
    this.clearTimers();
    this.streaming = false;
    this.acceptedUserMessages = [];
    this.liveMessage = undefined;
    this.leafId =
      typeof this.entries.at(-1)?.id === "string"
        ? (this.entries.at(-1)!.id as string)
        : null;
    this.revision += 1;
    this.eventEpoch = randomUUID();
    this.eventSequence = 0;
  }

  async setSessionName(name: string): Promise<void> {
    this.header = { ...this.header, name };
  }

  async setModel(): Promise<void> {}

  async cycleModel(): Promise<void> {}

  async setScopedModels(): Promise<JsonValue | undefined> {
    return [];
  }

  async setThinkingLevel(level: string): Promise<void> {
    this.thinkingLevel = level;
  }

  async cycleThinkingLevel(): Promise<JsonValue | undefined> {
    const levels = ["off", "minimal", "low", "medium", "high"];
    const index = levels.indexOf(this.thinkingLevel);
    this.thinkingLevel = levels[(index + 1) % levels.length]!;
    return this.thinkingLevel;
  }

  async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
    this.steeringMode = mode;
    this.emitEvent({ type: "session_modes_changed" });
  }

  async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
    this.followUpMode = mode;
    this.emitEvent({ type: "session_modes_changed" });
  }

  async setInterruptMode(mode: "immediate" | "wait"): Promise<void> {
    this.header = { ...this.header, interruptMode: mode };
    this.emitEvent({ type: "session_modes_changed" });
  }

  async abortAndPrompt(text: string, images?: ImageInput[]): Promise<void> {
    await this.abort();
    await this.prompt(text, images);
  }

  async clearQueue(maxResultBytes?: number): Promise<JsonValue | undefined> {
    const cleared = this.getQueueSnapshot();
    assertResultBudget(cleared, maxResultBytes);
    this.steeringQueue = [];
    this.followUpQueue = [];
    this.emitEvent({ type: "queue_update", ...this.getQueueSnapshot() });
    return cleared;
  }

  async compact(): Promise<JsonValue | undefined> {
    return {
      status: "completed",
      result: {
        summary: "Mock compaction summary",
        firstKeptEntryId: this.entries[0]?.id ?? "",
        tokensBefore: 1000,
        estimatedTokensAfter: 100,
      },
    };
  }

  async abortCompaction(): Promise<void> {}

  async abortBranchSummary(): Promise<void> {}

  async setAutoCompaction(enabled: boolean): Promise<void> {
    this.autoCompaction = enabled;
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    this.autoRetry = enabled;
  }

  async abortRetry(): Promise<void> {}

  async bash(
    command: string,
    _excludeFromContext?: boolean,
    _clientId?: string,
  ): Promise<JsonValue | undefined> {
    return {
      output: `mock bash: ${command}`,
      exitCode: 0,
      cancelled: false,
      truncated: false,
    };
  }

  async abortBash(): Promise<void> {}

  async setActiveTools(toolNames: string[]): Promise<void> {
    this.activeTools = [...toolNames];
  }

  async invokeTool(
    name: string,
    args?: JsonObject,
  ): Promise<JsonValue | undefined> {
    if (name === "mock-dynamic-tool" && this.dynamicToolRegistered) {
      return {
        content: [
          {
            type: "text",
            text: `mock-dynamic-tool value: ${String(args?.value ?? "")}`,
          },
        ],
        details: {},
      };
    }
    if (name !== "mock-tool")
      throw Object.assign(new Error(`tool not found: ${name}`), {
        code: "NOT_FOUND",
      });
    return {
      content: [
        { type: "text", text: `mock-tool echo: ${String(args?.echo ?? "")}` },
      ],
      details: {},
    };
  }

  async invokeCommand(name: string): Promise<JsonValue | undefined> {
    if (name !== "mock-command")
      throw Object.assign(new Error(`command not found: ${name}`), {
        code: "NOT_FOUND",
      });
    this.dynamicToolRegistered = true;
    return undefined;
  }

  // Mock-only projection; never used as native lifecycle acceptance evidence.
  async manageGoal(params: PiCommandParams["goal"]): Promise<JsonObject> {
    if ("images" in params) throw Object.assign(new Error("The official goal runtime does not support image attachments on goals"), { code: "INVALID_REQUEST" });
    const now = Date.now();
    if (params.op === "create" || params.op === "replace") {
      const objective = params.objective?.trim();
      if (!objective) throw new Error("Goal objective is required");
      if (params.op === "create" && this.goal && this.goal.status !== "complete") throw new Error("A goal already exists");
      if (params.op === "replace" && (!this.goal || !["active", "budget-limited"].includes(this.goal.status))) throw new Error("No active goal to replace");
      this.goal = { id: randomUUID(), objective, tokenBudget: params.tokenBudget, status: "active", tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now };
    } else if (this.goal) {
      if (params.op === "pause") this.goal.status = "paused";
      if (params.op === "resume") {
        if (this.goal.status !== "paused") throw new Error("No paused goal to resume");
        this.goal.status = "active";
      }
      if (params.op === "complete") this.goal.status = "complete";
      if (params.op === "budget") this.goal.tokenBudget = params.clearBudget ? undefined : params.tokenBudget;
      if (params.op === "drop") this.goal = null;
      else if (params.op !== "get" && this.goal) this.goal.updatedAt = now;
    }
    const state = this.goal ? { enabled: this.goal.status === "active" || this.goal.status === "budget-limited", mode: this.goal.status === "complete" ? "exiting" : "active", goal: this.goal } : null;
    if (params.op !== "get") this.emitEvent({ type: "goal_updated", goal: this.goal, state });
    if (params.op === "pause" && this.goal?.status === "paused") await this.abort();
    return { goal: this.goal, state };
  }

  async getCommandCompletions(
    name: string,
    prefix: string,
  ): Promise<JsonValue | undefined> {
    if (name !== "mock-command") return undefined;
    const options = ["alpha", "beta", "gamma"];
    const items = options
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({
        value,
        label: value,
        description: `mock completion for ${name}`,
      }));
    return items.length > 0 ? items : undefined;
  }

  async navigateTree(entryId: string): Promise<JsonObject> {
    const entry = this.entries.find((item) => item.id === entryId);
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    this.leafId = entryId;
    this.revision += 1;
    this.emitHead();
    return { editorText: "", cancelled: false };
  }

  async setLabel(entryId: string, label?: string): Promise<void> {
    const entry = this.entries.find((item) => item.id === entryId);
    if (!entry)
      throw Object.assign(new Error("entry not found"), { code: "NOT_FOUND" });
    if (label === undefined) delete entry.label;
    else entry.label = label;
    this.revision += 1;
    this.emitHead();
  }

  async sendCustomMessage(): Promise<void> {}

  async appendCustomEntry(customType: string, data?: JsonValue): Promise<void> {
    this.persist({
      type: "custom",
      customType,
      data: data ?? null,
      id: `mock-custom-${randomUUID()}`,
      parentId: this.leafId,
      timestamp: nowIso(),
    });
  }

  async exportHtml(outputPath: string): Promise<JsonValue | undefined> {
    writeFileSync(outputPath, "<html><body>mock export</body></html>", "utf8");
    return { path: outputPath };
  }

  async exportJsonl(outputPath: string): Promise<JsonValue | undefined> {
    const lines = [this.header, ...this.entries]
      .filter(Boolean)
      .map((value) => JSON.stringify(value));
    writeFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
    return { path: outputPath };
  }

  async waitForIdle(): Promise<void> {
    while (this.streaming)
      await new Promise((resolve) => setTimeout(resolve, 5));
  }

  async reload(): Promise<void> {
    for (const listener of this.resourceListeners) listener();
  }

  async respondExtensionUi(): Promise<boolean> {
    return false;
  }

  async setExtensionEditorState(): Promise<void> {}

  extensionTuiInput(): void {}
  extensionTuiResize(): void {}
  extensionTuiRedraw(): void {}

  async dispose(): Promise<void> {
    this.streaming = false;
    this.compacting = false;
    this.clearTimers();
    this.piEventListeners.clear();
    this.headListeners.clear();
    this.extensionUiListeners.clear();
    this.resourceListeners.clear();
  }
}
