import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@ompiui/protocol";
import { MainMessageStream } from "./main-message-stream.js";
import { getPreviewSettings, setPreviewSettings } from "./preview-settings.js";
import { readSubagentPreview } from "./subagent-preview.js";
import { SubagentMessageStream } from "./subagent-message-stream.js";

test("main text and tool string arguments use lossless bounded deltas", () => {
  const events: JsonObject[] = [];
  const stream = new MainMessageStream((event) => events.push(event));
  let text = "";
  let restored = "";
  for (let index = 0; index < 100; index++) {
    text += "x".repeat(500);
    stream.push(
      {
        type: "message_update",
        message: {
          role: "assistant",
          content: [
            { type: "text", text },
            {
              type: "toolCall",
              id: "write",
              name: "write",
              arguments: { content: text },
            },
          ],
        },
      },
      { id: "message", revision: index + 1 },
    );
  }
  for (const event of events.filter((event) => event.field === "text")) {
    assert.equal(event.offset, restored.length);
    restored += event.delta;
  }
  assert.equal(restored, text);
  assert.equal(
    events
      .filter((event) => event.argument === "content")
      .reduce((size, event) => size + String(event.delta).length, 0),
    text.length,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(events)) < 200000);
  assert.equal(events.at(-1)?.complete, true);
});

test("thinking is disabled by default, persisted and filtered without changing the source", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ompiui-preview-audit-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
  const previous = process.env.OMPIUI_DATA_DIR;
  process.env.OMPIUI_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.OMPIUI_DATA_DIR;
    else process.env.OMPIUI_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(getPreviewSettings().subagentThinking, false);
  const file = path.join(root, "child.jsonl");
  const source =
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "answer" },
        ],
      },
    }) + "\n";
  await writeFile(file, source);
  let page = await readSubagentPreview(file, 0);
  assert.equal(JSON.stringify(page).includes("private reasoning"), false);
  assert.equal(page.nextByte, Buffer.byteLength(source));
  await setPreviewSettings(true);
  page = await readSubagentPreview(file, 0);
  assert.ok(JSON.stringify(page).includes("private reasoning"));
  assert.equal(
    JSON.parse(await readFile(path.join(root, "preview-settings.json"), "utf8"))
      .subagentThinking,
    true,
  );
  await setPreviewSettings(false);
  const frames: JsonObject[] = [];
  const stream = new SubagentMessageStream((frame) => frames.push(frame));
  stream.push({
    kind: "event",
    payload: {
      id: "child",
      event: {
        type: "message_start",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "never send" }],
        },
      },
    },
  });
  assert.equal(JSON.stringify(frames).includes("never send"), false);
  assert.equal(await readFile(file, "utf8"), source);
});
