import { isJsonObject, type JsonObject, type JsonValue } from "./json.js";
import { jsonByteSize } from "./json-byte-size.js";
import type { EventEnvelope, EventServerMessage } from "./envelope.js";

/**
 * Opt-in lossless compacting for `message_patch` live-stream frames
 * (canonical API v1, subscribe capability `messagePatchDelta === 1`).
 *
 * `MainMessageStream` already emits text/thinking offset deltas, but every
 * small frame repeats the verbose shell verbatim: the `EventEnvelope`
 * fields (protocolVersion, stream kind/id, cursor.epoch, eventId,
 * timestamp, channel) plus `payload.event.metadata` (the whole
 * assistant-message header minus content) and `payload.event.block`
 * header. On weak links that repeated metadata — not the token text —
 * dominates the bytes, which is why assistant-stream only reached ~1.83x
 * while tool-stream (already delta-coded) reached 15.3x.
 *
 * This codec is a strictly backwards-compatible server-side extension:
 * full frames keep the legacy `{channel:"event",event}` shell untouched.
 * Compact frames use an independent shell (`patch_delta`) and copy the
 * current envelope verbatim except for the fields the decoder restores
 * exactly from per-connection state seeded by the previous full/compact
 * frame of the same key:
 * - `payload.event.metadata` — restored when deep-equal to the last
 *   committed metadata for the key;
 * - `payload.event.block` — restored when deep-equal to the last
 *   committed block header for the key.
 *
 * `eventId` and `timestamp` are per-frame unique and therefore cannot be
 * restored; they are sent verbatim on every compact frame (the savings
 * come from metadata/block elision, which is the dominant repeated cost).
 * `(epoch, sequence)` cursor parity and `(id, revision)` live-message
 * parity are untouched: the envelope cursor and `payload.meta` are
 * copied verbatim on every frame.
 *
 * A frame is only compacted when (a) it is a delta patch (text/thinking
 * offset delta, or arguments string delta / full-value patch), (b) a
 * seeded base matches deep-equal on every elided field, and (c) the
 * serialized compact frame is strictly smaller than the full frame. Any
 * mismatch falls back to the untouched full frame and re-seeds state.
 * Decode(encode(frame)) deep-equals frame for every admitted input; any
 * base mismatch on the decoder side throws `MessagePatchDeltaGapError`
 * instead of guessing.
 *
 * State is keyed by [stream.kind, stream.id, cursor.epoch, meta.epoch,
 * liveMessage.id, (index, field, argument) slot] and stores the last
 * committed metadata + block header plus its cursor sequence. Retention
 * bounds (64 keys, 256 KiB) mirror the tool delta codec with
 * deterministic LRU eviction on both sides. `prepare` never mutates
 * state; the caller commits only after send admission succeeds
 * (reserveWire), exactly like `tool_delta`.
 */

const MAX_KEYS = 64;
const MAX_TOTAL_BYTES = 256 * 1024;

export class MessagePatchDeltaGapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessagePatchDeltaGapError";
  }
}

export type MessagePatchDeltaServerMessage = {
  channel: "patch_delta";
  event: EventEnvelope;
  baseSequence: number;
};

type PatchState = {
  sequence: number;
  metadata: JsonObject;
  blockHeader: JsonObject;
  bytes: number;
};

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}

type PatchShape = {
  patch: JsonObject;
  metadata: JsonObject;
  block: JsonObject;
  slot: string;
};

function patchSlot(event: JsonObject, meta: JsonObject): string {
  const live = isJsonObject(meta.liveMessage) ? meta.liveMessage : undefined;
  const liveId = live && typeof live.id === "string" ? live.id : "";
  return JSON.stringify([
    liveId,
    String(event.index ?? ""),
    typeof event.field === "string" ? event.field : "",
    typeof event.argument === "string" ? event.argument : "",
  ]);
}

function patchShape(envelope: EventEnvelope): PatchShape | undefined {
  if (envelope.channel !== "pi.event" || !isJsonObject(envelope.payload)) return undefined;
  const payload = envelope.payload;
  const event = payload.event;
  const meta = payload.meta;
  if (!isJsonObject(event) || event.type !== "message_patch") return undefined;
  if (!isJsonObject(event.metadata) || !isJsonObject(event.block)) return undefined;
  // A delta patch must carry an offset delta or a full-value patch; bare
  // full-block patches (`content[index] = block`) are snapshot frames and
  // stay untouched — compacting them saves nothing and would hide the
  // snapshot-recovery signal the client relies on.
  const hasDeltaField = typeof event.field === "string" && typeof event.delta === "string";
  const hasValuePatch =
    event.field === "arguments" && typeof event.argument === "string" && "value" in event;
  if (!hasDeltaField && !hasValuePatch) return undefined;
  if (!isJsonObject(meta) || typeof meta.epoch !== "string") return undefined;
  return { patch: event, metadata: event.metadata, block: event.block, slot: patchSlot(event, meta) };
}

function stateKey(envelope: EventEnvelope, slot: string): string {
  const payload = envelope.payload as JsonObject;
  const meta = payload.meta as JsonObject;
  return JSON.stringify([
    envelope.stream.kind,
    envelope.stream.id,
    envelope.cursor.epoch,
    typeof meta.epoch === "string" ? meta.epoch : "",
    slot,
  ]);
}

function cloneJson<T extends JsonValue | JsonObject>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stateBytes(metadata: JsonObject, blockHeader: JsonObject): number {
  return jsonByteSize(metadata, Number.MAX_SAFE_INTEGER) + jsonByteSize(blockHeader, Number.MAX_SAFE_INTEGER);
}

class BoundedPatchStates {
  private readonly states = new Map<string, PatchState>();
  private totalBytes = 0;

  get(key: string): PatchState | undefined {
    return this.states.get(key);
  }

  /** LRU touch on commit; evict least-recently-used until the bounds hold. */
  commit(key: string, state: PatchState): boolean {
    if (state.bytes > MAX_TOTAL_BYTES) return false;
    const previous = this.states.get(key);
    if (previous) this.totalBytes -= previous.bytes;
    this.states.delete(key);
    while (this.states.size >= MAX_KEYS || this.totalBytes + state.bytes > MAX_TOTAL_BYTES) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.states.get(oldest)!;
      this.totalBytes -= evicted.bytes;
      this.states.delete(oldest);
    }
    this.states.set(key, state);
    this.totalBytes += state.bytes;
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

/** Monotonic commit: never roll state backward on replayed older frames. */
function commitGuarded(states: BoundedPatchStates, key: string, state: PatchState): void {
  const existing = states.get(key);
  if (existing && state.sequence <= existing.sequence) return;
  if (!states.commit(key, state)) states.delete(key);
}

function seedState(envelope: EventEnvelope, shape: PatchShape): PatchState {
  return {
    sequence: envelope.cursor.sequence,
    metadata: cloneJson(shape.metadata),
    blockHeader: cloneJson(shape.block),
    bytes: stateBytes(shape.metadata, shape.block),
  };
}

function compactEnvelope(envelope: EventEnvelope): EventEnvelope {
  const payload = envelope.payload as JsonObject;
  const event = payload.event as JsonObject;
  const { metadata: _metadata, block: _block, ...patchRest } = event;
  return {
    ...envelope,
    payload: { ...payload, event: patchRest as JsonObject },
  };
}

export interface MessagePatchDeltaEncoder {
  prepare(frame: { channel: "event"; event: EventEnvelope }): {
    frame: Extract<EventServerMessage, { channel: "event" | "patch_delta" }>;
    commit(): void;
  };
  reset(): void;
}

export function createMessagePatchDeltaEncoder(): MessagePatchDeltaEncoder {
  const states = new BoundedPatchStates();
  return {
    prepare({ event: envelope }) {
      const full: EventServerMessage = { channel: "event", event: envelope };
      const shape = patchShape(envelope);
      if (!shape) {
        // Non-patch frames keep the legacy shell untouched and do not
        // touch patch state; message boundaries surface as a new
        // liveMessage id in the key, so no explicit invalidation needed.
        return { frame: full, commit: () => undefined };
      }
      const key = stateKey(envelope, shape.slot);
      const previous = states.get(key);
      const seedCommit = () => { commitGuarded(states, key, seedState(envelope, shape)); };
      if (!previous || envelope.cursor.sequence <= previous.sequence) {
        // First/mid-join/replay: full frame seeds the base on commit.
        return { frame: full, commit: seedCommit };
      }
      if (!jsonEqual(shape.metadata, previous.metadata) || !jsonEqual(shape.block, previous.blockHeader)) {
        // Header/metadata changed: full frame, re-seed on commit.
        return { frame: full, commit: seedCommit };
      }
      const frame: MessagePatchDeltaServerMessage = {
        channel: "patch_delta",
        event: compactEnvelope(envelope),
        baseSequence: previous.sequence,
      };
      // Whole-frame comparison: compact only when strictly smaller
      // (includes envelope + shell), mirroring the tool delta decision.
      if (jsonByteSize(frame, Number.MAX_SAFE_INTEGER) >= jsonByteSize(full, Number.MAX_SAFE_INTEGER)) {
        return { frame: full, commit: seedCommit };
      }
      return { frame, commit: seedCommit };
    },
    reset: () => states.clear(),
  };
}

export interface MessagePatchDeltaDecoder {
  decode(frame: EventServerMessage): EventServerMessage;
  reset(): void;
}

export function createMessagePatchDeltaDecoder(): MessagePatchDeltaDecoder {
  const states = new BoundedPatchStates();
  return {
    decode(frame) {
      if (!("channel" in frame) || frame.channel !== "patch_delta") {
        const envelope = "channel" in frame && frame.channel === "event" ? frame.event : undefined;
        if (isJsonObject(envelope)) {
          const shape = patchShape(envelope);
          if (shape) commitGuarded(states, stateKey(envelope, shape.slot), seedState(envelope, shape));
        }
        return frame;
      }
      const delta = frame as MessagePatchDeltaServerMessage;
      const envelope = delta.event;
      const payload = isJsonObject(envelope.payload) ? envelope.payload : undefined;
      const event = payload && isJsonObject(payload.event) ? payload.event : undefined;
      const meta = payload && isJsonObject(payload.meta) ? payload.meta : undefined;
      if (!event || event.type !== "message_patch" || !meta) {
        throw new MessagePatchDeltaGapError("patch delta frame without message_patch event");
      }
      const key = stateKey(envelope, patchSlot(event, meta));
      const previous = states.get(key);
      if (!previous || previous.sequence !== delta.baseSequence || envelope.cursor.sequence <= previous.sequence) {
        throw new MessagePatchDeltaGapError(`patch delta base mismatch for ${envelope.stream.id}`);
      }
      const restoredEvent: JsonObject = {
        ...event,
        metadata: cloneJson(previous.metadata),
        block: cloneJson(previous.blockHeader),
      };
      const restored: EventEnvelope = {
        ...envelope,
        payload: { ...payload, event: restoredEvent },
      };
      // Advance the base: metadata/block headers are unchanged by
      // construction (deep-equal gate on the encoder), so only the
      // sequence moves.
      if (!states.commit(key, { ...previous, sequence: envelope.cursor.sequence })) {
        states.delete(key);
        throw new MessagePatchDeltaGapError("patch delta state bound exceeded");
      }
      return { channel: "event", event: restored };
    },
    reset: () => states.clear(),
  };
}

/** Whether an envelope is a compactable message_patch delta shape. */
export function isMessagePatchDeltaShape(envelope: EventEnvelope): boolean {
  return patchShape(envelope) !== undefined;
}
