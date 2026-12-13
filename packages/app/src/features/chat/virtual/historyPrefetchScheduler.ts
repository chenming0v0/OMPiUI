import type { HistoryPrefetchMode } from '../../../omp/historyPagePrefetch'

const FIRST_IDLE_DELAY = 1000
const MAX_IDLE_DELAY = 60_000

/** Fast user-driven reads stay immediate; only speculative idle reads yield to visibility/network/activity. */
export class HistoryPrefetchScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private idleCallback: number | undefined
  private request: AbortController | undefined
  private delay = FIRST_IDLE_DELAY
  private running = false
  private activeMode: HistoryPrefetchMode | undefined
  private fastRequested = false
  private paused = false
  private idleBlocked = false
  private stopped = false
  private readonly read: (mode: HistoryPrefetchMode, signal: AbortSignal) => Promise<boolean>
  private readonly shouldBlockIdle: () => boolean

  constructor(read: (mode: HistoryPrefetchMode, signal: AbortSignal) => Promise<boolean>, shouldBlockIdle: () => boolean = () => false) {
    this.read = read
    this.shouldBlockIdle = shouldBlockIdle
  }

  private idleIsBlocked(): boolean {
    return this.idleBlocked || this.shouldBlockIdle()
  }

  private clearScheduled(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    if (this.idleCallback !== undefined) window.cancelIdleCallback(this.idleCallback)
    this.timer = undefined
    this.idleCallback = undefined
  }

  boost(): void {
    if (this.stopped || this.paused) return
    this.delay = FIRST_IDLE_DELAY
    this.clearScheduled()
    if (this.running) {
      this.fastRequested = true
      return
    }
    void this.run('fast')
  }

  /** Save-data/live-stream pressure pauses speculation without suppressing a user's scroll-triggered boost. */
  setIdleBlocked(blocked: boolean): void {
    if (this.idleBlocked === blocked) return
    this.idleBlocked = blocked
    if (blocked) {
      this.clearScheduled()
      if (this.activeMode === 'idle') this.request?.abort()
    } else if (!this.paused && !this.stopped && !this.running) {
      this.scheduleIdle()
    }
  }

  pause(): void {
    this.paused = true
    this.fastRequested = false
    this.clearScheduled()
    this.request?.abort()
  }

  resume(): void {
    this.paused = false
    if (!this.idleIsBlocked()) this.boost()
  }

  stop(): void {
    this.stopped = true
    this.pause()
  }

  private scheduleIdle(): void {
    if (this.stopped || this.paused || this.idleIsBlocked() || this.running) return
    const delay = this.delay
    this.delay = Math.min(this.delay * 2, MAX_IDLE_DELAY)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.stopped || this.paused || this.idleIsBlocked()) return
      if (typeof window.requestIdleCallback === 'function') {
        this.idleCallback = window.requestIdleCallback(() => {
          this.idleCallback = undefined
          if (!this.stopped && !this.paused && !this.idleIsBlocked()) void this.run('idle')
        }, { timeout: 1000 })
      } else {
        void this.run('idle')
      }
    }, delay)
  }

  private async run(mode: HistoryPrefetchMode): Promise<void> {
    if (this.stopped || this.paused || (mode === 'idle' && this.idleIsBlocked())) return
    this.running = true
    this.activeMode = mode
    const request = new AbortController()
    this.request = request
    let canContinue = false
    try {
      canContinue = await this.read(mode, request.signal)
    } catch {
      // A background failure pauses until the user reads again.
    }
    this.running = false
    this.activeMode = undefined
    this.request = undefined
    if (this.stopped || this.paused) return
    if (this.fastRequested) {
      this.fastRequested = false
      void this.run('fast')
      return
    }
    if (!canContinue) {
      if (mode === 'idle' && request.signal.aborted) this.scheduleIdle()
      return
    }
    this.scheduleIdle()
  }
}
