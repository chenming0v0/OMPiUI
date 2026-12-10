import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionUiDialogRequest } from '@ompiui/protocol'
import { extensionUiStore } from '../../omp/extensionUiStore'
import { keybindingStore } from '../../store/keybindingStore'
import { NativeAskDialogCard } from './NativeAskDialogCard'

const { respondPiExtensionUi } = vi.hoisted(() => ({ respondPiExtensionUi: vi.fn() }))
vi.mock('../../omp/controllers/index.js', () => ({ respondPiExtensionUi }))
vi.mock('../../components/MarkdownImage', () => ({ MarkdownImage: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} /> }))

function openForm(html: string, extra: Partial<Extract<ExtensionUiDialogRequest, { kind: 'form' }>> = {}) {
  const request: Extract<ExtensionUiDialogRequest, { kind: 'form' }> = { kind: 'form', requestId: 'form-1', sessionId: 'session-1', workerGeneration: 'generation-1', title: 'Ask', createdAt: '2026-01-01T00:00:00.000Z', html, ...extra }
  extensionUiStore.requestOpened(request)
  return { request, ...render(<NativeAskDialogCard request={request} />) }
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: /submit|提交/i }))

describe('HTML native ask', () => {
  beforeEach(() => {
    extensionUiStore.reset()
    respondPiExtensionUi.mockReset().mockResolvedValue(undefined)
    vi.restoreAllMocks()
  })

  it('submits untouched defaults with native scalar, array, numeric and hidden semantics', async () => {
    openForm(`<form>
      <input type="hidden" name="token" value="hidden"><input type="hidden" name="__proto__" value="safe">
      <label>Name <input name="name" value="Ada"></label><label>Notes <textarea name="notes">initial\nnotes</textarea></label>
      <label>Count <input name="count" type="number" value="3"></label><input name="empty" type="number">
      <label><input type="checkbox" name="single" value="yes" checked>Accept</label>
      <label><input type="checkbox" name="unchecked">Unchecked</label>
      <label><input type="checkbox" name="features" value="a" checked>A</label><label><input type="checkbox" name="features" value="b">B</label>
      <label><input type="radio" name="db" value="sqlite" checked>SQLite</label><label><input type="radio" name="db" value="pg">Postgres</label>
      <label>Region <select name="region"><option disabled>blocked</option><option value="eu">Europe</option><option value="us">US</option></select></label>
      <label>Tags <select name="tags" multiple><option value="one" selected>One</option><option value="two" selected>Two</option></select></label>
      <label>Only <select name="only" multiple><option value="only" selected>Only</option></select></label>
      <input name="disabled" value="never" disabled><input value="unnamed">
    </form>`)
    expect(screen.getByLabelText('Name')).toHaveValue('Ada')
    expect(screen.getByLabelText('Notes')).toHaveValue('initial\nnotes')
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', {
      responseId: expect.any(String), data: { token: 'hidden', ['__proto__']: 'safe', name: 'Ada', notes: 'initial\nnotes', count: 3, empty: '', single: 'yes', features: ['a'], db: 'sqlite', region: 'eu', tags: ['one', 'two'], only: 'only' },
    }))
  })

  it('substitutes trimmed Other for radios and appends it to checkbox arrays, never selects', async () => {
    openForm(`<form><fieldset><legend>Database</legend><label><input type="radio" name="db" value="a" checked>A</label><label><input type="radio" name="db" value="b">B</label></fieldset>
      <fieldset><legend>Features</legend><label><input type="checkbox" name="features" value="x" checked>X</label><label><input type="checkbox" name="features" value="y">Y</label></fieldset>
      <label>Region <select name="region"><option value="eu">Europe</option><option value="us">US</option></select></label></form>`)
    const db = screen.getAllByRole('group', { name: 'Database' })[0]
    const features = screen.getAllByRole('group', { name: 'Features' })[0]
    fireEvent.click(within(db).getByRole('button', { name: /Other|其他/ }))
    fireEvent.change(within(db).getByRole('textbox'), { target: { value: '  custom-db  ' } })
    fireEvent.click(within(features).getByRole('button', { name: /Other|其他/ }))
    fireEvent.change(within(features).getByRole('textbox'), { target: { value: '  custom-feature  ' } })
    const region = screen.getByRole('group', { name: 'Region' })
    fireEvent.click(within(region).getByRole('button', { name: 'US' }))
    expect(within(region).queryByRole('button', { name: /Other|其他/ })).toBeNull()
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { db: 'custom-db', features: ['x', 'custom-feature'], region: 'us' } })))
  })

  it('requires one answer per required group, not every checkbox, and validates text constraints', async () => {
    openForm(`<form><fieldset><legend>Features</legend><label><input type="checkbox" name="features" value="a" required>A</label><label><input type="checkbox" name="features" value="b" required>B</label></fieldset>
      <label>Email <input type="email" name="email" required></label><label>Count <input type="number" name="count" min="2" max="5" value="1"></label></form>`)
    submit()
    expect(respondPiExtensionUi).not.toHaveBeenCalled()
    expect(screen.getAllByRole('alert')).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'ada@example.com' } })
    fireEvent.change(screen.getByLabelText('Count'), { target: { value: '4' } })
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { features: ['a'], email: 'ada@example.com', count: 4 } })))
  })

  it('keeps distinct values behind identical chip labels and respects disabled choices', async () => {
    openForm(`<form><fieldset><legend>Deployment</legend>
      <label><input type="radio" name="target" value="local" checked>Same label</label>
      <label><input type="radio" name="target" value="remote">Same label</label>
      <label><input type="radio" name="target" value="blocked" disabled>Unavailable</label></fieldset>
      <label><input type="checkbox" name="extras" value="notify">Notify me</label>
      <label>Regions <select name="regions" multiple><option value="eu" selected>Europe</option><option value="us">US</option><option value="blocked" disabled>Blocked region</option></select></label></form>`)
    expect(screen.getAllByText('Deployment')).toHaveLength(1)
    expect(screen.queryByText('extras')).toBeNull()
    const choices = screen.getAllByRole('button', { name: 'Same label' })
    expect(choices[0]).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(choices[1])
    expect(choices[0]).toHaveAttribute('aria-pressed', 'false')
    expect(choices[1]).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Unavailable' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Blocked region' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Notify me' }))
    fireEvent.click(screen.getByRole('button', { name: 'US' }))
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({
      data: { target: 'remote', extras: 'notify', regions: ['eu', 'us'] },
    })))
  })

  it('keeps choices interactive when an explicit label also contains its input', async () => {
    openForm(`<form><fieldset><legend>Channel</legend>
      <label for="default"><input id="default" name="channel" type="radio" value="default" checked>Default</label>
      <label for="custom"><input id="custom" name="channel" type="radio" value="custom">Custom</label>
    </fieldset></form>`)
    fireEvent.click(screen.getByRole('button', { name: 'Custom', exact: true }))
    expect(screen.getByRole('button', { name: 'Default', exact: true })).toHaveAttribute('aria-pressed', 'false')
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { channel: 'custom' } })))
  })

  it('renders booldeck cards with context and submits boolean answers while omitting skipped cards', async () => {
    openForm(`<form><input type="hidden" name="source" value="review"><booldeck yes="Fix" no="Ignore">
      <card name="first"><p>First finding</p><pre>important context</pre><input name="ignored" value="no"></card>
      <card name="second" yes="Keep" no="Drop"><h2>Second finding</h2></card>
      <card name="third"><p>Third finding</p></card>
    </booldeck></form>`)
    const first = screen.getByRole('group', { name: 'First finding' })
    const second = screen.getByRole('group', { name: 'Second finding' })
    const third = screen.getByRole('group', { name: 'Third finding' })
    expect(within(first).getByText('important context')).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(within(first).getByRole('button', { name: 'Fix' }))
    fireEvent.click(within(second).getByRole('button', { name: 'Drop' }))
    fireEvent.click(within(third).getByRole('button', { name: 'Fix' }))
    fireEvent.click(within(third).getByRole('button', { name: /skip|跳过/i }))
    expect(within(third).getByRole('button', { name: 'Fix' })).toHaveAttribute('aria-pressed', 'false')
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { source: 'review', first: true, second: false } })))
  })

  it('uses the send key, ignores IME, and cancels without validating', async () => {
    vi.spyOn(keybindingStore, 'getKey').mockReturnValue('Ctrl+Enter')
    openForm('<label>Notes <textarea name="notes" required></textarea></label>')
    const input = screen.getByRole('textbox')
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(respondPiExtensionUi).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(respondPiExtensionUi).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ cancelled: true, responseId: expect.any(String) })))
  })

  it('submits using the configured key and lets the skip button cancel without data', async () => {
    vi.spyOn(keybindingStore, 'getKey').mockReturnValue('Ctrl+Enter')
    const first = openForm('<label>Notes <textarea name="notes">answer</textarea></label>')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', shiftKey: true })
    expect(respondPiExtensionUi).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { notes: 'answer' } })))
    first.unmount()
    openForm('<input name="required" required>', { requestId: 'form-2' })
    fireEvent.click(screen.getByRole('button', { name: /skip|跳过/i }))
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-2', expect.objectContaining({ cancelled: true })))
    expect(respondPiExtensionUi.mock.calls[1][2]).not.toHaveProperty('data')
  })

  it('settles an expired form and prevents stale submissions', () => {
    vi.useFakeTimers()
    try {
      openForm('<input name="text" value="default">', { expiresAt: new Date(Date.now() + 1000).toISOString() })
      act(() => vi.advanceTimersByTime(1000))
      expect(extensionUiStore.getSnapshot().sessions['session-1'].pending).toHaveLength(0)
      submit()
      expect(respondPiExtensionUi).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps error/draft/idempotency state across retry and prevents duplicate in-flight sends', async () => {
    respondPiExtensionUi.mockRejectedValueOnce(new Error('offline'))
    openForm('<label>Notes <textarea name="notes">draft</textarea></label>')
    submit()
    await screen.findByText('offline')
    const responseId = respondPiExtensionUi.mock.calls[0][2].responseId
    const { promise, resolve } = Promise.withResolvers<void>()
    respondPiExtensionUi.mockReturnValueOnce(promise)
    submit()
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    expect(respondPiExtensionUi).toHaveBeenCalledTimes(2)
    expect(respondPiExtensionUi.mock.calls[1][2]).toEqual({ responseId, data: { notes: 'draft' } })
    await act(async () => resolve())
    expect(extensionUiStore.getSnapshot().sessions['session-1'].pending).toHaveLength(0)
  })

  it('renders multi-question option descriptions below labels and submits only authored values', async () => {
    openForm(`<form><fieldset><legend>任务</legend><p>这次要做什么？</p>
      <label><input type="radio" name="task" value="fix"><strong>修一个具体
      bug</strong><small>提供现象和日志<script>bad()</script></small></label>
      <label><input type="radio" name="task" value="feature">新增功能<br>先确认入口和验收标准</label></fieldset>
      <fieldset><legend>范围</legend><p>改动的边界偏好？</p>
      <input id="scope-min" type="radio" name="scope" value="minimal"><label for="scope-min"><span>最小改动</span><div>只碰必要文件</div></label>
      <label><input type="radio" name="scope" value="cleanup">清理旧实现<small>删除重复分支</small></label></fieldset>
      <fieldset><legend>验证</legend><p>验证方式？</p>
      <label><input type="radio" name="verify" value="ci">推送后看 CI<small>只在 Actions 中运行测试</small></label>
      <label><input type="radio" name="verify" value="manual">人工反馈<small>提供截图</small></label></fieldset></form>`)
    for (const [label, description] of [
      ['修一个具体 bug', '提供现象和日志'], ['新增功能', '先确认入口和验收标准'],
      ['最小改动', '只碰必要文件'], ['清理旧实现', '删除重复分支'],
      ['推送后看 CI', '只在 Actions 中运行测试'], ['人工反馈', '提供截图'],
    ]) {
      const button = screen.getByRole('button', { name: name => name.startsWith(label) })
      expect(within(button).getByText(description)).toBeVisible()
    }
    fireEvent.click(screen.getByRole('button', { name: /^修一个具体 bug/ }))
    fireEvent.click(screen.getByRole('button', { name: /^最小改动/ }))
    fireEvent.click(screen.getByRole('button', { name: /^推送后看 CI/ }))
    submit()
    await waitFor(() => expect(respondPiExtensionUi).toHaveBeenCalledWith('session-1', 'form-1', expect.objectContaining({ data: { task: 'fix', scope: 'minimal', verify: 'ci' } })))
  })

  it('renders context and safe SVG only, never executing authored DOM capabilities', () => {
    const { container } = openForm(`<form action="https://evil.test" onsubmit="alert(1)"><script>alert(1)</script><style>body{display:none}</style><iframe src="https://evil.test"></iframe>
      <p onclick="alert(1)" style="position:fixed">Read <strong>carefully</strong></p><pre> first\n  second</pre><ul><li>one</li><li>two</li></ul><table><tr><th>Key</th><th>Value</th></tr><tr><td>A</td><td>B</td></tr></table>
      <img src="javascript:alert(1)" onerror="alert(1)"><img src="data:image/svg+xml;base64,PHN2Zz4=" alt="unsafe"><img src="https://example.com/image.png" alt="reference">
      <svg viewBox="0 0 10 10" aria-label="diagram" onload="alert(1)"><script>alert(1)</script><foreignObject><iframe></iframe></foreignObject><circle cx="5" cy="5" r="4" fill="url(https://evil.test/a)"/><path d="M0 0 L10 10" stroke="red"/><use href="https://evil.test/a"/></svg>
      <label for="email">Email</label><input id="email" name="email" value="safe" onfocus="alert(1)"><button formaction="https://evil.test">Bad submit</button></form><p>Outside form</p>`)
    expect(screen.getByText('carefully').tagName).toBe('STRONG')
    expect(screen.getByText(/first/).tagName).toBe('PRE')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'diagram' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'reference' })).toHaveAttribute('src', 'https://example.com/image.png')
    expect(screen.queryByText('Outside form')).toBeNull()
    expect(screen.queryByText('Bad submit')).toBeNull()
    expect(container.querySelector('script,style,iframe,object,foreignObject,use,form,[onclick],[onload],[onfocus],[onerror],[style],[action],[formaction],[href]')).toBeNull()
    expect(container.querySelector('circle')).not.toHaveAttribute('fill')
    expect(screen.getByLabelText('Email')).toHaveValue('safe')
  })
})
