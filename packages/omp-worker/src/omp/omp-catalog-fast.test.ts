import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { scanJsonl } from "./jsonl-reader.js";
import { OmpCatalog } from "./omp-catalog.js";
import type { JsonObject } from "@ompiui/protocol";

function fixture(t: TestContext, lines: JsonObject[]) {
  const root = mkdtempSync(path.join(tmpdir(), "ompiui-catalog-fast-"));
  const previous = process.env.OMPIUI_OMP_SESSION_DIRS;
  process.env.OMPIUI_OMP_SESSION_DIRS = [previous, root].filter(Boolean).join(path.delimiter);
  t.after(() => {
    if (previous === undefined) delete process.env.OMPIUI_OMP_SESSION_DIRS;
    else process.env.OMPIUI_OMP_SESSION_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, "session.jsonl");
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return { root, file };
}

const header = (id: string, cwd: string) => ({ type: "session", version: 3, id, cwd, timestamp: "2026-10-13T00:00:00.000Z" });

describe("catalog single-pass scan", () => {
  it("counts messages and keeps the last title on a cold scan with oversized non-summary lines", async (t) => {
    const f = fixture(t, [
      header("s-cold", "C:\\proj"),
      { type: "message", id: "m1", parentId: "s-cold", message: { role: "user", content: "first" } },
      { type: "model_change", id: "mc", parentId: "m1", payload: "x".repeat(300_000) },
      { type: "title_change", id: "t1", parentId: "mc", title: "Renamed" },
      { type: "message", id: "m2", parentId: "t1", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } },
    ]);
    const catalog = new OmpCatalog();
    t.after(() => catalog.dispose());
    const list = (await catalog.listAllSessions()) as JsonObject[];
    const found = list.find((item) => item.id === "s-cold");
    assert.ok(found, "cold list must include the session");
    assert.equal(found.name, "Renamed");
    assert.equal(found.messageCount, 2);
  });

  it("reuses the unchanged position without re-consuming entries", async (t) => {
    const f = fixture(t, [header("s-warm", "C:\\proj"), { type: "message", id: "m1", parentId: "s-warm", message: { role: "user", content: "hi" } }]);
    const first: JsonObject[] = [];
    const p1 = await scanJsonl(f.file, undefined, (e) => first.push(e), () => {});
    const second: JsonObject[] = [];
    const p2 = await scanJsonl(f.file, p1, (e) => second.push(e), () => { throw new Error("must not reset"); });
    assert.equal(p2, p1);
    assert.equal(second.length, 0);
    assert.equal(first.length, 2);
  });

  it("serves warm previews with cached derived state after a cold open", async (t) => {
    const f = fixture(t, [
      header("s-derived", "C:\\proj"),
      { type: "model_change", id: "mc", parentId: "s-derived", provider: "p", modelId: "m" },
      { type: "message", id: "m1", parentId: "mc", message: { role: "user", content: "hello" } },
    ]);
    const catalog = new OmpCatalog();
    t.after(() => catalog.dispose());
    const first = (await catalog.previewSession(f.root, f.file)) as JsonObject;
    const second = (await catalog.previewSession(f.root, f.file)) as JsonObject;
    const a = first.state as JsonObject;
    const b = second.state as JsonObject;
    assert.equal(a.diskPreview, true);
    assert.equal(b.diskPreview, true);
    assert.deepEqual(
      { model: b.model, thinkingLevel: b.thinkingLevel, sessionId: b.sessionId },
      { model: a.model, thinkingLevel: a.thinkingLevel, sessionId: a.sessionId },
    );
    assert.equal((b.head as JsonObject).leafId, "m1");
  });

  it("delivers cross-block appended lines exactly once", async (t) => {
    const f = fixture(t, [header("s-tail", "C:\\proj")]);
    const first: JsonObject[] = [];
    const p1 = await scanJsonl(f.file, undefined, (e) => first.push(e), () => {});
    const big = { type: "message", id: "big", parentId: "s-tail", message: { role: "user", content: "y".repeat(600_000) } };
    appendFileSync(f.file, `${JSON.stringify(big)}\n`);
    const second: JsonObject[] = [];
    let resets = 0;
    const p2 = await scanJsonl(f.file, p1, (e, reset) => { assert.equal(reset, false); second.push(e); }, () => { resets += 1; });
    assert.equal(resets, 0);
    assert.equal(second.length, 1);
    assert.equal((second[0]!.message as JsonObject).content, "y".repeat(600_000));
    assert.ok(p2.offset > p1.offset);
  });

  it("detects same-size content replacement and rescans", async (t) => {
    const f = fixture(t, [
      header("s-swap", "C:\\proj"),
      { type: "message", id: "m1", parentId: "s-swap", message: { role: "user", content: "aaaa" } },
    ]);
    const first: JsonObject[] = [];
    const p1 = await scanJsonl(f.file, undefined, (e) => first.push(e), () => {});
    writeFileSync(f.file, `${JSON.stringify(header("s-swap", "C:\\proj"))}\n${JSON.stringify({ type: "message", id: "m1", parentId: "s-swap", message: { role: "user", content: "bbbb" } })}\n`);
    utimesSync(f.file, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const second: JsonObject[] = [];
    let resets = 0;
    await scanJsonl(f.file, p1, (e) => second.push(e), () => { resets += 1; });
    assert.ok(resets >= 1 || second.some((e) => (e.message as JsonObject)?.content === "bbbb"), "same-size replacement must not serve stale content");
  });
  it("falls back to full parse when a nested type precedes the top-level message type", async (t) => {
    const nestedFirst = '{"message":{"role":"user","content":[{"type":"text","text":"hi"}]},"type":"message","id":"m1"}';
    const f = fixture(t, [header("s-nested", "C:\\proj")]);
    appendFileSync(f.file, nestedFirst + "\n");
    const catalog = new OmpCatalog();
    t.after(() => catalog.dispose());
    const list = (await catalog.listAllSessions()) as JsonObject[];
    const found = list.find((item) => item.id === "s-nested");
    assert.ok(found);
    assert.equal(found.messageCount, 1);
    assert.equal(found.firstMessage, "hi");
  });});
