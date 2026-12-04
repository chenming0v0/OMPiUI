import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonObject } from "@ompiui/protocol";
import { BranchPageReader } from "./branch-pages.js";
import { beforeEntryCursor, entriesPageFromEntries, projectEntryAttachments, sessionHeadFromParts } from "./pagination.js";
import { entryContentChunk } from "./entry-content.js";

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
