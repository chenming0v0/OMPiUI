import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonObject } from "@ompiui/protocol";
import { BranchPageReader } from "./branch-pages.js";
import { beforeEntryCursor, entriesPageFromEntries, projectEntryAttachments, sessionHeadFromParts } from "./pagination.js";
import { entryContentChunk, entryContentReference } from "./entry-content.js";

const limits = { limit: 100, maxBytes: 128 * 1024 };
const identity = (entry: JsonObject) => entry;
const head = (entries: JsonObject[]) => sessionHeadFromParts({
  sdkVersion: "test", revision: entries.length, header: { id: "ownership" },
  leafId: String(entries.at(-1)?.id), entryCount: entries.length,
});
function history(): JsonObject[] {
  return [
    { id: "older", type: "message", message: { role: "user", content: "inspect the repository" } },
    { id: "5755a190", type: "message", parentId: "older", message: { role: "assistant", content:
      ["todo", "read", "read", "read", "bash"].map((name, index) => ({
        type: "toolCall", id: `call-${index}`, name, arguments: { path: `file-${index}.ts` },
      })) } },
    ...Array.from({ length: 5 }, (_, index) => ({
      id: `result-${index}`, type: "message", parentId: index ? `result-${index - 1}` : "5755a190",
      message: { role: "toolResult", toolCallId: `call-${index}`, toolName: index === 4 ? "bash" : "read",
        isError: index === 4, content: [{ type: "text", text: `${index}:` + "native output\n".repeat(1800) }],
        details: { marker: index } },
    })),
    { id: "later", type: "message", parentId: "result-4", message: { role: "assistant", content: [{ type: "text", text: "later prose\n".repeat(4500) }] } },
  ];
}

describe("bounded cross-page tool ownership (#515)", () => {
  it("keeps a real-scale five-call group across a 128 KiB boundary without modifying source history", () => {
    const entries = history();
    const native = JSON.stringify(entries);
    const aliases = { "5755a190": "msg-8", unrelated: "not-visible" };
    const page = entriesPageFromEntries(head(entries), entries, { ...limits, stableEntryIds: aliases }, identity);
    assert.ok(!page.items.some(entry => entry.id === "5755a190"));
    assert.ok(page.items.some(entry => entry.id === "result-4"));
    assert.deepEqual(page.toolOwners, [entries[1]]);
    assert.deepEqual(page.stableEntryIds, { "5755a190": "msg-8" });
    for (const item of page.items.filter(entry => String(entry.id).startsWith("result-")))
      assert.equal(page.toolResultOwners?.[String(item.id)], "5755a190");
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= limits.maxBytes);
    assert.ok(page.items.length <= limits.limit);
    const older = entriesPageFromEntries(head(entries), entries, { ...limits, cursor: page.beforeCursor }, identity);
    assert.ok(older.items.some(entry => entry.id === "5755a190"));
    assert.equal(older.toolOwners, undefined);
    assert.equal(older.toolResultOwners?.["result-0"], "5755a190");
    assert.deepEqual([...older.items, ...page.items], entries);
    assert.equal(JSON.stringify(entries), native);
  });

  it("hydrates oversized owner arguments and result bodies without losing ownership, error, or attachments", () => {
    const entries = history();
    const owner = entries[1]!;
    const ownerMessage = owner.message as JsonObject;
    ownerMessage.content = [{ type: "toolCall", id: "call-4", name: "bash", arguments: { command: "x".repeat(180000) } }];
    const result = entries[6]!;
    const resultMessage = result.message as JsonObject;
    resultMessage.content = [
      { type: "text", text: "error details".repeat(18000) },
      { type: "image", mimeType: "image/png", data: "a".repeat(70000) },
    ];
    const currentHead = head(entries);
    const page = entriesPageFromEntries(currentHead, entries, {
      ...limits, limit: 1, cursor: beforeEntryCursor(currentHead, "later"),
    }, identity);
    assert.equal(page.items[0]?.type, "ompiui.entry_ref");
    assert.equal(page.toolOwners?.[0]?.type, "ompiui.entry_ref");
    assert.equal(page.toolResultOwners?.["result-4"], "5755a190");
    for (const source of [owner, result]) {
      const projected = projectEntryAttachments(source, currentHead);
      let text = "";
      let offset = 0;
      while (true) {
        const chunk = entryContentChunk(source, projected, offset);
        text += chunk.content;
        if (!chunk.hasMore) break;
        offset = Number(chunk.nextOffset);
      }
      assert.deepEqual(JSON.parse(text), projected);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= limits.maxBytes);
  });

  it("bounds unique owner metadata by selected results and does not attach an unrelated or future call", () => {
    const entries: JsonObject[] = [];
    for (let i = 0; i < 500; i++) {
      entries.push({ id: `owner-${i}`, message: { role: "assistant", content: [{ type: "toolCall", id: `c-${i}`, name: "read", arguments: {} }] } });
      entries.push({ id: `r-${i}`, message: { role: "toolResult", toolCallId: `c-${i}`, content: [] } });
    }
    entries.push({ id: "orphan", message: { role: "toolResult", toolCallId: "future", content: [] } });
    entries.push({ id: "future", message: { role: "assistant", content: [{ type: "toolCall", id: "future", name: "read", arguments: {} }] } });
    const page = entriesPageFromEntries(head(entries), entries, limits, identity);
    assert.equal(page.items.length, 100);
    assert.ok(Object.keys(page.toolResultOwners ?? {}).length <= 100);
    assert.ok((page.toolOwners?.length ?? 0) <= 100);
    assert.equal(page.toolResultOwners?.orphan, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= limits.maxBytes);
  });

  it("includes owner metadata in successful deltas and fallback append proofs, but never certifies rewrites", () => {
    const entries = history() as Array<JsonObject & { id: string }>;
    const reader = new BranchPageReader<JsonObject & { id: string }>();
    const first = reader.read(head(entries), entries.slice(0, 2), limits, identity);
    const delta = reader.read(head(entries), entries.slice(0, 3), { ...limits, syncCursor: first.syncCursor, beforeId: "older" }, identity);
    assert.equal(delta.deltaFrom, first.syncCursor);
    assert.equal(delta.toolOwners?.[0]?.id, "5755a190");
    assert.equal(delta.toolResultOwners?.["result-0"], "5755a190");
    const fallback = reader.read(head(entries), entries, { ...limits, syncCursor: first.syncCursor, beforeId: "older" }, identity);
    assert.equal(fallback.deltaFrom, undefined);
    assert.equal(fallback.continuationFrom, first.syncCursor);
    assert.equal(fallback.toolOwners?.[0]?.id, "5755a190");
    assert.ok(Buffer.byteLength(JSON.stringify(fallback)) <= limits.maxBytes);
    const changed = [...entries];
    changed[0] = { ...entries[0]!, message: { role: "user", content: "rewritten" } };
    const rewritten = reader.read(head(changed), changed, { ...limits, syncCursor: fallback.syncCursor, beforeId: "older" }, identity);
    assert.equal(rewritten.deltaFrom, undefined);
    assert.equal(rewritten.continuationFrom, undefined);
  });
});

describe("attachment projection sharing and canonical content encoding", () => {
  it("reuses unchanged blocks and details while projecting a large image", () => {
    const small = { type: "image", mimeType: "image/png", data: "a".repeat(100) };
    const large = { type: "image", mimeType: "image/png", data: "b".repeat(80_000) };
    const tail = { type: "text", text: "tail" };
    const details = { keep: { nested: [1, 2, 3] }, image: large };
    const entry: JsonObject = {
      id: "img-entry", type: "message",
      message: { role: "user", content: [small, large, tail], details },
    };
    const pageHead = sessionHeadFromParts({
      sdkVersion: "test", revision: 1, header: { id: "s" }, leafId: "img-entry", entryCount: 1,
    });
    const projected = projectEntryAttachments(entry, pageHead);
    const projectedMessage = projected.message as JsonObject;
    const projectedContent = projectedMessage.content as JsonObject[];
    assert.equal(projectedContent[0], small);
    assert.equal(projectedContent[2], tail);
    assert.notEqual(projectedContent[1], large);
    assert.equal((projectedContent[1]!.attachment as JsonObject).blockIndex, 1);
    const projectedDetails = projectedMessage.details as JsonObject;
    assert.equal(projectedDetails.keep, details.keep);
    assert.notEqual(projectedDetails.image, large);
    assert.equal(((projectedDetails.image as JsonObject).attachment as JsonObject).source, "details");
    // The source entry is never mutated by projection.
    assert.equal(large.data.length, 80_000);
    assert.equal(small.data.length, 100);
  });

  it("returns the source entry itself when no attachment needs projection", () => {
    const entry: JsonObject = {
      id: "plain", type: "message",
      message: { role: "user", content: [{ type: "text", text: "hi" }], details: { a: [1, { b: 2 }] } },
    };
    const pageHead = sessionHeadFromParts({
      sdkVersion: "test", revision: 1, header: { id: "s" }, leafId: "plain", entryCount: 1,
    });
    assert.equal(projectEntryAttachments(entry, pageHead), entry);
  });

  it("keeps canonical content bytes identical for reordered keys", () => {
    const first: JsonObject = { id: "canon", z: 1, a: { y: [3, { b: 2, a: 1 }], x: "s" }, m: null };
    const reordered: JsonObject = { m: null, a: { x: "s", y: [3, { a: 1, b: 2 }] }, id: "canon", z: 1 };
    const firstRef = entryContentReference(first, first);
    const secondRef = entryContentReference(reordered, reordered);
    const firstRefContent = firstRef.contentRef as JsonObject;
    const secondRefContent = secondRef.contentRef as JsonObject;
    assert.equal(firstRefContent.etag, secondRefContent.etag);
    assert.equal(firstRefContent.totalChars, secondRefContent.totalChars);
    const firstChunk = entryContentChunk(first, first, 0);
    const secondChunk = entryContentChunk(reordered, reordered, 0, String(firstRefContent.etag));
    assert.equal(firstChunk.content, secondChunk.content);
    assert.deepEqual(JSON.parse(String(firstChunk.content)), first);
  });
});

describe("canonical content bytes match the legacy sorted replacer", () => {
  function legacyText(projected: JsonObject): string {
    return JSON.stringify(projected, (_key, value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    });
  }

  it("is byte-identical including integer-index keys in tool details", () => {
    const entry: JsonObject = {
      id: "canon-legacy", type: "message", parentId: null, timestamp: "2026-10-28",
      message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "done" }],
        details: { "10": "ten", "2": "two", "1": "one", zeta: 1, alpha: { "10": "a10", "2": "a2" } } },
    };
    const chunk = entryContentChunk(entry, entry, 0);
    assert.equal(chunk.content, legacyText(entry));
    assert.equal(chunk.etag, (entryContentReference(entry, entry).contentRef as JsonObject).etag);
  });

  it("keeps an out-of-page owner reference when the owner body itself exceeds the page", () => {
    const owner: JsonObject = { id: "owner-ref", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c-ref", name: "bash", arguments: { command: "x".repeat(40_000) } }] } };
    const result: JsonObject = { id: "result-ref", type: "message", parentId: "owner-ref", message: { role: "toolResult", toolCallId: "c-ref", content: [{ type: "text", text: "y".repeat(100_000) }] } };
    const pageHead = head([owner, result]);
    const page = entriesPageFromEntries(pageHead, [owner, result], { limit: 100, maxBytes: 128 * 1024 }, identity);
    assert.deepEqual(page.items.map(item => item.id), ["result-ref"]);
    assert.equal(page.toolResultOwners?.["result-ref"], "owner-ref");
    assert.equal(page.toolOwners?.length, 1);
    assert.equal(page.toolOwners?.[0]?.type, "ompiui.entry_ref");
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 128 * 1024);
  });

  it("keeps three-field tool metadata inside the exact byte budget on a tight page", () => {
    const entries: JsonObject[] = [
      { id: "owner-tight", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c-tight", name: "read", arguments: {} }] } },
      { id: "result-tight", type: "message", parentId: "owner-tight", message: { role: "toolResult", toolCallId: "c-tight", content: [{ type: "text", text: "y".repeat(1500) }] } },
      { id: "tail-tight", type: "message", parentId: "result-tight", message: { role: "assistant", content: [{ type: "text", text: "z".repeat(1500) }] } },
    ];
    const pageHead = head(entries);
    const aliases = { "owner-tight": "live-owner" };
    for (let maxBytes = 4096; maxBytes <= 16384; maxBytes += 512) {
      const page = entriesPageFromEntries(pageHead, entries, { limit: 100, maxBytes, stableEntryIds: aliases }, identity);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= maxBytes, `page exceeds ${maxBytes}`);
    }
  });
});
