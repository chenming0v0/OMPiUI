import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { EventCursor, JsonObject, JsonValue } from "@ompiui/protocol";
import type {
  BranchCheckpoint,
  EntriesPage,
  LiveMessage,
  SessionHead,
} from "@ompiui/protocol";
import { entryContentReference } from "./entry-content.js";
import { indexToolOwners, pageToolMetadata, pageToolOwnerSources, type PageToolMetadata } from "./tool-owners.js";
import { closeSync, openSync, readSync, fstatSync } from "node:fs";
import path from "node:path";
import { nativeOmpSessionsRoot } from "../omp/omp-directories.js";

export type { BranchCheckpoint, EntriesPage, LiveMessage, SessionHead };

type NativeCursor = { v: 1; epoch: string; beforeId: string };

type ProjectedEntry = { item: JsonObject; bytes: number };

/** Native records are replaced on edit. Only these private, copy-on-write
 * arrays opt into indexing. Generic serializers and mutable callers stay uncached. */
export class HistorySnapshot<T extends JsonObject = JsonObject> {
  readonly entries: readonly T[];
  private positions?: Map<string, number>;
  private duplicates?: Map<string, number>;
  private owners?: ReturnType<typeof indexToolOwners>;
  private readOwners = false;
  private readonly projections = new WeakMap<JsonObject, ProjectedEntry & { sessionId: JsonValue | undefined }>();

  constructor(entries: readonly T[]) {
    this.entries = Object.isFrozen(entries) ? entries : Object.freeze([...entries]);
  }

  indexOf(id: string, last = false): number {
    if (!this.positions) {
      this.positions = new Map();
      for (let index = 0; index < this.entries.length; index++) {
        const key = this.entries[index]!.id;
        if (typeof key !== "string") continue;
        // Cursors and hydration use the first match, native ancestry the last.
        if (this.positions.has(key)) (this.duplicates ??= new Map()).set(key, index);
        else this.positions.set(key, index);
      }
    }
    return (last ? this.duplicates?.get(id) : undefined) ?? this.positions.get(id) ?? -1;
  }

  ownerSources(start: number, end: number): Map<string, JsonObject> {
    if (start >= end) return new Map();
    // A cold preview or a single live append only needs the tail. Defer the
    // whole-branch index until pagination actually reuses this snapshot.
    if (!this.readOwners) {
      this.readOwners = true;
      return pageToolOwnerSources(this.entries, start, end, entry => entry);
    }
    this.owners ??= indexToolOwners(this.entries);
    return this.owners(start, end);
  }

  project(source: JsonObject, head: SessionHead): ProjectedEntry {
    // Only the session ID contributes to attachment projection. Limits, live
    // checkpoints and stable aliases are applied afresh by each page builder.
    const sessionId = head.header?.id;
    const cached = this.projections.get(source);
    if (cached && cached.sessionId === sessionId) {
      this.projections.delete(source);
      this.projections.set(source, cached);
      return cached;
    }
    const item = projectEntryAttachments(source, head);
    // Native records are replaced, never edited in place; freeze shared values
    // so projected cache entries cannot expose mutable aliases to the history.
    freezeJson(item);
    const projected = { sessionId, item, bytes: Buffer.byteLength(JSON.stringify(item)) };
    this.projections.set(source, projected);
    return projected;
  }
}

export function freezeJson(value: JsonValue | undefined): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
  } else {
    for (const key of Object.keys(value)) freezeJson(value[key]);
  }
}

export function projectPageEntry(source: JsonObject, head: SessionHead, snapshot?: HistorySnapshot): ProjectedEntry {
  if (snapshot) return snapshot.project(source, head);
  const item = projectEntryAttachments(source, head);
  return { item, bytes: Buffer.byteLength(JSON.stringify(item)) };
}

type PageOptions = {
  cursor?: string;
  limit: number;
  maxBytes: number;
  checkpoint?: BranchCheckpoint;
  stableEntryIds?: Record<string, string>;
  snapshot?: HistorySnapshot;
};

/**
 * 光标 HMAC 密钥。优先用服务端注入的持久化密钥（OMPIUI_CURSOR_SECRET），
 * 这样 worker 进程重启（空闲回收后重新 attach）后旧光标依然有效；
 * 没有注入时退回每进程随机密钥（独立运行场景）。
 */
const cursorSecret = resolveCursorSecret();

function resolveCursorSecret(): Buffer {
  const configured = process.env.OMPIUI_CURSOR_SECRET?.trim();
  if (configured) {
    const decoded = Buffer.from(configured, "base64url");
    if (decoded.length >= 32) return decoded.subarray(0, 32);
  }
  return randomBytes(32);
}

export function sessionHeadFromParts(
  parts: Omit<SessionHead, "epoch">,
  epochSeed: unknown = parts.header,
): SessionHead {
  return {
    ...parts,
    epoch: createHash("sha256")
      .update(JSON.stringify(epochSeed))
      .digest("base64url")
      .slice(0, 22),
  };
}

export function entriesPageFromEntries<T>(
  head: SessionHead,
  entries: readonly T[],
  options: PageOptions,
  serialize: (entry: T) => JsonObject,
): EntriesPage {
  try {
    return buildEntriesPage(head, entries, options, serialize);
  } catch (error) {
    if (!options.checkpoint?.liveMessage || !error || typeof error !== "object" ||
      !("code" in error) || error.code !== "FILE_TOO_LARGE") throw error;
    return buildEntriesPage(head, entries, {
      ...options,
      checkpoint: { ...options.checkpoint, liveMessage: undefined, liveMessageOmitted: true },
    }, serialize);
  }
}

function buildEntriesPage<T>(
  head: SessionHead,
  entries: readonly T[],
  options: PageOptions,
  serialize: (entry: T) => JsonObject,
): EntriesPage {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 1
  ) {
    throw Object.assign(new Error("invalid page limits"), {
      code: "INVALID_REQUEST",
    });
  }
  options = {
    ...options,
    limit: Math.min(options.limit, 200),
    maxBytes: Math.min(options.maxBytes, 4 * 1024 * 1024),
  };
  const decoded = options.cursor ? decodeCursor(options.cursor) : undefined;
  if (decoded && decoded.epoch !== head.epoch)
    throw staleCursor("cursor belongs to another session epoch");
  const snapshot = Object.is(options.snapshot?.entries, entries) ? options.snapshot : undefined;
  const before = decoded
    ? snapshot?.indexOf(decoded.beforeId) ?? entries.findIndex((entry) => entryIdOf(entry) === decoded.beforeId)
    : entries.length;
  if (before < 0)
    throw staleCursor("cursor anchor is no longer in the session");
  const emptyPage = {
    head,
    items: [],
    checkpoint: options.checkpoint,
    hasMore: before > 0,
  };
  const fixedBytes = Buffer.byteLength(JSON.stringify(emptyPage), "utf8");
  if (fixedBytes > options.maxBytes) {
    throw Object.assign(new Error("page metadata exceeds the byte limit"), {
      code: "FILE_TOO_LARGE",
    });
  }
  const selected: JsonObject[] = [];
  const selectedIds = new Set<string>();
  const ownerStart = Math.max(0, before - options.limit);
  const ownerSources = snapshot?.ownerSources(ownerStart, before)
    ?? pageToolOwnerSources(entries, ownerStart, before, serialize);
  const projectedOwners = new Map<string, { owner: JsonObject; bytes: number }>();
  const projectOwnerEntry = (source: JsonObject): { owner: JsonObject; bytes: number } => {
    const id = String(source.id);
    let projected = projectedOwners.get(id);
    if (!projected) {
      let { item: owner, bytes } = projectPageEntry(source, head, snapshot);
      // Keep room for the result and envelope without dropping the owner's identity.
      if (bytes > options.maxBytes / 4) {
        owner = entryContentReference(source, owner);
        bytes = Buffer.byteLength(JSON.stringify(owner));
      }
      projected = { owner, bytes };
      projectedOwners.set(id, projected);
    }
    return projected;
  };
  const projectOwner = (source: JsonObject): JsonObject => projectOwnerEntry(source).owner;
  // Exact incremental accounting for the JSON size of the page tool metadata.
  // Associations and aliases only activate while walking backwards; an owner
  // activates when its selected result needs it and deactivates when the
  // owner itself enters the page. Final metadata is assembled once below.
  const TOOL_OWNERS_PREFIX = '"toolOwners":['.length;
  const TOOL_RESULT_OWNERS_PREFIX = '"toolResultOwners":{'.length;
  const STABLE_ENTRY_IDS_PREFIX = '"stableEntryIds":{'.length;
  const metadataPartBytes = (count: number, entryBytes: number, prefixBytes: number): number =>
    count ? prefixBytes + entryBytes + (count - 1) + 1 : 0;
  const activeAssociations = new Set<string>();
  const activeOwners = new Map<string, number>();
  const activeAliases = new Set<string>();
  let assocEntryBytes = 0;
  let ownerJsonBytes = 0;
  let aliasEntryBytes = 0;
  const resultsByOwner = new Map<string, string[]>();
  for (const [resultId, source] of ownerSources) {
    if (typeof source.id !== "string") continue;
    const list = resultsByOwner.get(source.id);
    if (list) list.push(resultId);
    else resultsByOwner.set(source.id, [resultId]);
  }
  let itemsBytes = 0;
  let index = before - 1;
  while (index >= 0 && selected.length < options.limit) {
    const source = serialize(entries[index]!);
    let { item, bytes: itemBytes } = projectPageEntry(source, head, snapshot);
    if (typeof item.id !== "string") {
      throw Object.assign(new Error("Pi session entry id is not a string"), {
        code: "NATIVE_DATA_NOT_JSON",
      });
    }
    const referenced = itemBytes > 4 * 1024 * 1024 - 64 * 1024;
    if (referenced) {
      if (selected.length) break;
      item = entryContentReference(source, item);
      itemBytes = Buffer.byteLength(JSON.stringify(item));
    }
    // base64url 的长度可直接计量；最终页才计算一次 HMAC。
    const cursorPayloadBytes =
      index > 0
        ? Buffer.byteLength(
            JSON.stringify({ v: 1, epoch: head.epoch, beforeId: item.id }),
          )
        : 0;
    const cursorLength = Math.ceil((cursorPayloadBytes * 4) / 3) + 44;
    // base64url and the signature use unescaped ASCII. The last page
    // replaces true with false (one extra byte) and has no cursor.
    const cursorBytes = index > 0 ? ',"beforeCursor":""'.length + cursorLength : 1;
    // A normal native task aggregate can exceed the requested 128 KiB page
    // while remaining well below the absolute entry limit. Reference that
    // entry instead of stopping after a newer final message and losing its
    // owner/results from the refreshed window. Count metadata and cursor too.
    if (!referenced && itemBytes + fixedBytes + cursorBytes > options.maxBytes) {
      item = entryContentReference(source, item);
      itemBytes = Buffer.byteLength(JSON.stringify(item));
    }
    selectedIds.add(String(item.id));
    // A new (older) item may match a result whose owner sits at the boundary,
    // and may itself be the owner of already-selected newer results.
    let addedAssocBytes = 0;
    let addedOwnerBytes = 0;
    let addedAliasBytes = 0;
    const resultOwnerId = ownerSources.get(String(item.id));
    if (resultOwnerId !== undefined && typeof resultOwnerId.id === "string"
      && !activeAssociations.has(String(item.id))) {
      activeAssociations.add(String(item.id));
      addedAssocBytes = Buffer.byteLength(JSON.stringify(String(item.id)))
        + 1 + Buffer.byteLength(JSON.stringify(resultOwnerId.id));
      assocEntryBytes += addedAssocBytes;
      if (!item.id || item.id !== resultOwnerId.id) {
        const ownerKey = resultOwnerId.id;
        if (!activeOwners.has(ownerKey)) {
          const ownerBytes = projectOwnerEntry(resultOwnerId).bytes;
          activeOwners.set(ownerKey, ownerBytes);
          addedOwnerBytes = ownerBytes;
          ownerJsonBytes += ownerBytes;
        }
      }
    }
    for (const resultId of resultsByOwner.get(String(item.id)) ?? []) {
      if (!selectedIds.has(resultId) || activeAssociations.has(resultId))
        continue;
      activeAssociations.add(resultId);
      const entryBytes = Buffer.byteLength(JSON.stringify(resultId))
        + 1 + Buffer.byteLength(JSON.stringify(String(item.id)));
      addedAssocBytes += entryBytes;
      assocEntryBytes += entryBytes;
    }
    const stableTarget = options.stableEntryIds?.[String(item.id)];
    if (stableTarget !== undefined && !activeAliases.has(String(item.id))) {
      activeAliases.add(String(item.id));
      addedAliasBytes = Buffer.byteLength(JSON.stringify(String(item.id)))
        + 1 + Buffer.byteLength(JSON.stringify(stableTarget));
      aliasEntryBytes += addedAliasBytes;
    }
    // Deactivations: this item may itself be a previously listed owner, and
    // the alias of a newly activated owner starts counting too.
    if (activeOwners.has(String(item.id))) {
      ownerJsonBytes -= activeOwners.get(String(item.id))!;
      activeOwners.delete(String(item.id));
    }
    if (resultOwnerId && typeof resultOwnerId.id === "string") {
      const ownerAlias = options.stableEntryIds?.[resultOwnerId.id];
      if (ownerAlias !== undefined && activeOwners.has(resultOwnerId.id)
        && !activeAliases.has(resultOwnerId.id)) {
        activeAliases.add(resultOwnerId.id);
        const ownerAliasBytes = Buffer.byteLength(JSON.stringify(resultOwnerId.id))
          + 1 + Buffer.byteLength(JSON.stringify(ownerAlias));
        addedAliasBytes += ownerAliasBytes;
        aliasEntryBytes += ownerAliasBytes;
      }
    }
    const metadataFieldCount = (activeOwners.size ? 1 : 0)
      + (activeAssociations.size ? 1 : 0) + (activeAliases.size ? 1 : 0);
    const metadataBytes =
      metadataPartBytes(activeOwners.size, ownerJsonBytes, TOOL_OWNERS_PREFIX)
      + metadataPartBytes(activeAssociations.size, assocEntryBytes, TOOL_RESULT_OWNERS_PREFIX)
      + metadataPartBytes(activeAliases.size, aliasEntryBytes, STABLE_ENTRY_IDS_PREFIX)
      + Math.max(0, metadataFieldCount - 1);
    let candidateBytes =
      fixedBytes +
      itemsBytes +
      itemBytes +
      (selected.length ? 1 : 0) +
      cursorBytes + (metadataBytes ? metadataBytes + 1 : 0);
    if (candidateBytes > options.maxBytes && !selected.length && item.type !== "ompiui.entry_ref") {
      item = entryContentReference(source, item);
      const referenceBytes = Buffer.byteLength(JSON.stringify(item));
      candidateBytes += referenceBytes - itemBytes;
      itemBytes = referenceBytes;
    }
    if (candidateBytes > options.maxBytes) {
      if (!selected.length)
        throw Object.assign(new Error("entry exceeds the page byte limit"), {
          code: "FILE_TOO_LARGE",
        });
      // The final metadata below is assembled from selected ids only, so a
      // rejected candidate needs no rollback beyond its id.
      selectedIds.delete(String(item.id));
      break;
    }
    selected.push(item);
    itemsBytes += itemBytes + (selected.length > 1 ? 1 : 0);
    index -= 1;
    if (referenced) break;
  }
  const start = index + 1;
  // Assemble from the selected ids only; a budget-rejected candidate must
  // never leak into the returned metadata.
  const metadata: PageToolMetadata = pageToolMetadata(
    new Set(selected.map(item => String(item.id))), ownerSources, projectOwner, options.stableEntryIds);
  selected.reverse();
  return {
    head,
    items: selected,
    ...metadata,
    checkpoint: options.checkpoint,
    beforeCursor:
      start > 0 && selected[0]
        ? encodeCursor({
            v: 1,
            epoch: head.epoch,
            beforeId: String(selected[0].id),
          })
        : undefined,
    hasMore: start > 0,
  };
}

export function projectEntryAttachments(entry: JsonObject, head: SessionHead): JsonObject {
  const message = asRecord(entry.message);
  let changed = false;
  let attachmentEpoch: string | undefined;
  const project = (value: JsonValue, blockIndex: number, source: "content" | "details"): JsonValue => {
    const block = asRecord(value);
    if (typeof block.data !== "string" || !isImageBlock(block) ||
      (!block.data.startsWith("blob:sha256:") && block.data.length <= 64 * 1024)) return value;
    changed = true;
    const hash = /^blob:sha256:([a-f0-9]{64})$/.exec(block.data)?.[1];
    // Content references survive later appends and cache eviction; page epochs do not.
    attachmentEpoch ??= sessionHeadFromParts(head, [head.header?.id, entry.id]).epoch;
    return { ...block, data: "", attachment: { sessionId: head.header?.id, entryId: entry.id, blockIndex, source, epoch: attachmentEpoch, etag: hash ? `"${hash}"` : imageEtag(block) } };
  };
  // Content blocks share structure when nothing in the block changes.
  let content = message.content;
  if (Array.isArray(message.content)) {
    let next: JsonValue[] | undefined;
    for (let index = 0; index < message.content.length; index++) {
      const block = message.content[index]!;
      const projected = project(block, index, "content");
      if (projected !== block) {
        next ??= message.content.slice(0, index);
        next.push(projected);
      } else if (next) next.push(block);
    }
    if (next) content = next;
  }
  let detailIndex = 0;
  const projectDetails = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) {
      let next: JsonValue[] | undefined;
      for (let index = 0; index < value.length; index++) {
        const child = projectDetails(value[index]!);
        if (child !== value[index]) {
          next ??= value.slice(0, index);
          next.push(child);
        } else if (next) next.push(child);
      }
      return next ?? value;
    }
    if (!value || typeof value !== "object") return value;
    if (isImageBlock(value)) return project(value, detailIndex++, "details");
    let next: JsonObject | undefined;
    for (const [key, child] of Object.entries(value)) {
      const projected = child === undefined ? undefined : projectDetails(child);
      if (projected !== child) {
        next ??= { ...value };
        next[key] = projected;
      } else if (next) next[key] = child;
    }
    return next ?? value;
  };
  const details = message.details === undefined ? undefined : projectDetails(message.details);
  return changed ? { ...entry, message: { ...message, content, ...(details === undefined ? {} : { details }) } } : entry;
}

function isImageBlock(value: JsonObject): boolean {
  return typeof value.data === "string" && typeof value.mimeType === "string" &&
    (value.type === "image" || value.mimeType.startsWith("image/"));
}

function detailImage(value: JsonValue | undefined, index: number): JsonObject | undefined {
  let seen = 0;
  const visit = (node: JsonValue | undefined): JsonObject | undefined => {
    if (!node || typeof node !== "object") return;
    if (!Array.isArray(node) && isImageBlock(node)) return seen++ === index ? node : undefined;
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      const found = visit(child);
      if (found) return found;
    }
  };
  return visit(value);
}

export function imageAttachmentFromEntry(
  entry: JsonObject,
  blockIndex: number,
  offset = 0,
  source: "content" | "details" = "content",
): JsonObject {
  if (source !== 'content' && source !== 'details') throw Object.assign(new Error('invalid attachment source'), { code: 'INVALID_REQUEST' });
  const message = asRecord(entry.message);
  const block = source === "details" ? detailImage(message.details, blockIndex)
    : Array.isArray(message.content) ? asRecord(message.content[blockIndex]) : undefined;
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0 || !block || !isImageBlock(block)) throw notFound("image block not found");
  const data = String(block.data);
  const hash = /^blob:sha256:([a-f0-9]{64})$/.exec(data)?.[1];
  if (data.startsWith("blob:sha256:") && !hash) throw notFound("invalid image blob reference");
  let descriptor: number | undefined;
  try {
    if (hash) {
      try { descriptor = openSync(path.join(path.dirname(nativeOmpSessionsRoot()), "blobs", hash), "r"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound("image blob not found");
        throw error;
      }
    }
    const stat = descriptor === undefined ? undefined : fstatSync(descriptor);
    if (stat && !stat.isFile()) throw notFound("image blob is not a file");
    const size = stat?.size;
    const totalChars = size === undefined ? data.length : Math.ceil(size / 3) * 4;
    if (!Number.isSafeInteger(totalChars) || totalChars > 64 * 1024 * 1024) {
      throw Object.assign(new Error("Image exceeds 64 MiB preview limit"), { code: "FILE_TOO_LARGE" });
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalChars || offset % 4 !== 0) {
      throw Object.assign(new Error("invalid attachment offset"), { code: "INVALID_REQUEST" });
    }
    const nextOffset = Math.min(totalChars, offset + 256 * 1024);
    let chunk: string;
    if (descriptor === undefined) chunk = data.slice(offset, nextOffset);
    else {
      const byteOffset = offset / 4 * 3;
      const bytes = Buffer.allocUnsafe(Math.max(0, Math.min(size! - byteOffset, (nextOffset - offset) / 4 * 3)));
      let read = 0;
      while (read < bytes.length) {
        const count = readSync(descriptor, bytes, read, bytes.length - read, byteOffset + read);
        if (count === 0) throw notFound("image blob was truncated while reading");
        read += count;
      }
      chunk = bytes.toString("base64");
    }
    const revision = stat ? JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]) : undefined;
    if (descriptor !== undefined) {
      const after = fstatSync(descriptor);
      if (revision !== JSON.stringify([after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs])) throw notFound("image blob changed while reading");
    }
    return { mimeType: String(block.mimeType), data: chunk, etag: hash ? `"${hash}"` : imageEtag(block), ...(revision ? { revision } : {}), nextOffset, totalChars, hasMore: nextOffset < totalChars };
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

const imageEtags = new WeakMap<JsonObject, string>();
function imageEtag(block: JsonObject): string {
  let etag = imageEtags.get(block);
  if (!etag) {
    etag = `"${createHash("sha256").update(String(block.data)).digest("hex")}"`;
    imageEtags.set(block, etag);
  }
  return etag;
}

export function beforeEntryCursor(head: SessionHead, beforeId: string): string {
  return encodeCursor({ v: 1, epoch: head.epoch, beforeId });
}

function encodeCursor(cursor: NativeCursor): string {
  const payload = Buffer.from(JSON.stringify(cursor), "utf8").toString(
    "base64url",
  );
  const signature = createHmac("sha256", cursorSecret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function decodeCursor(cursor: string): NativeCursor {
  try {
    const [payload, signature] = cursor.split(".");
    if (!payload || !signature) throw new Error("bad cursor");
    const expected = createHmac("sha256", cursorSecret)
      .update(payload)
      .digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new Error("bad cursor");
    const value = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Partial<NativeCursor>;
    if (
      value.v !== 1 ||
      typeof value.epoch !== "string" ||
      typeof value.beforeId !== "string"
    )
      throw new Error("bad cursor");
    return value as NativeCursor;
  } catch {
    throw Object.assign(new Error("invalid pagination cursor"), {
      code: "INVALID_REQUEST",
    });
  }
}

function asRecord(value: JsonValue | undefined): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function entryIdOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function staleCursor(message: string): Error {
  return Object.assign(new Error(message), { code: "STALE_CURSOR" });
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" });
}
