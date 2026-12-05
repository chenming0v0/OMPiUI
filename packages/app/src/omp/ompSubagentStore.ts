import type { JsonObject } from '@ompiui/protocol'
import { subagentDisplayTitle } from './ompSubagentFormat'
import {
  appendTranscriptEvent,
  transcriptItemsFromMessages,
  type OmpSubagentTranscriptItem,
} from './ompSubagentTranscript'
export { transcriptItemsFromMessages, type OmpSubagentTranscriptItem } from './ompSubagentTranscript'

/**
 * OMP 子代理实时状态（来源：`omp --mode rpc` 的 subagent_lifecycle /
 * subagent_progress / subagent_event 帧，经 worker 的 omp.subagent 通道转发）。
 *
 * OMP 在每个子代理帧上带 parentToolCallId —— 正好对应主时间线里 task 工具
 * 调用的 call.id，TaskRenderer 据此把实时转录内联到对应工具行
 * （OpenCodeUI 的 SubSessionView 语义）。查找走全局 toolCallId 索引，
 * 与"消息列表属于哪个 session"解耦（分屏场景下也正确）。
 *
 * 更新一律不可变替换 run 对象（useSyncExternalStore 按 Object.is 判变化）。
 */

export type OmpSubagentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted' | 'unknown'

export type OmpSubagentToolBadge = {
  tool: string
  args: string
  endMs: number
}

export type OmpSubagentProgress = {
  status?: OmpSubagentStatus
  currentTool?: string
  currentToolArgs?: string
  currentToolStartMs?: number
  recentTools: OmpSubagentToolBadge[]
  recentOutput: string[]
  toolCount: number
  requests: number
  tokens: number
  contextTokens?: number
  contextWindow?: number
  cost: number
  durationMs: number
  resolvedModel?: string
  lastIntent?: string
}

export type OmpSubagentRun = {
  id: string
  /** Worker generation for a stable registry ID reused by later task calls. */
  runId?: string
  /** Derived from an observed new start with the same native owner/file; not a native run ID. */
  isFollowUp?: boolean
  identityAmbiguous?: boolean
  startToken?: string
  observationEpoch?: string
  observationId?: string
  activityVersion?: number
  observationSequence?: number
  activity?: 'running' | 'idle' | 'unavailable'
  pendingAsync?: boolean
  mergeStatus?: 'unconfirmed' | 'failed'
  mergeError?: string
  changesApplied?: boolean | null
  sessionId: string
  parentToolCallId?: string
  agent: string
  description?: string
  task: string
  status: OmpSubagentStatus
  sessionFile?: string
  index: number
  detached: boolean
  progress?: OmpSubagentProgress
  /** 子代理会话事件转出的轻量转录（subagent_event 帧） */
  transcript: OmpSubagentTranscriptItem[]
  /** Successfully read disk history for this generation. */
  historyLoaded?: boolean
  historyTruncated?: boolean
  historyHasMore?: boolean
  startedAt: number
  endedAt?: number
}

export type OmpSubagentSnapshot = {
  runs: OmpSubagentRun[]
  revision: number
}

function asRecord(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function normalizeStatus(value: unknown): OmpSubagentStatus {
  switch (value) {
    case 'started':
    case 'running':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'aborted':
      return 'aborted'
    case 'unknown':
      return 'unknown'
    default:
      return 'pending'
  }
}

function isTerminalStatus(status: OmpSubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted'
}

/** 事件可能从 session/server 两条流乱序到达；终态不能被旧的 running/pending 覆盖。 */
function mergeStatus(current: OmpSubagentStatus, incoming: OmpSubagentStatus): OmpSubagentStatus {
  if (isTerminalStatus(current) && !isTerminalStatus(incoming)) return current
  if (isTerminalStatus(current) && isTerminalStatus(incoming) && current !== incoming) return current
  if (current === 'running' && incoming === 'pending') return current
  return incoming
}

function normalizeProgress(raw: unknown): OmpSubagentProgress | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const recentTools = Array.isArray(record.recentTools)
    ? record.recentTools
        .map(item => {
          const tool = asRecord(item)
          return {
            tool: str(tool?.tool) ?? '',
            args: str(tool?.args) ?? '',
            endMs: typeof tool?.endMs === 'number' ? tool.endMs : 0,
          }
        })
        .filter(item => item.tool)
    : []
  return {
    status: normalizeStatus(record.status),
    currentTool: str(record.currentTool),
    currentToolArgs: str(record.currentToolArgs),
    currentToolStartMs: typeof record.currentToolStartMs === 'number' ? record.currentToolStartMs : undefined,
    recentTools,
    recentOutput: Array.isArray(record.recentOutput) ? record.recentOutput.map(String).slice(-12) : [],
    toolCount: typeof record.toolCount === 'number' ? record.toolCount : recentTools.length,
    requests: typeof record.requests === 'number' ? record.requests : 0,
    tokens: typeof record.tokens === 'number' ? record.tokens : 0,
    contextTokens: typeof record.contextTokens === 'number' ? record.contextTokens : undefined,
    contextWindow: typeof record.contextWindow === 'number' ? record.contextWindow : undefined,
    cost: typeof record.cost === 'number' ? record.cost : 0,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : 0,
    resolvedModel: str(record.resolvedModel),
    lastIntent: str(record.lastIntent),
  }
}

const EMPTY_RUNS: OmpSubagentRun[] = []

function runKey(sessionId: string, id: string): string { return `${sessionId}\0${id}` }

class OmpSubagentStore {
  /** Parent session + native registry ID; names may repeat across native processes. */
  private runs = new Map<string, OmpSubagentRun>()
  /** sessionId → run.id[]（会话级面板用） */
  private bySession = new Map<string, string[]>()
  /** parentToolCallId → run.id[]（TaskRenderer 分片索引；不扫整表） */
  private byToolCall = new Map<string, string[]>()
  /** 防止重连/双流把同一份子代理事件重复追加到转录。 */
  private eventFingerprints = new Map<string, Set<string>>()
  private retiredRuns = new Set<string>()
  private retiredObservations = new Set<string>()
  private revision = 0
  private listeners = new Set<() => void>()
  private eventListeners = new Set<(run: OmpSubagentRun, event: JsonObject) => void>()

  /** Full native frames for an open conversation; unlike transcript badges, retain tool payloads. */
  subscribeEvents = (listener: (run: OmpSubagentRun, event: JsonObject) => void): (() => void) => {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }
  /** useSyncExternalStore 要求 getSnapshot 返回稳定引用：按 revision 缓存 */
  private cachedSnapshot: OmpSubagentSnapshot = { runs: [], revision: 0 }
  /** 查询键（toolCallId+parentSessionId）→ 版本号：只有该键涉及的 run 变化才递增 */
  private keyVersions = new Map<string, number>()
  /** 查询键 → 按版本缓存的分片（TaskRenderer 的 useSyncExternalStore 快照） */
  private keyCache = new Map<string, { version: number; runs: OmpSubagentRun[] }>()
  /** 通知合并：同一帧内的高频子代理帧只触发一轮 listener（rAF 对齐绘制） */
  private notifyScheduled = false

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): OmpSubagentSnapshot => {
    if (this.cachedSnapshot.revision !== this.revision) {
      this.cachedSnapshot = {
        runs: [...this.runs.values()].sort((a, b) => a.index - b.index),
        revision: this.revision,
      }
    }
    return this.cachedSnapshot
  }

  runsForSession(sessionId: string): OmpSubagentRun[] {
    const ids = this.bySession.get(sessionId) ?? []
    return ids.map(id => this.runs.get(id)).filter((run): run is OmpSubagentRun => Boolean(run))
  }

  /**
   * 按 task 工具调用 call.id 查内联转录分片（TaskRenderer 的订阅快照）。
   * 引用稳定性按查询键维护：别的 run 刷帧不会让本键的分片换引用，
   * 否则长会话里每个 TaskRenderer 都跟着每一个子代理帧重渲染（卡死根因）。
   */
  getRunsForToolCall = (
    toolCallId: string | undefined,
    parentSessionId: string | null | undefined,
  ): OmpSubagentRun[] => {
    if (!toolCallId) return EMPTY_RUNS
    const key = `${parentSessionId ?? ''}\u0000${toolCallId}`
    const version = this.keyVersions.get(key) ?? 0
    const cached = this.keyCache.get(key)
    if (cached && cached.version === version) return cached.runs
    const ids = this.byToolCall.get(toolCallId) ?? []
    const runs = ids
      .map(id => this.runs.get(id))
      .filter((run): run is OmpSubagentRun => {
        if (!run) return false
        return !parentSessionId || run.sessionId === parentSessionId
      })
      .sort((a, b) => a.index - b.index)
    this.keyCache.set(key, { version, runs })
    return runs
  }

  clearSession(sessionId: string): void {
    const ids = this.bySession.get(sessionId)
    if (!ids) return
    const affectedKeys = new Set<string>()
    for (const id of ids) {
      const run = this.runs.get(id)
      if (run) {
        this.touchKey(run)
        if (run.parentToolCallId) {
          affectedKeys.add(`${sessionId}\u0000${run.parentToolCallId}`)
          affectedKeys.add(`\u0000${run.parentToolCallId}`)
        }
        this.unlinkToolCall(run)
      }
      this.runs.delete(id)
      this.eventFingerprints.delete(id)
    }
    this.bySession.delete(sessionId)
    for (const key of affectedKeys) {
      this.keyCache.delete(key)
      this.keyVersions.delete(key)
    }
    for (const key of this.keyCache.keys()) {
      if (key.startsWith(`${sessionId}\u0000`)) this.keyCache.delete(key)
    }
    for (const key of this.keyVersions.keys()) {
      if (key.startsWith(`${sessionId}\u0000`)) this.keyVersions.delete(key)
    }
    this.bump()
  }

  clearAll(): void {
    this.runs.clear()
    this.bySession.clear()
    this.byToolCall.clear()
    this.eventFingerprints.clear()
    this.retiredRuns.clear()
    this.retiredObservations.clear()
    this.keyCache.clear()
    this.keyVersions.clear()
    this.bump()
  }

  private unlinkToolCall(run: OmpSubagentRun): void {
    const callId = run.parentToolCallId
    if (!callId) return
    const ids = this.byToolCall.get(callId)
    if (!ids) return
    const next = ids.filter(id => id !== runKey(run.sessionId, run.id))
    if (next.length > 0) this.byToolCall.set(callId, next)
    else this.byToolCall.delete(callId)
  }

  private linkToolCall(run: OmpSubagentRun): void {
    const callId = run.parentToolCallId
    if (!callId) return
    const ids = this.byToolCall.get(callId) ?? []
    const key = runKey(run.sessionId, run.id)
    if (!ids.includes(key)) this.byToolCall.set(callId, [...ids, key])
  }

  /** run 的查找键（旧值 + 新值）全部标脏：受影响的 TaskRenderer 分片换引用 */
  private touchKey(...runs: (OmpSubagentRun | undefined)[]): void {
    const keys = new Set<string>()
    for (const run of runs) {
      if (!run) continue
      const callId = run.parentToolCallId
      if (!callId) continue
      keys.add(`${run.sessionId}\u0000${callId}`)
      // parentSessionId 为空的订阅（分屏/导航态切换）匹配任意会话
      keys.add(`\u0000${callId}`)
    }
    for (const key of keys) this.keyVersions.set(key, (this.keyVersions.get(key) ?? 0) + 1)
  }

  private bump(): void {
    this.revision += 1
    this.scheduleNotify()
  }

  private scheduleNotify(): void {
    if (this.notifyScheduled) return
    this.notifyScheduled = true
    const flush = () => {
      this.notifyScheduled = false
      for (const listener of this.listeners) listener()
    }
    // 子代理流式帧的到达率远高于绘制率；合并到下一帧前只通知一轮。
    // revision 在 bump 时已同步递增，任何 getSnapshot 读到的都是最新数据。
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => flush())
    else setTimeout(flush, 16)
  }

  private upsert(sessionId: string, id: string, fn: (run: OmpSubagentRun) => OmpSubagentRun): void {
    const key = runKey(sessionId, id)
    const existing = this.runs.get(key)
    const base: OmpSubagentRun = existing ?? {
      id,
      sessionId,
      agent: 'task',
      task: '',
      status: 'pending',
      index: this.runs.size,
      detached: false,
      transcript: [],
      startedAt: Date.now(),
    }
    let next = fn(base)
    if (existing && next === existing) return
    if (isTerminalStatus(next.status)) {
      const unfinished = next.transcript.some(item => item.streaming || item.toolStatus === 'running' || item.toolStatus === 'pending')
      next = {
        ...next,
        progress: next.progress ? { ...next.progress, status: next.status, currentTool: undefined, currentToolArgs: undefined, currentToolStartMs: undefined } : undefined,
        transcript: unfinished ? next.transcript.map(item => ({
          ...item, streaming: false,
          toolStatus: item.toolStatus === 'running' || item.toolStatus === 'pending' ? 'error' : item.toolStatus,
        })) : next.transcript,
      }
    }
    this.runs.set(key, next)
    if (existing && existing.parentToolCallId && existing.parentToolCallId !== next.parentToolCallId) {
      this.unlinkToolCall(existing)
    }
    this.linkToolCall(next)
    if (existing !== next) this.touchKey(existing, next)
    const sessionIds = this.bySession.get(next.sessionId) ?? []
    if (!sessionIds.includes(key)) this.bySession.set(next.sessionId, [...sessionIds, key])
    this.bump()
  }

  private acceptRun(sessionId: string, id: string, payload: JsonObject, started = false): boolean {
    const incoming = str(payload.runId)
    const current = this.runs.get(runKey(sessionId, id))
    if (incoming && this.retiredRuns.has(incoming)) return false
    const sameRuntime = !incoming || !current?.runId || incoming.split(':')[0] === current.runId.split(':')[0]
    if (sameRuntime && typeof payload.observationSequence === 'number' && current?.observationSequence !== undefined &&
      payload.observationSequence < current.observationSequence) return false
    const parent = str(payload.parentToolCallId)
    if (!incoming && !started && current?.parentToolCallId && parent && current.parentToolCallId !== parent) return false
    const replacement = incoming ? incoming !== current?.runId : started && current &&
      parent && parent !== current.parentToolCallId
    if (!replacement) return true
    if (current?.runId) this.retiredRuns.add(current.runId)
    if (this.retiredRuns.size > 512) this.retiredRuns.delete(this.retiredRuns.values().next().value!)
    this.upsert(sessionId, id, () => ({
      id, runId: incoming, sessionId, agent: 'task', task: '', status: 'pending',
      index: typeof payload.index === 'number' ? payload.index : current?.index ?? this.runs.size,
      detached: false, transcript: [], historyLoaded: false, startedAt: Date.now(),
      ...(sameRuntime ? {
        observationEpoch: current?.observationEpoch, observationId: current?.observationId,
        observationSequence: current?.observationSequence,
        activityVersion: current?.activityVersion, activity: current?.activity, pendingAsync: current?.pendingAsync,
      } : {}),
    }))
    this.eventFingerprints.delete(runKey(sessionId, id))
    return true
  }

  private withObservation(run: OmpSubagentRun, payload: JsonObject): OmpSubagentRun {
    const epoch = str(payload.observationEpoch)
    const id = str(payload.observationId)
    const version = typeof payload.activityVersion === 'number' ? payload.activityVersion : undefined
    const sequence = typeof payload.observationSequence === 'number' ? payload.observationSequence : undefined
    if (run.observationSequence !== undefined && sequence !== undefined && sequence < run.observationSequence) return run
    const identity = epoch && id ? `${epoch}:${id}` : undefined
    const previousIdentity = run.observationEpoch && run.observationId ? `${run.observationEpoch}:${run.observationId}` : undefined
    if (identity && this.retiredObservations.has(identity)) return run
    if (identity && identity === previousIdentity && version !== undefined && version < (run.activityVersion ?? 0)) return run
    if (identity && previousIdentity && identity !== previousIdentity) {
      this.retiredObservations.add(previousIdentity)
      if (this.retiredObservations.size > 512) this.retiredObservations.delete(this.retiredObservations.values().next().value!)
    }
    const activity = payload.activity === 'running' || payload.activity === 'idle' || payload.activity === 'unavailable'
      ? payload.activity : run.activity
    const pendingAsync = typeof payload.pendingAsync === 'boolean' ? payload.pendingAsync : run.pendingAsync
    const identityAmbiguous = typeof payload.identityAmbiguous === 'boolean' ? payload.identityAmbiguous : run.identityAmbiguous
    // The worker can reconcile definitive terminal evidence on an observation,
    // without another lifecycle frame. Idle alone still does not imply completion.
    const incomingStatus = payload.status === undefined ? run.status : mergeStatus(run.status, normalizeStatus(payload.status))
    const status = activity === 'running' ? 'running' : activity && (!isTerminalStatus(incomingStatus) || identityAmbiguous)
      ? activity === 'idle' && pendingAsync ? 'pending' : 'unknown'
      : incomingStatus
    return { ...run, observationEpoch: epoch ?? run.observationEpoch, observationId: id ?? run.observationId,
      observationSequence: sequence ?? run.observationSequence,
      parentToolCallId: str(payload.parentToolCallId) ?? run.parentToolCallId,
      sessionFile: str(payload.sessionFile) ?? run.sessionFile,
      agent: str(payload.agent) ?? run.agent,
      isFollowUp: typeof payload.isFollowUp === 'boolean' ? payload.isFollowUp : run.isFollowUp,
      startToken: str(payload.startToken) ?? run.startToken,
      identityAmbiguous,
      activityVersion: version ?? run.activityVersion, activity, pendingAsync, status,
      endedAt: isTerminalStatus(status) ? run.endedAt ?? Date.now() : undefined }
  }

  applyObservation(sessionId: string, payload: JsonObject): void {
    const id = str(payload.id)
    if (!id || payload.rootSessionId !== sessionId || !this.acceptRun(sessionId, id, payload)) return
    this.upsert(sessionId, id, run => this.withObservation(run, payload))
  }

  applyLifecycle(sessionId: string, payload: JsonObject): void {
    const id = str(payload.id)
    if (!id) return
    const current = this.runs.get(runKey(sessionId, id))
    if (!payload.runId && current?.identityAmbiguous && isTerminalStatus(normalizeStatus(payload.status))) return
    if (!this.acceptRun(sessionId, id, payload, payload.status === 'started')) return
    this.upsert(sessionId, id, run => {
      const incomingStatus = payload.status === undefined ? run.status : normalizeStatus(payload.status)
      const status = mergeStatus(run.status, incomingStatus)
      return this.withObservation({
        ...run,
        identityAmbiguous: typeof payload.identityAmbiguous === 'boolean' ? payload.identityAmbiguous : run.identityAmbiguous,
        startToken: str(payload.startToken) ?? run.startToken,
        parentToolCallId: str(payload.parentToolCallId) ?? run.parentToolCallId,
        agent: str(payload.agent) ?? run.agent,
        isFollowUp: typeof payload.isFollowUp === 'boolean' ? payload.isFollowUp : run.isFollowUp,
        description: subagentDisplayTitle(str(payload.description)) ?? run.description,
        task: str(payload.task) ?? str(payload.assignment) ?? run.task,
        status,
        sessionFile: str(payload.sessionFile) ?? run.sessionFile,
        index: typeof payload.index === 'number' ? payload.index : run.index,
        detached: typeof payload.detached === 'boolean' ? payload.detached : run.detached,
        endedAt: isTerminalStatus(status) && !run.endedAt ? Date.now() : run.endedAt,
      }, payload)
    })
  }

  applyProgress(sessionId: string, payload: JsonObject): void {
    // 官方进度帧的身份在 progress.id；旧版镜像也可能带外层 id。
    let id = str(payload.id) ?? str(asRecord(payload.progress)?.id)
    if (!id && typeof payload.index === 'number') {
      id = this.runsForSession(sessionId).find(run => run.index === payload.index)?.id
    }
    if (!id) return
    const current = this.runs.get(runKey(sessionId, id))
    if (!payload.runId && current?.identityAmbiguous && isTerminalStatus(normalizeStatus(asRecord(payload.progress)?.status))) return
    if (!this.acceptRun(sessionId, id, payload)) return
    this.upsert(sessionId, id, run => {
      const rawProgress = asRecord(payload.progress)
      const progress =
        normalizeProgress(payload.progressDelta ? { ...run.progress, ...rawProgress } : rawProgress) ?? run.progress
      if (payload.progressDelta && progress && run.progress) {
        if (!rawProgress || !Object.hasOwn(rawProgress, 'recentOutput'))
          progress.recentOutput = run.progress.recentOutput
        if (!rawProgress || !Object.hasOwn(rawProgress, 'recentTools')) progress.recentTools = run.progress.recentTools
      }
      const incomingStatus = progress?.status && progress.status !== 'pending' ? progress.status : run.status
      const status = mergeStatus(run.status, incomingStatus)
      return this.withObservation({
        ...run,
        identityAmbiguous: typeof payload.identityAmbiguous === 'boolean' ? payload.identityAmbiguous : run.identityAmbiguous,
        task: str(payload.task) ?? str(payload.assignment) ?? run.task,
        description: subagentDisplayTitle(str(payload.description)) ?? run.description,
        parentToolCallId: str(payload.parentToolCallId) ?? run.parentToolCallId,
        sessionFile: str(payload.sessionFile) ?? run.sessionFile,
        agent: str(payload.agent) ?? run.agent,
        isFollowUp: typeof payload.isFollowUp === 'boolean' ? payload.isFollowUp : run.isFollowUp,
        progress,
        status,
        endedAt: isTerminalStatus(status) && !run.endedAt ? Date.now() : run.endedAt,
      }, payload)
    })
  }

  applyEvent(sessionId: string, payload: JsonObject, eventId?: string): void {
    const id = str(payload.id)
    const event = asRecord(payload.event)
    if (!id || !event) return
    if (!this.acceptRun(sessionId, id, payload)) return
    const fingerprint = eventId ?? JSON.stringify(event)
    const key = runKey(sessionId, id)
    const seen = this.eventFingerprints.get(key) ?? new Set<string>()
    if (seen.has(fingerprint)) return
    seen.add(fingerprint)
    // 只保留最近一小段事件指纹，避免长任务的去重表无限增长。
    if (seen.size > 512) {
      const oldest = seen.values().next().value
      if (typeof oldest === 'string') seen.delete(oldest)
    }
    this.eventFingerprints.set(key, seen)
    this.upsert(sessionId, id, run => {
      const transcript = appendTranscriptEvent(event, run.transcript)
      if (transcript === run.transcript && payload.observationSequence === undefined && !payload.parentToolCallId) return run
      return this.withObservation({
        ...run,
        parentToolCallId: str(payload.parentToolCallId) ?? run.parentToolCallId,
        sessionFile: str(payload.sessionFile) ?? run.sessionFile,
        index: typeof payload.index === 'number' ? payload.index : run.index,
        agent: str(payload.agent) ?? run.agent,
        transcript,
        historyLoaded:
          event.phase === 'message_end' && transcript.some(item => (item.textOffset ?? 0) > 0)
            ? false
            : run.historyLoaded,
      }, payload)
    })
    const accepted = this.runs.get(key)
    if (accepted) for (const listener of this.eventListeners) listener(accepted, event)
  }

  markSessionCrashed(sessionId: string): void {
    for (const run of this.runsForSession(sessionId)) {
      if (isTerminalStatus(run.status)) continue
      if (run.observationId || run.identityAmbiguous) {
        this.upsert(sessionId, run.id, current => ({ ...current, status: 'unknown', activity: 'unavailable', pendingAsync: false }))
      } else this.settleRun(sessionId, run.id, 'failed')
    }
  }

  private settleRun(sessionId: string, runId: string, status: 'failed' | 'aborted'): void {
    this.upsert(sessionId, runId, current => ({
      ...current,
      status,
      endedAt: Date.now(),
      progress: current.progress ? { ...current.progress, status } : undefined,
      transcript: current.transcript.map(item => ({
        ...item,
        streaming: false,
        toolStatus: item.toolStatus === 'running' || item.toolStatus === 'pending' ? 'error' : item.toolStatus,
      })),
    }))
  }

  /**
   * 磁盘转录回填（get_subagent_messages）：导航离开/页面刷新期间错过的
   * subagent_event 帧从子会话文件补回来。只在当前转录为空时生效——
   * 非空说明实时帧已在推进（回填响应晚到的竞态），保持现状即可。
   * 刷新后只收到增量尾部的预览，待终态再用原生历史补齐。
   */
  applyHistory(
    sessionId: string,
    id: string,
    messages: unknown[],
    page?: { truncated: boolean; hasMore: boolean },
    expected?: { runId?: string; sessionFile?: string },
  ): void {
    const current = this.runs.get(runKey(sessionId, id))
    if (!current || current.sessionId !== sessionId || (expected && (current.runId !== expected.runId || current.sessionFile !== expected.sessionFile))) return
    this.upsert(sessionId, id, run => {
      const incomplete = run.transcript.some(item => (item.textOffset ?? 0) > 0)
      const terminal = isTerminalStatus(run.status)
      return {
        ...run,
        historyLoaded: !incomplete || terminal,
        historyTruncated: page?.truncated,
        historyHasMore: page?.hasMore,
        transcript:
          run.transcript.length > 0 && !(terminal && (incomplete || run.historyLoaded) && messages.length > 0)
            ? run.transcript
            : transcriptItemsFromMessages(messages),
      }
    })
  }

  /** state.get 恢复快照（worker 从最近 lifecycle/progress 帧累计的注册表） */
  applySnapshot(sessionId: string, runs: unknown[], settled = false): void {
    const present = new Set<string>()
    for (const raw of runs) {
      const record = asRecord(raw)
      const id = str(record?.id)
      if (!record || !id) continue
      present.add(id)
      if (!this.acceptRun(sessionId, id, record)) continue
      this.upsert(sessionId, id, run => {
        const incomingStatus = record.status === undefined ? run.status : normalizeStatus(record.status)
        const status = mergeStatus(run.status, incomingStatus)
        return this.withObservation({
          ...run,
          identityAmbiguous: typeof record.identityAmbiguous === 'boolean' ? record.identityAmbiguous : run.identityAmbiguous,
          startToken: str(record.startToken) ?? run.startToken,
          parentToolCallId: str(record.parentToolCallId) ?? run.parentToolCallId,
          agent: str(record.agent) ?? run.agent,
          isFollowUp: typeof record.isFollowUp === 'boolean' ? record.isFollowUp : run.isFollowUp,
          description: subagentDisplayTitle(str(record.description)) ?? run.description,
          task: str(record.task) ?? str(record.assignment) ?? run.task,
          status,
          sessionFile: str(record.sessionFile) ?? run.sessionFile,
          index: typeof record.index === 'number' ? record.index : run.index,
          detached: typeof record.detached === 'boolean' ? record.detached : run.detached,
          progress: normalizeProgress(record.progress) ?? run.progress,
          endedAt: isTerminalStatus(status) && !run.endedAt ? Date.now() : run.endedAt,
        }, record)
      })
    }
    // 只在后端已确认空闲时处理缺失条目；忙碌期间的部分快照不能中止新任务。
    if (settled) {
      for (const run of this.runsForSession(sessionId)) {
        if (!present.has(run.id) && !run.detached && !isTerminalStatus(run.status)) {
          if (run.observationId || run.identityAmbiguous) this.upsert(sessionId, run.id, current => ({ ...current, status: current.activity === 'running' ? 'running' : 'unknown' }))
          else this.settleRun(sessionId, run.id, 'aborted')
        }
      }
    }
  }
}

export const ompSubagentStore = new OmpSubagentStore()
