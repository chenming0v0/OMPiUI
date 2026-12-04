import type { BranchSyncRequest, ImageInput, JsonObject, JsonValue, PiCommandParams, RegistrySnapshot, SessionActivityStatus, SubagentSteerParams } from "@ompiui/protocol"

export interface PiEventMeta {
  epoch: string
  sequence: number
  liveMessage?: { id: string; revision: number }
}

export type Unsubscribe = () => void

export interface SessionRuntime {
  getSessionId(): string
  getSessionFile(): string | undefined
  getCwd(): string

  onPiEvent(listener: (event: JsonObject, meta: PiEventMeta) => void): Unsubscribe
  onHead(listener: (head: JsonObject) => void): Unsubscribe
  onActivity?(listener: (status: SessionActivityStatus | null) => void): Unsubscribe
  onExtensionUi?(listener: (event: JsonObject) => void): Unsubscribe
  onExtensionDiagnostic?(listener: (event: JsonObject) => void): Unsubscribe
  onResourcesChanged?(listener: () => void): Unsubscribe
  onReplacement?(listener: (replacement: JsonObject) => void | Promise<void>): Unsubscribe
  onCrash?(listener: (error: Error) => void): Unsubscribe
  onClose?(listener: () => void): Unsubscribe

  getState(): JsonObject | Promise<JsonObject>
  getEntriesPage(cursor: string | undefined, limit: number, maxBytes: number): JsonObject | Promise<JsonObject>
  getBranchPage(cursor: string | undefined, limit: number, maxBytes: number, sync?: BranchSyncRequest): JsonObject | Promise<JsonObject>
  getEntryContent(entryId: string, offset?: number, etag?: string): JsonObject | Promise<JsonObject>
  getTree(params?: { cursor?: string; limit?: number; maxBytes?: number }): JsonValue | Promise<JsonValue>
  getAttachment(entryId: string, blockIndex: number, offset?: number, source?: "content" | "details"): JsonObject | Promise<JsonObject>
  getSubagentMessages(params: import("@ompiui/protocol").SubagentMessagesParams): JsonValue | Promise<JsonValue>
  steerSubagent(params: SubagentSteerParams): Promise<void>
  getRegistry(): RegistrySnapshot | Promise<RegistrySnapshot>
  getResourceVersions(): { registry: string; resources: string } | Promise<{ registry: string; resources: string }>
  listSkills(): JsonValue | Promise<JsonValue>
  getAsyncJobs(): JsonValue | Promise<JsonValue>
  inspectAsyncJob(id: string): JsonValue | Promise<JsonValue>
  cancelAsyncJob(id: string): JsonValue | Promise<JsonValue>
  toolInteraction(params: JsonObject): JsonValue | Promise<JsonValue>
  listPrompts(): JsonValue | Promise<JsonValue>
  listAgentsFiles(): JsonValue | Promise<JsonValue>

  prompt(text: string, images?: ImageInput[], options?: { expandPromptTemplates?: boolean; streamingBehavior?: "steer" | "followUp" }): Promise<void>
  steer(text: string, images?: ImageInput[]): Promise<void>
  followUp(text: string, images?: ImageInput[]): Promise<void>
  sendUserMessage(text: string, images?: ImageInput[], deliverAs?: "steer" | "followUp"): Promise<void>
  abort(): Promise<JsonValue | undefined>
  abortAndPrompt(text: string, images?: ImageInput[]): Promise<void>

  newSession(parentSession?: string): Promise<JsonObject>
  switchSession(sessionPath: string, cwdOverride?: string): Promise<JsonObject>
  moveSession(path: string): Promise<JsonObject>
  fork(entryId: string, position: "before" | "at"): Promise<JsonObject>
  importSession(inputPath: string, cwdOverride?: string): Promise<JsonObject>
  setSessionName(name: string): Promise<void>

  setModel(provider: string, modelId: string): Promise<void>
  cycleModel(direction?: "forward" | "backward"): Promise<void>
  setScopedModels(patterns: string[]): Promise<JsonValue | undefined>
  setThinkingLevel(level: string): Promise<void>
  cycleThinkingLevel(): Promise<JsonValue | undefined>

  setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void>
  setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void>
  setInterruptMode(mode: "immediate" | "wait"): Promise<void>
  clearQueue(maxResultBytes?: number): Promise<JsonValue | undefined>
  removeQueuedMessage(kind: "steering" | "followUp", index: number, entryId: string, maxResultBytes?: number, returnContent?: boolean): Promise<JsonValue>
  /** 原子提交队列中的一条（kind=steering 本轮 / followUp 下一轮）：受理成功才出队 */
  sendQueuedMessage(kind: "steering" | "followUp", index: number, entryId: string, maxResultBytes?: number): Promise<void>

  compact(customInstructions?: string, mode?: 'soft' | 'remote' | 'snapcompact'): Promise<JsonValue | undefined>
  abortCompaction(): Promise<void>
  abortBranchSummary(): Promise<void>
  setAutoCompaction(enabled: boolean): Promise<void>
  setAutoRetry(enabled: boolean): Promise<void>
  abortRetry(): Promise<void>

  bash(command: string, excludeFromContext?: boolean, clientId?: string): Promise<JsonValue | undefined>
  abortBash(): Promise<void>

  setActiveTools(toolNames: string[]): Promise<void>
  invokeTool(name: string, args?: JsonObject): Promise<JsonValue | undefined>
  invokeCommand(name: string, args?: string): Promise<JsonValue | undefined>
  getCommandCompletions(name: string, prefix: string): Promise<JsonValue | undefined>

  /** Official native GoalRuntime lifecycle; no UI-owned continuation or goal state. */
  manageGoal(params: PiCommandParams["goal"]): Promise<JsonObject>

  navigateTree(entryId: string, options?: Omit<PiCommandParams["navigateTree"], "entryId">): Promise<JsonObject>
  setLabel(entryId: string, label?: string): Promise<void>

  sendCustomMessage(
    customType: string,
    content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>,
    options: {
      display: boolean
      details?: JsonValue
      triggerTurn?: boolean
      deliverAs?: "steer" | "followUp" | "nextTurn"
    },
  ): Promise<void>
  appendCustomEntry(customType: string, data?: JsonValue): Promise<void>

  exportHtml(outputPath: string): Promise<JsonValue | undefined>
  exportJsonl(outputPath: string): Promise<JsonValue | undefined>

  waitForIdle(): Promise<void>
  reload(): Promise<void>
  respondExtensionUi(requestId: string, response: JsonObject): Promise<boolean>
  setExtensionEditorState(text: string): Promise<void>

  /** Offscreen extension TUI mirror (component widgets / custom() / footer / header). */
  extensionTuiInput(data: string): void
  extensionTuiResize(cols: number, rows: number): void
  extensionTuiRedraw(): void

  dispose(): Promise<void>
}

export interface CatalogProvider {
  listSessions(cwd: string): Promise<JsonValue>
  listAllSessions(): Promise<JsonValue>
  listChildSessions(parentSessionFile: string): Promise<JsonValue>
  findSessionById(sessionId: string): Promise<JsonObject | null>
  findSessionByFile(sessionFile: string): Promise<JsonObject | null>
  createSession(cwd: string): Promise<JsonValue>
  previewSession(cwd: string, sessionFile: string, params?: { cursor?: string; limit?: number; maxBytes?: number }): Promise<JsonValue>
  previewSessionById(sessionId: string, params?: BranchSyncRequest & { cursor?: string; limit?: number; maxBytes?: number }): Promise<JsonValue>
  readSession(sessionId: string, query: string, params?: JsonObject): Promise<JsonValue>
  copySession(sessionId: string): Promise<JsonObject>
  deleteSession(cwd: string, sessionFile: string): Promise<JsonObject | null>
  listModels(): Promise<JsonValue>
  getSettings(cwd: string): JsonValue | Promise<JsonValue>
  patchSettings(cwd: string, patch: JsonObject): Promise<JsonValue>
  getModelRoles(): JsonValue | Promise<JsonValue>
  setModelRoles(roles: JsonObject): JsonValue | Promise<JsonValue>
}
