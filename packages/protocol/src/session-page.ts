import type { EventCursor } from "./envelope.js";
import type { JsonObject, JsonValue } from "./json.js";

export type SessionHead = {
  sdkVersion: string;
  revision: number;
  sessionFormatVersion?: number;
  header: JsonObject | null;
  leafId: string | null;
  entryCount: number;
  epoch: string;
};

export type SessionRedoPlan = {
  id: string;
  undoLeafId: string | null;
  checkpoints: string[];
  restored: number;
};

export type LiveMessage = {
  id: string;
  revision: number;
  phase: "streaming" | "persisting";
  message: JsonValue;
  complete?: boolean;
};

export const LIVE_TOOL_OUTPUT_MAX_BYTES = 256 * 1024;

export type LiveToolOutputSnapshot = {
  position: EventCursor;
  entries: { toolCallId: string; toolName: string; text: string }[];
};

export type BranchCheckpoint = {
  position: EventCursor;
  liveMessageOmitted?: boolean;
  liveMessage?: LiveMessage;
};

export type EntriesPage = {
  head: SessionHead;
  items: JsonObject[];
  checkpoint?: BranchCheckpoint;
  /** Verified native-entry → live-message aliases across persistence handoff. */
  stableEntryIds?: Record<string, string>;
  /** Projected assistant owners outside items; bounded by the same page byte budget.
   * Oversized owners use the ordinary entry-content reference/hydration contract. */
  toolOwners?: JsonObject[];
  /** Native result entry ID → native assistant entry ID, including referenced entries. */
  toolResultOwners?: Record<string, string>;
  beforeCursor?: string;
  hasMore: boolean;
  /** 运行时历史快照标识；只有持有该标识的客户端可以请求增量。 */
  syncCursor?: string;
  /** 存在时 items 仅含相对该快照新增的条目。 */
  deltaFrom?: string;
  /** Full-page fallback whose immutable native prefix still matches this sync baseline.
   * Unlike deltaFrom, items are a bounded full page; clients must also check overlap. */
  continuationFrom?: string;
};

export type BranchSyncRequest = {
  syncCursor?: string;
  includeLiveMessage?: boolean;
  /** 客户端已加载历史的最早条目，用于刷新向前分页游标。 */
  beforeId?: string;
};

/**
 * Global session activity status (sessions.activity channel, server stream).
 * 首次订阅发送全量快照；后续 delta 仅包含变化项及 removed 中的空闲会话。
 */
export type SessionActivityStatus =
  | { type: "busy" }
  | { type: "compacting" }
  | { type: "retry"; attempt: number; message: string; next: number };

export type SessionsActivitySnapshot = {
  sessions: Record<string, SessionActivityStatus>;
  delta?: boolean;
  removed?: string[];
};
