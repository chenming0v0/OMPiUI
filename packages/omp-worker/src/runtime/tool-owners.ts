import type { EntriesPage, JsonObject } from "@ompiui/protocol";
import { isJsonObject } from "@ompiui/protocol";

type ToolOwner = { index: number; part: number };

/** Build once per immutable branch, never across branches. A result keeps the
 * closest preceding call even when a later assistant reuses the call ID. */
export function indexToolOwners(entries: readonly JsonObject[]) {
  const calls = new Map<string, ToolOwner>();
  const owners = new Map<number, ToolOwner>();
  for (let index = 0; index < entries.length; index++) {
    const message = entries[index]!.message;
    if (!isJsonObject(message)) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (let part = message.content.length - 1; part >= 0; part--) {
        const call = message.content[part];
        if (isJsonObject(call) && call.type === "toolCall" && typeof call.id === "string")
          calls.set(call.id, { index, part });
      }
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const owner = calls.get(message.toolCallId);
      if (owner) owners.set(index, owner);
    }
  }
  return (start: number, end: number): Map<string, JsonObject> => {
    const results: { id: string; owner: ToolOwner }[] = [];
    for (let index = end - 1; index >= start; index--) {
      const owner = owners.get(index);
      const id = entries[index]!.id;
      if (owner && typeof id === "string") results.push({ id, owner });
    }
    // Preserve the reverse scan's order: newest assistant, then call order.
    results.sort((a, b) => b.owner.index - a.owner.index || a.owner.part - b.owner.part);
    const sources = new Map<string, JsonObject>();
    for (const { id, owner } of results) sources.set(id, entries[owner.index]!);
    return sources;
  };
}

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
