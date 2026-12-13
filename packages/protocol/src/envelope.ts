import type { JsonObject, JsonValue } from "./json.js"
import type { BrowserDiagnosticMessage } from "./diagnostics.js"
import type { Problem } from "./problem.js"
import { EVENT_WS_SUBPROTOCOL, PROTOCOL_VERSION } from "./version.js"

export type CommandEnvelope = {
  id: string
  type: string
  sessionId?: string
  params?: JsonObject
}

export type CommandStatus =
  | "accepted"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown_after_crash"

export type CommandRecord = {
  id: string
  type: string
  sessionId?: string
  status: CommandStatus
  submittedAt: string
  startedAt?: string
  completedAt?: string
  result?: JsonValue
  error?: Problem
}

export type EventStreamKind = "server" | "workspace" | "session" | "provider" | "resources"

export type EventStreamRef = {
  kind: EventStreamKind
  id: string
}

export type EventCursor = {
  epoch: string
  sequence: number
}

export type EventChannel =
  | "payload.omitted"
  | "pi.event"
  | "omp.subagent"
  | "omp.extension_error"
  | "ui.history"
  | "session.head"
  | "composerDraft.updated"
  | "command.updated"
  | "extension.ui"
  | "provider.auth"
  | "models.updated"
  | "settings.updated"
  | "packages.progress"
  | "registry.updated"
  | "workspace.files"
  | "workspace.git"
  | "sessions.updated"
  | "sessions.activity"
  | "resources.updated"
  | "terminal.created"
  | "terminal.updated"
  | "terminal.exited"
  | "terminal.deleted"

export type PackageProgress = {
  commandId: string
  action: 'install' | 'link' | 'remove' | 'update' | 'enable' | 'disable' | 'add-source' | 'remove-source'
  phase: 'started' | 'completed' | 'failed'
  /** Omitted for profile-wide changes; project changes carry the workspace path. */
  workspacePath?: string
  message?: string
}

export type EventEnvelope = {
  protocolVersion: typeof PROTOCOL_VERSION
  stream: EventStreamRef
  cursor: EventCursor
  eventId: string
  timestamp: string
  channel: EventChannel
  payload: JsonValue
}

export type EventStreamKey =
  | "server"
  | `workspace:${string}`
  | `session:${string}`
  | `provider:${string}`
  | `resources:${string}`

export type EventCursorMap = Partial<Record<EventStreamKey, EventCursor>>

export type EventResyncReason = "missing_cursor" | "epoch_mismatch" | "future_cursor" | "history_expired"

export function eventStreamKey(stream: EventStreamRef): EventStreamKey {
  return stream.kind === "server" ? "server" : `${stream.kind}:${encodeURIComponent(stream.id)}`
}

export function parseEventStreamKey(key: string): EventStreamRef | null {
  if (key === "server") return { kind: "server", id: "server" }
  const separator = key.indexOf(":")
  if (separator <= 0) return null
  const kind = key.slice(0, separator)
  if (kind !== "workspace" && kind !== "session" && kind !== "provider" && kind !== "resources") return null
  try {
    const id = decodeURIComponent(key.slice(separator + 1))
    return id ? { kind, id } : null
  } catch {
    return null
  }
}

export type EventSubscribeMessage = {
  type: "subscribe"
  protocolVersion: typeof PROTOCOL_VERSION
  streams: EventStreamRef[]
  cursors: EventCursorMap
  /** Private terminal principal proof, sent only in a subscribe frame, never a URL. */
  terminalSecret?: string
  /** Opt in to per-connection lossless tool live-text deltas; absent/malformed = full frames. */
  toolUpdateDelta?: 1
  /** Opt in to per-connection lossless message_patch metadata/block elision; absent/malformed = full frames. Independent of toolUpdateDelta. */
  messagePatchDelta?: 1
}

export type EventClientMessage = EventSubscribeMessage | BrowserDiagnosticMessage | { type: "ping"; protocolVersion: typeof PROTOCOL_VERSION }

export type EventServerMessage =
  | {
      type: "hello"
      timestamp?: string
      protocolVersion: typeof PROTOCOL_VERSION
      service: "ompiui-server"
      subprotocol: typeof EVENT_WS_SUBPROTOCOL
    }
  | { channel: "event"; event: EventEnvelope }
  | { channel: "tool_delta"; event: EventEnvelope; baseLength: number; baseSequence: number }
  | { channel: "patch_delta"; event: EventEnvelope; baseSequence: number }
  | {
      channel: "control"
      type: "payload_omitted"
      stream: EventStreamRef
      cursor: EventCursor
      eventId: string
      eventChannel: EventChannel
      commandId?: string
    }
  | {
      channel: "control"
      type: "resync_required"
      streams: Partial<Record<EventStreamKey, { cursor: EventCursor; reason: EventResyncReason }>>
    }
  | { channel: "control"; type: "problem"; problem: Problem }
  | { type: "pong"; protocolVersion: typeof PROTOCOL_VERSION; t: number }

export type CommandAcceptedResponse = {
  command: CommandRecord
}
