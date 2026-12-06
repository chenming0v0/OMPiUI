import { describe, expect, it, afterEach, vi } from 'vitest'
import { isTauri, isTauriMobile, extToMime } from './tauri'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 需要动态修改 window 属性做测试
const win = window as any

describe('isTauri', () => {
  afterEach(() => {
    delete win.__TAURI_INTERNALS__
    vi.restoreAllMocks()
  })

  it('returns true when __TAURI_INTERNALS__ is present', () => {
    win.__TAURI_INTERNALS__ = {}
    expect(isTauri()).toBe(true)
  })
})

describe('isTauriMobile', () => {
  afterEach(() => {
    delete win.__TAURI_INTERNALS__
  })

  it('returns false in Tauri desktop environment', () => {
    win.__TAURI_INTERNALS__ = {}
    // jsdom 默认 userAgent 不含移动端标识
    expect(isTauriMobile()).toBe(false)
  })

  it('returns true in a Tauri Android WebView', () => {
    win.__TAURI_INTERNALS__ = {}
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 15)')
    expect(isTauriMobile()).toBe(true)
  })
})

describe('extToMime', () => {
  it('returns octet-stream for unknown extensions', () => {
    expect(extToMime('xyz')).toBe('application/octet-stream')
    expect(extToMime('foo')).toBe('application/octet-stream')
  })
})
