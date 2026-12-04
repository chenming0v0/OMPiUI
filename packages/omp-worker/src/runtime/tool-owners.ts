import type { EntriesPage, JsonObject } from "@ompiui/protocol";
import { isJsonObject } from "@ompiui/protocol";

/** Resolve only this page's results, retaining at most one owner per result.
 * Scan backwards so a reused call ID never binds to a later assistant. */
export function pageToolOwnerSources<T>(
  entries: readonly T[], start: number, end: number,
  serialize: (entry: T) => JsonObject,
): Map<string, JsonObject> {
  const owners = new Map<string, JsonObject>();
  const pending = new Map<string, string[]>();
  if (start >= end) return owners;
  for (let index = end - 1; index >= 0; index--) {
    const entry = serialize(entries[index]!);
    const message = entry.message;
    if (isJsonObject(message)) {
      if (index >= start && message.role === "toolResult" &&
        typeof entry.id === "string" && typeof message.toolCallId === "string") {
        const results = pending.get(message.toolCallId) ?? [];
        results.push(entry.id);
        pending.set(message.toolCallId, results);
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!isJsonObject(part) || part.type !== "toolCall" || typeof part.id !== "string") continue;
          const results = pending.get(part.id);
          if (!results) continue;
          for (const id of results) owners.set(id, entry);
          pending.delete(part.id);
        }
      }
    }
    if (index <= start && !pending.size) break;
  }
  return owners;
}

export type PageToolMetadata = Pick<EntriesPage, "toolOwners" | "toolResultOwners" | "stableEntryIds">;

/** Owners are metadata, not timeline items or pagination anchors. */
export function pageToolMetadata(
  ids: ReadonlySet<string>, sources: ReadonlyMap<string, JsonObject>,
  project: (entry: JsonObject) => JsonObject,
  stableEntryIds?: Record<string, string>,
): PageToolMetadata {
  const owners = new Map<string, JsonObject>();
  const associations: [string, string][] = [];
  for (const [id, source] of sources) {
    if (!ids.has(id) || typeof source.id !== "string") continue;
    associations.push([id, source.id]);
    if (!ids.has(source.id) && !owners.has(source.id)) owners.set(source.id, project(source));
  }
  const aliases = stableEntryIds
    ? Object.entries(stableEntryIds).filter(([id]) => ids.has(id) || owners.has(id))
    : [];
  return {
    ...(owners.size ? { toolOwners: [...owners.values()].reverse() } : {}),
    ...(associations.length ? { toolResultOwners: Object.fromEntries(associations) } : {}),
    ...(aliases.length ? { stableEntryIds: Object.fromEntries(aliases) } : {}),
  };
}
