import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createServer as tcpServer, connect } from 'node:net'
import { request as httpRequest, Agent } from 'node:http'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

// Coordinator-owned evaluation. Never run on a developer machine.
if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only')
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(process.env.WEAKNET_PRODUCT_ROOT || process.cwd())
const output = process.env.WEAKNET_OUTPUT || path.join(root, 'weaknet-result.json')
const manifest = JSON.parse(readFileSync(path.join(here, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''))
const corpusBytes = readFileSync(path.join(here, 'corpus.json'))
const corpus = JSON.parse(corpusBytes.toString('utf8').replace(/^\uFEFF/, ''))
const hash = value => createHash('sha256').update(value).digest('hex')
const load = relative => import(pathToFileURL(path.join(root, relative)).href)
const requireProduct = createRequire(path.join(root, 'packages/server/package.json'))
const { WebSocket } = requireProduct('ws')
const protocol = await load('packages/protocol/dist/index.js')
const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'ompiui-weaknet-coordinator-'))
for (const name of ['agent', 'sessions', 'data', 'workspace', 'leases']) mkdirSync(path.join(fixtureRoot, name), { recursive: true })
Object.assign(process.env, {
  OMPIUI_DRIVER: 'omp', PI_CODING_AGENT_DIR: path.join(fixtureRoot, 'agent'),
  PI_CODING_AGENT_SESSION_DIR: path.join(fixtureRoot, 'sessions'),
  OMPIUI_OMP_SESSION_DIRS: path.join(fixtureRoot, 'sessions'),
  OMPIUI_DATA_DIR: path.join(fixtureRoot, 'data'), OMPIUI_SESSION_LEASE_DIR: path.join(fixtureRoot, 'leases'),
  OMPIUI_WORKER_HANDSHAKE_TIMEOUT_MS: '60000', OMPIUI_DIAGNOSTICS: '0',
})
delete process.env.OMP_PROFILE; delete process.env.PI_PROFILE; delete process.env.OMP_AGENT_DIR
const { createAppServer } = await load('packages/server/src/http.ts')
const { EventHub } = await load('packages/server/src/event-hub.ts')
const { attachEventWebSocket, closeEventWebSocket } = await load('packages/server/src/ws.ts')
const { TunnelClient } = await load('packages/server/src/tunnel/tunnel-client.ts')
const { startRelay } = await load('packages/relay/src/relay.ts')
const { projectToolUpdate } = await load('packages/omp-worker/src/omp/event-payload.ts')
const { MainMessageStream } = await load('packages/omp-worker/src/omp/main-message-stream.ts')

const TOKEN = 'weaknet-isolated-public-fixture-not-a-user-secret'
const workspace = path.join(fixtureRoot, 'workspace')
const sessionId = '6a89b3c0-3853-4000-8000-000000000001'
const timestamp = index => new Date(Date.UTC(2026, 10, 1, 12, 0, index)).toISOString()
const source = (index, chars = 2400) => {
  const file = corpus.files[index % corpus.files.length]
  const span = Math.max(1, file.text.length - chars)
  const offset = (index * 977) % span
  return `Source ${file.path}, excerpt ${offset}:\n${file.text.slice(offset, offset + chars)}`
}
const entries = Array.from({ length: manifest.historyEntries }, (_, i) => {
  const role = ['user', 'assistant', 'toolResult'][i % 3]
  const text = role === 'user'
    ? `请检查下面的实际代码，保留所有行为，说明原因和必要改动。 Task ${i}\n${source(i, 450)}`
    : source(i, role === 'toolResult' ? 5800 : 2200)
  return { type: 'message', id: `entry-${String(i).padStart(4, '0')}`, parentId: i ? `entry-${String(i - 1).padStart(4, '0')}` : null,
    timestamp: timestamp(i), message: { role, content: [{ type: 'text', text }], timestamp: Date.parse(timestamp(i)),
      ...(role === 'toolResult' ? { toolCallId: `read-${i}`, toolName: 'read', isError: false } : {}) } }
})
// One realistically sized source review result exercises reference hydration, not repeated filler.
entries[45].message.content[0].text = corpus.files.slice(0, 6).map(f => `${f.path}\n${f.text}`).join('\n\n')
const sessionFile = path.join(fixtureRoot, 'sessions', `${sessionId}.jsonl`)
const originalSession = [{ type: 'session', version: 3, id: sessionId, cwd: workspace, timestamp: timestamp(0), name: 'Frozen public-source review' }, ...entries].map(x => JSON.stringify(x)).join('\n') + '\n'
writeFileSync(sessionFile, originalSession)
const originalMtime = statSync(sessionFile).mtimeMs
for (let i = 1; i < manifest.sessions; i++) {
  const id = `6a89b3c0-3853-4000-8000-${String(i + 1).padStart(12, '0')}`
  writeFileSync(path.join(fixtureRoot, 'sessions', `${id}.jsonl`), [
    { type: 'session', version: 3, id, cwd: workspace, timestamp: timestamp(i), name: `Review ${corpus.files[i % corpus.files.length].path}` },
    { ...entries[i], parentId: null },
  ].map(x => JSON.stringify(x)).join('\n') + '\n')
}

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}
async function until(check, label, timeout = 30000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) { const value = check(); if (value) return value; await delay(10) }
  throw new Error(`Timeout: ${label}`)
}

// Bounded FIFO link scheduler; propagation is added to a serialized packet schedule,
// not once per byte/chunk in series. TCP backpressure remains active.
function createLink(destination, profile) {
  const sockets = new Set()
  const stats = { uploadBytes: 0, downloadBytes: 0 }
  const server = tcpServer(client => {
    const upstream = connect(destination, '127.0.0.1')
    sockets.add(client); sockets.add(upstream)
    let dead = false
    const disposals = []
    const close = () => { if (dead) return; dead = true; for (const dispose of disposals) dispose(); client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream) }
    client.on('error', close); upstream.on('error', close); client.on('close', close); upstream.on('close', close)
    const pipe = (from, to, key, kbps) => {
      const queue = []
      let pending = 0, next = 0, timer, blocked = false, ended = false
      const flush = () => {
        clearTimeout(timer); timer = undefined
        if (dead || blocked) return
        while (queue.length && queue[0].due <= performance.now() + 0.5) {
          const item = queue.shift(); pending -= item.chunk.length
          if (!to.write(item.chunk)) { blocked = true; to.once('drain', () => { blocked = false; flush() }); break }
        }
        if (pending < 64 * 1024 && !blocked && !ended) from.resume()
        if (queue.length && !blocked) timer = setTimeout(flush, Math.max(0, queue[0].due - performance.now()))
        else if (ended && !queue.length && !blocked) to.end()
      }
      from.on('data', chunk => {
        stats[key] += chunk.length
        const now = performance.now()
        next = Math.max(now, next) + (kbps ? chunk.length * 8 / kbps : 0)
        queue.push({ chunk, due: next + profile.rttMs / 2 }); pending += chunk.length
        if (pending >= 64 * 1024) from.pause()
        if (!timer) flush()
      })
      from.on('end', () => { ended = true; flush() })
      disposals.push(() => { clearTimeout(timer); queue.length = 0 })
    }
    pipe(client, upstream, 'uploadBytes', profile.uploadKbps)
    pipe(upstream, client, 'downloadBytes', profile.downloadKbps)
  })
  return { server, stats, async start() { return listen(server) }, async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) } }
}
const snapshot = links => Object.fromEntries(Object.entries(links).map(([name, link]) => [name, { ...link.stats }]))
const difference = (before, after) => Object.fromEntries(Object.keys(before).map(name => [name, {
  uploadBytes: after[name].uploadBytes - before[name].uploadBytes,
  downloadBytes: after[name].downloadBytes - before[name].downloadBytes,
  totalBytes: after[name].uploadBytes + after[name].downloadBytes - before[name].uploadBytes - before[name].downloadBytes,
}]))

async function request(port, route, body, agent) {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: route, method: bytes ? 'POST' : 'GET', agent,
      headers: { authorization: `Bearer ${TOKEN}`, 'accept-encoding': 'br, gzip', ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) }, timeout: 45000 }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject)
      res.on('end', () => {
        try {
          let raw = Buffer.concat(chunks)
          if (res.headers['content-encoding'] === 'br') raw = brotliDecompressSync(raw)
          if (res.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw)
          const json = JSON.parse(raw.toString())
          assert.equal(res.statusCode, 200, `${route}: ${JSON.stringify(json)}`)
          resolve(json)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error(`HTTP timeout ${route}`)))
    req.end(bytes)
  })
}
const results = []
let activeApp
async function measured(name, links, run, extra = {}) {
  const before = snapshot(links), cpu = process.cpuUsage(), start = performance.now()
  const rssBefore = process.memoryUsage().rss
  const details = await run()
  const durationMs = performance.now() - start
  const used = process.cpuUsage(cpu)
  const row = { ...extra, name, durationMs, cpuMs: (used.user + used.system) / 1000, rssBefore, rssAfter: process.memoryUsage().rss,
    legs: difference(before, snapshot(links)), ...details, parity: true }
  results.push(row)
  console.log(JSON.stringify({ scenario: name, transport: extra.transport, profile: extra.profile, repeat: extra.repeat, durationMs: Math.round(durationMs), legs: row.legs }))
  return details
}

async function hydrateEntry(item, command) {
  if (item.type !== 'ompiui.entry_ref') return item
  let offset = 0, text = ''
  while (offset < item.contentRef.totalChars) {
    const chunk = await command('entry.get', { entryId: item.id, offset, etag: item.contentRef.etag })
    assert.equal(chunk.offset, offset); assert.ok(chunk.nextOffset > offset)
    text += chunk.content; offset = chunk.nextOffset
  }
  return JSON.parse(text)
}

async function historyScenarios(port, links, extra) {
  const agent = new Agent({ keepAlive: true, maxSockets: 4 })
  const global = (command, body = {}) => request(port, `/api/v1/pi/commands/${command}`, body, agent).then(x => x.data)
  const command = (name, body = {}) => request(port, `/api/v1/pi/sessions/${sessionId}/commands/${name}`, body, agent).then(x => x.data)
  let first
  try {
    await measured('history-first-page', links, async () => {
      const [health, registry] = await Promise.all([request(port, '/api/v1/host/health', undefined, agent), request(port, '/api/v1/pi/registry', undefined, agent)])
      assert.equal(health.service, 'ompiui-server'); assert.equal(registry.protocolVersion, protocol.PROTOCOL_VERSION)
      const list = await global('session.listAll')
      assert.ok(list.some(x => x.id === sessionId)); assert.equal(list.length, manifest.sessions)
      first = await global('session.preview', { sessionId, ...manifest.page })
      assert.ok(first.branch.items.length > 0)
      first.hydratedItems = []
      for (const item of first.branch.items) first.hydratedItems.push(await hydrateEntry(item, command))
      return { itemCount: first.branch.items.length }
    }, extra)
    await measured('history-full-content', links, async () => {
      let page = first.branch
      const all = []
      for (;;) {
        const hydrated = page === first.branch ? first.hydratedItems : []
        if (page !== first.branch) for (const item of page.items) hydrated.push(await hydrateEntry(item, command))
        all.unshift(...hydrated)
        if (!page.hasMore) break
        assert.ok(page.beforeCursor)
        page = await command('branch.get', { ...manifest.page, cursor: page.beforeCursor })
      }
      assert.deepEqual(all, entries, 'Every original entry, body, Unicode character, tool result and order must survive')
      assert.equal(readFileSync(sessionFile, 'utf8'), originalSession, 'Read-only browsing changed native history')
      assert.equal(statSync(sessionFile).mtimeMs, originalMtime, 'Read-only browsing wrote native history')
      const attached = await global('session.attached')
      assert.deepEqual(attached, [], 'Browsing started an Agent runtime')
      return { contentSha256: hash(JSON.stringify(all)), itemCount: all.length }
    }, extra)
    await measured('history-warm-page', links, async () => {
      const preview = await global('session.preview', { sessionId, ...manifest.page, syncCursor: first.branch.syncCursor })
      assert.ok(preview.branch)
      const hydrated = []
      for (const item of preview.branch.items) hydrated.push(await hydrateEntry(item, command))
      // No session mutation occurred: an incremental response must be empty;
      // a full fallback must match the original latest window exactly.
      if (preview.branch.delta === true) assert.deepEqual(hydrated, [])
      else assert.deepEqual(hydrated, first.hydratedItems)
      assert.equal(readFileSync(sessionFile, 'utf8'), originalSession)
      return { itemCount: preview.branch.items.length, incremental: preview.branch.delta === true, contentSha256: hash(JSON.stringify(first.hydratedItems)) }
    }, extra)
  } finally { agent.destroy() }
}

// Decoder is the production implementation. Expectations are the original publish()
// envelopes and immutable corpus, never candidate-generated expected values.
const decoderFactory = protocol.createToolUpdateDeltaDecoder ? () => protocol.createToolUpdateDeltaDecoder() : null
async function openEvents(port, hub, stream, cursor, compressed = true, deltaEnabled = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?token=${TOKEN}`, protocol.EVENT_WS_SUBPROTOCOL, { perMessageDeflate: compressed })
  const frames = [], arrivals = new Map(), decoder = deltaEnabled ? decoderFactory?.() : null
  let problem
  ws.on('message', data => {
    try {
      const frame = JSON.parse(String(data))
      const decoded = decoder ? decoder.decode(frame) : frame
      if (decoded) {
        frames.push(decoded)
        if (decoded.event?.cursor) arrivals.set(decoded.event.cursor.sequence, performance.now())
      }
    } catch (error) { problem = error }
  })
  ws.on('error', error => { problem = error })
  await until(() => { if (problem) throw problem; return frames.some(f => f.type === 'hello') }, 'event hello')
  ws.send(JSON.stringify({ type: 'subscribe', protocolVersion: protocol.PROTOCOL_VERSION, streams: [stream],
    cursors: { [protocol.eventStreamKey(stream)]: cursor }, ...(deltaEnabled ? { toolUpdateDelta: 1 } : {}) }))
  // Application ping follows subscribe on the ordered socket, making subscription readiness explicit.
  ws.send(JSON.stringify({ type: 'ping', protocolVersion: protocol.PROTOCOL_VERSION }))
  await until(() => { if (problem) throw problem; return frames.some(f => f.type === 'pong') }, 'subscription readiness')
  return { ws, frames, arrivals, get problem() { return problem }, async close() { ws.terminate(); await delay(5) } }
}
async function streamScenario(port, hub, links, extra, kind, legacy = false, compressed = !legacy) {
  const stream = { kind: 'session', id: `${sessionId}-${kind}-${legacy ? 'legacy' : 'modern'}` }
  const startCursor = hub.getCursor(stream)
  let client
  await measured(`${kind}${legacy ? '-legacy' : !compressed ? '-no-deflate' : ''}`, links, async () => {
    client = await openEvents(port, hub, stream, startCursor, compressed, !legacy)
    const expected = [], sentAt = new Map(), receivedAt = client.arrivals
    const publish = event => {
      const envelope = hub.publish(stream, 'pi.event', { event, meta: { sessionId: stream.id, sequence: expected.length + 1 }, sharedHistory: true })
      expected.push(envelope); sentAt.set(envelope.cursor.sequence, performance.now())
    }
    if (kind === 'tool-stream') {
      publish({ type: 'tool_execution_start', toolCallId: 'read-source', toolName: 'read', args: { path: corpus.files[0].path } })
      let text = ''
      for (let i = 0; i < manifest.toolUpdates; i++) {
        text += source(i + 500, manifest.toolChunkChars) + '\n'
        publish(projectToolUpdate({ type: 'tool_execution_update', toolCallId: 'read-source', toolName: 'read', partialResult: { content: [{ type: 'text', text }] } }))
        await delay(manifest.streamIntervalMs)
      }
      // Non-append rewrite must be preserved, not silently dropped or treated as an append.
      text = `纠正后的完整输出\n${text.slice(400)}`
      publish(projectToolUpdate({ type: 'tool_execution_update', toolCallId: 'read-source', toolName: 'read', partialResult: { content: [{ type: 'text', text }] } }))
      publish({ type: 'tool_execution_end', toolCallId: 'read-source', toolName: 'read', result: { content: [{ type: 'text', text }] }, isError: false })
    } else {
      const producer = new MainMessageStream(publish)
      let text = ''
      const message = () => ({ role: 'assistant', id: 'assistant-source-review', content: [{ type: 'text', text }], timestamp: Date.parse(timestamp(1)) })
      producer.push({ type: 'message_start', message: message() })
      for (let i = 0; i < 40; i++) {
        text += source(i + 100, 100) + '\n'
        producer.push({ type: 'message_update', message: message() })
        await delay(manifest.streamIntervalMs)
      }
      producer.push({ type: 'message_end', message: message() })
      producer.clear()
    }
    await until(() => { if (client.problem) throw client.problem; return client.frames.filter(f => f.channel === 'event').length >= expected.length }, 'complete live content', 60000)
    const actual = client.frames.filter(f => f.channel === 'event').map(f => f.event)
    assert.deepEqual(actual, expected, 'All live frames must decode to the original complete envelopes')
    assert.ok(!client.frames.some(f => f.type === 'payload_omitted'), 'No omission can count as savings')
    const lag = [...receivedAt].filter(([seq]) => sentAt.has(seq)).map(([seq, at]) => at - sentAt.get(seq)).sort((a, b) => a - b)
    assert.equal(lag.length, expected.length, 'Every delivered event needs a latency observation')
    const contentSha256 = hash(JSON.stringify(actual.map(x => x.payload)))
    await client.close()
    // Reconnect replay uses a fresh decoder and must start with a complete baseline.
    const replayCursor = expected[Math.max(0, expected.length - 8)].cursor
    const resumed = await openEvents(port, hub, stream, replayCursor, compressed, !legacy)
    try {
      const replayExpected = expected.filter(e => e.cursor.sequence > replayCursor.sequence)
      await until(() => { if (resumed.problem) throw resumed.problem; return resumed.frames.filter(f => f.channel === 'event').length >= replayExpected.length }, 'reconnect replay')
      assert.deepEqual(resumed.frames.filter(f => f.channel === 'event').map(f => f.event), replayExpected)
    } finally { await resumed.close() }
    return { contentSha256, frameCount: expected.length, liveP95Ms: lag.length ? lag[Math.floor((lag.length - 1) * .95)] : null,
      extensions: client.ws.extensions, note: 'Synthetic event producer; production MainMessageStream/tool projection, EventHub, WebSocket and relay. Not an external LLM timing measurement.' }
  }, extra)
}

try {
  for (const profile of manifest.profiles) for (const transport of ['direct', 'relay']) for (let repeat = 0; repeat < manifest.repeats; repeat++) {
    const hub = new EventHub()
    const app = createAppServer({ authToken: TOKEN, eventHub: hub, notificationsFile: path.join(fixtureRoot, 'data', 'notifications.json') })
    activeApp = app
    const wss = attachEventWebSocket(app.server, { authToken: TOKEN, eventHub: hub })
    const appPort = await listen(app.server)
    const links = {}, cleanup = []
    let port
    try {
      if (transport === 'relay') {
        const relay = await startRelay({ config: { port: 0, tunnels: [{ id: 'ompiui', key: TOKEN }] }, log() {} })
        cleanup.push(() => relay.close())
        // Backend uplink is separately counted, left unthrottled to isolate the visitor weak link.
        links.backend = createLink(relay.port, manifest.profiles[0])
        const backendPort = await links.backend.start(); cleanup.push(() => links.backend.close())
        let ready
        const connected = new Promise(resolve => { ready = resolve })
        const tunnel = new TunnelClient({ relayUrl: `ws://127.0.0.1:${backendPort}`, key: TOKEN, localPort: appPort,
          onStatus: status => { if (status.state === 'connected') ready() } }).start()
        cleanup.push(() => tunnel.stop())
        await Promise.race([connected, delay(15000).then(() => { if (tunnel.getStatus().state !== 'connected') throw new Error('relay handshake timeout') })])
        links.visitor = createLink(relay.port, profile)
      } else links.visitor = createLink(appPort, profile)
      port = await links.visitor.start(); cleanup.push(() => links.visitor.close())
      const extra = { profile: profile.name, transport, repeat }
      await historyScenarios(port, links, extra)
      await streamScenario(port, hub, links, extra, 'tool-stream')
      await streamScenario(port, hub, links, extra, 'assistant-stream')
      if (profile.name === 'unthrottled') await streamScenario(port, hub, links, extra, 'tool-stream', false, false)
      if (repeat === 0 && profile.name === 'unthrottled') await streamScenario(port, hub, links, extra, 'tool-stream', true)
    } finally {
      closeEventWebSocket(wss)
      for (const fn of cleanup.reverse()) await fn()
      await app.dispose(); activeApp = undefined
    }
  }
  writeFileSync(output, JSON.stringify({ manifest, corpusSha256: hash(corpusBytes), productSha: process.env.WEAKNET_PRODUCT_SHA,
    evaluationSha: process.env.WEAKNET_EVALUATION_SHA, rows: results, parity: true }, null, 2) + '\n')
} finally {
  if (activeApp) await activeApp.dispose()
  rmSync(fixtureRoot, { recursive: true, force: true })
}
