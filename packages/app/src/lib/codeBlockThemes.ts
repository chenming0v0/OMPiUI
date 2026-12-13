/**
 * Code block (Shiki) theme catalog + helpers.
 *
 * 主题元数据由构建时 define 注入（`__SHIKI_BUNDLED_THEMES__`，Vite 与
 * Vitest 同口径，见 vite.config.ts），主线程不再 import `shiki/themes`。
 * Worker 端仍使用 `shiki/themes` 的 lazy `import` 字段按需加载真主题（
 * workers/shikiWorker.ts）。类型 `BundledTheme` 为纯类型导入，不产生运行时代码。
 */

import type { BundledTheme } from 'shiki/themes'

declare const __SHIKI_BUNDLED_THEMES__: { id: string; displayName: string; type: string }[]

export type ShikiThemeType = 'light' | 'dark'

export interface CodeBlockThemeInfo {
  id: BundledTheme
  displayName: string
  type: ShikiThemeType
}

/** 全部 Shiki 内置主题元数据，按 displayName 字母序排序 */
export const AVAILABLE_CODE_BLOCK_THEMES: readonly CodeBlockThemeInfo[] = __SHIKI_BUNDLED_THEMES__
  .map(t => ({ id: t.id as BundledTheme, displayName: t.displayName, type: t.type as ShikiThemeType }))
  .sort((a, b) => a.displayName.localeCompare(b.displayName))

export const DEFAULT_CODE_BLOCK_THEME_LIGHT = 'github-light-default' as const
export const DEFAULT_CODE_BLOCK_THEME_DARK = 'github-dark-default' as const

const knownIds = new Set<string>(AVAILABLE_CODE_BLOCK_THEMES.map(t => t.id))

/** 校验 Shiki theme id 是否存在；不存在则回退到对应默认值 */
export function normalizeCodeBlockTheme(id: string, fallback: BundledTheme): BundledTheme {
  return knownIds.has(id) ? (id as BundledTheme) : fallback
}

/** 按 type 过滤（light/dark） */
export function filterThemesByType(type: ShikiThemeType): readonly CodeBlockThemeInfo[] {
  return AVAILABLE_CODE_BLOCK_THEMES.filter(t => t.type === type)
}
