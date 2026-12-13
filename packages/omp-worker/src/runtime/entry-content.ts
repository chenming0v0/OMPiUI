import { createHash } from "node:crypto"
import type { JsonObject } from "@ompiui/protocol"

type EncodedEntry = { text: string; etag: string; bytes: number }
const snapshots = new Map<string, EncodedEntry>()
const identities = new WeakMap<JsonObject, string>()
let retainedBytes = 0
type ProjectedEntry = JsonObject | (() => JsonObject)
const MAX_CONTENT_ENTRIES = 16
const MAX_CONTENT_BYTES = 64 * 1024 * 1024

/** Canonical JSON with sorted object keys, byte-identical to the previous
 * replacer-based sort, but written directly without rebuilding every node.
 * The old pipeline rebuilt each object via Object.fromEntries(sorted keys)
 * and let JSON.stringify apply JS property order (integer indices first in
 * numeric order), so keys are emitted in that same order here. */
function canonicalJsonText(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) as string;
  if (Array.isArray(value)) {
    let text = "[";
    for (let index = 0; index < value.length; index++) {
      if (index) text += ",";
      const item: unknown = value[index];
      text += item === undefined || typeof item === "function" || typeof item === "symbol"
        ? "null" : canonicalJsonText(item);
    }
    return text + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const indices: string[] = [];
  const rest: string[] = [];
  for (const key of keys) {
    if (/^(0|[1-9]\d*)$/.test(key) && Number(key) < 4294967295) indices.push(key);
    else rest.push(key);
  }
  indices.sort((a, b) => Number(a) - Number(b));
  let text = "{";
  let first = true;
  for (const key of [...indices, ...rest]) {
    const item: unknown = record[key];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
    if (!first) text += ",";
    first = false;
    text += JSON.stringify(key) + ":" + canonicalJsonText(item);
  }
  return text + "}";
}

function encoded(entry: JsonObject, projected: ProjectedEntry): EncodedEntry {
  const identity = identities.get(entry)
  const cached = identity ? snapshots.get(identity) : undefined
  if (cached) {
    snapshots.delete(identity!)
    snapshots.set(identity!, cached)
    return cached
  }
  const text = canonicalJsonText(typeof projected === "function" ? projected() : projected);
  const bytes = Buffer.byteLength(text)
  if (bytes > MAX_CONTENT_BYTES)
    throw Object.assign(new Error("entry content exceeds the read limit"), { code: "FILE_TOO_LARGE" })
  const value = { text, bytes, etag: createHash("sha256").update(text).digest("hex") }
  identities.set(entry, value.etag)
  const previous = snapshots.get(value.etag)
  snapshots.delete(value.etag)
  if (previous) retainedBytes -= previous.bytes
  snapshots.set(value.etag, value)
  retainedBytes += bytes
  for (const [key, item] of snapshots) {
    if (snapshots.size <= MAX_CONTENT_ENTRIES && retainedBytes <= MAX_CONTENT_BYTES) break
    snapshots.delete(key)
    retainedBytes -= item.bytes
  }
  return value
}

export function entryContentReference(entry: JsonObject, projected: JsonObject): JsonObject {
  const value = encoded(entry, projected)
  return {
    type: "ompiui.entry_ref", id: entry.id,
    parentId: entry.parentId ?? null, timestamp: entry.timestamp ?? "",
    contentRef: { etag: value.etag, totalChars: value.text.length },
  }
}

export function entryContentChunk(entry: JsonObject, projected: ProjectedEntry, offset: number, etag?: string): JsonObject {
  const value = encoded(entry, projected)
  if (etag && etag !== value.etag)
    throw Object.assign(new Error("entry changed during content read"), { code: "STALE_REVISION" })
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > value.text.length)
    throw Object.assign(new Error("invalid entry content offset"), { code: "INVALID_REQUEST" })
  let nextOffset = Math.min(value.text.length, offset + 256 * 1024)
  if (nextOffset < value.text.length && value.text.charCodeAt(nextOffset) >= 0xdc00 && value.text.charCodeAt(nextOffset) <= 0xdfff)
    nextOffset--
  return {
    entryId: entry.id, etag: value.etag, offset, nextOffset,
    totalChars: value.text.length, content: value.text.slice(offset, nextOffset),
    hasMore: nextOffset < value.text.length,
  }
}
