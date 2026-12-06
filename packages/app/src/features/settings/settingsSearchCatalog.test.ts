// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { SETTINGS_SEARCH_DEFINITIONS, filterSettingsSearchItems, type SettingsSearchItem } from './settingsSearchCatalog'

const items: SettingsSearchItem[] = [
  { id: 'appearance:mode', tab: 'appearance', label: 'Color Mode', tabLabel: 'Appearance', targetLabel: 'Color Mode' },
  { id: 'workspace:wide', tab: 'workspace', label: 'Wide Mode', tabLabel: 'Workspace', targetLabel: 'Wide Mode' },
  { id: 'chat:model', tab: 'chat', label: 'Model', tabLabel: 'Chat', targetLabel: 'Model' },
]

describe('settings search catalog', () => {
  it('ranks exact and prefix label matches before substring matches', () => {
    expect(filterSettingsSearchItems(items, 'mode').map(item => item.id)).toEqual([
      'chat:model',
      'appearance:mode',
      'workspace:wide',
    ])
  })

  it('matches menu labels and ignores blank queries', () => {
    expect(filterSettingsSearchItems(items, 'workspace').map(item => item.id)).toEqual(['workspace:wide'])
    expect(filterSettingsSearchItems(items, '   ')).toEqual([])
  })

  it('routes relay configuration searches to Host, where the relay form lives', () => {
    const relayItems = SETTINGS_SEARCH_DEFINITIONS.filter(item => item.labelKey.startsWith('service.tunnel'))
    expect(relayItems.map(item => item.labelKey)).toEqual([
      'service.tunnelTitle', 'service.tunnelUrl', 'service.tunnelKey', 'service.tunnelId',
    ])
    expect(relayItems.every(item => item.tab === 'host' && item.targetKey === 'host.title')).toBe(true)
  })
})
