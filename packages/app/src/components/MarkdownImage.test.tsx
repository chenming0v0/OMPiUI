import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileReadResponse } from '@ompiui/protocol'
import { SessionNavigationContext } from '../contexts/SessionNavigationContext'
import { MarkdownRenderer } from './MarkdownRenderer'

const mocks = vi.hoisted(() => ({
  postHostCommand: vi.fn(),
  createObjectURL: vi.fn(),
  revokeObjectURL: vi.fn(),
  generation: 1,
  listeners: new Set<() => void>(),
}))

vi.mock('../omp/transport/index.js', () => ({ postHostCommand: mocks.postHostCommand }))
vi.mock('../hooks/useServerStore', () => {
  const subscribe = (listener: () => void) => {
    mocks.listeners.add(listener)
    return () => { mocks.listeners.delete(listener) }
  }
  return {
    useServerStore: () => ({
      activeServerGeneration: useSyncExternalStore(subscribe, () => mocks.generation),
    }),
  }
})
vi.mock('./CodeBlock', () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }))
vi.mock('../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }))
vi.mock('../hooks/useInputCapabilities', () => ({
  useInputCapabilities: () => ({ canHover: true, hasCoarsePointer: false, hasTouch: false, preferTouchUi: false }),
}))
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: vi.fn() } }))
vi.mock('./ui', () => ({ CopyButton: () => <button aria-label="Copy to clipboard" /> }))

const imageResponse: FileReadResponse = {
  path: 'images/设计 草稿.jpg',
  content: '/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==',
  encoding: 'base64',
  type: 'binary',
  mimeType: 'image/jpeg',
  size: 22,
  etag: 'jpeg-fixture',
}

function imageMarkdown(src: string, layout: 'body' | 'table', alt = 'preview') {
  const image = `![${alt}](<${src}> "Image title")`
  return layout === 'table' ? `| Preview |\n| --- |\n| ${image} |` : image
}

function renderImage(src: string, layout: 'body' | 'table', isStreaming = false) {
  return render(<MarkdownRenderer content={imageMarkdown(src, layout)} isStreaming={isStreaming} />, {
    wrapper: ({ children }) => (
      <SessionNavigationContext.Provider value={{ currentDirectory: 'C:/repo', navigateToSession: vi.fn() }}>
        {children}
      </SessionNavigationContext.Provider>
    ),
  })
}

function expectRead(index: number, path: string, approved = false) {
  const [command, params] = mocks.postHostCommand.mock.calls[index]!
  expect(command).toBe('files.readImage')
  expect(params).toMatchObject({ workspacePath: 'C:/repo', path })
  if (approved) {
    expect(params.allowOutsideWorkspace).toBe(true)
  } else {
    expect(params.allowOutsideWorkspace).not.toBe(true)
  }
}

async function expectLoadedImage(url: string) {
  const image = await screen.findByRole('img', { name: 'preview' })
  expect(image).toHaveAttribute('src', url)
  expect(image.closest('a')).toHaveAttribute('href', url)
  return image
}

beforeEach(() => {
  mocks.generation = 1
  mocks.listeners.clear()
  mocks.postHostCommand.mockReset().mockResolvedValue(imageResponse)
  mocks.createObjectURL.mockReset().mockImplementation(() => `blob:markdown-image-${mocks.createObjectURL.mock.calls.length}`)
  mocks.revokeObjectURL.mockReset()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = mocks.createObjectURL
    static revokeObjectURL = mocks.revokeObjectURL
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe.each(['body', 'table'] as const)('MarkdownRenderer %s images', layout => {
  it.each([layout === 'body' ? 'images/设计 草稿.jpg' : 'C:/repo/images/设计 草稿.jpg'])(
    'loads and links a local image through the pane workspace: %s',
    async path => {
      renderImage(encodeURI(path), layout)

      const image = await expectLoadedImage('blob:markdown-image-1')
      expect(image).toHaveAttribute('title', 'Image title')
      if (layout === 'table') expect(image.closest('td')).not.toBeNull()
      expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)
      expectRead(0, path)
      const blob = mocks.createObjectURL.mock.calls[0]![0] as Blob
      expect(blob).toBeInstanceOf(Blob)
      expect(blob.type).toBe('image/jpeg')
      expect(blob.size).toBe(atob(imageResponse.content).length)
    },
  )

  it('requires an explicit approval click before reading outside the workspace', async () => {
    const path = '../private/设计 草稿.jpg'
    mocks.postHostCommand.mockRejectedValueOnce(Object.assign(new Error('Outside workspace'), {
      code: 'IMAGE_APPROVAL_REQUIRED',
    }))
    renderImage(encodeURI(path), layout)

    const approval = within((await screen.findByText(path)).parentElement!).getByRole('button')
    expect(approval).toBeVisible()
    expect(approval).toHaveAccessibleName()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)
    expectRead(0, path)
    await act(async () => { await Promise.resolve() })
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)

    fireEvent.click(approval)

    await expectLoadedImage('blob:markdown-image-1')
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(2)
    expectRead(1, path, true)
  })

  it.each([layout === 'body' ? 'FILE_NOT_FOUND' : 'PERMISSION_DENIED'])('shows a visible error instead of a broken image for %s', async code => {
    mocks.postHostCommand.mockRejectedValueOnce(Object.assign(new Error('Image cannot be read'), { code }))
    renderImage('images/unavailable.jpg', layout)

    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert.textContent?.trim()).not.toBe('')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)
    expect(mocks.createObjectURL).not.toHaveBeenCalled()
  })

  it('preserves loaded images as streaming text grows and updates changed image sources and alt text', async () => {
    const replacement = Promise.withResolvers<FileReadResponse>()
    mocks.postHostCommand.mockResolvedValueOnce(imageResponse).mockReturnValueOnce(replacement.promise)
    const view = renderImage('images/preview.jpg', layout, true)
    await expectLoadedImage('blob:markdown-image-1')

    view.rerender(<MarkdownRenderer content={`${imageMarkdown('images/preview.jpg', layout)}\n\nMore text`} isStreaming />)

    await expectLoadedImage('blob:markdown-image-1')
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)
    expect(mocks.revokeObjectURL).not.toHaveBeenCalled()

    view.rerender(<MarkdownRenderer content={imageMarkdown('images/replacement.jpg', layout, 'replacement')} isStreaming />)

    await waitFor(() => expect(mocks.postHostCommand).toHaveBeenCalledTimes(2))
    expectRead(1, 'images/replacement.jpg')
    expect(screen.queryByRole('img', { name: 'preview' })).not.toBeInTheDocument()
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith('blob:markdown-image-1')
    await act(async () => { replacement.resolve(imageResponse) })
    const image = await screen.findByRole('img', { name: 'replacement' })
    expect(image).toHaveAttribute('src', 'blob:markdown-image-2')
    expect(image.closest('a')).toHaveAttribute('href', 'blob:markdown-image-2')

    view.rerender(<MarkdownRenderer content={imageMarkdown('images/replacement.jpg', layout, 'updated description')} isStreaming />)

    expect(await screen.findByRole('img', { name: 'updated description' })).toHaveAttribute('src', 'blob:markdown-image-2')
    expect(screen.queryByRole('img', { name: 'replacement' })).not.toBeInTheDocument()
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(2)
  })

  it.each(['javascript:alert(1)', 'data:image/jpeg;base64,/9j/2Q=='])(
    'never fetches or renders an unsafe image source: %s',
    async src => {
      renderImage(src, layout)
      await act(async () => { await Promise.resolve() })

      expect(mocks.postHostCommand).not.toHaveBeenCalled()
      expect(mocks.createObjectURL).not.toHaveBeenCalled()
      expect(screen.queryByRole('img')).not.toBeInTheDocument()
    },
  )
})

describe('MarkdownImage lifecycle', () => {
  it('identifies an outdated backend without blaming the image or retrying through another file API', async () => {
    mocks.postHostCommand.mockRejectedValueOnce(Object.assign(new Error('unknown host command: files.readImage'), {
      code: 'UNKNOWN_COMMAND',
    }))
    renderImage('images/preview.jpg', 'body')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Update and restart that backend')
    expect(alert).not.toHaveTextContent('file may be missing')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Allow loading/ })).not.toBeInTheDocument()
    expect(mocks.postHostCommand).toHaveBeenCalledTimes(1)
  })

  it('discards an old backend result while loading from the new generation', async () => {
    const oldRequest = Promise.withResolvers<FileReadResponse>()
    const newRequest = Promise.withResolvers<FileReadResponse>()
    mocks.postHostCommand.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise)
    renderImage('images/preview.jpg', 'body')
    expect(await screen.findByRole('status')).toBeVisible()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.postHostCommand).toHaveBeenCalledTimes(1))

    act(() => {
      mocks.generation += 1
      for (const listener of mocks.listeners) listener()
    })
    await waitFor(() => expect(mocks.postHostCommand).toHaveBeenCalledTimes(2))
    expectRead(1, 'images/preview.jpg')

    await act(async () => { oldRequest.resolve(imageResponse) })
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(mocks.createObjectURL).not.toHaveBeenCalled()

    await act(async () => { newRequest.resolve(imageResponse) })
    await expectLoadedImage('blob:markdown-image-1')
    expect(mocks.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('revokes the loaded blob when the renderer unmounts', async () => {
    const view = renderImage('images/preview.jpg', 'body')
    await expectLoadedImage('blob:markdown-image-1')
    expect(mocks.revokeObjectURL).not.toHaveBeenCalled()

    view.unmount()

    expect(mocks.revokeObjectURL).toHaveBeenCalledWith('blob:markdown-image-1')
    expect(mocks.revokeObjectURL).toHaveBeenCalledTimes(1)
  })

  it('does not create a blob for a request that finishes after unmount', async () => {
    const pending = Promise.withResolvers<FileReadResponse>()
    mocks.postHostCommand.mockReturnValueOnce(pending.promise)
    const view = renderImage('images/preview.jpg', 'body')
    await waitFor(() => expect(mocks.postHostCommand).toHaveBeenCalledTimes(1))

    view.unmount()
    await act(async () => { pending.resolve(imageResponse) })

    expect(mocks.createObjectURL).not.toHaveBeenCalled()
  })

  it('leaves HTTPS images and their links unchanged without a host read', async () => {
    const src = 'https://example.com/images/preview.jpg?width=320'
    renderImage(src, 'table')

    await expectLoadedImage(src)
    expect(mocks.postHostCommand).not.toHaveBeenCalled()
    expect(mocks.createObjectURL).not.toHaveBeenCalled()
  })
})
