import { describe, expect, it } from 'vitest'
import type { PiBranchPage, SessionEntry } from '../../omp/domain'
import { appendSubagentConversationEvent, emptySubagentConversationEvents, subagentConversationItems, subagentConversationModel } from './subagentConversationData'

const task = 'Inspect the native session'
const at = 1_000
const call = { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'src/full.ts', offset: 40 } }
const result = { content: [{ type: 'text', text: 'actual full output' }], details: { fullOutputPath: '/tmp/output' } }

function page(items: unknown[]): PiBranchPage {
  return { items } as unknown as PiBranchPage
}

function assistant(content: unknown[], timestamp = at): SessionEntry {
  return { type: 'message', id: 'disk-assistant', parentId: null, timestamp: new Date(timestamp).toISOString(),
    message: { role: 'assistant', content, timestamp, model: 'child-history-model' } } as SessionEntry
}

describe('full subagent conversation timeline', () => {
  it('renders assignment as a user message and removes fallback when native wrapped task arrives', () => {
    const initial = subagentConversationItems(null, emptySubagentConversationEvents(), task, 'task', at, false)
    expect(initial).toMatchObject([{ kind: 'user_message', blocks: [{ type: 'text', text: task }] }])
    const history = page([{ type: 'message', id: 'native-task', parentId: null, timestamp: new Date(at).toISOString(),
      message: { role: 'user', content: `Instructions:\n\n${task}\n\nReturn findings.`, timestamp: at } }])
    const loaded = subagentConversationItems(history, emptySubagentConversationEvents(), task, 'task', at, false)
    expect(loaded.filter(item => item.kind === 'user_message')).toHaveLength(1)
    expect(loaded[0].entryId).toBe('native-task')
  })

  it('pairs full native arguments/results through the standard assistant tool group', () => {
    let events = appendSubagentConversationEvent(emptySubagentConversationEvents(), {
      type: 'message_patch', messageId: 'live', role: 'assistant', phase: 'message_update', messageTimestamp: at,
      textOffset: 0, textDelta: 'Inspecting source', tools: [call],
    })
    events = appendSubagentConversationEvent(events, { type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments })
    events = appendSubagentConversationEvent(events, { type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, isError: false, result })
    const items = subagentConversationItems(null, events, '', 'task', at, true)
    const message = items.find(item => item.kind === 'assistant_message')
    expect(message).toMatchObject({ blocks: [{ type: 'text', text: 'Inspecting source' }, call],
      toolResults: { 'read-1': { ...result, role: 'toolResult', isError: false } } })
    expect(items.filter(item => item.kind === 'tool_result')).toHaveLength(0)
  })

  it('never pretends stripped tool arguments are known, and restores them from native history', () => {
    const events = appendSubagentConversationEvent(emptySubagentConversationEvents(), {
      type: 'tool_execution_start', toolCallId: call.id, toolName: call.name,
    })
    const pending = subagentConversationItems(null, events, '', 'task', at, true)
    expect(pending).toMatchObject([{ kind: 'tool_result', execution: { argumentsUnknown: true } }])
    const restored = subagentConversationItems(page([assistant([call])]), events, '', 'task', at, true)
    expect(restored).toMatchObject([{ kind: 'assistant_message', blocks: [call], toolExecutions: { 'read-1': { argumentsUnknown: false } } }])
  })

  it('replaces live snapshots with native disk entries instead of duplicating a response', () => {
    const events = appendSubagentConversationEvent(emptySubagentConversationEvents(), {
      type: 'message_patch', messageId: 'live', role: 'assistant', phase: 'message_end', messageTimestamp: at,
      textOffset: 0, textDelta: 'Done', tools: [call],
    })
    const items = subagentConversationItems(page([assistant([{ type: 'text', text: 'Done' }, call])]), events, '', 'task', at, false)
    expect(items.filter(item => item.kind === 'assistant_message')).toHaveLength(1)
    expect(items[0].entryId).toBe('disk-assistant')
  })

  it('does not misrepresent a late subscription recovery tail as a complete response', () => {
    const events = appendSubagentConversationEvent(emptySubagentConversationEvents(), {
      type: 'message_patch', messageId: 'live', role: 'assistant', phase: 'message_update', messageTimestamp: at,
      textOffset: 500, textDelta: 'tail', textTail: 'recovery tail', textTailOffset: 490,
    })
    const items = subagentConversationItems(null, events, '', 'task', at, true)
    expect(items.find(item => item.kind === 'assistant_message')).toMatchObject({ blocks: [] })
    const recovered = subagentConversationItems(page([assistant([{ type: 'text', text: 'complete native response' }])]), events, '', 'task', at, false)
    expect(recovered).toMatchObject([{ blocks: [{ type: 'text', text: 'complete native response' }] }])
  })

  it('uses child runtime model, then live resolved model, then native history without parent guesses', () => {
    const branch = page([assistant([])])
    expect(subagentConversationModel(null, null)).toBeUndefined()
    expect(subagentConversationModel(null, branch)).toBe('child-history-model')
    expect(subagentConversationModel({ diskPreview: true, model: { id: 'old-disk-model' } }, branch, 'native-live-model')).toBe('native-live-model')
    expect(subagentConversationModel({ model: { id: 'continued-child-model' } }, branch, 'old-task-model')).toBe('continued-child-model')
  })
})
