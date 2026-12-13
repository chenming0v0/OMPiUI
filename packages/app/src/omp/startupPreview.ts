import { serverStore } from '../store/serverStore'

interface StartupPreview {
  sessionId: string
  generation: number
  dispatched?: Promise<void>
}

let target: StartupPreview | undefined

export function canReadBranchCache(): boolean {
  // Even reading the property can throw if site storage is disabled.
  try { return typeof indexedDB !== 'undefined' } catch { return false }
}

export function prioritizeStartupPreview(sessionId: string): void {
  if (!canReadBranchCache()) return
  target = { sessionId, generation: serverStore.getActiveServerGeneration() }
}

/** Only the focused pane's real cache read can hold back the first list/model requests. */
export function beginStartupPreview(sessionId: string, generation: number): (() => void) | undefined {
  const current = target
  if (!current || current.sessionId !== sessionId || current.generation !== generation || current.dispatched) return
  let release!: () => void
  current.dispatched = new Promise<void>(resolve => { release = resolve })
  return () => {
    if (target === current) target = undefined
    release()
  }
}

export function afterStartupPreview(start: () => void): () => void {
  const current = target
  if (!current || current.generation !== serverStore.getActiveServerGeneration()) {
    start()
    return () => {}
  }
  let cancelled = false
  // A sibling pane may mount first. Give this commit's effects a chance to start
  // the preview, but never wait for a pane that didn't mount or needed no read.
  void Promise.resolve().then(() => {
    if (!current.dispatched && target === current) target = undefined
    return current.dispatched
  }).then(() => {
    if (!cancelled && current.generation === serverStore.getActiveServerGeneration()) start()
  })
  return () => { cancelled = true }
}
