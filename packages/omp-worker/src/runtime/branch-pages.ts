import { randomUUID } from "node:crypto";
import type {
  BranchCheckpoint,
  BranchSyncRequest,
  EntriesPage,
  JsonObject,
  SessionHead,
} from "@ompiui/protocol";
import {
  beforeEntryCursor,
  entriesPageFromEntries,
  projectPageEntry,
  type HistorySnapshot,
} from "./pagination.js";
import { pageToolMetadata, pageToolOwnerSources } from "./tool-owners.js";
import { entryContentReference } from "./entry-content.js";

type PageOptions = BranchSyncRequest & {
  cursor?: string;
  limit: number;
  maxBytes: number;
  checkpoint?: BranchCheckpoint;
  stableEntryIds?: Record<string, string>;
  snapshot?: HistorySnapshot;
};

/** 原生历史可追加或原地清理；条目对象替换后自动退回完整分页。 */
export class BranchPageReader<T extends { id: string }> {
  // 少量快照支持多个页面同时读取；只保留条目引用，不复制正文。
  private readonly snapshots = new Map<string, readonly T[]>();

  clear(): void {
    this.snapshots.clear();
  }

  read(
    head: SessionHead,
    entries: readonly T[],
    options: PageOptions,
    serialize: (entry: T) => JsonObject,
  ): EntriesPage {
    options = {
      ...options,
      limit: Math.min(options.limit, 200),
      maxBytes: Math.min(options.maxBytes, 4 * 1024 * 1024),
    };
    if (options.beforeId && !options.syncCursor && !options.cursor) {
      return entriesPageFromEntries(
        head,
        entries,
        { ...options, cursor: beforeEntryCursor(head, options.beforeId) },
        serialize,
      );
    }
    if (options.cursor)
      return entriesPageFromEntries(head, entries, options, serialize);

    const snapshot = Object.is(options.snapshot?.entries, entries) ? options.snapshot : undefined;
    const previous = options.syncCursor
      ? this.snapshots.get(options.syncCursor)
      : undefined;
    const extendsPrevious =
      previous &&
      previous.length <= entries.length &&
      (previous === entries || previous.every((entry, index) => entry === entries[index]));
    const before = options.beforeId
      ? snapshot?.indexOf(options.beforeId) ?? entries.findIndex((entry) => entry.id === options.beforeId)
      : 0;
    const canAppend =
      extendsPrevious &&
      before >= 0 &&
      (previous.length === 0 ||
        (Boolean(options.beforeId) && before < previous.length));

    let syncCursor = [...this.snapshots].find(
      ([, snapshot]) =>
        snapshot.length === entries.length &&
        (snapshot === entries || snapshot.every((entry, index) => entry === entries[index])),
    )?.[0];
    syncCursor ??= randomUUID();

    if (canAppend && entries.length - previous.length <= options.limit) {
      const added = entries.slice(previous.length);
      const metadata = pageToolMetadata(
        new Set(added.map(entry => entry.id)),
        snapshot?.ownerSources(previous.length, entries.length)
          ?? pageToolOwnerSources(entries, previous.length, entries.length, serialize),
        source => {
          const { item: owner, bytes } = projectPageEntry(source, head, snapshot);
          return bytes > options.maxBytes / 4
            ? entryContentReference(source, owner) : owner;
        },
        options.stableEntryIds,
      );
      const page: EntriesPage = {
        head,
        items: [],
        ...metadata,
        checkpoint: options.checkpoint,
        beforeCursor:
          before > 0 ? beforeEntryCursor(head, entries[before]!.id) : undefined,
        hasMore: before > 0,
        syncCursor,
        deltaFrom: options.syncCursor,
      };
      // Include the complete envelope once, then only each projected body and
      // its array separator. An oversized append falls back without encoding it twice.
      let bytes = Buffer.byteLength(JSON.stringify(page), "utf8");
      for (const entry of added) {
        const projected = projectPageEntry(serialize(entry), head, snapshot);
        bytes += projected.bytes + (page.items.length ? 1 : 0);
        if (bytes > options.maxBytes) break;
        page.items.push(projected.item);
      }
      if (bytes <= options.maxBytes) {
        this.remember(syncCursor, entries);
        return page;
      }
    }

    // A full fallback still proves append continuity, but may not overlap the client.
    const continuationFrom = canAppend ? options.syncCursor : undefined;
    const envelope = { syncCursor, continuationFrom };
    const renewedCursor = canAppend && before > 0
      ? beforeEntryCursor(head, entries[before]!.id) : undefined;
    const overhead = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 1 +
      (renewedCursor ? Buffer.byteLength(JSON.stringify({ beforeCursor: renewedCursor }), "utf8") : 0);
    const page = entriesPageFromEntries(
      head,
      entries,
      { ...options, maxBytes: options.maxBytes - overhead },
      serialize,
    );
    // Only a contiguous fallback can preserve the client's older history window.
    if (canAppend && previous.length && page.items.some(item => item.id === previous.at(-1)!.id) &&
      (snapshot?.indexOf(String(page.items[0]?.id)) ?? entries.findIndex(entry => entry.id === page.items[0]?.id)) > before) {
      page.beforeCursor = renewedCursor;
      page.hasMore = before > 0;
    }
    this.remember(syncCursor, entries);
    return { ...page, ...envelope };
  }

  private remember(cursor: string, entries: readonly T[]): void {
    this.snapshots.delete(cursor);
    this.snapshots.set(cursor, Object.isFrozen(entries) ? entries : [...entries]);
    if (this.snapshots.size > 4)
      this.snapshots.delete(this.snapshots.keys().next().value!);
  }
}
