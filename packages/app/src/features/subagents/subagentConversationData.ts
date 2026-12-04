import { isJsonObject, type JsonObject } from '@ompiui/protocol'
import type { AgentMessage, PiBranchPage, PiTimelineItem, PiToolExecutionState, SessionEntry, ToolCall } from '../../omp/domain'
import { selectPiTimelineItems } from '../../omp/selectors'

export interface SubagentConversationEvents {
  entries: SessionEntry[]
  tools: Record<string, PiToolExecutionState & { argumentsUnknown?: boolean }>
  streaming: ReadonlySet<string>
  sourceTimestamps: Record<string, number>
}

export function emptySubagentConversationEvents(): SubagentConversationEvents {
  return { entries: [], tools: {}, streaming: new Set(), sourceTimestamps: {} }
}

function text(message: AgentMessage): string {
  return 'content' in message ? typeof message.content === 'string' ? message.content
    : Array.isArray(message.content) ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') : '' : ''
}

/** Native events are evidence, not a source of invented result text or model metadata. */
export function appendSubagentConversationEvent(state: SubagentConversationEvents, event: JsonObject): SubagentConversationEvents {
  const type = event.type
  const rawMessage = isJsonObject(event.message) ? event.message : undefined
  const timestamp = typeof event.messageTimestamp === 'number' ? event.messageTimestamp
    : typeof rawMessage?.timestamp === 'number' ? rawMessage.timestamp : Date.now()
  let id: string
  let message: AgentMessage
  let tools = state.tools
  const sourceTimestamps = { ...state.sourceTimestamps }
  if (type === 'message_patch' && (event.role === 'assistant' || event.role === 'user') && typeof event.messageId === 'string') {
    id = `subagent-event:${event.messageId}`
    const previous = state.entries.find(entry => entry.id === id)
    const previousMessage = previous?.type === 'message' ? previous.message : undefined
    const offset = typeof event.textOffset === 'number' ? event.textOffset : 0
    const before = previousMessage ? text(previousMessage) : ''
    // A late subscriber must not present a recovery tail as the full response.
    // Disk refresh recovers the missing prefix; subsequent offset-zero snapshots can replace it.
    const contiguous = offset === 0 || (previousMessage && offset <= before.length)
    const content: JsonObject[] = []
    const body = contiguous ? before.slice(0, offset) + (typeof event.textDelta === 'string' ? event.textDelta : '') : before
    if (body) content.push({ type: 'text', text: body })
    const nativeTools = Array.isArray(event.tools) ? event.tools.filter(isJsonObject)
      : previousMessage?.role === 'assistant' ? previousMessage.content.filter(block => block.type === 'toolCall') : []
    for (const tool of nativeTools) {
      if (typeof tool.id !== 'string' || typeof tool.name !== 'string') continue
      const known = isJsonObject(tool.arguments)
      const call: ToolCall = { type: 'toolCall', id: tool.id, name: tool.name, arguments: known ? tool.arguments as JsonObject : {} }
      content.push(call as unknown as JsonObject)
      tools = { ...tools, [call.id]: { ...tools[call.id], call, argumentsUnknown: !known } }
    }
    // message_patch intentionally omits usage/provider/model. Keep them absent, not guessed.
    message = { role: event.role, content, timestamp } as unknown as AgentMessage
    if (typeof event.messageTimestamp === 'number') sourceTimestamps[id] = event.messageTimestamp
  } else if ((type === 'message_start' || type === 'message_update' || type === 'message_end') && rawMessage) {
    if (rawMessage.role !== 'assistant' && rawMessage.role !== 'user' && rawMessage.role !== 'toolResult') return state
    const nativeId = typeof event.messageId === 'string' ? event.messageId : typeof rawMessage.id === 'string' ? rawMessage.id : `${rawMessage.role}:${timestamp}`
    id = `subagent-event:${nativeId}`
    message = rawMessage as unknown as AgentMessage
    if (typeof rawMessage.timestamp === 'number') sourceTimestamps[id] = rawMessage.timestamp
  } else if ((type === 'tool_execution_start' || type === 'tool_execution_end' || type === 'tool_execution_update') && typeof event.toolCallId === 'string') {
    const callId = event.toolCallId
    const previous = tools[callId]
    const args = isJsonObject(event.args) ? event.args : isJsonObject(event.arguments) ? event.arguments : undefined
    const call = previous?.call ?? { type: 'toolCall' as const, id: callId, name: typeof event.toolName === 'string' ? event.toolName : 'tool', arguments: args ?? {} }
    const result = isJsonObject(event.result) ? event.result : undefined
    const execution: PiToolExecutionState & { argumentsUnknown?: boolean } = {
      ...previous, call: args ? { ...call, arguments: args } : call,
      argumentsUnknown: args ? false : previous?.argumentsUnknown ?? true,
      ...(type === 'tool_execution_start' ? { isRunning: true, startedAt: timestamp } : {}),
      ...(type === 'tool_execution_end' ? { isRunning: false, completedAt: timestamp } : {}),
    }
    if (result && Array.isArray(result.content)) {
      execution.result = { ...result, role: 'toolResult', toolCallId: callId, toolName: call.name,
        content: result.content, isError: event.isError === true, timestamp } as unknown as NonNullable<PiToolExecutionState['result']>
    }
    return { ...state, tools: { ...tools, [callId]: execution } }
  } else return state

  const entry: SessionEntry = { type: 'message', id, parentId: null, timestamp: new Date(timestamp).toISOString(), message }
  const index = state.entries.findIndex(item => item.id === id)
  const entries = index < 0 ? [...state.entries, entry] : state.entries.map((item, position) => position === index ? entry : item)
  const streaming = new Set(state.streaming)
  if (type === 'message_end' || event.phase === 'message_end') streaming.delete(id)
  else streaming.add(id)
  return { entries, tools, streaming, sourceTimestamps }
}

function sameMessage(disk: SessionEntry, live: SessionEntry, events: SubagentConversationEvents): boolean {
  if (disk.id === live.id) return true
  if (disk.type !== 'message' || live.type !== 'message' || disk.message.role !== live.message.role) return false
  if (disk.message.role === 'toolResult' && live.message.role === 'toolResult') return disk.message.toolCallId === live.message.toolCallId
  const timestamp = events.sourceTimestamps[live.id]
  if (timestamp !== undefined && disk.message.timestamp === timestamp) return true
  if (disk.message.role === 'assistant' && live.message.role === 'assistant') {
    const calls = new Set(disk.message.content.flatMap(block => block.type === 'toolCall' ? [block.id] : []))
    return live.message.content.some(block => block.type === 'toolCall' && calls.has(block.id))
  }
  return false
}

export function subagentConversationItems(branch: PiBranchPage | null, events: SubagentConversationEvents, task: string, taskId: string, startedAt: number, running: boolean): PiTimelineItem[] {
  const entries = branch?.items ?? []
  const checkpoint = branch?.checkpoint?.liveMessage
  const checkpointEntry: SessionEntry | undefined = checkpoint ? { type: 'message', id: checkpoint.id, parentId: null,
    timestamp: new Date(checkpoint.message.timestamp).toISOString(), message: checkpoint.message } : undefined
  const live = events.entries.filter(entry => !entries.some(disk => sameMessage(disk, entry, events)) &&
    !(checkpointEntry && sameMessage(checkpointEntry, entry, events)))
  const toolExecutions: SubagentConversationEvents['tools'] = { ...events.tools, ...branch?.client?.toolExecutions }
  // Disk results win over transient events, while native start/partial-output evidence survives.
  for (const entry of entries) if (entry.type === 'message' && entry.message.role === 'toolResult') {
    const id = entry.message.toolCallId
    toolExecutions[id] = { ...toolExecutions[id], result: entry.message, isRunning: false }
  }
  for (const entry of checkpointEntry ? [...entries, checkpointEntry] : entries) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
    for (const call of entry.message.content) if (call.type === 'toolCall') {
      toolExecutions[call.id] = { ...toolExecutions[call.id], call, argumentsUnknown: false }
    }
  }
  const page = { ...branch, items: [...entries, ...live], client: { ...branch?.client, toolExecutions } } as PiBranchPage
  const items = selectPiTimelineItems(page).map(item => item.kind === 'assistant_message' && events.streaming.has(item.entryId)
    ? { ...item, isStreaming: running } : item)
  // Start/end frames can arrive before their owning assistant snapshot.
  const represented = new Set(items.flatMap(item => item.kind === 'assistant_message' ? item.blocks.flatMap(block => block.type === 'toolCall' ? [block.id] : [])
    : item.kind === 'tool_result' ? [item.execution.call.id] : []))
  for (const [id, execution] of Object.entries(events.tools)) {
    if (!execution.call || represented.has(id)) continue
    items.push({ kind: 'tool_result', entryId: `subagent-tool:${id}`, timestamp: execution.startedAt ?? startedAt, execution: { ...execution, call: execution.call } })
  }
  const normalizedTask = task.trim().replace(/\s+/g, ' ')
  if (normalizedTask && !items.some(item => item.kind === 'user_message' && text(item.message).trim().replace(/\s+/g, ' ').includes(normalizedTask))) {
    const message = { role: 'user' as const, content: task, timestamp: startedAt }
    items.unshift({ kind: 'user_message', entryId: taskId, timestamp: startedAt, message, blocks: [{ type: 'text', text: task }],
      rawEntry: { type: 'message', id: taskId, parentId: null, timestamp: new Date(startedAt).toISOString(), message } })
  }
  return items
}

export function subagentConversationModel(state: JsonObject | null, branch: PiBranchPage | null, resolvedModel?: string): string | undefined {
  const model = isJsonObject(state?.model) ? state.model : undefined
  const stateModel = typeof model?.id === 'string' ? model.id : typeof model?.modelId === 'string' ? model.modelId : undefined
  if (state?.diskPreview !== true && stateModel) return stateModel
  if (resolvedModel) return resolvedModel
  const live = branch?.checkpoint?.liveMessage?.message
  if (live?.role === 'assistant' && live.model) return live.model
  for (let index = (branch?.items.length ?? 0) - 1; index >= 0; index--) {
    const entry = branch!.items[index]
    if (entry.type === 'model_change') return entry.modelId
    if (entry.type === 'message' && entry.message.role === 'assistant' && entry.message.model) return entry.message.model
  }
  return stateModel
}
