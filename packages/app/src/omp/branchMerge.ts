import type { PiBranchPage } from './domain/index.js'
import { isInjectedMessage, matchesInjectedMessage } from './injectedMessage'

function matchesLiveMessage(
  entry: PiBranchPage['items'][number],
  live: NonNullable<NonNullable<PiBranchPage['checkpoint']>['liveMessage']>,
): boolean {
  if (isInjectedMessage(live.message)) return matchesInjectedMessage(entry, live)
  if (entry.type !== 'message' || entry.message.role !== live.message.role) return false
  if (entry.id === live.id) return true
  // 流式参数可能还没生成完整，调用 ID 比内容比较更可靠。
  if (entry.message.role === 'assistant' && live.message.role === 'assistant') {
    const callIds = new Set(live.message.content.filter(block => block.type === 'toolCall').map(block => block.id))
    if (entry.message.content.some(block => block.type === 'toolCall' && callIds.has(block.id))) return true
  }
  if (!('content' in entry.message) || !('content' in live.message)) return false
  const a = entry.message.content
  const b = live.message.content
  // 快速预筛：长度不同直接不等，避免深序列化（流式落盘时内容通常完全一致）
  if (a === b) return true
  const aLen = typeof a === 'string' ? a.length : (a as unknown[]).length
  const bLen = typeof b === 'string' ? b.length : (b as unknown[]).length
  if (aLen !== bLen) return false
  // 内容结构相同时再做深比较（仅在长度相等时触发，成本可控）
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Compare JSON snapshots without serializing large tool output a second time. */
function sameSnapshot(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, index) => sameSnapshot(value, b[index]))
  }
  if (Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && sameSnapshot(left[key], right[key]))
}

/**
 * Merge a freshly-fetched latest page with locally held branch data.
 *
 * Local data may contain older items loaded via pagination. Rules:
 * - History epoch changes invalidate old pagination unless the server proves
 *   this full snapshot continues our sync baseline.
 * - Local leaf no longer in the latest page: branch moved (tree
 *   navigation/undo) — local data is stale, take latest wholesale.
 *   TUI parity: navigateTree rebuilds the context wholesale.
 * - Overlapping items (by entry id): latest page wins; older local items
 *   not in the latest page are kept in front.
 * - No overlap at all: branch structure changed (fork/tree navigation) —
 *   local history is stale, take latest wholesale.
 * - When older items survive, keep local beforeCursor/hasMore (they
 *   describe the oldest local edge); otherwise take latest page's.
 */
export function mergeLatestBranchPage(current: PiBranchPage | null, latest: PiBranchPage): PiBranchPage {
  if (!current) return latest

  const withClientState = (page: PiBranchPage): PiBranchPage => {
    const previousEntries = new Map([...(current.toolOwners ?? []), ...current.items].map(entry => [entry.id, entry]))
    let reused = false
    const items = page.items.map(entry => {
      const previous = previousEntries.get(entry.id)
      if (!previous || previous === entry || !sameSnapshot(previous, entry)) return entry
      reused = true
      return previous
    })
    if (reused) page = { ...page, items }
    if (page.items.length === current.items.length && page.items.every((entry, index) => entry === current.items[index])) {
      page = { ...page, items: current.items }
    }
    const loadedIds = new Set(page.items.map(entry => entry.id))
    const toolResultOwners = Object.fromEntries(Object.entries({ ...current.toolResultOwners, ...page.toolResultOwners })
      .filter(([resultId]) => loadedIds.has(resultId)))
    const ownerEntries = new Map([...(current.toolOwners ?? []), ...(page.toolOwners ?? [])].map(entry => [entry.id, entry]))
    const toolOwners = [...new Set(Object.values(toolResultOwners))].flatMap(id => {
      if (loadedIds.has(id)) return []
      const owner = ownerEntries.get(id)
      if (!owner) return []
      const previous = previousEntries.get(id)
      return [previous && sameSnapshot(previous, owner) ? previous : owner]
    })
    if (Object.keys(toolResultOwners).length || toolOwners.length) page = { ...page, toolResultOwners, toolOwners }
    const stableEntryIds = { ...current.stableEntryIds, ...page.client?.stableEntryIds, ...current.client?.stableEntryIds, ...page.stableEntryIds }
    const liveMessage = current.checkpoint?.liveMessage
    const persistedMatch = liveMessage
      ? [...(page.toolOwners ?? []), ...page.items].reverse().find(entry => matchesLiveMessage(entry, liveMessage))
      : undefined

    if (persistedMatch && liveMessage) stableEntryIds[persistedMatch.id] = liveMessage.id

    // 较旧快照保留新思考；同序号或更新的快照没有 live 时，旧消息已结束。
    const localPosition = current.checkpoint?.position
    const remotePosition = page.checkpoint?.position
    const sameStream = !remotePosition || localPosition?.epoch === remotePosition.epoch
    const cachedExecutions = Object.fromEntries(Object.entries(current.client?.toolExecutions ?? {}).filter(([, execution]) => !execution.awaitingSnapshot))
    const snapshotExecutions = Object.fromEntries(Object.entries(page.client?.toolExecutions ?? {}).filter(([, execution]) => !execution.awaitingSnapshot))
    const toolExecutions = sameStream
      ? { ...snapshotExecutions, ...cachedExecutions }
      : { ...snapshotExecutions }
    const persistedStarts = new Set<string>()
    const persistedResults = new Set<string>()
    const persistedCalls = new Set<string>()
    for (const entry of [...(page.toolOwners ?? []), ...page.items]) {
      if (entry.type === 'custom' && entry.customType === 'tool_execution_start') {
        const data = entry.data as { toolCallId?: unknown } | undefined
        if (typeof data?.toolCallId === 'string') persistedStarts.add(data.toolCallId)
      } else if (entry.type === 'message' && entry.message.role === 'toolResult') {
        persistedResults.add(entry.message.toolCallId)
      } else if (entry.type === 'message' && entry.message.role === 'assistant') {
        for (const block of entry.message.content) {
          if (block.type === 'toolCall') persistedCalls.add(block.id)
        }
      }
    }
    for (const id of persistedResults) {
      const execution = toolExecutions[id]
      const startedAt = persistedStarts.has(id) ? undefined : execution?.startedAt
      // A result settles live state, but its owner can be outside this page.
      const call = persistedCalls.has(id) ? undefined : execution?.call
      if (startedAt === undefined && !call) delete toolExecutions[id]
      else toolExecutions[id] = { ...(startedAt !== undefined ? { startedAt } : {}), ...(call ? { call } : {}) }
    }
    const hasToolExecutions = Object.keys(toolExecutions).length > 0
    const localIsNewer =
      sameStream && localPosition && remotePosition && localPosition.sequence > remotePosition.sequence
    const checkpoint =
      liveMessage &&
      !persistedMatch &&
      sameStream &&
      (localIsNewer || !remotePosition || page.checkpoint?.liveMessageOmitted)
        ? localIsNewer || !remotePosition
          ? current.checkpoint
          : { ...current.checkpoint!, position: remotePosition, liveMessageOmitted: page.checkpoint?.liveMessageOmitted }
        : page.checkpoint

    if (checkpoint === page.checkpoint && Object.keys(stableEntryIds).length === 0 && !hasToolExecutions) return page
    return {
      ...page,
      checkpoint,
      client: { ...page.client, stableEntryIds, toolExecutions: hasToolExecutions ? toolExecutions : undefined },
    }
  }

  // 增量不是完整快照，不能用其中缺少旧叶节点来判定历史失效。
  if (latest.deltaFrom) {
    // 增量只对匹配的基线有效；控制器在竞争导致失配时重新读取完整页。
    if (current.syncCursor !== latest.deltaFrom) return current
    const seenIds = new Set(current.items.map(item => item.id))
    const appended = latest.items.filter(item => {
      if (seenIds.has(item.id)) return false
      seenIds.add(item.id)
      return true
    })
    return withClientState({
      ...latest,
      deltaFrom: undefined,
      items: [...current.items, ...appended],
      client: { ...current.client, ...latest.client },
    })
  }

  const continuation = Boolean(current.syncCursor && latest.continuationFrom === current.syncCursor)
  if (current.head.epoch !== latest.head.epoch && !continuation) return latest

  const latestIds = new Set(latest.items.map(item => item.id))

  const localLeaf = current.items[current.items.length - 1]
  if (localLeaf && !latestIds.has(localLeaf.id)) return latest

  const olderKept = current.items.filter(item => !latestIds.has(item.id))

  if (olderKept.length === 0) return withClientState(latest)
  if (olderKept.length === current.items.length) return withClientState(latest)

  return withClientState({
    ...latest,
    items: [...olderKept, ...latest.items],
    beforeCursor: continuation ? latest.beforeCursor : current.beforeCursor ?? latest.beforeCursor,
    hasMore: continuation ? latest.hasMore : current.hasMore || latest.hasMore,
    client: { ...latest.client, ...(current.client?.historyWindowed ? { historyWindowed: true } : {}) },
  })
}
