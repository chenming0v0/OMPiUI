import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SettingsSearch } from './SettingsSearch'
import type { SettingsSearchItem } from './settingsSearchCatalog'

const items: SettingsSearchItem[] = [
  { id: 'appearance:color', tab: 'appearance', label: 'Color Mode', tabLabel: 'Appearance', targetLabel: 'Color Mode' },
  { id: 'workspace:wide', tab: 'workspace', label: 'Wide Mode', tabLabel: 'Workspace', targetLabel: 'Wide Mode' },
]

const rect = (left: number, top: number, width: number, height: number) => ({
  left,
  right: left + width,
  top,
  bottom: top + height,
  width,
  height,
  x: left,
  y: top,
  toJSON: () => ({}),
}) as DOMRect

describe('SettingsSearch', () => {
  it('selects results with the keyboard', () => {
    const onSelect = vi.fn()
    render(
      <SettingsSearch
        items={items}
        placeholder="Search settings"
        clearLabel="Clear settings search"
        noResultsLabel="No matching settings"
        onSelect={onSelect}
      />,
    )

    const input = screen.getByRole('combobox', { name: 'Search settings' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'mode' } })
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onSelect).toHaveBeenCalledWith(items[1])
    expect(input).toHaveValue('')
  })

  it('clears with Escape without bubbling to the dialog', () => {
    const onKeyDown = vi.fn()
    render(
      <div onKeyDown={onKeyDown}>
        <SettingsSearch
          items={items}
          placeholder="Search settings"
          clearLabel="Clear settings search"
          noResultsLabel="No matching settings"
          onSelect={vi.fn()}
        />
      </div>,
    )

    const input = screen.getByRole('combobox', { name: 'Search settings' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'mode' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveValue('')
    expect(onKeyDown).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
  })

  it('closes results when focus leaves the search', () => {
    render(
      <SettingsSearch
        items={items}
        placeholder="Search settings"
        clearLabel="Clear settings search"
        noResultsLabel="No matching settings"
        onSelect={vi.fn()}
      />,
    )

    const input = screen.getByRole('combobox', { name: 'Search settings' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'mode' } })
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.blur(input, { relatedTarget: document.body })
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    expect(input).toHaveValue('mode')
  })

  it('scrolls the active option only during keyboard navigation', () => {
    const manyItems: SettingsSearchItem[] = Array.from({ length: 10 }, (_, index) => ({
      id: `item-${index}`,
      tab: 'appearance',
      label: `Mode ${index}`,
      tabLabel: 'Appearance',
      targetLabel: `Mode ${index}`,
    }))
    render(
      <SettingsSearch
        items={manyItems}
        placeholder="Search settings"
        clearLabel="Clear settings search"
        noResultsLabel="No matching settings"
        onSelect={vi.fn()}
      />,
    )

    const input = screen.getByRole('combobox', { name: 'Search settings' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'mode' } })
    const listbox = screen.getByRole('listbox')
    listbox.getBoundingClientRect = () => rect(0, 0, 260, 90)
    Object.defineProperty(listbox, 'scrollTop', { value: 0, writable: true })
    screen.getAllByRole('option').forEach((option, index) => {
      option.getBoundingClientRect = () => rect(0, index * 30 - listbox.scrollTop, 260, 30)
    })

    for (let index = 0; index < 4; index += 1) fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(listbox.scrollTop).toBeGreaterThan(0)

    const previousScrollTop = listbox.scrollTop
    fireEvent.mouseEnter(screen.getAllByRole('option')[2])
    expect(listbox.scrollTop).toBe(previousScrollTop)
  })
})
