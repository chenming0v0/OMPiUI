import type { Model, Api } from '../vendor/pi-ai'
import { readModelsCache, writeModelsCache, sanitizeModelsForCache } from '../modelSettingsCache'
import { readBootCache, writeBootCache, clearBootCache } from '../bootCache'

export type PiModelsSyncStatus = 'unknown' | 'disconnected' | 'synced'

const MODELS_BOOT_CACHE_KIND = 'models'

/**
 * The boot-cache snapshot is the fast path; `modelSettingsCache` (stored
 * endpoint check, credential-stripping on write) is the fallback for
 * entries written before this module existed. Both must miss on a token
 * change: the boot scope digests the token, the fallback is only read
 * when the boot entry is absent.
 */
function readBootModels(): Model<Api>[] {
  return readBootCache<Model<Api>[]>(MODELS_BOOT_CACHE_KIND) ?? readModelsCache()
}

/**
 * Available Pi models store (from models.list).
 * Follows app store convention: subscribe/notify + stable snapshots.
 */
class PiModelsStore {
  // Cold boot SWR seed: the constructor already restores the persisted
  // snapshot synchronously, so the first paint has models without waiting
  // for `models.list`. Layers bootCache's [serverId, apiBase, tokenDigest]
  // scope on top of modelSettingsCache's per-server+endpoint check, so a
  // token change misses here too instead of serving the previous token's
  // provider table. Fresh `models.list` responses still replace this via
  // `setModels` (provider/auth updates preserved).
  private models: Model<Api>[] = readBootModels()
  private loading = false
  private syncStatus: PiModelsSyncStatus = 'unknown'
  private syncVersion = 0
  private error: Error | null = null
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    this.listeners.forEach(l => l())
  }

  setLoading(loading: boolean): void {
    this.loading = loading
    this.notify()
  }

  setModels(models: Model<Api>[]): void {
    this.models = models
    this.error = null
    this.loading = false
    this.syncStatus = 'synced'
    // 凭据字段必须在落盘前剥离：boot 缓存与 modelSettingsCache 只存界面字段。
    writeBootCache(MODELS_BOOT_CACHE_KIND, sanitizeModelsForCache(models))
    writeModelsCache(models)
    this.notify()
  }

  restoreCache(): void {
    this.models = readBootModels()
    this.error = null
    this.loading = false
    this.syncStatus = 'unknown'
    this.syncVersion += 1
    this.notify()
  }

  markDisconnected(): void {
    this.syncStatus = 'disconnected'
    this.loading = false
    this.syncVersion += 1
    this.notify()
  }

  // provider/凭据变化后旧模型表作废，下次 loadPiModels 重新拉取。
  invalidateModels(): void {
    this.markDisconnected()
  }

  getSyncVersion(): number {
    return this.syncVersion
  }

  isSynced(): boolean {
    return this.syncStatus === 'synced'
  }

  getSyncStatus(): PiModelsSyncStatus {
    return this.syncStatus
  }

  clear(): void {
    this.models = []
    this.error = null
    clearBootCache(MODELS_BOOT_CACHE_KIND)
    this.markDisconnected()
  }

  setError(error: Error): void {
    this.error = error
    this.loading = false
    this.syncStatus = 'disconnected'
    this.notify()
  }

  getModels(): readonly Model<Api>[] {
    return this.models
  }

  isLoading(): boolean {
    return this.loading && this.models.length === 0
  }

  getError(): Error | null {
    return this.error
  }
}

export const piModelsStore = new PiModelsStore()
