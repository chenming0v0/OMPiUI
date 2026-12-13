import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMessagePatchDeltaDecoder,
  createMessagePatchDeltaEncoder,
  MessagePatchDeltaGapError,
  type EventEnvelope,
} from "./index.js";

function patchEnvelope(sequence: number, patch: Record<string, unknown>): EventEnvelope {
  return {
    protocolVersion: 3 as EventEnvelope["protocolVersion"],
    stream: { kind: "session", id: "s1" },
    cursor: { epoch: "hub-e1", sequence },
    eventId: `ev-${sequence}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    channel: "pi.event",
    payload: {
      event: {
        type: "message_patch",
        metadata: { role: "assistant", timestamp: 1000, model: "m1", usage: { input: 10 } },
        index: 0,
        block: { type: "thinking" },
        field: "thinking",
        offset: 0,
        delta: "…",
        blockCount: 1,
        ...patch,
      },
      meta: { epoch: "w1", sequence, liveMessage: { id: "live-1", revision: sequence } },
      sharedHistory: true,
    },
  } as EventEnvelope;
}

function textPatch(sequence: number, delta: string, offset: number): EventEnvelope {
  return patchEnvelope(sequence, { block: { type: "text" }, field: "text", delta, offset });
}

describe("message patch delta codec", () => {
  it("round-trips repeated-metadata patches losslessly and compacts them", () => {
    const encoder = createMessagePatchDeltaEncoder();
    const decoder = createMessagePatchDeltaDecoder();
    const channels: string[] = [];
    let fullBytes = 0;
    let wireBytes = 0;
    for (let i = 1; i <= 6; i++) {
      const envelope = textPatch(i, `tok${i} `, (i - 1) * 5);
      const prepared = encoder.prepare({ channel: "event", event: envelope });
      prepared.commit();
      channels.push(prepared.frame.channel);
      fullBytes += JSON.stringify({ channel: "event", event: envelope }).length;
      wireBytes += JSON.stringify(prepared.frame).length;
      const restored = decoder.decode(prepared.frame);
      assert.deepEqual(restored, { channel: "event", event: envelope });
    }
    assert.ok(channels.slice(1).every((c) => c === "patch_delta"), `channels: ${channels}`);
    assert.ok(wireBytes < fullBytes, `wire ${wireBytes} !< full ${fullBytes}`);
  });

  it("falls back to a full frame when metadata changes", () => {
    const encoder = createMessagePatchDeltaEncoder();
    const decoder = createMessagePatchDeltaDecoder();
    const first = encoder.prepare({ channel: "event", event: textPatch(1, "a", 0) });
    first.commit();
    decoder.decode(first.frame);
    const changed = textPatch(2, "b", 1);
    (changed.payload as { event: { metadata: object } }).event.metadata = { role: "assistant", timestamp: 2000 };
    const second = encoder.prepare({ channel: "event", event: changed });
    second.commit();
    assert.equal(second.frame.channel, "event");
    assert.deepEqual(decoder.decode(second.frame), { channel: "event", event: changed });
  });

  it("throws on a decoder base mismatch instead of guessing", () => {
    const encoder = createMessagePatchDeltaEncoder();
    const decoder = createMessagePatchDeltaDecoder();
    const first = encoder.prepare({ channel: "event", event: textPatch(1, "a", 0) });
    first.commit();
    decoder.decode(first.frame);
    const second = encoder.prepare({ channel: "event", event: textPatch(2, "b", 1) });
    second.commit();
    assert.equal(second.frame.channel, "patch_delta");
    // Fresh decoder has no base: must throw, not silently restore wrong bytes.
    assert.throws(() => createMessagePatchDeltaDecoder().decode(second.frame), MessagePatchDeltaGapError);
  });

  it("does not compact bare full-block patches or non-patch events", () => {
    const encoder = createMessagePatchDeltaEncoder();
    const bare = patchEnvelope(1, { field: undefined, delta: undefined });
    delete (bare.payload as { event: Record<string, unknown> }).event.field;
    delete (bare.payload as { event: Record<string, unknown> }).event.delta;
    const prepared = encoder.prepare({ channel: "event", event: bare });
    prepared.commit();
    assert.equal(prepared.frame.channel, "event");
  });
});
