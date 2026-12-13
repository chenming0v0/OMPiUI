import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  promises as fs,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BranchSyncRequest,
  JsonObject,
  JsonValue,
} from "@ompiui/protocol";
import {
  goalMessagePreview,
  isJsonObject,
  requireJsonValue,
  utf8Prefix,
} from "@ompiui/protocol";
import type { CatalogProvider } from "../runtime.js";
import {
  entriesPageFromEntries,
  freezeJson,
  HistorySnapshot,
  imageAttachmentFromEntry,
  sessionHeadFromParts,
  projectEntryAttachments,
} from "../runtime/pagination.js";
import { entryContentChunk } from "../runtime/entry-content.js";
import { OmpRpcClient, unwrapResponse } from "./rpc-client.js";
import { detectOmpVersion } from "./omp-version.js";
import { OMP_SDK_VERSION } from "./constants.js";
import { sessionTreePage } from "../runtime/session-tree.js";
import {
  assertOmpSessionFile,
  isManagedSessionFile,
  isOmpSessionFile,
  managedSessionsRoot,
  ompSessionRootFor,
  ompSessionRoots,
} from "./managed-sessions.js";
import { ompAgentDirectory } from "./omp-directories.js";
import { sessionConfigFromBranch, sessionGoalFromBranch, sessionRedoPlanFromBranch } from "./session-config.js";
import { BranchPageReader } from "../runtime/branch-pages.js";
import {
  resolveOmpConfigCommand,
  type OmpConfigCommand,
} from "./omp-config-command.js";
import { scanJsonl, mapLimited, type JsonlPosition } from "./jsonl-reader.js";
import { readSubagentPreview } from "./subagent-preview.js";
import { readSubagentSync } from "./subagent-sync.js";
import type { SubagentSyncRequest } from "@ompiui/protocol";
import { getOmpSettings, patchOmpSettings } from "./omp-settings.js";
import { readDiscoveredSkill } from "./omp-skill-details.js";
import { getOmpPreviewControls, getOmpPreviewSkills } from "./omp-preview-resources.js";
import { withSupportedThinkingLevels } from "./model-thinking.js";
import { readSessionToolOutput } from "./tool-output.js";

/**
 * OmpCatalog —— CatalogProvider 的 OMP 实现。
 *
 * OMP RPC 没有"列出所有会话"的命令，但会话本身就是 JSONL 文件
 * （~/.omp/agent/sessions/<encoded-cwd>/*.jsonl，fork 自 Pi 的格式）：
 * - 第 1 行 {type:"title", title}（重命名会追加新 title 行）
 * - 第 2 行 {type:"session", version, id, timestamp, cwd}
 * 之后是 message/model_change/branch_summary... 条目。
 * 目录扫描 + 头部解析即可实现 list/preview/delete，无需进程内 SDK。
 *
 * 模型列表通过短生命周期的控制 RPC 进程 get_available_models 获取。
 */

export function normalizeCwd(cwd: string): string {
  return cwd.replace(/\\/g, "/");
}

export function resolveUserPath(input: string): string {
  const trimmed = input.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return path.resolve(fileURLToPath(trimmed));
  }
  if (trimmed === "~") return homedir();
  if (
    trimmed.startsWith("~/") ||
    (process.platform === "win32" && trimmed.startsWith("~\\"))
  ) {
    return path.resolve(homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function ompAgentDir(): string {
  return ompAgentDirectory();
}

/** OMP 子代理会话目录：<parent>.jsonl 去后缀的同名目录 */
function childSessionDir(parentSessionFile: string): string | null {
  const target = resolveUserPath(parentSessionFile);
  if (!target.endsWith(".jsonl")) return null;
  return target.slice(0, -".jsonl".length);
}

/** 磁盘预览丢弃的元数据条目（与 OmpRpcSession.adaptEntry 的丢弃清单一致） */
const DROPPED_META_ENTRY_TYPES = new Set([
  "title",
  "title_change",
  "model_usage",
  "session",
  "session_init",
]);

/** 父会话标题缓存：mtime 不变就不重读整文件（listChildSessions 的卡死帮凶） */
const subagentTitleCache = new Map<
  string,
  { mtime: number; changed?: number; inode?: number; device?: number; size?: number; titles: Map<string, string>; position?: JsonlPosition }
>();
/** 子会话摘要缓存：文件没变就复用（历史子会话挂载时不再次 JSON.parse） */
type SessionSummarySnapshot = {
  summary: SessionFileSummary;
  position: JsonlPosition;
  fallbackTitle: boolean;
  childTitle?: string;
};
const sessionSummaryCache = new Map<string, SessionSummarySnapshot>();
const sessionIdIndex = new Map<string, string>();

function rememberSession({ summary: { id, path } }: SessionSummarySnapshot): void {
  sessionIdIndex.set(id, path);
  if (sessionIdIndex.size > 4096)
    sessionIdIndex.delete(sessionIdIndex.keys().next().value!);
}

/**
 * 会话 JSONL 行 → 预览条目。元数据行（title/title_change/session/
 * session_init/model_usage）换成 omp.dropped 占位：直接透传会让前端渲染
 * 成 unknown 行，整行丢弃又会断掉活跃分支回溯的 parentId 链。
 */
export function previewEntriesFromLines(
  raw: string[],
  fallbackIdPrefix: string,
): JsonObject[] {
  const entries: JsonObject[] = [];
  for (const line of raw) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isJsonObject(parsed)) continue;
      entries.push(previewEntry(parsed, fallbackIdPrefix, entries.length));
    } catch {
      /* skip malformed line */
    }
  }
  return entries;
}

function previewEntry(
  parsed: JsonObject,
  prefix: string,
  index: number,
): JsonObject {
  const type = typeof parsed.type === "string" ? parsed.type : "";
  if (DROPPED_META_ENTRY_TYPES.has(type))
    return {
      type: "omp.dropped",
      id: typeof parsed.id === "string" ? parsed.id : `${prefix}:${index}`,
      parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
      timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : "",
      droppedType: type,
      ...(type === "session_init" && typeof parsed.resolvedModel === "string"
        ? { resolvedModel: parsed.resolvedModel }
        : {}),
    };
  return {
    ...parsed,
    id: typeof parsed.id === "string" ? parsed.id : `${prefix}:${index}`,
  };
}

/** OMP 给每个子代理注入的包装提示词，不能当会话标题。 */
const WRAPPING_ASSIGNMENT = /^complete assignment thoroughly\b/i;

function firstUsefulTitle(...candidates: Array<unknown>): string | undefined {
  for (const value of candidates) {
    if (typeof value !== "string") continue;
    const line = value
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean);
    if (!line || WRAPPING_ASSIGNMENT.test(line)) continue;
    return line;
  }
  return undefined;
}

interface SessionFileSummary {
  id: string;
  cwd: string;
  path: string;
  name: string | null;
  firstMessage: string | null;
  created: string | null;
  modified: number;
  messageCount: number;
}

type DiskBranchEntry = JsonObject & { id: string };

type DiskPageParams = BranchSyncRequest & {
  cursor?: string;
  limit?: number;
  maxBytes?: number;
};

type DiskBranchCache = {
  snapshot: SessionSummarySnapshot;
  entries: readonly DiskBranchEntry[];
  branchSnapshot: HistorySnapshot<DiskBranchEntry>;
  reader: BranchPageReader<DiskBranchEntry>;
  allEntries: readonly JsonObject[];
  allSnapshot: HistorySnapshot<JsonObject>;
  historyEpoch: string;
  config: ReturnType<typeof sessionConfigFromBranch>;
  goalState: ReturnType<typeof sessionGoalFromBranch>;
  redoPlan: ReturnType<typeof sessionRedoPlanFromBranch>;
  leafId: string | null;
};

function sessionSummaryScan(filePath: string, cached?: SessionSummarySnapshot) {
  let id = cached?.summary.id ?? "";
  let cwd = cached?.summary.cwd ?? "";
  let created = cached?.summary.created ?? null;
  let name = cached?.summary.name ?? null;
  let firstMessage = cached?.summary.firstMessage ?? null;
  let messageCount = cached?.summary.messageCount ?? 0;
  let fallbackTitle = cached?.fallbackTitle ?? false;
  return {
    get sessionId() { return id; },
    consume(entry: JsonObject) {
      const type = entry.type;
      if (type === "session") {
        id = typeof entry.id === "string" ? entry.id : "";
        cwd = typeof entry.cwd === "string" ? entry.cwd : "";
        created = typeof entry.timestamp === "string" ? entry.timestamp : null;
        if (!name) name = firstUsefulTitle(entry.name) ?? name;
      } else if (type === "title" || type === "title_change") {
        // 空槽和包装提示词不能覆盖已有标题；后写入的改名覆盖先前的。
        const titled = firstUsefulTitle(entry.title);
        if (titled) {
          name = titled;
          fallbackTitle = false;
        }
      } else if (type === "session_init" && !name) {
        name = firstUsefulTitle(entry.agent) ?? null;
        if (!name && typeof entry.agent === "string" && entry.agent)
          name = path.basename(filePath, ".jsonl");
        fallbackTitle = Boolean(name);
      } else if (type === "message") {
        messageCount += 1;
        if (!firstMessage && isJsonObject(entry.message) && entry.message.role === "user") {
          const content = entry.message.content;
          if (typeof content === "string") firstMessage = content;
          else if (Array.isArray(content)) {
            const text = content.find(
              (block) => isJsonObject(block) && block.type === "text",
            );
            if (isJsonObject(text) && typeof text.text === "string")
              firstMessage = text.text;
          }
        }
      }
    },
    reset() {
      id = "";
      cwd = "";
      created = null;
      name = null;
      firstMessage = null;
      messageCount = 0;
      fallbackTitle = false;
    },
    finish(position: JsonlPosition): SessionSummarySnapshot | null {
      if (cached && position === cached.position) return cached;
      if (!id || !cwd) return null;
      return {
        summary: {
          id,
          cwd,
          path: filePath,
          name: name ? utf8Prefix(name, 512) : name,
          firstMessage: firstMessage
            ? utf8Prefix(goalMessagePreview(firstMessage), 1024)
            : firstMessage,
          created,
          modified: position.modified,
          messageCount,
        },
        position,
        fallbackTitle,
      };
    },
  };
}


/** 摘要只需五类；行首未命中 type 时回退解析（假阴性边界见 catalog-a-check-2）。 */
function summaryLineClass(hintType: string | undefined): boolean {
  return hintType === undefined || hintType === 'session' || hintType === 'title' || hintType === 'title_change' || hintType === 'session_init' || hintType === 'message';
}
function rememberSummary(snapshot: SessionSummarySnapshot): void {
  const previous = sessionSummaryCache.get(snapshot.summary.path);
  if (previous?.summary.id === snapshot.summary.id) snapshot.childTitle ??= previous.childTitle;
  sessionSummaryCache.set(snapshot.summary.path, snapshot);
  if (sessionSummaryCache.size > 4096)
    sessionSummaryCache.delete(sessionSummaryCache.keys().next().value!);
  rememberSession(snapshot);
}

async function summarizeSessionFileCached(filePath: string): Promise<SessionSummarySnapshot | null> {
  const cached = sessionSummaryCache.get(filePath);
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return null;
    if (
      cached && cached.position.modified === stat.mtimeMs &&
      cached.position.size === stat.size && cached.position.changed === stat.ctimeMs &&
      cached.position.inode === stat.ino && cached.position.device === stat.dev
    ) {
      rememberSession(cached);
      return cached;
    }
    const scan = sessionSummaryScan(filePath, cached);
    const position = await scanJsonl(filePath, cached?.position, scan.consume, scan.reset, summaryLineClass);
    const snapshot = scan.finish(position);
    if (snapshot) {
      rememberSummary(snapshot);
      return snapshot;
    }
  } catch {
    /* 文件可能已移走或未写完。 */
  }
  sessionSummaryCache.delete(filePath);
  return null;
}

function displaySummary({ summary, fallbackTitle, childTitle }: SessionSummarySnapshot): SessionFileSummary {
  return childTitle && (!summary.name || fallbackTitle) ? { ...summary, name: childTitle } : summary;
}

function childSessionSummary(snapshot: SessionSummarySnapshot, titles: Map<string, string>): SessionFileSummary {
  const taskName = path.basename(snapshot.summary.path, ".jsonl");
  const title = firstUsefulTitle(titles.get(taskName));
  if (title || !snapshot.summary.name)
    snapshot.childTitle = utf8Prefix(title ?? snapshot.childTitle ?? taskName, 512);
  return displaySummary(snapshot);
}

/** 子会话的包装提示词不是标题；从父 task 的具名任务和结果摘要取名。 */
async function readSubagentTitles(
  parentSessionFile: string,
): Promise<Map<string, string>> {
  let mtime = 0;
  let size = 0;
  let changed = 0;
  let inode = 0;
  let device = 0;
  try {
    const stat = await fs.stat(parentSessionFile);
    mtime = stat.mtimeMs;
    size = stat.size;
    changed = stat.ctimeMs;
    inode = stat.ino;
    device = stat.dev;
  } catch {
    return new Map();
  }
  const cached = subagentTitleCache.get(parentSessionFile);
  if (cached && cached.mtime === mtime && cached.position?.size === size && cached.position?.changed === changed && cached.position?.inode === inode && cached.position?.device === device)
    return cached.titles;
  const titles = new Map(cached?.titles);
  const position = await scanJsonl(
    parentSessionFile,
    cached?.position,
    (entry) => {
      if (entry.type !== "message" || !isJsonObject(entry.message)) return;
      const message = entry.message;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (
            !isJsonObject(block) ||
            block.type !== "toolCall" ||
            block.name !== "task" ||
            !isJsonObject(block.arguments)
          )
            continue;
          if (!Array.isArray(block.arguments.tasks)) continue;
          for (const task of block.arguments.tasks) {
            if (
              !isJsonObject(task) ||
              typeof task.name !== "string" ||
              !task.name
            )
              continue;
            titles.set(
              task.name,
              firstUsefulTitle(task.description, task.name) ?? task.name,
            );
          }
        }
      } else if (
        message.role === "toolResult" &&
        message.toolName === "task" &&
        isJsonObject(message.details)
      ) {
        if (!Array.isArray(message.details.results)) return;
        for (const result of message.details.results) {
          if (
            !isJsonObject(result) ||
            typeof result.id !== "string" ||
            !result.id
          )
            continue;
          titles.set(
            result.id,
            firstUsefulTitle(result.description, result.id) ?? result.id,
          );
        }
      }
    },
    () => titles.clear(),
  );
  subagentTitleCache.set(parentSessionFile, { mtime, changed, inode, device, size, titles, position });
  while (subagentTitleCache.size > 32)
    subagentTitleCache.delete(subagentTitleCache.keys().next().value!);
  return titles;
}

function directoryEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function sessionFilesIn(dir: string, entries = directoryEntries(dir)): string[] {
  return entries.flatMap((entry) => {
    if (!entry.name.endsWith(".jsonl")) return [];
    const file = path.join(dir, entry.name);
    return entry.isFile() || (entry.isSymbolicLink() && isOmpSessionFile(file)) ? [file] : [];
  });
}

function listSessionFiles(nested = false): string[] {
  const files: string[] = [];
  for (const root of new Set([...ompSessionRoots(), managedSessionsRoot()])) {
    const entries = directoryEntries(root);
    // 配置的 PI_CODING_AGENT_SESSION_DIR 支持官方 CLI 直接写入的扁平文件。
    if (!nested) for (const file of sessionFilesIn(root, entries)) files.push(file);
    for (const dir of entries) {
      if (!dir.isDirectory()) continue;
      const projectDir = path.join(root, dir.name);
      if (nested) {
        for (const child of directoryEntries(projectDir)) {
          if (!child.isDirectory()) continue;
          for (const file of sessionFilesIn(path.join(projectDir, child.name))) files.push(file);
        }
      } else {
        for (const file of sessionFilesIn(projectDir)) files.push(file);
      }
    }
  }
  return files;
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  let canonical = resolved;
  try {
    // OMP 会将 Windows 短路径展开后写入会话头；按真实目录匹配同一项目。
    canonical =
      process.platform === "win32"
        ? realpathSync.native(resolved)
        : realpathSync(resolved);
  } catch {
    /* 目录已删除或不可访问时保留原路径。 */
  }
  const normalized = normalizeCwd(canonical);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** 短生命周期控制 RPC 进程：跑一条命令就退（模型列表等无会话查询） */
async function withControlRpc<T>(
  cwd: string,
  run: (client: OmpRpcClient) => Promise<T>,
): Promise<T> {
  const client = new OmpRpcClient({
    cwd,
    args: ["--no-session"],
    env: { PIUI_EMBEDDED: "1" },
  });
  try {
    await client.waitForReady(30_000);
    await client.request({ type: "negotiate_protocol", protocolVersion: 2 });
    return await run(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** 进程内共享的长驻控制 RPC（provider 认证流程需要一个稳定 stdin/stdout 对） */
export class OmpControlChannel {
  private client: OmpRpcClient | undefined;
  private starting: Promise<OmpRpcClient> | undefined;

  constructor(private readonly cwd = homedir()) {}

  async acquire(): Promise<OmpRpcClient> {
    if (this.client && !this.client.hasExited) return this.client;
    this.starting ??= (async () => {
      const client = new OmpRpcClient({
        cwd: this.cwd,
        args: ["--no-session"],
        env: { PIUI_EMBEDDED: "1" },
      });
      try {
        await client.waitForReady(30_000);
        unwrapResponse(await client.request({ type: "negotiate_protocol", protocolVersion: 2 }));
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      client.on("exit", () => {
        if (this.client === client) this.client = undefined;
      });
      this.client = client;
      return client;
    })();
    const starting = this.starting;
    try {
      return await starting;
    } finally {
      // 只合并启动中的请求，不能永久缓存已退出的控制进程。
      if (this.starting === starting) this.starting = undefined;
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.starting = undefined;
    if (client) await client.close().catch(() => undefined);
  }
}

export class OmpCatalog implements CatalogProvider {
  readonly control = new OmpControlChannel();
  private readonly diskBranchCaches = new Map<string, DiskBranchCache>();
  private readonly diskReads = new Map<string, Promise<DiskBranchCache | null>>();
  private summarizeFlight?: { revision: number; promise: Promise<SessionFileSummary[]> };

  async listSessions(cwd: string): Promise<JsonValue> {
    const wanted = pathKey(cwd);
    const summaries = await this.summarizeAll();
    // 同一项目的多份会话共享 cwd；只在本次过滤内复用 realpath。
    const keys = new Map([[cwd, wanted]]);
    return summaries.filter((item) => {
      let key = keys.get(item.cwd);
      if (key === undefined) {
        key = pathKey(item.cwd);
        keys.set(item.cwd, key);
      }
      return key === wanted;
    }).map(toSessionInfo);
  }

  async listAllSessions(): Promise<JsonValue> {
    const summaries = await this.summarizeAll();
    return summaries.map(toSessionInfo);
  }

  private summarizeCache: { at: number; items: SessionFileSummary[] } | null =
    null;

  private summarizeRevision = 0;

  invalidateSessionList(): void {
    this.summarizeRevision += 1;
    this.summarizeCache = null;
  }

  private async summarizeAll(fresh = false): Promise<SessionFileSummary[]> {
    // Keep the per-file incremental scans and share one scan for each list revision.
    if (!fresh && this.summarizeCache && Date.now() - this.summarizeCache.at < 2_000) {
      return this.summarizeCache.items;
    }
    const revision = this.summarizeRevision;
    if (this.summarizeFlight) {
      const flight = this.summarizeFlight;
      if (flight.revision === revision) return flight.promise;
      await flight.promise;
      return this.summarizeAll(fresh);
    }
    const promise = (async () => {
      const results = await mapLimited(listSessionFiles(), summarizeSessionFileCached);
      const items = results.flatMap((snapshot) => snapshot ? [displaySummary(snapshot)] : []);
      items.sort((a, b) => b.modified - a.modified);
      // A scan started before a list change must not restore the old cache.
      if (revision === this.summarizeRevision) this.summarizeCache = { at: Date.now(), items };
      return items;
    })().finally(() => {
      this.summarizeFlight = undefined;
    });
    this.summarizeFlight = { revision, promise };
    return promise;
  }

  async createSession(cwd: string): Promise<JsonValue> {
    // OMP 在 session.open 时自动开新会话：这里返回占位身份，
    // 真实 sessionId 以 openRuntime 返回的 state 为准
    return { sessionId: `pending-${Date.now()}`, sessionFile: null, cwd };
  }

  async previewSession(
    cwd: string,
    sessionFile: string,
    params: DiskPageParams = {},
  ): Promise<JsonValue> {
    const target = resolveUserPath(sessionFile);
    assertOmpSessionFile(target);
    const versionFlight = detectOmpVersion();
    const cache = await this.diskEntries(target);
    if (!cache)
      throw Object.assign(new Error('session file not found'), {
        code: 'SESSION_NOT_FOUND',
      });
    return this.previewDisk(cache, params, (await versionFlight) ?? OMP_SDK_VERSION);
  }

  private diskEntries(filePath: string): Promise<DiskBranchCache | null> {
    const flight = this.diskReads.get(filePath);
    if (flight) return flight;
    const reading = this.scanDiskEntries(filePath).finally(() => this.diskReads.delete(filePath));
    this.diskReads.set(filePath, reading);
    return reading;
  }

  private async scanDiskEntries(filePath: string): Promise<DiskBranchCache | null> {
    const previous = this.diskBranchCaches.get(filePath);
    const scan = sessionSummaryScan(filePath, previous?.snapshot);
    const addedEntries: JsonObject[] = [];
    const generatedIds: number[] = [];
    let firstIndex = previous?.allEntries.length ?? 0;
    let reset = false;
    let position: JsonlPosition;
    try {
      // 同一扫描算出摘要并立即投影，不额外保留整份原始历史。
      position = await scanJsonl(filePath, previous?.snapshot.position, (entry) => {
        scan.consume(entry);
        const index = addedEntries.length;
        addedEntries.push(previewEntry(entry, scan.sessionId, firstIndex + index));
        if (typeof entry.id !== "string") generatedIds.push(index);
      }, () => {
        reset = true;
        firstIndex = 0;
        scan.reset();
      });
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        this.diskBranchCaches.delete(filePath);
        return null;
      }
      throw error;
    }
    const snapshot = scan.finish(position);
    if (!snapshot) {
      this.diskBranchCaches.delete(filePath);
      return null;
    }
    let cache = previous;
    if (!cache || position !== cache.snapshot.position) {
      // 固定头前的无 ID 条目也使用最终会话 ID；只回填新投影，不改旧快照引用。
      for (const index of generatedIds)
        addedEntries[index]!.id = `${snapshot.summary.id}:${firstIndex + index}`;
      const previousEntries = reset ? [] : previous?.allEntries ?? [];
      const allEntries = previousEntries.concat(addedEntries);
      const branchEntries = activeBranchFromEntries(allEntries).filter(
        (entry): entry is DiskBranchEntry => typeof entry.id === "string",
      );
      const extendsBranch = !reset && previous && previous.entries.length <= branchEntries.length &&
        previous.entries.every((entry, index) => entry === branchEntries[index]);
      const allSnapshot = new HistorySnapshot(allEntries);
      const branchSnapshot = new HistorySnapshot(branchEntries);
      cache = {
        snapshot,
        allEntries: allSnapshot.entries,
        allSnapshot,
        entries: branchSnapshot.entries,
        branchSnapshot,
        config: sessionConfigFromBranch(branchEntries),
        goalState: sessionGoalFromBranch(branchEntries),
        redoPlan: sessionRedoPlanFromBranch(branchEntries, snapshot.summary.id),
        leafId: typeof branchEntries.at(-1)?.id === 'string' ? branchEntries.at(-1)!.id : null,
        historyEpoch: extendsBranch ? previous.historyEpoch : randomUUID(),
        reader: extendsBranch ? previous.reader : new BranchPageReader(),
      };
      rememberSummary(snapshot);
    } else {
      rememberSession(snapshot);
    }
    this.diskBranchCaches.delete(filePath);
    this.diskBranchCaches.set(filePath, cache);
    let bytes = [...this.diskBranchCaches.values()].reduce(
      (total, item) => total + item.snapshot.position.size,
      0,
    );
    // 按源文件字节淘汰；当前文件正用于返回本次分页，不淘汰。
    for (const [key, item] of this.diskBranchCaches) {
      if (this.diskBranchCaches.size <= 32 && bytes <= 128 * 1024 * 1024) break;
      if (key === filePath) continue;
      bytes -= item.snapshot.position.size;
      this.diskBranchCaches.delete(key);
    }
    return cache;
  }

  private previewDiskBranch(
    cache: DiskBranchCache,
    params: DiskPageParams,
    sdkVersion: string = OMP_SDK_VERSION,
  ): JsonValue {
    const summary = displaySummary(cache.snapshot);
    const branch = cache.entries;
    const header: JsonObject = {
      version: 3,
      id: summary.id,
      cwd: summary.cwd,
      name: summary.name,
    };
    const head = sessionHeadFromParts(
      {
        sdkVersion,
        revision: summary.modified,
        sessionFormatVersion: 3,
        header,
        leafId: cache.leafId,
        entryCount: cache.allEntries.length,
      },
      [summary.id, summary.path, cache.historyEpoch],
    );
    const page = cache.reader.read(
      head,
      branch,
      {
        cursor: params.cursor,
        syncCursor: params.syncCursor,
        beforeId: params.beforeId,
        limit: params.limit ?? 100,
        maxBytes: params.maxBytes ?? 2 * 1024 * 1024,
        snapshot: cache.branchSnapshot,
      },
      (entry) => entry,
    );
    // Branch records are read-only snapshots. Freeze shared source objects so
    // returning the page directly cannot expose mutable cache aliases.
    freezeJson(page as unknown as JsonValue);
    return page as unknown as JsonValue;
  }

  private previewDisk(
    cache: DiskBranchCache,
    params: DiskPageParams,
    sdkVersion: string = OMP_SDK_VERSION,
    stateOnly = false,
  ): JsonValue {
    const summary = displaySummary(cache.snapshot);
    const entries = cache.allEntries;
    const branch = cache.entries;
    const config = cache.config;
    const goalState = cache.goalState;
    const header: JsonObject = {
      version: 3,
      id: summary.id,
      cwd: summary.cwd,
      name: summary.name,
    };
    const head = sessionHeadFromParts(
      {
        sdkVersion,
        revision: summary.modified,
        sessionFormatVersion: 3,
        header,
        leafId: cache.leafId,
        entryCount: entries.length,
      },
      [summary.id, summary.path, cache.historyEpoch],
    );
    const page = stateOnly ? undefined : cache.reader.read(
      head,
      branch,
      {
        cursor: params.cursor,
        syncCursor: params.syncCursor,
        beforeId: params.beforeId,
        limit: params.limit ?? 100,
        maxBytes: params.maxBytes ?? 2 * 1024 * 1024,
        snapshot: cache.branchSnapshot,
      },
      (entry) => entry,
    );
    const state: JsonObject = {
      sessionId: summary.id,
      readOnly: false,
      diskPreview: true,
      redoPlan: cache.redoPlan,
      sessionFile: summary.path,
      sessionName: summary.name,
      cwd: summary.cwd,
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      isStreaming: false,
      isCompacting: false,
      steeringMode: null,
      followUpMode: null,
      autoCompactionEnabled: true,
      autoRetryEnabled: true,
      messageCount: summary.messageCount,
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
        steeringMode: null,
        followUpMode: null,
      },
      supportsThinking: true,
      activeTools: [],
      scopedModels: [],
      goalState,
      goal: goalState?.goal ?? null,
      contextUsage: null,
      sessionStats: null,
      retry: null,
      compaction: null,
      head,
    };
    return requireJsonValue({ state, branch: page });
  }

  async readSession(
    sessionId: string,
    query: string,
    params: JsonObject = {},
  ): Promise<JsonValue> {
    if (["skills.list", "skills.get", "controls.get", "subagent.messages"].includes(query)) {
      const found = await this.findSessionById(sessionId);
      if (!found || typeof found.cwd !== "string") throw sessionNotFound(sessionId);
      if (query === "skills.list") return getOmpPreviewSkills(found.cwd);
      if (query === "skills.get") {
        if (typeof params.name !== "string" || typeof params.filePath !== "string") throw Object.assign(new Error("Skill identity is required"), { code: "INVALID_REQUEST" });
        return readDiscoveredSkill(found.cwd, await getOmpPreviewSkills(found.cwd), params.name, params.filePath);
      }
      if (query === "controls.get") return getOmpPreviewControls(found.cwd);
      if (typeof params.sessionFile !== "string")
        throw notFoundError("subagent session file required");
      return readChildSessionPreviewPage(
        params.sessionFile,
        typeof params.fromByte === "number" ? params.fromByte : 0,
        params.sync as SubagentSyncRequest | undefined,
      );
    }
    if (query === "toolOutput.get") {
      if (typeof params.artifactId !== "string" || typeof params.offset !== "number") {
        throw Object.assign(new Error("Invalid tool output request"), { code: "INVALID_REQUEST" });
      }
      const found = await this.findSessionById(sessionId);
      if (!found || typeof found.sessionFile !== "string") throw sessionNotFound(sessionId);
      return requireJsonValue(await readSessionToolOutput(
        found.sessionFile,
        sessionId,
        params.artifactId,
        params.offset,
        typeof params.revision === "string" ? params.revision : undefined,
      ));
    }
    const cache = await this.readDiskById(sessionId);
    if (!cache) throw sessionNotFound(sessionId);
    const { summary } = cache.snapshot;
    const pageParams = {
      cursor: typeof params.cursor === "string" ? params.cursor : undefined,
      syncCursor:
        typeof params.syncCursor === "string" ? params.syncCursor : undefined,
      beforeId:
        typeof params.beforeId === "string" ? params.beforeId : undefined,
      limit: typeof params.limit === "number" ? params.limit : 100,
      maxBytes:
        typeof params.maxBytes === "number" ? params.maxBytes : 2 * 1024 * 1024,
    };
    if (query === "branch.get") return this.previewDiskBranch(cache, pageParams);
    if (query === "state.get") {
      const preview = this.previewDisk(cache, pageParams, OMP_SDK_VERSION, true);
      if (!isJsonObject(preview)) throw new Error("Invalid session preview");
      return preview.state!;
    }
    const entries = cache.allEntries;
    if (query === "entry.get") {
      const entry = typeof params.entryId === "string" ? entries[cache.allSnapshot.indexOf(params.entryId)] : undefined;
      if (!entry) throw notFoundError("entry not found");
      const head = sessionHeadFromParts({
        sdkVersion: OMP_SDK_VERSION, revision: summary.modified, header: { id: summary.id },
        leafId: null, entryCount: entries.length,
      }, [summary.id, summary.path]);
      return entryContentChunk(entry, () => projectEntryAttachments(entry, head),
        typeof params.offset === "number" ? params.offset : 0,
        typeof params.etag === "string" ? params.etag : undefined);
    }
    if (query === "tree.get") return sessionTreePage(entries, sessionHeadFromParts({
      sdkVersion: OMP_SDK_VERSION, revision: summary.modified, header: { id: summary.id },
      leafId: null, entryCount: entries.length,
    }, [summary.id, summary.path]), pageParams);
    if (query === "attachment.get") {
      const entry = typeof params.entryId === "string" ? entries[cache.allSnapshot.indexOf(params.entryId)] : undefined;
      if (!entry) throw notFoundError("entry not found");
      return imageAttachmentFromEntry(
        entry,
        params.blockIndex as number,
        typeof params.offset === "number" ? params.offset : 0,
        params.source === undefined ? "content" : params.source as "content" | "details",
      );
    }
    if (query === "entries.get") {
      const head = sessionHeadFromParts(
        {
          sdkVersion: OMP_SDK_VERSION,
          revision: summary.modified,
          header: { id: summary.id, cwd: summary.cwd },
          leafId:
            cache.leafId,
          entryCount: entries.length,
        },
        [summary.id, summary.path],
      );
      return entriesPageFromEntries(
        head,
        entries,
        { ...pageParams, snapshot: cache.allSnapshot },
        (entry) => entry,
      );
    }
    throw Object.assign(new Error(`Unsupported disk query: ${query}`), {
      code: "CAPABILITY_DISABLED",
    });
  }

  async copySession(sessionId: string): Promise<JsonObject> {
    const found = await this.findSessionById(sessionId);
    if (
      !found ||
      typeof found.sessionFile !== "string" ||
      typeof found.cwd !== "string"
    ) {
      throw Object.assign(new Error("session file not found"), {
        code: "SESSION_NOT_FOUND",
      });
    }
    assertOmpSessionFile(found.sessionFile);
    // 显式复制也走官方 fork：原生目录、全新身份与关联附件一起保留。
    const client = new OmpRpcClient({
      cwd: found.cwd,
      args: ["--fork", found.sessionFile],
      applyRuntimePolicy: true,
      bin: process.env.OMPI_OMP_BIN,
      env: { PIUI_EMBEDDED: "1" },
    });
    try {
      await client.waitForReady();
      const state = unwrapResponse<JsonObject>(
        await client.request({ type: "get_state" }),
      );
      if (
        !isJsonObject(state) ||
        typeof state.sessionId !== "string" ||
        typeof state.sessionFile !== "string"
      ) {
        throw new Error("Invalid forked session identity");
      }
      this.invalidateSessionList();
      return {
        sessionId: state.sessionId,
        sessionFile: state.sessionFile,
        cwd: found.cwd,
      };
    } finally {
      await client.close();
    }
  }

  async previewSessionById(
    sessionId: string,
    params: DiskPageParams = {},
  ): Promise<JsonValue> {
    const versionFlight = detectOmpVersion();
    const cache = await this.readDiskById(sessionId);
    if (!cache) throw sessionNotFound(sessionId);
    return this.previewDisk(cache, params, (await versionFlight) ?? OMP_SDK_VERSION);
  }

  /**
   * 列出父会话文件旁的 OMP 子代理会话（<parent>.jsonl 同名目录下的 *.jsonl，
   * 与 OMP 子代理落盘布局一致）。顶层列表刻意不扫这一层，避免刷屏主列表。
   */
  async listChildSessions(parentSessionFile: string): Promise<JsonValue> {
    assertOmpSessionFile(resolveUserPath(parentSessionFile));
    const dir = childSessionDir(parentSessionFile);
    if (!dir) return [];
    const files = sessionFilesIn(dir).filter(isOmpSessionFile);
    if (!files.length) return [];
    const [titles, results] = await Promise.all([
      readSubagentTitles(resolveUserPath(parentSessionFile)),
      mapLimited(files, summarizeSessionFileCached),
    ]);
    return results
      .flatMap((snapshot) => snapshot ? [childSessionSummary(snapshot, titles)] : [])
      .sort((a, b) => b.modified - a.modified)
      .map(toSessionInfo);
  }

  /**
   * 按会话文件直查磁盘身份：只读这一份 jsonl，不扫兄弟子会话、也不读父会话。
   * 打开子会话 / 回填转录走这条路径，避免 listChildSessions 把 worker 打满。
   */
  async findSessionByFile(sessionFile: string): Promise<JsonObject | null> {
    const target = resolveUserPath(sessionFile);
    if (!target.endsWith(".jsonl") || !isOmpSessionFile(target)) return null;
    const snapshot = await summarizeSessionFileCached(target);
    if (!snapshot) return null;
    const summary = displaySummary(snapshot);
    return { ...sessionIdentity(summary), name: summary.name };
  }

  private readonly sessionLookupFlights = new Map<string, Promise<JsonObject | null>>();

  async findSessionById(sessionId: string): Promise<JsonObject | null> {
    const existing = this.sessionLookupFlights.get(sessionId);
    if (existing) return existing;
    const flight = this.readById(sessionId, summarizeSessionFileCached, (snapshot) => snapshot.summary.id)
      .then((snapshot) => snapshot ? sessionIdentity(snapshot.summary) : null)
      .finally(() => this.sessionLookupFlights.delete(sessionId));
    this.sessionLookupFlights.set(sessionId, flight);
    return flight;
  }

  private readDiskById(sessionId: string): Promise<DiskBranchCache | null> {
    return this.readById(sessionId, (file) => this.diskEntries(file), (cache) => cache.snapshot.summary.id);
  }

  private async readById<T>(
    sessionId: string,
    read: (file: string) => Promise<T | null>,
    getId: (value: T) => string,
  ): Promise<T | null> {
    const tryFile = async (file: string): Promise<T | null> => {
      if (!file.endsWith(".jsonl") || !isOmpSessionFile(file)) return null;
      const result = await read(file);
      return result && getId(result) === sessionId ? result : null;
    };
    const indexed = sessionIdIndex.get(sessionId);
    if (indexed) {
      const result = await tryFile(indexed);
      if (result) return result;
      if (sessionIdIndex.get(sessionId) === indexed) sessionIdIndex.delete(sessionId);
    }
    const trySummaries = async (items: SessionFileSummary[]): Promise<T | null> => {
      for (const item of items) {
        if (item.id !== sessionId) continue;
        const result = await tryFile(item.path);
        if (result) return result;
      }
      return null;
    };
    // 无索引冷查：文件名含 sessionId 的候选先 tryFile（OMP 惯用 <id>.jsonl 命名，
    // 仍经 tryFile 校验根与实际 ID）；未命中走 summarizeAll 发现（含 2s 快照复用），
    // 不全量头读顶层文件，避免破坏未知 ID 的缓存复用口径。
    for (const file of listSessionFiles(false)) {
      if (!path.basename(file).includes(sessionId)) continue;
      const result = await tryFile(file);
      if (result) return result;
    }
    const summaries = await this.summarizeAll(Boolean(indexed));
    const top = await trySummaries(summaries);
    if (top) return top;
    if (!indexed && summaries.some((item) => item.id === sessionId)) {
      // 快照中的候选路径也可能已经移动，不能因此遗漏原生会话。
      const refreshed = await trySummaries(await this.summarizeAll(true));
      if (refreshed) return refreshed;
    }
    // 顶层列表不展开原生子代理目录；深链仍可从其文件头发现子会话（仅回填命中索引）。
    const candidates = await mapLimited(listSessionFiles(true), async (file) =>
      await sessionFileId(file) === sessionId ? file : null,
    );
    for (const file of candidates) {
      if (!file) continue;
      const result = await tryFile(file);
      if (result) return result;
    }
    return null;
  }

  async deleteSession(cwd: string, sessionFile: string): Promise<JsonObject | null> {
    const target = resolveUserPath(sessionFile);
    const root = path.resolve(
      isManagedSessionFile(target)
        ? managedSessionsRoot()
        : ompSessionRootFor(target),
    );
    if (!existsSync(target)) return null;
    const realRoot = await fs.realpath(root);
    const realTarget = await fs.realpath(target);
    const rootKey =
      process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const targetKey =
      process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    if (targetKey !== rootKey && !targetKey.startsWith(rootKey + path.sep)) {
      throw Object.assign(
        new Error("session file is outside the OMP session directory"),
        { code: "PATH_OUTSIDE_WORKSPACE" },
      );
    }
    const sessionId = await sessionFileId(target);
    await fs.unlink(target);
    this.invalidateSessionList();
    this.diskBranchCaches.delete(target);
    sessionSummaryCache.delete(target);
    subagentTitleCache.delete(target);
    if (sessionId && sessionIdIndex.get(sessionId) === target) sessionIdIndex.delete(sessionId);
    return { sessionId: sessionId ?? null, sessionFile: target };
  }

  async listModels(): Promise<JsonValue> {
    return this.withControl(async (client) => {
      const response = await client.request(
        { type: "get_available_models" },
        60_000,
      );
      const data = unwrapResponse<JsonValue>(response);
      const list =
        isJsonObject(data) && Array.isArray(data.models)
          ? data.models
          : Array.isArray(data)
            ? data
            : [];
      return list.filter(isJsonObject).map((model) => {
        const adapted = withSupportedThinkingLevels(model);
        adapted.provider = model.provider ?? "unknown";
        return adapted;
      });
    });
  }

  private async withControl<T>(
    run: (client: OmpRpcClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.control.acquire();
    return run(client);
  }

  getSettings(cwd: string): Promise<JsonValue> {
    return getOmpSettings(cwd);
  }

  patchSettings(cwd: string, patch: JsonObject): Promise<JsonValue> {
    return patchOmpSettings(cwd, patch);
  }

  private configCommand: OmpConfigCommand | undefined;

  /**
   * 跑 `omp config ...` 子命令读写全局配置（RPC 协议没有 config 面，
   * OMP CLI 走 Settings registry，写 ~/.omp/agent/config.yml；
   * 运行中的 `omp --mode rpc` 进程监听该文件并在 ~200ms 内重载）。
   */
  private async runOmpConfigCli(
    cliArgs: string[],
    timeoutMs = 60_000,
  ): Promise<string> {
    const { command, args } = (this.configCommand ??=
      resolveOmpConfigCommand());
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(command, [...args, ...cliArgs], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
        shell: false,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`omp config timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else
          reject(
            new Error(
              `omp config exited with ${code}: ${stderr.trim().slice(0, 400) || "no stderr"}`,
            ),
          );
      });
    });
  }

  async getModelRoles(): Promise<JsonValue> {
    const stdout = await this.runOmpConfigCli([
      "config",
      "get",
      "modelRoles",
      "--json",
    ]);
    try {
      const parsed = JSON.parse(stdout) as { value?: JsonValue };
      return isJsonObject(parsed.value) ? parsed.value : {};
    } catch {
      throw new Error("omp config get modelRoles returned invalid JSON");
    }
  }

  async setModelRoles(roles: JsonObject): Promise<JsonValue> {
    const record: Record<string, string> = {};
    for (const [role, value] of Object.entries(roles)) {
      if (typeof value === "string" && value.trim())
        record[role] = value.trim();
    }
    await this.runOmpConfigCli([
      "config",
      "set",
      "modelRoles",
      JSON.stringify(record),
    ]);
    return record;
  }



  async dispose(): Promise<void> {
    await this.control.close();
  }
}

async function sessionFileId(filePath: string): Promise<string | undefined> {
  try {
    const file = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      for (const line of buffer.toString("utf8", 0, bytesRead).split("\n")) {
        try {
          const entry: unknown = JSON.parse(line);
          if (
            isJsonObject(entry) &&
            entry.type === "session" &&
            typeof entry.id === "string"
          )
            return entry.id;
        } catch {
          /* 只读头部的未完成尾行不参与查找。 */
        }
      }
    } finally {
      await file.close();
    }
  } catch {
    /* 文件可能在扫描期间被删除。 */
  }
  return undefined;
}

function sessionIdentity(summary: SessionFileSummary): JsonObject {
  return { id: summary.id, cwd: summary.cwd, sessionFile: summary.path };
}

function sessionNotFound(sessionId: string): Error {
  return Object.assign(new Error(`session not found: ${sessionId}`), { code: "SESSION_NOT_FOUND" });
}

function toSessionInfo(summary: SessionFileSummary): JsonObject {
  return {
    id: summary.id,
    path: summary.path,
    cwd: summary.cwd,
    name: summary.name,
    firstMessage: summary.firstMessage,
    created: summary.created,
    modified: summary.modified,
    messageCount: summary.messageCount,
  };
}

function readLinesSync(filePath: string): string[] {
  try {
    return readFileSync(filePath, "utf8").split("\n");
  } catch {
    return [];
  }
}

function notFoundError(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" });
}

/**
 * 读子代理会话文件的消息条目（磁盘转录回填）。
 *
 * OMP 的子代理注册表是进程内的（RpcSubagentRegistry），终态 run 还会被
 * 删除——新拉起的 `omp --mode rpc` 进程对历史子会话文件一律报
 * "Unknown subagent session file"。转录本来就落盘在子会话 jsonl 里，
 * 直接读文件即可。安全约束：目标必须是原生 OMP 或 WebUI 托管 sessions
 * 根内的 .jsonl（realpath 归一后校验，与 deleteSession 同款防穿越）。
 */
async function childSessionPath(sessionFile: string): Promise<string> {
  const target = resolveUserPath(sessionFile);
  if (!target.endsWith(".jsonl")) throw notFoundError("session file not found");
  const root = path.resolve(
    isManagedSessionFile(target)
      ? managedSessionsRoot()
      : ompSessionRootFor(target),
  );
  let realRoot = root;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    /* sessions 根不存在时按原路径校验（后续 startsWith 必然失败） */
  }
  let realTarget: string;
  try {
    realTarget = await fs.realpath(target);
  } catch {
    throw notFoundError("session file not found");
  }
  const rootKey =
    process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const targetKey =
    process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  if (targetKey !== rootKey && !targetKey.startsWith(rootKey + path.sep)) {
    throw Object.assign(
      new Error("session file is outside the OMP session directory"),
      { code: "PATH_OUTSIDE_WORKSPACE" },
    );
  }
  return realTarget;
}

/** 以有界 UTF-8 字节页传送 JSONL，超大单行也能跨页无损续读。 */
export async function readChildSessionPage(
  sessionFile: string,
  fromByte = 0,
): Promise<JsonObject> {
  if (!Number.isSafeInteger(fromByte) || fromByte < 0) {
    throw Object.assign(new Error("invalid transcript byte cursor"), {
      code: "INVALID_REQUEST",
    });
  }
  const file = await fs.open(await childSessionPath(sessionFile), "r");
  try {
    const { size } = await file.stat();
    const reset = fromByte > size;
    const from = reset ? 0 : fromByte;
    const limit = 256 * 1024;
    const buffer = Buffer.alloc(Math.min(limit + 3, Math.max(0, size - from)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
    let end = Math.min(limit, bytesRead);
    if (bytesRead > end)
      while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
    let transcript: string;
    try {
      transcript = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, end),
      );
    } catch {
      throw Object.assign(
        new Error("invalid UTF-8 transcript cursor or content"),
        { code: "INVALID_REQUEST" },
      );
    }
    return {
      sessionFile,
      fromByte: from,
      nextByte: from + end,
      reset,
      hasMore: from + end < size,
      transcript,
    };
  } finally {
    await file.close();
  }
}

export async function readChildSessionPreviewPage(
  sessionFile: string,
  fromByte = 0,
  sync?: SubagentSyncRequest,
): Promise<JsonObject> {
  const filePath = await childSessionPath(sessionFile);
  const sessionId = await sessionFileId(filePath);
  return sync
    ? readSubagentSync(filePath, fromByte, sync, sessionId)
    : readSubagentPreview(filePath, fromByte, sessionId);
}

export async function readChildSessionMessages(
  sessionFile: string,
): Promise<JsonObject[]> {
  const messages: JsonObject[] = [];
  let fromByte = 0;
  let pending = "";
  for (;;) {
    const page = await readChildSessionPage(sessionFile, fromByte);
    pending += String(page.transcript);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    if (!page.hasMore && pending) {
      lines.push(pending);
      pending = "";
    }
    for (const line of lines) {
      try {
        const entry: unknown = JSON.parse(line);
        if (
          isJsonObject(entry) &&
          entry.type === "message" &&
          isJsonObject(entry.message)
        )
          messages.push(entry.message);
      } catch {
        /* 未落完的末行留给后续读取。 */
      }
    }
    if (!page.hasMore) return messages;
    fromByte = Number(page.nextByte);
  }
}

/**
 * 原生 leaf 解析沿用 pi-coding-agent 的 lX：记录的 activeLeafId 优先，其次记录自身。
 * session_exit 是退出时的生命周期尾注，不是会话节点：它接在退出时选中的 leaf 上，
 * 因此取父级作为 leaf。只跳过普通记录会让普通树跳转后冷恢复回到被撤销的分支。
 */
function entryLeafId(entry: JsonObject): string | null {
  if (typeof entry.activeLeafId === "string") return entry.activeLeafId;
  if (entry.activeLeafId === null) return null;
  if (entry.type === "custom" && entry.customType === "session_exit")
    return typeof entry.parentId === "string" ? entry.parentId : null;
  return typeof entry.id === "string" ? entry.id : null;
}

function activeBranchFromEntries(entries: JsonObject[]): JsonObject[] {
  const byId = new Map(
    entries.map((entry) => [
      typeof entry.id === "string" ? entry.id : "",
      entry,
    ]),
  );
  let leafId = entries.length > 0 ? entryLeafId(entries[entries.length - 1]!) : null;
  if (leafId === null || !byId.has(leafId)) {
    // activeLeafId 指向已不存在的记录时，退回最后一条自身落在树上的记录（原生 MPe 语义）。
    leafId = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const candidate = entryLeafId(entries[index]!);
      if (candidate !== null && byId.has(candidate)) {
        leafId = candidate;
        break;
      }
    }
  }
  let cursor: string | null = leafId;
  const pathEntries: JsonObject[] = [];
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    pathEntries.push(entry);
    cursor = typeof entry.parentId === "string" ? entry.parentId : null;
  }
  pathEntries.reverse();
  if (pathEntries.length === 0) return entries;
  return pathEntries;
}