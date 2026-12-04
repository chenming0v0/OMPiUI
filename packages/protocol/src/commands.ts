import type { JsonObject, JsonValue } from "./json.js"
import type { ExtensionUiDialogResponse } from "./extension-ui.js"

export const CORE_COMMAND_TYPES = [
  "prompt",
  "steer",
  "followUp",
  "sendUserMessage",
  "abort",
  "abortAndPrompt",
  "newSession",
  "switchSession",
  "moveSession",
  "fork",
  "importSession",
  "setSessionName",
  "setModel",
  "cycleModel",
  "setScopedModels",
  "setThinkingLevel",
  "cycleThinkingLevel",
  "setSteeringMode",
  "setFollowUpMode",
  "setInterruptMode",
  "clearQueue",
  "sendQueuedMessage",
  "compact",
  "abortCompaction",
  "abortBranchSummary",
  "setAutoCompaction",
  "setAutoRetry",
  "abortRetry",
  "bash",
  "abortBash",
  "setActiveTools",
  "invokeTool",
  "invokeCommand",
  "navigateTree",
  "setLabel",
  "sendCustomMessage",
  "appendCustomEntry",
  "exportHtml",
  "exportJsonl",
  "waitForIdle",
  "reload",
  "respondExtensionUi",
  "setExtensionEditorState",
  "subagent.messages",
  "subagent.steer",
] as const

export type CoreCommandType = (typeof CORE_COMMAND_TYPES)[number]

export type QueueDeliveryMode = "all" | "one-at-a-time"

export type ImageInput = {
  type: "image"
  data: string
  mimeType: string
}

export type CustomMessageContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }

export type PromptParams = {
  text: string
  images?: ImageInput[]
  expandPromptTemplates?: boolean
  streamingBehavior?: "steer" | "followUp"
}

export type SteerParams = {
  text: string
  images?: ImageInput[]
}

export type FollowUpParams = {
  text: string
  images?: ImageInput[]
}

export type SendUserMessageParams = {
  text: string
  images?: ImageInput[]
  deliverAs?: "steer" | "followUp"
  composerDraftVersion?: string
}

/** 立即提交指定队列中的一条；kind 标识来源队列，index 为该队列下标。 */
export type ComposerDraftDelivery = "steer" | "followUp" | "abortAndPrompt"

/** OMPiUI's composer surface (not an OMP RPC editor or history entry). */
export type SharedComposerDraft = {
  version: string | null
  text: string
  attachments: JsonObject[]
  delivery: ComposerDraftDelivery
  /** Allows an edit already in progress to follow an accepted send of its base. */
  clearedVersion?: string
}

export type SetSharedComposerDraftParams = {
  baseVersion: string | null
  text: string
  attachments?: JsonObject[]
  delivery: ComposerDraftDelivery
}

export type SendQueuedMessageParams = {
  kind: "steering" | "followUp"
  index: number
  entryId: string
}

export type NewSessionParams = {
  parentSession?: string
}

export type SwitchSessionParams = {
  sessionPath: string
  cwdOverride?: string
}

export type ForkParams = {
  entryId: string
  /** 缺省 "at"（worker 侧补默认值） */
  position?: "before" | "at"
}

export type ImportSessionParams = {
  inputPath: string
  cwdOverride?: string
}

export type SetSessionNameParams = {
  name: string
}

export type SetModelParams = {
  provider: string
  modelId: string
}

export type CycleModelParams = {
  direction?: "forward" | "backward"
}

export type SetScopedModelsParams = {
  patterns: string[]
}

export type SetThinkingLevelParams = {
  level: string
}

export type SetQueueModeParams = {
  mode: QueueDeliveryMode
}

export type CompactParams = {
  customInstructions?: string
  mode?: 'soft' | 'remote' | 'snapcompact'
}

export type SetEnabledParams = {
  enabled: boolean
}

export type BashParams = {
  command: string
  excludeFromContext?: boolean
  /** 前端生成的关联键：作为 bash_execution_update 事件的 id 透传 */
  clientId?: string
}

export type SetActiveToolsParams = {
  toolNames: string[]
}

export type InvokeToolParams = {
  name: string
  arguments?: JsonObject
}

export type InvokeCommandParams = {
  name: string
  args?: string
}

export type NavigateTreeParams = {
  entryId: string
  summarize?: boolean
  customInstructions?: string
  trackRedo?: boolean
  redoPlanId?: string
}

export type SetLabelParams = {
  entryId: string
  label?: string
}

export type SendCustomMessageParams = {
  customType: string
  content: CustomMessageContent[]
  display: boolean
  details?: JsonValue
  triggerTurn?: boolean
  deliverAs?: "steer" | "followUp" | "nextTurn"
}

export type AppendCustomEntryParams = {
  customType: string
  data?: JsonValue
}

export type ExportParams = {
  outputPath: string
}

export type RespondExtensionUiParams = {
  requestId: string
  response: ExtensionUiDialogResponse
}

export type SetExtensionEditorStateParams = {
  text: string
}

export type ExtensionTuiInputParams = {
  data: string
}

export type ExtensionTuiResizeParams = {
  cols: number
  rows: number
}

export type SubagentMessagesParams = {
  subagentId?: string
  sessionFile?: string
  fromByte?: number
  sync?: import("./subagent-sync.js").SubagentSyncRequest
}

export type SubagentSteerParams = {
  subagentId: string
  message: string
  /** Expected child transcript; reject a reused id targeting a different child. */
  sessionFile?: string
}

export type SessionChildrenParams = {
  sessionFile: string
}

export type SessionFindByIdParams = {
  sessionId: string
}

export type CoreCommandParams = {
  prompt: PromptParams
  steer: SteerParams
  followUp: FollowUpParams
  sendUserMessage: SendUserMessageParams
  abort: Record<string, never>
  abortAndPrompt: SteerParams & { composerDraftVersion?: string }
  newSession: NewSessionParams
  switchSession: SwitchSessionParams
  moveSession: { path: string }
  fork: ForkParams
  importSession: ImportSessionParams
  setSessionName: SetSessionNameParams
  setModel: SetModelParams
  cycleModel: CycleModelParams
  setScopedModels: SetScopedModelsParams
  setThinkingLevel: SetThinkingLevelParams
  cycleThinkingLevel: Record<string, never>
  setSteeringMode: SetQueueModeParams
  setFollowUpMode: SetQueueModeParams
  setInterruptMode: { mode: "immediate" | "wait" }
  clearQueue: Record<string, never>
  sendQueuedMessage: SendQueuedMessageParams
  compact: CompactParams
  abortCompaction: Record<string, never>
  abortBranchSummary: Record<string, never>
  setAutoCompaction: SetEnabledParams
  setAutoRetry: SetEnabledParams
  abortRetry: Record<string, never>
  bash: BashParams
  abortBash: Record<string, never>
  setActiveTools: SetActiveToolsParams
  invokeTool: InvokeToolParams
  invokeCommand: InvokeCommandParams
  navigateTree: NavigateTreeParams
  setLabel: SetLabelParams
  sendCustomMessage: SendCustomMessageParams
  appendCustomEntry: AppendCustomEntryParams
  exportHtml: ExportParams
  exportJsonl: ExportParams
  waitForIdle: Record<string, never>
  reload: Record<string, never>
  respondExtensionUi: RespondExtensionUiParams
  setExtensionEditorState: SetExtensionEditorStateParams
  "extensionUi.tuiInput": ExtensionTuiInputParams
  "extensionUi.tuiResize": ExtensionTuiResizeParams
  "extensionUi.tuiRedraw": Record<string, never>
  "subagent.messages": SubagentMessagesParams
  "subagent.steer": SubagentSteerParams
}
