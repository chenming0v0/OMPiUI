import { isJsonObject, type JsonObject } from "./json.js";
import { jsonByteSize } from "./json-byte-size.js";
import { LIVE_TOOL_OUTPUT_MAX_BYTES } from "./session-page.js";
import type { EventEnvelope, EventServerMessage } from "./envelope.js";

/**
 * Opt-in lossless delta for cumulative `tool_execution_update` live text
 * (canonical API v1).
 *
 * Full frames keep the legacy `{channel:"event",event}` shell untouched.
 * Delta frames use an independent shell: the current envelope copied
 * verbatim, with `payload.event.partialResult.content[0].text` replaced by
 * the appended increment only (single-text-block shape only; every other
 * shape stays full). No fields are injected into user payloads.
 *
 * State is keyed by [stream.kind, stream.id, cursor.epoch, toolCallId] and
 * stores the last committed cumulative text window plus its cursor sequence.
 * `baseLength` is that text's JS string length; `baseSequence` is the last
 * successfully sent sequence for the key. The live text reaching this layer
 * is already suffix-capped to LIVE_TOOL_OUTPUT_MAX_BYTES, so a sliding
 * window step simply falls back to full. Bounds: 64 keys and 256 KiB of
 * retained text (UTF-8 bytes), deterministic LRU eviction on both sides.
 * `prepare` never mutates state; the caller commits only after send
 * admission succeeds (reserveWire), and drops the pending frame otherwise.
 */

const MAX_KEYS = 64;
const MAX_TOTAL_BYTES = LIVE_TOOL_OUTPUT_MAX_BYTES;
const utf8Encoder = new TextEncoder();

/** UTF-8 byte length without Node Buffer (browser-safe). */
function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** previous 拼接 appended 后的精确字节数：仅在切分点为代理对时修正 -2。 */
function joinedBytes(previous: ToolTextState, appended: string): number {
  let bytes = previous.bytes + utf8Bytes(appended);
  const last = previous.text.charCodeAt(previous.text.length - 1);
  const first = appended.charCodeAt(0);
  if (last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff) bytes -= 2;
  return bytes;
}

export class ToolDeltaGapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDeltaGapError";
  }
}

export type ToolDeltaServerMessage = {
  channel: "tool_delta";
  event: EventEnvelope;
  baseLength: number;
  baseSequence: number;
};

type ToolTextState = {
  text: string;
  sequence: number;
  bytes: number;
};

function stateKey(envelope: EventEnvelope, toolCallId: string): string {
  return JSON.stringify([envelope.stream.kind, envelope.stream.id, envelope.cursor.epoch, toolCallId]);
}

function toolText(envelope: EventEnvelope): { toolCallId: string; text: string; kind: "update" | "end" } | undefined {
  if (envelope.channel !== "pi.event" || !isJsonObject(envelope.payload)) return undefined;
  const event = envelope.payload.event;
  if (!isJsonObject(event)) return undefined;
  if (typeof event.toolCallId !== "string" || !event.toolCallId) return undefined;
  if (event.type === "tool_execution_update") {
    const partialResult = event.partialResult;
    if (!isJsonObject(partialResult) || !Array.isArray(partialResult.content)) return undefined;
    if (partialResult.content.length !== 1) return undefined;
    const block = partialResult.content[0];
    if (!isJsonObject(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
    return { toolCallId: event.toolCallId, text: block.text, kind: "update" };
  }
  if (event.type === "tool_execution_end") {
    const result = event.result;
    if (!isJsonObject(result) || !Array.isArray(result.content)) return undefined;
    if (result.content.length !== 1) return undefined;
    const block = result.content[0];
    if (!isJsonObject(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
    return { toolCallId: event.toolCallId, text: block.text, kind: "end" };
  }
  return undefined;
}

function withText(envelope: EventEnvelope, text: string): EventEnvelope {
  const payload = envelope.payload as JsonObject;
  const event = payload.event as JsonObject;
  if (event.type === "tool_execution_end") {
    const result = event.result as JsonObject;
    const block = (result.content as JsonObject[])[0] as JsonObject;
    return {
      ...envelope,
      payload: {
        ...payload,
        event: {
          ...event,
          result: { ...result, content: [{ ...block, text }] },
        },
      },
    };
  }
  const partialResult = event.partialResult as JsonObject;
  const block = (partialResult.content as JsonObject[])[0] as JsonObject;
  return {
    ...envelope,
    payload: {
      ...payload,
      event: {
        ...event,
        partialResult: { ...partialResult, content: [{ ...block, text }] },
      },
    },
  };
}

function toolEndId(envelope: EventEnvelope): string | undefined {
  if (envelope.channel !== "pi.event" || !isJsonObject(envelope.payload)) return undefined;
  const event = envelope.payload.event;
  if (!isJsonObject(event)) return undefined;
  if (event.type === "tool_execution_end") {
    return typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
  }
  if (event.type === "message_end") {
    const message = event.message;
    if (isJsonObject(message) && message.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId) {
      return message.toolCallId;
    }
  }
  return undefined;
}

class BoundedToolStates {
  private readonly states = new Map<string, ToolTextState>();
  private totalBytes = 0;

  get(key: string): ToolTextState | undefined {
    return this.states.get(key);
  }

  /** LRU touch on commit; evict least-recently-used until the bounds hold. */
  commit(key: string, state: ToolTextState): boolean {
    const bytes = state.bytes;
    if (bytes > MAX_TOTAL_BYTES) return false;
    const previous = this.states.get(key);
    if (previous) this.totalBytes -= previous.bytes;
    this.states.delete(key);
    while (this.states.size >= MAX_KEYS || this.totalBytes + bytes > MAX_TOTAL_BYTES) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.states.get(oldest)!;
      this.totalBytes -= evicted.bytes;
      this.states.delete(oldest);
    }
    this.states.set(key, state);
    this.totalBytes += bytes;
    return true;
  }

  delete(key: string): void {
    const previous = this.states.get(key);
    if (!previous) return;
    this.totalBytes -= previous.bytes;
    this.states.delete(key);
  }

  clear(): void {
    this.states.clear();
    this.totalBytes = 0;
  }
}

function seed(text: string, sequence: number): ToolTextState {
  return { text, sequence, bytes: utf8Bytes(text) };
}

/** Monotonic commit: never roll state backward on replayed older frames. */
function commitGuarded(states: BoundedToolStates, key: string, state: ToolTextState): void {
  const existing = states.get(key);
  if (existing && state.sequence <= existing.sequence) return;
  if (!states.commit(key, state)) states.delete(key);
}

export interface ToolUpdateDeltaEncoder {
  prepare(frame: { channel: "event"; event: EventEnvelope }): { frame: EventServerMessage; commit(): void };
  reset(): void;
}

export function createToolUpdateDeltaEncoder(): ToolUpdateDeltaEncoder {
  const states = new BoundedToolStates();
  return {
    prepare({ event: envelope }) {
      const full: EventServerMessage = { channel: "event", event: envelope };
      const shape = toolText(envelope);
      if (!shape) {
        const ended = toolEndId(envelope);
        if (!ended) return { frame: full, commit: () => undefined };
        const key = stateKey(envelope, ended);
        return { frame: full, commit: () => states.delete(key) };
      }
      const key = stateKey(envelope, shape.toolCallId);
      const previous = states.get(key);
      const isEnd = shape.kind === "end";
      const seedCommit = () => { commitGuarded(states, key, seed(shape.text, envelope.cursor.sequence)); };
      const clearCommit = () => { states.delete(key); };
      if (!previous || envelope.cursor.sequence <= previous.sequence) {
        // First/mid-join/replay: full. An end full clears nothing to seed —
        // delete so no stale base survives for a later toolCallId reuse.
        return { frame: full, commit: isEnd ? clearCommit : seedCommit };
      }
      if (!shape.text.startsWith(previous.text)) {
        // Rewrite, sliding window, or final != live prefix: full frame.
        return { frame: full, commit: isEnd ? clearCommit : seedCommit };
      }
      const appended = shape.text.slice(previous.text.length);
      if (!appended && !isEnd) return { frame: full, commit: seedCommit };
      // 跨代理对时 previous 末尾高代理与 appended 开头低代理分开计 3+3B、
      // 合并为 4B：派生值会多算 2B。用精确值核对上限与决策，仍复用缓存基数。
      const appendedBytes = utf8Bytes(appended);
      const shapeBytes = joinedBytes(previous, appended);
      if (shapeBytes > MAX_TOTAL_BYTES) {
        return { frame: full, commit: clearCommit };
      }
      if (appended && appendedBytes >= shapeBytes) {
        return { frame: full, commit: isEnd ? clearCommit : seedCommit };
      }
      const frame: ToolDeltaServerMessage = {
        channel: "tool_delta",
        event: withText(envelope, appended),
        baseLength: previous.text.length,
        baseSequence: previous.sequence,
      };
      // Whole-frame comparison: delta only when the serialized delta frame
      // is strictly smaller than the full frame (includes envelope + shell).
      if (jsonByteSize(frame, Number.MAX_SAFE_INTEGER) >= jsonByteSize(full, Number.MAX_SAFE_INTEGER)) {
        return { frame: full, commit: isEnd ? clearCommit : seedCommit };
      }
      const text = shape.text;
      const sequence = envelope.cursor.sequence;
      return {
        frame,
        commit: isEnd
          ? clearCommit
          : () => {
              if (!states.commit(key, { text, sequence, bytes: shapeBytes })) states.delete(key);
            },
      };
    },
    reset: () => states.clear(),
  };
}

export interface ToolUpdateDeltaDecoder {
  decode(frame: EventServerMessage): EventServerMessage;
  reset(): void;
}

export function createToolUpdateDeltaDecoder(): ToolUpdateDeltaDecoder {
  const states = new BoundedToolStates();
  return {
    decode(frame) {
      if (!("channel" in frame) || frame.channel !== "tool_delta") {
        const envelope = "channel" in frame && frame.channel === "event" ? frame.event : undefined;
        if (isJsonObject(envelope) && envelope.channel === "pi.event") {
          const ended = toolEndId(envelope);
          if (ended) states.delete(stateKey(envelope, ended));
          const shape = toolText(envelope);
          if (shape && shape.kind === "update" && !ended) {
            const key = stateKey(envelope, shape.toolCallId);
            const existing = states.get(key);
            if (!existing || envelope.cursor.sequence > existing.sequence) {
              if (!states.commit(key, seed(shape.text, envelope.cursor.sequence))) states.delete(key);
            }
          }
        }
        return frame;
      }
      const delta = frame;
      const envelope = delta.event;
      const shape = toolText(envelope);
      if (!shape) throw new ToolDeltaGapError("tool delta frame without single-text update shape");
      const key = stateKey(envelope, shape.toolCallId);
      const previous = states.get(key);
      if (
        !previous ||
        previous.text.length !== delta.baseLength ||
        previous.sequence !== delta.baseSequence ||
        envelope.cursor.sequence <= previous.sequence
      ) {
        throw new ToolDeltaGapError(`tool delta base mismatch for ${shape.toolCallId}`);
      }
      const text = previous.text + shape.text;
      // 跨代理对合并时逐段相加多算 2B，超限判定用精确值；状态字节数
      // 同样以精确值为准，保证 256KiB 淘汰界与编码器一致。
      const textBytes = joinedBytes(previous, shape.text);
      if (textBytes > MAX_TOTAL_BYTES) {
        states.delete(key);
        throw new ToolDeltaGapError(`tool delta exceeds retained bound for ${shape.toolCallId}`);
      }
      const restored = { channel: "event" as const, event: withText(envelope, text) };
      // Reconstruct first, then clear/update state: an end delta consumes the
      // base and must not retain it; an update delta advances the base.
      if (shape.kind === "end") states.delete(key);
      else if (!states.commit(key, { text, sequence: envelope.cursor.sequence, bytes: textBytes })) {
        states.delete(key);
        throw new ToolDeltaGapError(`tool delta state bound exceeded for ${shape.toolCallId}`);
      }
      return restored;
    },
    reset: () => states.clear(),
  };
}

