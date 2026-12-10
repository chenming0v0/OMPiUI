import assert from "node:assert/strict"
import { after, describe, it } from "node:test"

// Parallel test files each spawn OMP workers; the default handshake budget
// is too tight when several spawn at once on a loaded machine.
process.env.OMPIUI_WORKER_HANDSHAKE_TIMEOUT_MS ??= "60000"

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { connect } from "node:net"
import { request as httpRequest } from "node:http"
import { once } from "node:events"
import { createAppServer, type AppServer } from "./http.ts"
import { EventHub } from './event-hub.ts'
import { UiHistory } from './host/ui-history.ts'
import { RuntimeSupervisor } from "./omp/supervisor.ts"
import { MAX_PAIRING_FAILURES, PairingStore } from "./host/pairing.ts"
import { TUNNEL_FORWARDING_HEADER } from "./host/security.ts"
import { FaultReportService } from "./diagnostics/fault-reports.ts"
import { DshHostedManager } from "./tunnel/dsh-hosted-manager.ts"
import { TERMINAL_SECRET_HEADER, terminalOwnerFromSecret } from "./host/terminal-auth.ts"
import type { TerminalManagerOptions } from "./host/terminal-manager.ts"
import { attachEventWebSocket, closeEventWebSocket } from "./ws.ts"
import { WebSocket } from "ws"
import { EVENT_WS_SUBPROTOCOL, PROTOCOL_VERSION, eventStreamKey } from "@ompiui/protocol"
const terminalHeaders = { [TERMINAL_SECRET_HEADER]: "11".repeat(32) }

// 测试进程的 session 租约目录放进独立临时目录，跑完即删，
// 不污染默认的 ompiui-session-leases 命名空间。
const leaseHome = mkdtempSync(path.join(tmpdir(), "ompiui-http-leases-"))
const previousDataDir = process.env.OMPIUI_DATA_DIR
process.env.OMPIUI_DATA_DIR = path.join(leaseHome, "data")
process.env.OMPIUI_SESSION_LEASE_DIR = leaseHome
after(() => {
  if (previousDataDir === undefined) delete process.env.OMPIUI_DATA_DIR
  else process.env.OMPIUI_DATA_DIR = previousDataDir
  rmSync(leaseHome, { recursive: true, force: true })
})

async function listen(app: AppServer) {
  await new Promise<void>((resolve, reject) => {
    app.server.listen(0, "127.0.0.1", (err?: Error) => (err ? reject(err) : resolve()))
  })
  const addr = app.server.address()
  if (!addr || typeof addr === "string") throw new Error("no port")
  return addr.port
}

async function requestWithHost(
  port: number,
  method: string,
  path: string,
  host: string,
  options: { body?: unknown; token?: string } = {},
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = httpRequest({ hostname: "127.0.0.1", port, method, path, headers: {
      host, "content-type": "application/json", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
    } }, response => {
      const chunks: Buffer[] = []
      response.on("data", chunk => chunks.push(Buffer.from(chunk)))
      response.on("end", () => resolve({ status: response.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }))
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function request(
  port: number,
  method: string,
  path: string,
  options: { body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers }
  if (options.token) headers.authorization = `Bearer ${options.token}`
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

function privateTerminalFixture() {
  const children: Array<{
    written: string[]; sizes: Array<[number, number]>;
    feed(data: string): void; exit(): void;
  }> = []
  const spawn: NonNullable<TerminalManagerOptions['spawn']> = (_file, _args, options) => {
    const size = options as { rows: number; cols: number }
    const dataListeners = new Set<(data: string) => void>()
    const exitListeners = new Set<(event: { exitCode: number }) => void>()
    let alive = true
    const written: string[] = []
    const sizes: Array<[number, number]> = []
    const exit = () => {
      if (!alive) return
      alive = false
      for (const listener of exitListeners) listener({ exitCode: 0 })
    }
    const child = {
      pid: 0, cols: size.cols, rows: size.rows,
      write: (data: string) => written.push(data),
      resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; sizes.push([cols, rows]) },
      kill: exit,
      onData(listener: (data: string) => void) { dataListeners.add(listener); return { dispose: () => { dataListeners.delete(listener) } } },
      onExit(listener: (event: { exitCode: number }) => void) { exitListeners.add(listener); return { dispose: () => { exitListeners.delete(listener) } } },
    }
    children.push({ written, sizes, exit, feed: data => { for (const listener of dataListeners) listener(data) } })
    return child
  }
  return { spawn, children }
}

function privateSocketInbox(ws: WebSocket) {
  const frames: any[] = []
  const waits = new Set<() => void>()
  ws.on('error', () => {})
  ws.on('message', raw => {
    frames.push(JSON.parse(String(raw)))
    for (const wake of waits) wake()
  })
  const until = (predicate: (frame: any) => boolean, from = 0): Promise<any> => {
    const found = frames.slice(from).find(predicate)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waits.delete(wake); reject(new Error('private terminal socket frame timed out')) }, 5000)
      const wake = () => {
        const match = frames.slice(from).find(predicate)
        if (!match) return
        waits.delete(wake); clearTimeout(timer); resolve(match)
      }
      waits.add(wake)
    })
  }
  return { frames, until }
}

async function deniedPrivateSocket(url: string): Promise<number> {
  const ws = new WebSocket(url)
  ws.on('error', () => {})
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('private terminal handshake did not finish')) }, 5000)
    ws.once('open', () => { clearTimeout(timer); ws.terminate(); reject(new Error('unauthorized terminal socket opened')) })
    ws.once('unexpected-response', (_request, response) => {
      clearTimeout(timer); response.resume(); ws.terminate(); resolve(response.statusCode!)
    })
  })
}

describe("http api", () => {
  const cleanups: Array<() => Promise<void> | void> = []
  after(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  it('shares UI history and mutations between independently connected clients, even after replay expires', { timeout: 20_000 }, async () => {
    const token = 'same-ui-host-identity'
    const hub = new EventHub(2)
    const filename = path.join(leaseHome, 'ui-notifications.json')
    const app = createAppServer({ authToken: token, eventHub: hub, notificationsFile: filename })
    const wss = attachEventWebSocket(app.server, { authToken: token, eventHub: hub })
    const port = await listen(app)
    const sockets: WebSocket[] = []
    const server = { kind: 'server' as const, id: 'server' }
    const session = { kind: 'session' as const, id: 'project-session' }
    const url = (kind: string, id?: string) => `/api/v1/host/ui-history?kind=${kind}${id ? `&sessionId=${id}` : ''}`
    const subscribe = async (cursors = hub.getCursorMap([server, session])) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?token=${token}`, EVENT_WS_SUBPROTOCOL)
      sockets.push(socket)
      const inbox = privateSocketInbox(socket)
      await inbox.until(frame => frame.type === 'hello')
      socket.send(JSON.stringify({ type: 'subscribe', protocolVersion: PROTOCOL_VERSION, streams: [server, session], cursors }))
      socket.send(JSON.stringify({ type: 'ping', protocolVersion: PROTOCOL_VERSION }))
      await inbox.until(frame => frame.type === 'pong')
      return inbox
    }
    const client = (secret: string) => (kind: string, body?: unknown, id?: string) => request(port, body ? 'POST' : 'GET', url(kind, id), {
      token, body, headers: { [TERMINAL_SECRET_HEADER]: secret.repeat(32) },
    })
    const a = client('aa'), b = client('bb')
    const signal = (kind: string) => (frame: any) => frame.event?.channel === 'ui.history' && frame.event.payload.kind === kind
    try {
      const first = await subscribe()
      const history = app.sessionHost.uiHistory
      history.complete(session.id, '/srv/project', 'run-one')
      await first.until(signal('notifications'))
      const firstRows = (await a('notifications')).json.entries
      assert.equal(firstRows.length, 1)
      assert.equal(firstRows[0].read, false)
      assert.equal((await request(port, 'GET', url('notifications'), { token: 'another-identity' })).status, 401)
      const second = await subscribe()
      assert.deepEqual((await b('notifications')).json.entries, firstRows)
      assert.equal((await a('notifications', { action: 'markSessionRead', sessionId: session.id, type: 'completed' })).status, 200)
      await second.until(signal('notifications'))
      assert.equal((await b('notifications')).json.entries[0].read, true)
      assert.equal((await b('notifications', { action: 'dismiss', id: firstRows[0].id })).status, 200)
      history.complete(session.id, '/srv/project', 'run-one')
      assert.deepEqual((await a('notifications')).json.entries, [], 'a repeated completion cannot resurrect a deleted notification')

      const cursor = hub.getCursorMap([server, session])
      history.command(session.id, '/srv/project', { type: 'command_output', text: 'workspace\nlast line\n' }, 'command-one')
      await second.until(signal('feedback'))
      history.command(session.id, '/srv/project', { type: 'command_output', text: 'workspace\nlast line\n' }, 'command-one')
      history.command('other-session', '/srv/other', { type: 'notice', level: 'warning', text: 'another session' }, 'command-two')
      history.extensionError('worker', 'runtime', { type: 'extension_error', error: 'timer failure' })
      for (let i = 0; i < 3; i++) hub.publish(session, 'session.head', { revision: i })
      const late = await subscribe(cursor)
      await late.until(frame => frame.type === 'resync_required' && frame.streams[eventStreamKey(session)]?.reason === 'history_expired')
      const feedback = (await b('feedback', undefined, session.id)).json.entries
      assert.deepEqual(feedback, (await a('feedback', undefined, session.id)).json.entries)
      assert.equal(feedback.length, 1)
      assert.equal(feedback[0].message, 'workspace\nlast line\n')
      assert.equal((await b('diagnostics')).json.entries[0].message, 'timer failure')

      const beforeClear = first.frames.length
      assert.equal((await b('feedback', { action: 'clear' }, session.id)).status, 200)
      await first.until(signal('feedback'), beforeClear)
      assert.deepEqual((await a('feedback', undefined, session.id)).json.entries, [])
      assert.equal((await a('feedback', undefined, 'other-session')).json.entries.length, 1)
      const beforeDiagnosticsClear = second.frames.length
      assert.equal((await a('diagnostics', { action: 'clear' })).status, 200)
      await second.until(signal('diagnostics'), beforeDiagnosticsClear)
      assert.deepEqual((await b('diagnostics')).json.entries, [])
      assert.equal((await a('notifications', { action: 'markAllRead' })).status, 200)
      const readRows = (await b('notifications')).json.entries
      assert.equal(readRows.length, 2)
      assert.ok(readRows.every((entry: { read: boolean }) => entry.read))
      assert.deepEqual(new UiHistory(new EventHub(), filename).read({ kind: 'notifications' }), readRows)
      assert.equal((await b('notifications', { action: 'clear' })).status, 200)
      assert.deepEqual((await a('notifications')).json.entries, [])
      assert.deepEqual(JSON.parse(readFileSync(filename, 'utf8')), [])
      assert.deepEqual(app.sessionHost.listAttachedIds(), [])
    } finally {
      for (const socket of sockets) socket.terminate()
      await new Promise<void>(resolve => closeEventWebSocket(wss, () => resolve()))
      await app.dispose()
    }
  })

  it('shares composer drafts over two independent HTTP and event clients without opening a runtime', { timeout: 15_000 }, async () => {
    const token = 'draft-host-token'
    const app = createAppServer({ authToken: token })
    const wss = attachEventWebSocket(app.server, { authToken: token, eventHub: app.eventHub })
    const port = await listen(app)
    const sockets: WebSocket[] = []
    const stream = { kind: 'session' as const, id: 'previewed-draft' }
    const call = (name: string, body = {}) => request(port, 'POST', `/api/v1/pi/sessions/${stream.id}/commands/${name}`, { token, body })
    const connectDraft = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?token=${token}`, EVENT_WS_SUBPROTOCOL)
      sockets.push(ws)
      const inbox = privateSocketInbox(ws)
      await inbox.until(frame => frame.type === 'hello')
      ws.send(JSON.stringify({ type: 'subscribe', protocolVersion: PROTOCOL_VERSION, streams: [stream],
        cursors: { [eventStreamKey(stream)]: app.eventHub.getCursor(stream) } }))
      return { ws, inbox, write: (body: unknown) => call('composerDraft.set', body as object), read: () => call('composerDraft.get') }
    }
    try {
      const a = await connectDraft()
      const b = await connectDraft()
      const attachments = [
        { id: 'photo', type: 'file', displayName: 'photo.png', url: 'data:image/png;base64,BAU=', mime: 'image/png' },
        { id: 'mention', type: 'file', displayName: 'readme.md', url: 'file:///workspace/readme.md', textRange: { value: '@readme.md', start: 0, end: 10 } },
      ]
      const update = { text: '@readme.md', attachments, delivery: 'steer' }
      const first = await a.write({ ...update, baseVersion: null })
      assert.equal(first.status, 200)
      assert.equal(first.json.data.applied, true)
      const matches = (frame: any) => frame.event?.channel === 'composerDraft.updated' && frame.event.payload?.version === first.json.data.version
      for (const client of [a, b]) {
        const frame = await client.inbox.until(matches)
        assert.equal(frame.event.payload.attachments, undefined, 'attachments do not enter replay history')
        assert.deepEqual((await client.read()).json.data, { version: first.json.data.version, ...update })
      }
      const offlineVersion = (await b.read()).json.data.version
      b.ws.terminate()
      const cleared = await a.write({ baseVersion: offlineVersion, text: '', attachments: [], delivery: 'followUp' })
      assert.equal(cleared.json.data.applied, true)
      const reconnected = await connectDraft()
      assert.deepEqual((await reconnected.read()).json.data, { version: cleared.json.data.version, text: '', attachments: [], delivery: 'followUp' })
      assert.equal((await reconnected.write({ ...update, baseVersion: offlineVersion })).json.data.applied, false)
      assert.deepEqual(app.sessionHost.listAttachedIds(), [])
    } finally {
      sockets.forEach(socket => socket.terminate())
      closeEventWebSocket(wss)
      await app.dispose()
    }
  })

  it('isolates two private terminal clients sharing the same backend credential through HTTP, event replay and streams', { timeout: 20_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ompiui-private-terminals-'))
    const fixture = privateTerminalFixture()
    const sharedToken = 'same-host-bearer'
    const secretA = 'aa'.repeat(32)
    const secretB = 'bb'.repeat(32)
    const ownerA = terminalOwnerFromSecret(secretA)!
    const ownerB = terminalOwnerFromSecret(secretB)!
    const app = createAppServer({ authToken: sharedToken, terminalSpawn: fixture.spawn })
    const wss = attachEventWebSocket(app.server, { authToken: sharedToken, eventHub: app.eventHub, terminalManager: app.terminals })
    const port = await listen(app)
    const sockets: WebSocket[] = []
    const call = (name: string, body: unknown, secret?: string) => request(port, 'POST', `/api/v1/host/commands/${name}`, {
      token: sharedToken, body, headers: secret === undefined ? {} : { [TERMINAL_SECRET_HEADER]: secret },
    })
    try {
      const opened = await call('workspaces.open', { rootPath: root })
      const workspacePath = opened.json.data.workspace.path as string
      const stream = { kind: 'workspace' as const, id: workspacePath }
      const initial = app.eventHub.getCursor(stream)
      const subscribe = async (secret?: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?token=${sharedToken}`, EVENT_WS_SUBPROTOCOL)
        sockets.push(ws)
        const inbox = privateSocketInbox(ws)
        await inbox.until(frame => frame.type === 'hello')
        ws.send(JSON.stringify({ type: 'subscribe', protocolVersion: PROTOCOL_VERSION, streams: [stream],
          cursors: { [eventStreamKey(stream)]: initial }, ...(secret ? { terminalSecret: secret } : {}) }))
        const from = inbox.frames.length
        ws.send(JSON.stringify({ type: 'ping', protocolVersion: PROTOCOL_VERSION }))
        await inbox.until(frame => frame.type === 'pong', from)
        return { ws, inbox }
      }
      const clientA = await subscribe(secretA)
      const clientB = await subscribe(secretB)
      // A shared authenticated event connection with unavailable private storage
      // still receives ordinary workspace events, never any terminal identifiers.
      const chatOnly = await subscribe()
      const createdA = await call('terminals.create', { workspacePath, title: 'A private shell' }, secretA)
      const createdB = await call('terminals.create', { workspacePath, title: 'B private shell' }, secretB)
      assert.equal(createdA.status, 200)
      assert.equal(createdB.status, 200)
      const idA = createdA.json.data.id as string
      const idB = createdB.json.data.id as string
      const barrier = async (mark: number, clients = [clientA, clientB, chatOnly]) => {
        app.eventHub.publish(stream, 'workspace.files', { mark })
        await Promise.all(clients.map(client => client.inbox.until(frame => frame.event?.payload?.mark === mark)))
      }
      await barrier(1)
      const terminalEvents = (client: typeof clientA) => client.inbox.frames.filter(frame => frame.event?.channel.startsWith('terminal.')).map(frame => frame.event)
      assert.deepEqual(terminalEvents(clientA).map(event => event.payload.id), [idA])
      assert.deepEqual(terminalEvents(clientB).map(event => event.payload.id), [idB])
      assert.deepEqual(terminalEvents(chatOnly), [])
      assert.ok(!JSON.stringify(clientB.inbox.frames).includes('A private shell'))
      assert.ok(!JSON.stringify(clientA.inbox.frames).includes(secretA))
      assert.ok(!JSON.stringify(clientA.inbox.frames).includes(ownerA))
      const listA = await call('terminals.list', { workspacePath }, secretA)
      const listB = await call('terminals.list', { workspacePath }, secretB)
      assert.deepEqual(listA.json.data.terminals.map((terminal: any) => terminal.id), [idA])
      assert.deepEqual(listB.json.data.terminals.map((terminal: any) => terminal.id), [idB])
      for (const [name, params] of [
        ['terminals.shells', {}], ['terminals.list', { workspacePath }],
        ['terminals.create', { workspacePath }], ['terminals.get', { workspacePath, terminalId: idA }],
        ['terminals.connectToken', { workspacePath, terminalId: idA }],
        ['terminals.update', { workspacePath, terminalId: idA, title: 'attack' }],
        ['terminals.remove', { workspacePath, terminalId: idA }], ['workspaces.close', { workspacePath }],
      ] as const) {
        assert.equal((await call(name, params)).status, 403, `${name} must require private identity even with valid host bearer`)
      }
      assert.equal((await call('terminals.list', { workspacePath }, 'not-a-secret')).status, 403)
      for (const [name, extra] of [
        ['terminals.get', {}], ['terminals.connectToken', {}],
        ['terminals.update', { title: 'stolen title' }], ['terminals.update', { rows: 30, cols: 100 }], ['terminals.remove', {}],
      ] as const) {
        const denied = await call(name, { workspacePath, terminalId: idA, ...extra }, secretB)
        assert.equal(denied.status, 404, name)
        assert.ok(!JSON.stringify(denied.json).includes('A private shell'))
      }
      assert.equal((await call('workspaces.close', { workspacePath }, secretB)).status, 409)
      assert.equal(app.terminals.get(workspacePath, idA, ownerA).status, 'running')
      assert.equal(app.terminals.get(workspacePath, idB, ownerB).status, 'running')
      // The manager independently protects retained/live output and PTY input,
      // so a legacy/direct caller cannot bypass the HTTP edge authorization.
      for (const operation of [
        () => app.terminals.attach(workspacePath, idA, 0, () => {}, () => {}, undefined, ownerB),
        () => app.terminals.write(workspacePath, idA, 'foreign input', ownerB),
        () => app.terminals.update(workspacePath, idA, { rows: 40, cols: 120 }, ownerB),
        () => app.terminals.remove(workspacePath, idA, ownerB),
      ]) assert.throws(operation, { code: 'TERMINAL_NOT_FOUND' })
      assert.throws(() => app.terminals.attach(workspacePath, idA, 0, () => {}, () => {}), { code: 'FORBIDDEN' })
      assert.throws(() => app.terminals.write(workspacePath, idA, 'shared bearer only'), { code: 'FORBIDDEN' })
      const base = `ws://127.0.0.1:${port}/api/v1/host/terminals/`
      assert.equal(await deniedPrivateSocket(`${base}${idA}/stream?token=${sharedToken}`), 403)
      const wrongTicket = (await call('terminals.connectToken', { workspacePath, terminalId: idB }, secretB)).json.data.token
      assert.equal(await deniedPrivateSocket(`${base}${idA}/stream?ticket=${wrongTicket}`), 403)
      assert.equal(await deniedPrivateSocket(`${base}${idB}/stream?ticket=${wrongTicket}`), 403, 'wrong-target ticket is consumed')
      fixture.children[0]!.feed('only-A-output')
      fixture.children[1]!.feed('only-B-output')
      const connectTerminal = async (id: string, secret: string) => {
        const ticket = (await call('terminals.connectToken', { workspacePath, terminalId: id }, secret)).json.data.token
        const ws = new WebSocket(`${base}${id}/stream?ticket=${ticket}&cursor=0`)
        sockets.push(ws)
        const inbox = privateSocketInbox(ws)
        await inbox.until(frame => frame.type === 'ready')
        assert.equal(await deniedPrivateSocket(`${base}${id}/stream?ticket=${ticket}`), 403)
        return { ws, inbox }
      }
      const streamA = await connectTerminal(idA, secretA)
      const streamB = await connectTerminal(idB, secretB)
      const output = (client: typeof streamA) => client.inbox.frames.filter(frame => frame.type === 'output').map(frame => frame.data).join('')
      assert.equal(output(streamA), 'only-A-output')
      assert.equal(output(streamB), 'only-B-output')
      fixture.children[0]!.feed('-live-A')
      fixture.children[1]!.feed('-live-B')
      await streamA.inbox.until(frame => frame.type === 'output' && frame.data.includes('-live-A'))
      await streamB.inbox.until(frame => frame.type === 'output' && frame.data.includes('-live-B'))
      assert.equal(output(streamA), 'only-A-output-live-A')
      assert.equal(output(streamB), 'only-B-output-live-B')
      streamA.ws.send(JSON.stringify({ type: 'input', data: 'A own input' }))
      streamA.ws.send(JSON.stringify({ type: 'resize', rows: 30, cols: 100 }))
      streamA.ws.send(JSON.stringify({ type: 'ping', protocolVersion: 1 }))
      await streamA.inbox.until(frame => frame.type === 'pong')
      assert.deepEqual(fixture.children[0]!.written, ['A own input'])
      assert.deepEqual(fixture.children[0]!.sizes, [[100, 30]])
      assert.deepEqual(fixture.children[1]!.written, [])
      assert.deepEqual(fixture.children[1]!.sizes, [])
      const renamed = await call('terminals.update', { workspacePath, terminalId: idA, title: 'A refreshed title' }, secretA)
      assert.equal(renamed.status, 200)
      await streamA.inbox.until(frame => frame.type === 'title' && frame.title === 'A refreshed title')
      await barrier(2)
      assert.ok(terminalEvents(clientB).every(event => event.payload.id === idB))
      assert.deepEqual(terminalEvents(chatOnly), [])
      // Refresh/reconnect reuses the same durable secret, replays history and
      // receives its own retained lifecycle events but not the other client's.
      streamA.ws.close()
      const reconnectedA = await connectTerminal(idA, secretA)
      assert.equal(output(reconnectedA), 'only-A-output-live-A')
      assert.equal(reconnectedA.inbox.frames.find(frame => frame.type === 'hello').terminal.title, 'A refreshed title')
      const refreshedEventsA = await subscribe(secretA)
      await barrier(3, [refreshedEventsA])
      assert.ok(terminalEvents(refreshedEventsA).every(event => event.payload.id === idA))
      assert.ok(terminalEvents(refreshedEventsA).some(event => event.channel === 'terminal.created'))
      assert.equal((await call('terminals.remove', { workspacePath, terminalId: idA }, secretA)).status, 200)
      await reconnectedA.inbox.until(frame => frame.type === 'exit')
      assert.equal(app.terminals.get(workspacePath, idB, ownerB).status, 'running')
      fixture.children[1]!.exit()
      await streamB.inbox.until(frame => frame.type === 'exit')
      const retainedB = await connectTerminal(idB, secretB)
      assert.equal(output(retainedB), 'only-B-output-live-B')
      await retainedB.inbox.until(frame => frame.type === 'exit')
      assert.equal((await call('terminals.list', { workspacePath }, secretA)).json.data.terminals.length, 0)
      assert.equal((await call('terminals.list', { workspacePath }, secretB)).json.data.terminals[0].status, 'exited')
    } finally {
      sockets.forEach(socket => socket.terminate())
      closeEventWebSocket(wss)
      await app.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  for (const mode of ["source", "anonymous-pool"] as const) {
    it(`slow anonymous pairing has bounded ${mode} admission without blocking authenticated reads`, { timeout: 5000 }, async () => {
      const app = createAppServer({
        authToken: "test-token", pairing: new PairingStore(), tunnelForwardingToken: "private-test-hop",
      })
      const port = await listen(app)
      const sockets = Array.from({ length: mode === "source" ? 3 : 5 }, () => connect(port, "127.0.0.1"))
      try {
        const refused = Promise.race(sockets.map(socket => once(socket, "data")))
        await Promise.all(sockets.map(async (socket, index) => {
          await once(socket, "connect")
          socket.write([
            "POST /api/v1/host/pair/redeem HTTP/1.1", `Host: 127.0.0.1:${port}`,
            "Content-Type: application/json", "Content-Length: 1048576",
            `${TUNNEL_FORWARDING_HEADER}: private-test-hop`,
            `X-Forwarded-For: 198.51.100.${mode === "source" ? 1 : index + 1}`,
            "", "{",
          ].join("\r\n"))
        }))
        const [raw] = await refused
        assert.match(String(raw), mode === "source" ? /^HTTP\/1.1 429/ : /^HTTP\/1.1 503/)
        const authenticated = await request(port, "POST", "/api/v1/host/commands/not-a-command", {
          token: "test-token", body: {},
        })
        assert.equal(authenticated.status, 404)
      } finally {
        sockets.forEach(socket => socket.destroy())
        await app.dispose()
      }
    })
  }

  it("dispose kills terminals before closing HTTP and disposes the supervisor only after real PTY exit", async () => {
    const app = createAppServer({ authToken: "test-token" })
    await listen(app)
    const order: string[] = []
    let exitPty!: () => void
    const realShutdown = app.terminals.shutdown.bind(app.terminals)
    app.terminals.shutdown = () => {
      order.push("terminals.kill")
      return realShutdown().then(() => new Promise<void>(resolve => {
        exitPty = () => { order.push("pty.exit"); resolve() }
      }))
    }
    const realSupervisorDispose = app.supervisor.dispose.bind(app.supervisor)
    app.supervisor.dispose = async () => { order.push("supervisor.dispose"); await realSupervisorDispose() }
    app.server.once("close", () => order.push("http.closed"))

    // dispose 是 async 箭头函数，每次调用返回新 Promise；只验证幂等语义，不比较引用。
    const disposed = app.dispose()
    const disposedAgain = app.dispose()
    while (!exitPty) await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(order, ["terminals.kill", "http.closed"])
    exitPty()
    await Promise.all([disposed, disposedAgain])
    assert.deepEqual(order, ["terminals.kill", "http.closed", "pty.exit", "supervisor.dispose"])
    assert.equal(order.filter(step => step === "terminals.kill").length, 1)
    assert.equal(order.filter(step => step === "supervisor.dispose").length, 1)
  })

  it("dispose logs a terminal exit failure and still releases the supervisor", async () => {
    const app = createAppServer({ authToken: "test-token" })
    await listen(app)
    const realShutdown = app.terminals.shutdown.bind(app.terminals)
    app.terminals.shutdown = async () => { await realShutdown(); throw new Error("pty stuck") }
    let supervisorDisposed = false
    const realSupervisorDispose = app.supervisor.dispose.bind(app.supervisor)
    app.supervisor.dispose = async () => { supervisorDisposed = true; await realSupervisorDispose() }
    const logged: unknown[][] = []
    const realError = console.error
    console.error = (...args: unknown[]) => { logged.push(args) }
    try {
      await app.dispose()
    } finally {
      console.error = realError
    }
    assert.equal(supervisorDisposed, true)
    assert.ok(logged.some(args => args.some(arg => arg instanceof Error && arg.message === "pty stuck")))
  })

  it("protects fault report/status endpoints and reads them without opening a runtime", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ompiui-report-api-"))
    const app = createAppServer({ authToken: "report-token", faultReports: new FaultReportService(root, []) })
    const port = await listen(app)
    cleanups.push(async () => { await app.dispose(); rmSync(root, { recursive: true, force: true }) })
    assert.equal((await request(port, "GET", "/api/v1/host/diagnostics/report")).status, 401)
    assert.equal((await request(port, "GET", "/api/v1/host/diagnostics/status")).status, 401)
    const report = await request(port, "GET", "/api/v1/host/diagnostics/report", { token: "report-token" })
    assert.equal(report.status, 200)
    assert.equal(report.json.complete, false)
    const status = await request(port, "GET", "/api/v1/host/diagnostics/status", { token: "report-token" })
    assert.equal(status.status, 200)
    assert.ok(status.json.runId)
    assert.deepEqual(app.sessionHost.listAttachedIds(), [])
  })

  it('requires a separate local credential for DS Harness Remote host management', async () => {
    const hostedRemote = new DshHostedManager(path.join(leaseHome, 'dsh'), '0.6.71', false)
    const app = createAppServer({ authToken: 'shared', dshManagementToken: 'local-only', hostedRemote })
    const port = await listen(app)
    cleanups.push(async () => { await hostedRemote.dispose(); await app.dispose() })
    const route = '/api/v1/host/dsh-remote'
    const shareOnly = await request(port, 'GET', route, { token: 'shared', headers: { host: `127.0.0.1:${port}` } })
    assert.equal(shareOnly.status, 403)
    const local = await request(port, 'GET', route, { token: 'shared', headers: { 'x-ompiui-dsh-management': 'local-only' } })
    assert.equal(local.status, 200)
    assert.equal(local.json.reason, 'web')
  })

  it("network reports the listening ephemeral port, not Host, forwarding headers or share config", async () => {
    const app = createAppServer({ authToken: "test-token", share: { host: "0.0.0.0", port: 8787 } })
    const port = await listen(app)
    cleanups.push(() => app.dispose())
    assert.notEqual(port, 8787)
    const unauthorized = await request(port, "GET", "/api/v1/host/network")
    assert.equal(unauthorized.status, 401)
    const network = await request(port, "GET", "/api/v1/host/network", {
      token: "test-token",
      headers: { host: "example.com:1234", "x-forwarded-port": "443", "x-forwarded-host": "example.com:443" },
    })
    assert.equal(network.status, 200)
    assert.equal(network.json.port, port)
    assert.equal(network.json.host, "127.0.0.1")
    assert.ok(Array.isArray(network.json.interfaces))
  })

  it("network reports the actual wildcard listener", async () => {
    const app = createAppServer({ authToken: "test-token", share: { host: "127.0.0.1", port: 8787 } })
    cleanups.push(() => app.dispose())
    await new Promise<void>(resolve => app.server.listen(0, "0.0.0.0", resolve))
    const address = app.server.address()
    assert.ok(address && typeof address === "object")
    const network = await request(address.port, "GET", "/api/v1/host/network", { token: "test-token" })
    assert.equal(network.status, 200)
    assert.equal(network.json.host, "0.0.0.0")
    assert.equal(network.json.port, address.port)
    assert.deepEqual(app.sessionHost.listAttachedIds(), [])
  })

  it("pairing ignores spoofed forwarding headers and preserves direct-client limits and token checks", async () => {
    const pairing = new PairingStore()
    const app = createAppServer({ authToken: "test-token", pairing, tunnelForwardingToken: "internal-only-token" })
    const port = await listen(app)
    cleanups.push(() => app.dispose())
    const invite = pairing.mint()
    for (let i = 0; i < MAX_PAIRING_FAILURES; i++) {
      const result = await request(port, "POST", "/api/v1/host/pair/redeem", {
        body: { code: "invalid" },
        headers: {
          "x-forwarded-for": `198.51.100.${i + 1}`,
          "x-real-ip": `198.51.100.${i + 1}`,
          forwarded: `for=198.51.100.${i + 1}`,
          ...(i % 2 ? { [TUNNEL_FORWARDING_HEADER]: "attacker-token" } : {}),
        },
      })
      assert.equal(result.status, i === MAX_PAIRING_FAILURES - 1 ? 429 : 400)
    }
    const blocked = await request(port, "POST", "/api/v1/host/pair/redeem", {
      body: { pair: `${invite.id}.${invite.secret}` },
      headers: { "x-forwarded-for": "203.0.113.99", [TUNNEL_FORWARDING_HEADER]: "new-attacker-token" },
    })
    assert.equal(blocked.status, 429)
    assert.match(blocked.json.message, /too many failed attempts/)
    assert.equal(invite.redeemed, false)
    const unauthenticated = await request(port, "GET", "/api/v1/host/pair/invite", {
      headers: { "x-forwarded-for": "203.0.113.99", [TUNNEL_FORWARDING_HEADER]: "internal-only-token" },
    })
    assert.equal(unauthenticated.status, 401, "even the internal marker is not API authorization")
    assert.equal((await request(port, "GET", "/api/v1/host/pair/invite", { token: "test-token" })).status, 200)
  })

  it("pairing preserves the Tailnet IP or MagicDNS origin used to redeem the code", async () => {
    const pairing = new PairingStore()
    const app = createAppServer({ authToken: "test-token", pairing })
    const port = await listen(app)
    cleanups.push(() => app.dispose())

    for (const host of ["100.101.2.3:8787", "desktop.tail1234.ts.net:8787"]) {
      const invite = pairing.mint()
      const result = await requestWithHost(port, "POST", "/api/v1/host/pair/redeem", host, {
        body: { pair: `${invite.id}.${invite.secret}` },
      })
      assert.equal(result.status, 200)
      assert.equal(result.json.url, `http://${host}`)
      const link = new URL(result.json.link)
      assert.equal(link.searchParams.get("url"), `http://${host}`)
      assert.equal(result.json.token, "test-token")
    }
  })

  it("share prefers the configured public base URL over the LAN address", async () => {
    const app = createAppServer({
      authToken: "test-token",
      share: { host: "0.0.0.0", port: 8787, publicBaseUrl: "https://panel.example.com/" },
    })
    const port = await listen(app)
    cleanups.push(() => app.dispose())

    const share = await request(port, "GET", "/api/v1/host/share", { token: "test-token" })
    assert.equal(share.status, 200)
    assert.equal(share.json.url, "https://panel.example.com")
    assert.equal(share.json.public, true)
    assert.equal(share.json.lan, true)
    assert.equal(
      share.json.link,
      `ompiui://connect?url=${encodeURIComponent("https://panel.example.com")}&token=${encodeURIComponent("test-token")}`,
    )
  })

  it("share falls back to a LAN address without a public base URL", async () => {
    const app = createAppServer({ authToken: "test-token", share: { host: "0.0.0.0", port: 8787 } })
    const port = await listen(app)
    cleanups.push(() => app.dispose())

    const share = await request(port, "GET", "/api/v1/host/share", { token: "test-token" })
    assert.equal(share.status, 200)
    assert.ok(share.json.url.startsWith("http://"), `expected a plain LAN URL, got ${share.json.url}`)
    assert.equal(share.json.public, undefined)
  })

  it("keeps image reads authenticated and requires approval outside the workspace", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ompiui-http-images-"))
    const workspacePath = path.join(root, "workspace")
    mkdirSync(workspacePath)
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")
    const outside = path.join(root, "图片 outside.png").replace(/\\/g, "/")
    writeFileSync(outside, image)
    writeFileSync(path.join(workspacePath, "inside.png"), image)
    writeFileSync(path.join(root, "secret.png"), "not image data")
    const token = "image-host-token"
    const app = createAppServer({ authToken: token })
    const port = await listen(app)
    const url = "/api/v1/host/commands/files.readImage"
    try {
      for (const suppliedToken of [undefined, "wrong-token"]) {
        const denied = await request(port, "POST", url, {
          token: suppliedToken, body: { workspacePath, path: outside, allowOutsideWorkspace: true },
        })
        assert.equal(denied.status, 401)
        assert.equal(denied.json.data, undefined)
      }
      const approval = await request(port, "POST", url, { token, body: { workspacePath, path: outside } })
      assert.equal(approval.status, 403)
      assert.equal(approval.json.code, "IMAGE_APPROVAL_REQUIRED")
      assert.equal(approval.json.data, undefined)
      for (const body of [
        { workspacePath, path: outside, allowOutsideWorkspace: true },
        { workspacePath, path: "inside.png" },
      ]) {
        const result = await request(port, "POST", url, { token, body })
        assert.equal(result.status, 200)
        assert.equal(result.json.data.encoding, "base64")
        assert.equal(result.json.data.mimeType, "image/png")
        assert.deepEqual(Buffer.from(result.json.data.content, "base64"), image)
      }
      const nonImage = await request(port, "POST", url, {
        token, body: { workspacePath, path: path.join(root, "secret.png"), allowOutsideWorkspace: true },
      })
      assert.equal(nonImage.status, 415)
      assert.equal(nonImage.json.code, "UNSUPPORTED_IMAGE_TYPE")
      assert.equal(nonImage.json.data, undefined)
      const missing = await request(port, "POST", url, { token, body: { workspacePath, path: "missing.png" } })
      assert.equal(missing.status, 404)
      assert.equal(missing.json.code, "FILE_NOT_FOUND")
      const legacy = await request(port, "POST", "/api/v1/host/commands/files.read", {
        token, body: { workspacePath, path: outside },
      })
      assert.equal(legacy.status, 403, "ordinary file reads remain workspace-bound")
    } finally {
      await app.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("serves workspaces, files and git through the host surface", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ompiui-http-host-"))
    writeFileSync(path.join(root, "hello.txt"), "hello ompiui", "utf8")
    mkdirSync(path.join(root, "src"))
    writeFileSync(path.join(root, "src", "index.ts"), "export const answer = 42\n", "utf8")
    const app = createAppServer({ authToken: null })
    const port = await listen(app)
    cleanups.push(async () => {
      await app.dispose()
      rmSync(root, { recursive: true, force: true })
    })

    const registry = await request(port, "GET", "/api/v1/host/registry")
    assert.equal(registry.status, 200)
    assert.ok(registry.json.commands.some((command: any) => command.name === "files.read"))
    assert.ok(registry.json.commands.some((command: any) => command.name === "git.status"))
    assert.ok(registry.json.commands.some((command: any) => command.name === "terminals.create"))

    const created = await request(port, "POST", "/api/v1/host/commands/workspaces.open", { body: { rootPath: root } })
    assert.equal(created.status, 200)
    const workspacePath = created.json.data.workspace.path as string

    const list = await request(port, "POST", "/api/v1/host/commands/workspaces.list")
    assert.equal(list.status, 200)
    assert.ok(list.json.data.workspaces.some((ws: any) => ws.path === workspacePath))

    const dir = await request(port, "POST", "/api/v1/host/commands/files.list", { body: { workspacePath, path: "" } })
    assert.equal(dir.status, 200)
    assert.ok(dir.json.data.entries.some((entry: any) => entry.name === "hello.txt"))

    const read = await request(port, "POST", "/api/v1/host/commands/files.read", { body: { workspacePath, path: "hello.txt" } })
    assert.equal(read.status, 200)
    assert.equal(read.json.data.content, "hello ompiui")
    const etag = read.json.data.etag as string
    assert.ok(etag)

    const written = await request(port, "POST", "/api/v1/host/commands/files.write", {
      body: { workspacePath, path: "hello.txt", content: "updated", ifMatch: etag },
    })
    assert.equal(written.status, 200, JSON.stringify(written.json))
    assert.equal(written.json.data.content, "updated")

    const stale = await request(port, "POST", "/api/v1/host/commands/files.write", {
      body: { workspacePath, path: "hello.txt", content: "stale write", ifMatch: etag },
    })
    assert.equal(stale.status, 409)

    const terminal = await request(port, "POST", "/api/v1/host/commands/terminals.create", {
      body: { workspacePath, title: "HTTP terminal", cwd: "" }, headers: terminalHeaders,
    })
    assert.equal(terminal.status, 200)
    const terminalId = terminal.json.data.id as string
    assert.equal(terminal.json.data.status, "running")

    const terminals = await request(port, "POST", "/api/v1/host/commands/terminals.list", { body: { workspacePath }, headers: terminalHeaders })
    assert.equal(terminals.status, 200)
    assert.ok(terminals.json.data.terminals.some((item: any) => item.id === terminalId))

    const renamed = await request(port, "POST", "/api/v1/host/commands/terminals.update", {
      body: { workspacePath, terminalId, title: "Renamed terminal", rows: 30, cols: 100 }, headers: terminalHeaders,
    })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.json.data.title, "Renamed terminal")

    const removed = await request(port, "POST", "/api/v1/host/commands/terminals.remove", { body: { workspacePath, terminalId }, headers: terminalHeaders })
    assert.equal(removed.status, 200)

    const search = await request(port, "POST", "/api/v1/host/commands/files.searchName", { body: { workspacePath, query: "index" } })
    assert.equal(search.status, 200)
    assert.ok(search.json.data.paths.some((p: string) => p.endsWith("index.ts")))

    const gitStatus = await request(port, "POST", "/api/v1/host/commands/git.status", { body: { workspacePath } })
    assert.equal(gitStatus.status, 200)

    const outside = await request(port, "POST", "/api/v1/host/commands/files.read", { body: { workspacePath, path: "../outside.txt" } })
    assert.ok([400, 403, 404].includes(outside.status))

    const oldWorkspaceRoute = await request(port, "GET", "/api/v1/host/workspaces")
    assert.equal(oldWorkspaceRoute.status, 404)
  })

  it("re-registers a real workspace when the in-memory registry is empty", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ompiui-http-reopen-"))
    writeFileSync(path.join(root, "after-restart.txt"), "ready", "utf8")
    const app = createAppServer({ authToken: null })
    const port = await listen(app)
    cleanups.push(async () => {
      await app.dispose()
      rmSync(root, { recursive: true, force: true })
    })

    const listedBefore = await request(port, "POST", "/api/v1/host/commands/workspaces.list")
    assert.equal(listedBefore.status, 200)
    assert.deepEqual(listedBefore.json.data.workspaces, [])

    const files = await request(port, "POST", "/api/v1/host/commands/files.list", {
      body: { workspacePath: root, path: "" },
    })
    assert.equal(files.status, 200)
    assert.ok(files.json.data.entries.some((entry: any) => entry.name === "after-restart.txt"))

    const listedAfter = await request(port, "POST", "/api/v1/host/commands/workspaces.list")
    assert.equal(listedAfter.status, 200)
    assert.equal(listedAfter.json.data.workspaces.length, 1)
  })

  it("serves catalog commands and reports unknown commands", async () => {
    const mockHome = mkdtempSync(path.join(tmpdir(), "ompiui-http-catalog-"))
    process.env.OMPIUI_MOCK_DIR = mockHome
    process.env.OMPIUI_DRIVER = "mock"
    const app = createAppServer({ authToken: null })
    const port = await listen(app)
    cleanups.push(async () => {
      await app.dispose()
      rmSync(mockHome, { recursive: true, force: true })
    })

    const registry = await request(port, "GET", "/api/v1/pi/registry")
    assert.equal(registry.status, 200)
    assert.equal(registry.json.revision, 1)
    const modelsList = registry.json.globalCommands.find((command: any) => command.name === "models.list")
    assert.equal(modelsList?.queue, "immediate")
    assert.equal(modelsList?.idempotent, true)
    assert.ok(registry.json.globalCommands.some((command: any) => command.name === "session.open"))
    const controls = registry.json.sessionCommands.find((command: any) => command.name === "controls.get")
    assert.equal(controls?.queue, "immediate")
    assert.equal(controls?.idempotent, true)
    assert.ok(registry.json.sessionCommands.some((command: any) => command.name === "session.initialize"))
    const prompt = registry.json.sessionCommands.find((command: any) => command.name === "prompt")
    assert.equal(prompt?.paramsSchema.properties.text.type, "string")
    assert.equal(prompt?.streaming, true)

    const models = await request(port, "POST", "/api/v1/pi/commands/models.list")
    assert.equal(models.status, 200)
    assert.ok(models.json.data.some((model: any) => model.provider === "mock"))

    const settings = await request(port, "POST", "/api/v1/pi/commands/settings.get", { body: { cwd: mockHome } })
    assert.equal(settings.status, 200)

    const created = await request(port, "POST", "/api/v1/host/commands/workspaces.open", { body: { rootPath: mockHome } })
    assert.equal(created.status, 200)
    const settingsNow = await request(port, "POST", "/api/v1/pi/commands/settings.get", { body: { cwd: mockHome } })
    assert.equal(settingsNow.status, 200)
    assert.equal(settingsNow.json.data.workspacePath, mockHome)

    const opened = await request(port, "POST", "/api/v1/pi/commands/session.open", { body: { cwd: mockHome } })
    assert.equal(opened.status, 200)
    const sessionId = opened.json.data.sessionId as string

    const controlsResponse = await request(port, "POST", `/api/v1/pi/sessions/${sessionId}/commands/controls.get`)
    assert.equal(controlsResponse.status, 200)
    assert.equal(controlsResponse.json.data.sessionId, sessionId)
    const initialized = await request(port, "POST", `/api/v1/pi/sessions/${sessionId}/commands/session.initialize`)
    assert.equal(initialized.status, 200)
    assert.equal(initialized.json.data.isStreaming, false)
    for (const type of ["controls.get", "session.initialize"]) {
      const invalid = await request(port, "POST", `/api/v1/pi/sessions/${sessionId}/commands/${type}`, { body: { unexpected: true } })
      assert.equal(invalid.status, 400, type)
    }

    const allSessions = await request(port, "POST", "/api/v1/pi/commands/session.listAll")
    assert.equal(allSessions.status, 200)
    assert.ok(allSessions.json.data.some((session: any) => session.id === sessionId))

    const preview = await request(port, "POST", "/api/v1/pi/commands/session.preview", { body: { sessionId } })
    assert.equal(preview.status, 200)
    assert.equal(preview.json.data.state.sessionId, sessionId)
    assert.ok(Array.isArray(preview.json.data.branch.items))

    // Global commands receive their declared body directly. `params` belongs
    // to session.read itself, not an HTTP command envelope.
    const diskState = await request(port, "POST", "/api/v1/pi/commands/session.read", {
      body: { sessionId, query: "state.get", params: {} },
    })
    assert.equal(diskState.status, 200)
    assert.equal(diskState.json.data.sessionId, sessionId)
    const invalidEnvelope = await request(port, "POST", "/api/v1/pi/commands/session.read", {
      body: { params: { sessionId, query: "state.get" } },
    })
    assert.equal(invalidEnvelope.status, 400)

    for (const type of [
      "models.list",
      "settings.patch",
      "providers.logout",
      "modelRuntime.setApiKey",
      "packages.manage",
    ]) {
      const globalThroughSession = await request(
        port,
        "POST",
        `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/${type}`,
      )
      assert.equal(globalThroughSession.status, 404, type)
      assert.equal(globalThroughSession.json.code, "UNKNOWN_COMMAND", type)
    }

    for (const type of ["prompt", "state.get", "branch.get", "controls.get", "session.initialize"]) {
      const sessionThroughGlobal = await request(port, "POST", `/api/v1/pi/commands/${type}`)
      assert.equal(sessionThroughGlobal.status, 404, type)
      assert.equal(sessionThroughGlobal.json.code, "UNKNOWN_COMMAND", type)
    }

    const unknown = await request(port, "POST", "/api/v1/pi/commands/does.not.exist")
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, "UNKNOWN_COMMAND")

    const removedShortcut = await request(port, "GET", "/api/v1/pi/models")
    assert.equal(removedShortcut.status, 404)
  })

  it("health stays read-only and clears the CLI version when the worker is unavailable", async () => {
    const supervisor = new RuntimeSupervisor({
      workerEntry: new URL("./omp/worker-client-fixture.mjs", import.meta.url),
      worker: { env: { OMPIUI_FIXTURE_MODE: "hello-ok" }, execArgv: ["--import", "tsx"] },
    })
    const app = createAppServer({ authToken: "test-token", supervisor })
    const port = await listen(app)
    cleanups.push(() => app.dispose())

    const cold = await request(port, "GET", "/api/v1/host/health", { token: "test-token" })
    assert.equal(cold.status, 200)
    assert.equal(cold.json.ompVersion, null)
    assert.equal(cold.json.workerReady, false)
    assert.equal(await supervisor.peekCatalogHandshake(), undefined)

    const hello = await supervisor.getCatalogHandshake()
    const ready = await request(port, "GET", "/api/v1/host/health", { token: "test-token" })
    assert.equal(ready.status, 200)
    assert.equal(ready.json.ompVersion, hello.ompVersion)
    assert.equal(ready.json.workerReady, true)

    await supervisor.dispose()
    const stopped = await request(port, "GET", "/api/v1/host/health", { token: "test-token" })
    assert.equal(stopped.status, 200)
    assert.equal(stopped.json.ompVersion, null)
    assert.equal(stopped.json.workerReady, false)
  })

  it("routes extension commands and tools natively through the runtime registry (mock driver)", async () => {
    const mockHome = mkdtempSync(path.join(tmpdir(), "ompiui-http-ext-"))
    process.env.OMPIUI_MOCK_DIR = mockHome
    process.env.OMPIUI_DRIVER = "mock"
    const app = createAppServer({ authToken: null })
    const port = await listen(app)
    cleanups.push(async () => {
      await app.dispose()
      rmSync(mockHome, { recursive: true, force: true })
    })

    const opened = await request(port, "POST", "/api/v1/pi/commands/session.open", { body: { cwd: mockHome } })
    assert.equal(opened.status, 200)
    const sessionId = opened.json.data.sessionId as string

    // 扩展命令按名字路由：静态表未命中 → 查 Pi 运行时注册表 → 原生分发。
    const command = await request(port, "POST", `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/mock-command`)
    assert.equal(command.status, 202)
    assert.equal(command.json.command.type, "mock-command")

    // 注册表里没有的命令仍响亮 404。
    const unknown = await request(port, "POST", `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/does.not.exist`)
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, "UNKNOWN_COMMAND")

    // mock-command 执行后注册了 mock-dynamic-tool：轮询直到按名字可路由，
    // 证明命令真的执行了且注册表是 Pi 运行时自己更新的。
    let dynamic: { status: number } | undefined
    for (let attempt = 0; attempt < 40; attempt += 1) {
      dynamic = await request(port, "POST", `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/mock-dynamic-tool`, { body: { value: "v1" } })
      if (dynamic.status === 202) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(dynamic?.status, 202)

    // 工具参数 schema 来自 Pi 的工具定义：畸形入参响亮 400，合法入参可路由。
    const badTool = await request(port, "POST", `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/mock-tool`, { body: { echo: 42 } })
    assert.equal(badTool.status, 400)
    assert.equal(badTool.json.code, "INVALID_REQUEST")

    const goodTool = await request(port, "POST", `/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/mock-tool`, { body: { echo: "hi" } })
    assert.equal(goodTool.status, 202)
  })
})
