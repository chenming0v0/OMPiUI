import type { PiBranchPage } from './domain'

const sizes = new WeakMap<object, number>()
const encoder = new TextEncoder()

/** 最新页缓存有界；主动加载历史后保留完整连续区间，不能丢掉仍需下滚阅读的后缀。 */
export function windowBranch(page: PiBranchPage, older = false): PiBranchPage {
  if (older) {
    return page.client?.historyWindowed
      ? page
      : { ...page, client: { ...page.client, historyWindowed: true } }
  }
  const entries = new Map([...(page.toolOwners ?? []), ...page.items].map(entry => [entry.id, entry]))
  const charged = new Set<string>()
  let bytes = 0
  let count = 0
  for (let index = page.items.length - 1; index >= 0; index--) {
    const entry = page.items[index]
    const ownerId = page.toolResultOwners?.[entry.id]
    const owner = ownerId ? entries.get(ownerId) : undefined
    const additions = [entry, ...(owner ? [owner] : [])].filter(value => !charged.has(value.id))
    let addedBytes = 0
    for (const value of additions) {
      let size = sizes.get(value)
      if (size === undefined) {
        size = encoder.encode(JSON.stringify(value)).byteLength
        sizes.set(value, size)
      }
      addedBytes += size
    }
    if (count && (charged.size + additions.length > 400 || bytes + addedBytes > 8 * 1024 * 1024)) break
    bytes += addedBytes
    for (const value of additions) charged.add(value.id)
    count++
  }
  if (count === page.items.length) return page
  const items = page.items.slice(-count)
  const ids = new Set(items.map(entry => entry.id))
  const toolResultOwners = Object.fromEntries(Object.entries(page.toolResultOwners ?? {}).filter(([id]) => ids.has(id)))
  const toolOwners = [...new Set(Object.values(toolResultOwners))].flatMap(id => {
    const owner = entries.get(id)
    return owner && !ids.has(id) ? [owner] : []
  })
  for (const owner of toolOwners) ids.add(owner.id)
  return {
    ...page,
    items,
    toolResultOwners,
    toolOwners,
    stableEntryIds: page.stableEntryIds
      ? Object.fromEntries(Object.entries(page.stableEntryIds).filter(([id]) => ids.has(id)))
      : undefined,
    hasMore: true,
    client: {
      ...page.client,
      stableEntryIds: page.client?.stableEntryIds
        ? Object.fromEntries(Object.entries(page.client.stableEntryIds).filter(([id]) => ids.has(id)))
        : undefined,
    },
  }
}
