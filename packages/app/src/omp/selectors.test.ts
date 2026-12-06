import { describe,expect,it } from 'vitest'
import type { SessionEntry,SessionMessageEntry } from './vendor/pi-coding-agent'
import { getToolExecutionStatus,type PiBranchPage,type PiBashExecutionGroupItem,type PiTimelineItem,type PiAssistantMessageItem } from './domain/index.js'
import { selectPiTimelineItems } from './selectors/index.js'
import { mergeLatestBranchPage } from './branchMerge'

function bashEntry(id: string, command: string): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'bashExecution', command, output: 'out', exitCode: 0, timestamp: Date.now() },
  } as SessionEntry
}

function userEntry(id: string, text: string): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: text },
  } as SessionEntry
}

function page(entries: SessionEntry[]): PiBranchPage {
  return {
    head: {
      sdkVersion: '0.84.0',
      revision: entries.length,
      header: null,
      leafId: entries[entries.length - 1]?.id ?? null,
      entryCount: entries.length,
      epoch: 'epoch-1',
    },
    items: entries,
    beforeCursor: undefined,
    hasMore: false,
  }
}

describe('native compaction and injected messages', () => {
  it('projects persisted method, token counts and display summary without replacing archive instructions', () => {
    const entry: SessionEntry = { type: 'compaction', id: 'compact', parentId: null, timestamp: new Date(1000).toISOString(),
      summary: 'Resume prior conversation. FILES / HISTORY', shortSummary: 'Read and updated sample.txt',
      method: 'snapcompact', tokensBefore: 45000, tokensAfter: 3500, firstKeptEntryId: 'kept' }
    expect(selectPiTimelineItems(page([entry]))).toMatchObject([{ kind: 'compaction', method: 'snapcompact',
      tokensBefore: 45000, tokensAfter: 3500, shortSummary: 'Read and updated sample.txt', summary: entry.summary, firstKeptEntryId: 'kept' }])
  })

  it.each(['hookMessage'] as const)('renders %s as an attributed system notice', role => {
    const entry: SessionEntry = { type: 'message', id: 'notice', parentId: null, timestamp: new Date(1000).toISOString(),
      message: { role, content: 'Continue working', customType: 'maintenance', display: true, attribution: 'user', timestamp: 1000 } }
    expect(selectPiTimelineItems(page([entry]))).toMatchObject([{ kind: 'custom_message', injectedRole: role, attribution: 'user', content: 'Continue working' }])
  })

  it('deduplicates stream and custom_message persistence but retains a later identical notice', () => {
    const persisted: SessionEntry = { type: 'custom_message', id: 'persisted', parentId: null, timestamp: new Date(1000).toISOString(),
      customType: 'maintenance', content: 'Continue working', display: true, attribution: 'agent' }
    const current = page([])
    current.checkpoint = { position: { epoch: 'events', sequence: 2 }, liveMessage: { id: 'live', revision: 1, phase: 'persisting',
      message: { role: 'custom', content: 'Continue working', customType: 'maintenance', display: true, attribution: 'agent', timestamp: 1000 } } }
    const latest = page([persisted])
    latest.checkpoint = { position: { epoch: 'events', sequence: 1 } }
    const merged = mergeLatestBranchPage(current, latest)
    expect(selectPiTimelineItems(merged)).toHaveLength(1)
    expect(merged.client?.stableEntryIds?.persisted).toBe('live')
    current.checkpoint.liveMessage!.message.timestamp = 2000
    expect(selectPiTimelineItems({ ...latest, checkpoint: current.checkpoint })).toHaveLength(2)
  })

  it('keeps hidden injections hidden and preserves unknown future roles', () => {
    const entry = { type: 'message', id: 'hidden', parentId: null, timestamp: new Date(1000).toISOString(),
      message: { role: 'custom', customType: 'hidden', content: 'internal', display: false, timestamp: 1000 } } as SessionEntry
    expect(selectPiTimelineItems(page([entry]))).toMatchObject([{ kind: 'custom_message', display: false }])
    const unknown = { ...entry, message: { role: 'future-role', content: 'future', timestamp: 1000 } } as unknown as SessionEntry
    expect(selectPiTimelineItems(page([unknown]))).toMatchObject([{ kind: 'unknown', entryType: 'message:future-role' }])
  })
})

describe('selectPiTimelineItems bash grouping', () => {
  it('merges consecutive bash executions into one tool group', () => {
    const items = selectPiTimelineItems(page([bashEntry('b1', 'ls'), bashEntry('b2', 'pwd'), bashEntry('b3', 'git status')]))
    expect(items).toHaveLength(1)
    const group = items[0] as PiBashExecutionGroupItem
    expect(group.kind).toBe('bash_execution_group')
    expect(group.entryId).toBe('b1')
    expect(group.items.map(item => item.entryId)).toEqual(['b1', 'b2', 'b3'])
  })

  it('keeps bash groups separate when interrupted by other entries', () => {
    const items = selectPiTimelineItems(page([bashEntry('b1', 'ls'), userEntry('u1', 'hi'), bashEntry('b2', 'pwd')]))
    const groups = items.filter(item => item.kind === 'bash_execution_group') as PiBashExecutionGroupItem[]
    expect(groups).toHaveLength(2)
    expect(groups[0].items.map(item => item.entryId)).toEqual(['b1'])
    expect(groups[1].items.map(item => item.entryId)).toEqual(['b2'])
  })

})

describe('selectPiTimelineItems OMP extended entries', () => {
  it('maps mode_change to a mode_change item with its mode payload', () => {
    const modeChange = {
      type: 'mode_change',
      id: 'm1',
      parentId: null,
      timestamp: '2026-01-01T00:00:00Z',
      mode: 'goal',
      data: { goal: { id: 'g1', status: 'active' } },
    } as unknown as SessionEntry
    const items = selectPiTimelineItems(page([modeChange, userEntry('u1', 'hi')]))
    expect(items.map(item => item.kind)).toEqual(['mode_change', 'user_message'])
    const item = items[0] as Extract<PiTimelineItem, { kind: 'mode_change' }>
    expect(item.entryId).toBe('m1')
    expect(item.mode).toBe('goal')
    expect(item.data).toEqual({ goal: { id: 'g1', status: 'active' } })
  })

  it('skips OMP bookkeeping entries instead of surfacing them as unknown', () => {
    const bookkeeping = (id: string, type: string) => ({
      type,
      id,
      parentId: null,
      timestamp: '2026-01-01T00:00:00Z',
    }) as unknown as SessionEntry
    const items = selectPiTimelineItems(page([
      bookkeeping('s1', 'service_tier_change'),
      bookkeeping('s2', 'ttsr_injection'),
      bookkeeping('s3', 'credential_pin'),
      bookkeeping('s4', 'reset_boundary'),
      bookkeeping('s5', 'omp.dropped'),
      bookkeeping('s6', 'title_change'),
      userEntry('u1', 'hi'),
    ]))
    expect(items).toHaveLength(1)
    expect(items[0]!.kind).toBe('user_message')
  })
})

describe('tool execution history', () => {
  it.each([undefined])('restores a persisted started call without inventing timing for %s', startedAt => {
    const call = { type: 'toolCall' as const, id: 'started-without-time', name: 'bash', arguments: {} }
    const assistant = { type: 'message', id: 'assistant', parentId: null, timestamp: new Date(100).toISOString(), message: { role: 'assistant', content: [call], timestamp: 100 } } as SessionEntry
    const start = { type: 'custom', id: 'start', parentId: 'assistant', timestamp: new Date(200).toISOString(), customType: 'tool_execution_start', data: { toolCallId: call.id, startedAt } } as SessionEntry
    const item = selectPiTimelineItems(page([assistant, start]))[0] as PiAssistantMessageItem
    expect(getToolExecutionStatus({ ...item.toolExecutions?.[call.id], call })).toBe('running')
    expect(item.toolExecutions?.[call.id].startedAt).toBeUndefined()
  })

  it('restores only the started call in a four-tool batch and gives persisted results precedence', () => {
    const timestamp = Date.parse('2026-10-21T16:57:18Z')
    const blocks = ['bash', 'todo', 'read', 'write'].map(name => ({ type: 'toolCall' as const, id: `${name}-call`, name, arguments: {} }))
    const assistant = {
      type: 'message', id: 'batch', parentId: null, timestamp: new Date(timestamp - 10_000).toISOString(),
      message: { role: 'assistant', content: blocks, timestamp: timestamp - 10_000 },
    } as SessionEntry
    const start: SessionEntry = { type: 'custom', id: 'bash-start', parentId: assistant.id,
      timestamp: new Date(timestamp + 100).toISOString(), customType: 'tool_execution_start',
      data: { toolCallId: 'bash-call', startedAt: new Date(timestamp).toISOString() } }
    const restored = selectPiTimelineItems(page([assistant, start]))[0] as PiAssistantMessageItem
    const executions = blocks.map(call => ({ ...restored.toolExecutions?.[call.id], call, result: restored.toolResults[call.id] }))
    expect(executions.map(getToolExecutionStatus)).toEqual(['running', 'pending', 'pending', 'pending'])
    expect(executions.map(execution => execution.startedAt)).toEqual([timestamp, undefined, undefined, undefined])
    if (assistant.type !== 'message' || assistant.message.role !== 'assistant') throw new Error('Expected assistant fixture')
    const liveBranch = page([start])
    liveBranch.checkpoint = { position: { epoch: 'events', sequence: 2 },
      liveMessage: { id: 'live-batch', revision: 1, phase: 'persisting', message: assistant.message } }
    const liveItem = selectPiTimelineItems(liveBranch)[0] as PiAssistantMessageItem
    expect(blocks.map(call => getToolExecutionStatus({ ...liveItem.toolExecutions?.[call.id], call }))).toEqual(['running', 'pending', 'pending', 'pending'])
    const result = { type: 'message', id: 'bash-result', parentId: start.id, timestamp: new Date(timestamp + 2_000).toISOString(),
      message: { role: 'toolResult', toolCallId: 'bash-call', toolName: 'bash', content: [{ type: 'text', text: 'finished' }], isError: true, timestamp: timestamp + 2_000 },
    } as SessionEntry
    const settledBranch = page([assistant, start, result])
    settledBranch.client = { toolExecutions: { 'bash-call': { startedAt: timestamp - 1_000, isRunning: true } } }
    const settled = selectPiTimelineItems(settledBranch)[0] as PiAssistantMessageItem
    expect(getToolExecutionStatus({ ...settled.toolExecutions?.['bash-call'], call: blocks[0], result: settled.toolResults['bash-call'] })).toBe('error')
    expect(settled.toolExecutions?.['bash-call'].startedAt).toBe(timestamp)
    const old = selectPiTimelineItems(page([assistant]))[0] as PiAssistantMessageItem
    expect(blocks.map(call => getToolExecutionStatus({ ...old.toolExecutions?.[call.id], call }))).toEqual(['pending', 'pending', 'pending', 'pending'])
  })

  it('deduplicates orphan results at their latest native position before a later owner arrives', () => {
    const call = { type: 'toolCall' as const, id: 'repeated-call', name: 'unknown-tool', arguments: { target: 'actual' } }
    const first = { type: 'message', id: 'first-result', parentId: null, timestamp: new Date(1).toISOString(), message: { role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{ type: 'text', text: 'first' }], isError: false, timestamp: 1 } } satisfies SessionMessageEntry
    const latest = { ...first, id: 'latest-result', timestamp: new Date(3).toISOString(), message: { ...first.message, content: [{ type: 'text', text: '  Permission denied\n' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }], isError: true, timestamp: 3 } } satisfies SessionMessageEntry
    const owner = { type: 'message', id: 'later-owner', parentId: null, timestamp: new Date(4).toISOString(), message: {
      role: 'assistant', content: [call], timestamp: 4, api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'toolUse',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } } satisfies SessionMessageEntry
    const separator = userEntry('separator', 'between results')
    const orphanItems = selectPiTimelineItems(page([first, separator, latest]))
    expect(orphanItems.map(item => item.entryId)).toEqual(['separator', 'latest-result'])
    expect(orphanItems[1]).toMatchObject({ execution: { result: latest.message } })
    const merged = selectPiTimelineItems(page([first, separator, latest, owner]))
    expect(merged.map(item => item.kind)).toEqual(['user_message', 'assistant_message'])
    expect(merged[1]).toMatchObject({ toolResults: { [call.id]: latest.message } })
    // Backfilling an earlier orphan must not overwrite a newer owned result.
    const ownedLatest = selectPiTimelineItems(page([first, owner, latest]))
    expect(ownedLatest).toHaveLength(1)
    expect(ownedLatest[0]).toMatchObject({ toolResults: { [call.id]: latest.message } })
  })
})

describe('selectPiTimelineItems execution-only fallback rows', () => {
  const read = { type: 'toolCall' as const, id: 'old-read', name: 'read', arguments: { path: 'a.ts' } }
  const result = { role: 'toolResult' as const, toolCallId: read.id, toolName: 'read', content: [{ type: 'text' as const, text: 'ok' }], isError: false, timestamp: 600 }
  const user: SessionEntry = { type: 'message', id: 'u', parentId: null, timestamp: new Date(1_000).toISOString(), message: { role: 'user', content: 'go', timestamp: 1_000 } } as SessionEntry
  const final: SessionEntry = { type: 'message', id: 'a', parentId: 'u', timestamp: new Date(2_000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 2_000 } } as SessionEntry

  it('does not append completed calls whose owner slid out of the loaded window', () => {
    const branch = { ...page([user, final]), hasMore: true }
    branch.client = { toolExecutions: { [read.id]: { call: read, startedAt: 500, completedAt: 600, isRunning: false, result } } }
    expect(selectPiTimelineItems(branch).map(item => item.kind)).toEqual(['user_message', 'assistant_message'])
  })

  it('still shows a call that started after the newest loaded entry', () => {
    const branch = page([user, final])
    branch.client = { toolExecutions: { fresh: { call: { ...read, id: 'fresh' }, startedAt: 3_000, isRunning: true } } }
    expect(selectPiTimelineItems(branch).map(item => item.kind)).toEqual(['user_message', 'assistant_message', 'tool_result'])
  })
})
