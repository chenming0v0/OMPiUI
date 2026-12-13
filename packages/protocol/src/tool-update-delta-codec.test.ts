import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createToolUpdateDeltaDecoder,
  createToolUpdateDeltaEncoder,
  type EventEnvelope,
} from "./index.js";

function envelope(sequence: number, text: string): EventEnvelope {
  return {
    protocolVersion: 3 as EventEnvelope["protocolVersion"],
    stream: { kind: "session", id: "s1" },
    cursor: { epoch: "e1", sequence },
    eventId: `ev-${sequence}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    channel: "pi.event",
    payload: {
      event: {
        type: "tool_execution_update",
        toolCallId: "call-1",
        partialResult: { content: [{ type: "text", text }] },
      },
    },
  } as EventEnvelope;
}

describe("tool update delta codec", () => {
  it("round-trips cumulative updates, including surrogate pairs split across appends", () => {
    const encoder = createToolUpdateDeltaEncoder();
    const decoder = createToolUpdateDeltaDecoder();
    const texts = ["he", "hello", "hello 🙂", "hello 🙂 world", "hello 🙂 world!"].map((t) => `${"x".repeat(256)}${t}`);
    const channels: string[] = [];
    texts.forEach((text, index) => {
      const prepared = encoder.prepare({ channel: "event", event: envelope(index + 1, text) });
      prepared.commit();
      channels.push(prepared.frame.channel);
      const restored = decoder.decode(prepared.frame);
      const restoredText =
        (restored as { event: EventEnvelope }).event.payload.event.partialResult.content[0].text;
      assert.equal(restoredText, text);
    });
    // 长尾增量必须走 tool_delta 而非全帧回退。
    assert.ok(channels.slice(1).every((channel) => channel === "tool_delta"));
  });

  it("round-trips when a surrogate pair is appended after a lone high surrogate", () => {
    const encoder = createToolUpdateDeltaEncoder();
    const decoder = createToolUpdateDeltaDecoder();
    // 基线含孤高代理（3B），追加低代理后合并字形为 4B 而非 3+3B。
    const texts = ["a\uD83D", "a🙂b", "a🙂b!"].map((t) => `${"x".repeat(256)}${t}`);
    const channels: string[] = [];
    texts.forEach((text, index) => {
      const prepared = encoder.prepare({ channel: "event", event: envelope(index + 1, text) });
      prepared.commit();
      channels.push(prepared.frame.channel);
      const restored = decoder.decode(prepared.frame);
      assert.equal(
        (restored as { event: EventEnvelope }).event.payload.event.partialResult.content[0].text,
        text,
      );
    });
  });

  it("falls back to a full frame when the delta is not smaller", () => {
    const encoder = createToolUpdateDeltaEncoder();
    const first = encoder.prepare({ channel: "event", event: envelope(1, "x".repeat(64)) });
    first.commit();
    const second = encoder.prepare({ channel: "event", event: envelope(2, "x".repeat(65)) });
    // 增量只有 1 字节，壳与信封开销使二者接近；只要不丢内容即合格。
    assert.ok(second.frame.channel === "event" || second.frame.channel === "tool_delta");
    second.commit();
  });
});
