import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import {
clearPiQueue,
createPiSession,getHostTerminalWebSocketUrl,mintPairInvite,
promptPi,
postHostCommand,
readHostFile,
redeemDisplayCode,
redeemPairCode,
sendPiUserMessage,
setPiExtensionEditorState,waitHostCommand
} from './index.js'
import { serverStore } from '../../store/serverStore'
import { getTerminalSecret,TERMINAL_SECRET_HEADER } from '../terminalIdentity'

const nativeFetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../utils/tauri', () => ({
  isTauri: () => false,
  getHttpFetch: () => Promise.resolve(nativeFetchMock),
}))

describe('pairing redemption', () => {
  beforeEach(() => nativeFetchMock.mockReset())
  afterEach(() => { vi.restoreAllMocks(); nativeFetchMock.mockReset() })

  it.each([
    ['display code', () => redeemDisplayCode('00123456', 'https://relay.test/backend'), { code: '00123456' }],
    ['QR credential', () => redeemPairCode('once.secret', 'https://relay.test/backend'), { pair: 'once.secret' }],
  ] as const)('posts the %s to the chosen server without bearer authentication', async (_name, send, body) => {
    vi.spyOn(serverStore, 'getActiveToken').mockReturnValue('unrelated-server-token')
    const result = { url: 'https://relay.test/backend', token: 'paired-token' }
    nativeFetchMock.mockResolvedValueOnce(Response.json(result))
    await expect(send()).resolves.toEqual(result)
    expect(nativeFetchMock).toHaveBeenCalledOnce()
    const [url, init] = nativeFetchMock.mock.calls[0]
    expect(url).toBe('https://relay.test/backend/api/v1/host/pair/redeem')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
    expect(JSON.parse(init.body)).toEqual(body)
  })

  it('preserves the abort signal and does not retry rejected display codes', async () => {
    const signal = new AbortController().signal
    nativeFetchMock.mockResolvedValueOnce(new Response('invalid or expired code', { status: 400 }))
    await expect(redeemDisplayCode('50328191', 'http://remote.test', signal)).rejects.toThrow('pair redeem failed: 400 invalid or expired code')
    expect(nativeFetchMock.mock.calls[0][1].signal).toBe(signal)
    expect(nativeFetchMock).toHaveBeenCalledOnce()
  })
})

describe('private terminal HTTP transport', () => {
  beforeEach(() => nativeFetchMock.mockReset())
  afterEach(() => { vi.restoreAllMocks(); nativeFetchMock.mockReset() })

  it.each([
    ['terminals.list', { workspacePath: '/workspace' }],
    ['workspaces.close', { workspacePath: '/workspace' }],
  ] as const)('adds the stable private credential to %s independently of the shared bearer', async (name, params) => {
    vi.spyOn(serverStore, 'getActiveToken').mockReturnValue('same-host-bearer')
    nativeFetchMock.mockResolvedValueOnce(Response.json({ data: {} }))
    await postHostCommand(name, params)
    const [, init] = nativeFetchMock.mock.calls[0]
    expect(init.headers.get('authorization')).toBe('Bearer same-host-bearer')
    expect(init.headers.get(TERMINAL_SECRET_HEADER)).toBe(getTerminalSecret())
    expect(init.headers.get(TERMINAL_SECRET_HEADER)).not.toBe('same-host-bearer')
  })

  it('does not send a private request when durable credential storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError') })
    await expect(postHostCommand('terminals.list', { workspacePath: '/workspace' })).rejects.toThrow('Blocked')
    expect(nativeFetchMock).not.toHaveBeenCalled()
  })
})

describe('getHostTerminalWebSocketUrl', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('includes ticket and cursor query params', () => {
    vi.spyOn(serverStore, 'getActiveToken').mockReturnValue(undefined)
    const url = new URL(getHostTerminalWebSocketUrl('term-1', 'ticket-1', 42))
    expect(url.searchParams.get('ticket')).toBe('ticket-1')
    expect(url.searchParams.get('cursor')).toBe('42')
  })

  it('omits an undefined cursor to request the earliest retained output', () => {
    const url = new URL(getHostTerminalWebSocketUrl('term-1', 'ticket-1', undefined))
    expect(url.searchParams.has('cursor')).toBe(false)
  })

  it.each([-1, 0])('preserves explicit cursor %s', cursor => {
    const url = new URL(getHostTerminalWebSocketUrl('term-1', 'ticket-1', cursor))
    expect(url.searchParams.get('cursor')).toBe(String(cursor))
  })

  it.each([-2])('omits invalid cursor %s', cursor => {
    const url = new URL(getHostTerminalWebSocketUrl('term-1', 'ticket-1', cursor))
    expect(url.searchParams.has('cursor')).toBe(false)
  })

  it('keeps the shared bearer and durable private secret out of terminal stream URLs', () => {
    vi.spyOn(serverStore, 'getActiveToken').mockReturnValue('secret-token')
    const url = new URL(getHostTerminalWebSocketUrl('term-1', 'ticket-1'))
    expect(url.searchParams.has('token')).toBe(false)
    expect(url.searchParams.has('terminalSecret')).toBe(false)
    expect(url.searchParams.get('ticket')).toBe('ticket-1')
  })

})

describe('transport retry and response contracts', () => {
  it.each([
    ['prompt', () => promptPi('slash-session', { text: '/native-dialog' })],
    ['composer', () => sendPiUserMessage('slash-session', { text: '/native-dialog', deliverAs: 'followUp' })],
  ] as const)('keeps %s slash acceptance pending through a native dialog', async (_name, send) => {
    // Native AbortSignal.timeout uses platform timers; bind it to this suite's fake clock.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(delay => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), delay)
      return controller.signal
    })
    const { promise, resolve: accept, reject } = Promise.withResolvers<Response>()
    nativeFetchMock.mockImplementation((_url: string, init: RequestInit) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      return promise
    })
    let state = 'pending'
    const request = send().then(() => { state = 'accepted' }, () => { state = 'rejected' })
    await vi.advanceTimersByTimeAsync(21_000)
    expect(state).toBe('pending')
    expect(nativeFetchMock.mock.calls[0][1].signal.aborted).toBe(false)
    expect(nativeFetchMock).toHaveBeenCalledTimes(1)
    accept(Response.json({ data: null }))
    await request
    expect(state).toBe('accepted')
  })

  it('preserves a native slash rejection without retrying or reporting acceptance', async () => {
    nativeFetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'Native command rejected' } }, { status: 500 }))
    await expect(sendPiUserMessage('slash-session', { text: '/native-reject' })).rejects.toThrow('Native command rejected')
    expect(nativeFetchMock).toHaveBeenCalledTimes(1)
  })
  it.each(['headers', 'body'])('applies the command deadline while waiting for %s', async phase => {
    nativeFetchMock.mockImplementation((_url: string, init: RequestInit) => {
      const signal = init.signal!
      if (phase === 'headers') return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      const body = new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        },
      })
      return Promise.resolve(new Response(body))
    })
    const failed = expect(waitHostCommand(`deadline-${phase}`, undefined, 50)).rejects.toThrow('Command timed out')
    await vi.advanceTimersByTimeAsync(50)
    await failed
    expect(nativeFetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a shared host read for remaining callers and cancels it after the last caller leaves', async () => {
    const requests: Array<{ signal: AbortSignal; resolve: (response: Response) => void }> = []
    nativeFetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const signal = init.signal!
      requests.push({ signal, resolve })
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))

    const firstController = new AbortController()
    const secondController = new AbortController()
    const first = readHostFile('/workspace', 'same.txt', firstController.signal)
    const second = readHostFile('/workspace', 'same.txt', secondController.signal)
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    firstController.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests[0]!.signal.aborted).toBe(false)
    requests[0]!.resolve(Response.json({ data: { content: 'still needed' } }))
    await expect(second).resolves.toEqual({ content: 'still needed' })

    const abandonedController = new AbortController()
    const abandoned = readHostFile('/workspace', 'same.txt', abandonedController.signal)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    abandonedController.abort()
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests[1]!.signal.aborted).toBe(true)

    const replacement = readHostFile('/workspace', 'same.txt')
    await vi.waitFor(() => expect(requests).toHaveLength(3))
    requests[2]!.resolve(Response.json({ data: { content: 'fresh' } }))
    await expect(replacement).resolves.toEqual({ content: 'fresh' })
  })

  it('coalesces slow editor uploads into the latest pending text and rejects over-limit mirrors locally', async () => {
    let resolve!: (response: Response) => void
    nativeFetchMock.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
      .mockResolvedValueOnce(Response.json({ data: null }))
    const first = setPiExtensionEditorState('slow-draft', 'first')
    await vi.waitFor(() => expect(nativeFetchMock).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 100; i++) void setPiExtensionEditorState('slow-draft', `latest-${i}`)
    resolve(Response.json({ data: null }))
    await first
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(nativeFetchMock.mock.calls[1][1].body).text).toBe('latest-99')
    await setPiExtensionEditorState('slow-draft', 'latest-99')
    await setPiExtensionEditorState('large-draft', 'x'.repeat(256 * 1024 + 1))
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
  })
  beforeEach(() => {
    vi.useFakeTimers()
    nativeFetchMock.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
    nativeFetchMock.mockReset()
  })

  it.each([
    ['session creation', () => createPiSession('/workspace')],
    ['pair invite minting', () => mintPairInvite()],
  ] as const)('commits %s only once when the response is lost', async (_name, send) => {
    let committed = 0
    const error = new TypeError('Failed to fetch after commit')
    nativeFetchMock.mockImplementation(async () => {
      committed += 1
      throw error
    })
    const result = expect(send()).rejects.toBe(error)
    await vi.advanceTimersByTimeAsync(2_000)
    await result
    expect(committed).toBe(1)
    expect(nativeFetchMock).toHaveBeenCalledTimes(1)
  })

  it('preserves queue entries and images in the authoritative clear snapshot', async () => {
    const image = { type: 'image', data: 'encoded-image', mimeType: 'image/png' }
    const snapshot = {
      steering: ['steer'],
      followUp: ['follow up'],
      steeringEntries: [{ text: 'steer', images: [image] }],
      followUpEntries: [{ text: 'follow up', images: [image] }],
    }
    nativeFetchMock.mockResolvedValueOnce(Response.json({ data: snapshot }))
    expect(await clearPiQueue('session-1')).toEqual(snapshot)
  })
})

describe('fetchPiRegistry ETag caching', () => {
  let fetchPiRegistry: typeof import('./index.js').fetchPiRegistry
  let serverStore: typeof import('../../store/serverStore').serverStore

  beforeEach(async () => {
    vi.useRealTimers()
    nativeFetchMock.mockReset()
    // Each case needs a fresh registry cache and spies on that transport's store.
    vi.resetModules()
    serverStore = (await import('../../store/serverStore')).serverStore
    fetchPiRegistry = (await import('./index.js')).fetchPiRegistry
    vi.spyOn(serverStore, 'getActiveToken').mockReturnValue('registry-token')
    vi.spyOn(serverStore, 'getActiveServerGeneration').mockReturnValue(7)
  })
  afterEach(() => { vi.restoreAllMocks(); nativeFetchMock.mockReset() })

  const registryOf = (revision: number) => ({ revision, globalCommands: [], sessionCommands: [], tools: [] })

  it('sends If-None-Match after the first 200 and returns the cached snapshot on 304', async () => {
    const etag = 'W/"abc123"'
    nativeFetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(1)), { status: 200, headers: { etag } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag } }))
    const first = await fetchPiRegistry()
    expect(first.revision).toBe(1)
    const [, firstInit] = nativeFetchMock.mock.calls[0]
    expect(new Headers(firstInit.headers).has('if-none-match')).toBe(false)
    const second = await fetchPiRegistry()
    expect(second).toBe(first)
    const [, secondInit] = nativeFetchMock.mock.calls[1]
    expect(new Headers(secondInit.headers).get('if-none-match')).toBe(etag)
  })

  it('replaces the cached snapshot and ETag when the server returns a fresh 200', async () => {
    nativeFetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(1)), { status: 200, headers: { etag: 'W/"one"' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(2)), { status: 200, headers: { etag: 'W/"two"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: 'W/"two"' } }))
    const first = await fetchPiRegistry()
    const second = await fetchPiRegistry()
    expect(second.revision).toBe(2)
    expect(second).not.toBe(first)
    const third = await fetchPiRegistry()
    expect(third).toBe(second)
    const calls = nativeFetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get('if-none-match'))
    expect(calls).toEqual([null, 'W/"one"', 'W/"two"'])
  })

  it('does not send a stale ETag after the server generation changes', async () => {
    const generation = vi.mocked(serverStore.getActiveServerGeneration)
    nativeFetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(1)), { status: 200, headers: { etag: 'W/"gen7"' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(9)), { status: 200, headers: { etag: 'W/"gen8"' } }))
    await fetchPiRegistry()
    generation.mockReturnValue(8)
    const fresh = await fetchPiRegistry()
    expect(fresh.revision).toBe(9)
    const [, secondInit] = nativeFetchMock.mock.calls[1]
    expect(new Headers(secondInit.headers).has('if-none-match')).toBe(false)
  })

  it('throws on a stray 304 with no cached snapshot instead of returning empty data', async () => {
    vi.mocked(serverStore.getActiveServerGeneration).mockReturnValue(99)
    nativeFetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }))
    await expect(fetchPiRegistry()).rejects.toMatchObject({ status: 304 })
  })

  it('clears the cached snapshot on an auth failure so a retry sends no stale tag', async () => {
    nativeFetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(1)), { status: 200, headers: { etag: 'W/"secret"' } }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(registryOf(3)), { status: 200, headers: { etag: 'W/"fresh"' } }))
    await fetchPiRegistry()
    await expect(fetchPiRegistry()).rejects.toMatchObject({ status: 401 })
    const third = await fetchPiRegistry()
    expect(third.revision).toBe(3)
    const [, thirdInit] = nativeFetchMock.mock.calls[2]
    expect(new Headers(thirdInit.headers).has('if-none-match')).toBe(false)
  })
})
