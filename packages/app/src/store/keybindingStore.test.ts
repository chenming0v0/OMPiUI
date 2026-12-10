import { describe, expect, it } from 'vitest'
import { keybindingStore } from './keybindingStore'

describe('keybindingStore scoped keybindings', () => {
  it('checks conflicts only within the requested scope', () => {
    expect(keybindingStore.isKeyUsed('Ctrl+C', undefined, 'terminal')).toBe(true)
    expect(keybindingStore.isKeyUsed('Ctrl+C', undefined, 'global')).toBe(false)
  })
})
