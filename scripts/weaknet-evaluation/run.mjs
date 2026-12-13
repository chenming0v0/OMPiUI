import assert from 'node:assert/strict'
import { writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createServer as tcpServer, connect } from 'node:net'
import { request as httpRequest, Agent } from 'node:http'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { checkHistory, corpus, hash, loadFixture, manifest, profile, repeat, selected, transport } from './fixture.mjs'

const root = process.cwd()
const encoding = process.env.WEAKNET_ENCODING
assert.ok(manifest.encodings.includes(encoding))
const responseCodings = new Set()
const { root: fixtureRoot, sessionId, entries, assertReadOnly } = loadFixture()
const load = relative => import(pathToFileURL(path.join(root, relative)).href)
const { WebSocket } = createRequire(path.join(root, 'packages/server/package.json'))('ws')
const protocol = await load('packages/protocol/dist/index.js')
const { hydrateEntryContent } = await load('packages/app/src/omp/entryContent.ts')
const { createAppServer } = await load('packages/server/src/http.ts')
const { EventHub } = await load('packages/server/src/event-hub.ts')
const { attachEventWebSocket, closeEventWebSocket } = await load('packages/server/src/ws.ts')
const { TunnelClient } = await load('packages/server/src/tunnel/tunnel-client.ts')
const { startRelay } = await load('packages/relay/src/relay.ts')
const { projectToolUpdate } = await load('packages/omp-worker/src/omp/event-payload.ts')
const { MainMessageStream } = await load('packages/omp-worker/src/omp/main-message-stream.ts')

const TOKEN = 'weaknet-isolated-public-fixture-not-a-user-secret'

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
  // All sockets on this leg share the same two serialization clocks.
  const next = { uploadBytes: 0, downloadBytes: 0 }
  const server = tcpServer(client => {
    const upstream = connect(destination, '127.0.0.1')
    sockets.add(client); sockets.add(upstream)
    let dead = false
    const disposals = []
    const close = () => { if (dead) return; dead = true; for (const dispose of disposals) dispose(); client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream) }
    client.on('error', close); upstream.on('error', close); client.on('close', close); upstream.on('close', close)
    const pipe = (from, to, key, kbps) => {
      const queue = []
      let pending = 0, timer, blocked = false, ended = false
      const flush = () => {
        clearTimeout(timer); timer = undefined
        if (dead || blocked) return
        while (queue.length && queue[0].due <= performance.now() + 0.5) {
          const item = queue.shift(); pending -= item.chunk.length
          stats[key] += item.chunk.length
          if (!to.write(item.chunk)) { blocked = true; to.once('drain', () => { blocked = false; flush() }); break }
        }
        if (pending < 64 * 1024 && !blocked && !ended) from.resume()
        if (queue.length && !blocked) timer = setTimeout(flush, Math.max(0, queue[0].due - performance.now()))
        else if (ended && !queue.length && !blocked) to.end()
      }
      from.on('data', chunk => {
        const now = performance.now()
        // Small slices allow delivery to overlap propagation even for a 64 KiB TCP read.
        const sliceSize = kbps ? 4096 : chunk.length
        for (let offset = 0; offset < chunk.length; offset += sliceSize) {
          const slice = chunk.subarray(offset, offset + sliceSize)
          next[key] = Math.max(now, next[key]) + (kbps ? slice.length * 8 / kbps : 0)
          queue.push({ chunk: slice, due: next[key] + profile.rttMs / 2 })
          pending += slice.length
        }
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
      headers: { authorization: `Bearer ${TOKEN}`, 'accept-encoding': encoding === 'gzip' ? 'gzip' : 'br, gzip', ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) }, timeout: 45000 }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject)
      res.on('end', () => {
        try {
          responseCodings.add(res.headers['content-encoding'] ?? 'identity')
          let raw = Buffer.concat(chunks)
          if (res.headers['content-encoding'] === 'br') raw = brotliDecompressSync(raw)
          if (res.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw)
          const json = JSON.parse(raw.toString())
          if (res.statusCode !== 200) throw Object.assign(new Error(`HTTP ${res.statusCode} for ${route}`), { code: json.code })
          resolve(json)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error(`HTTP timeout ${route}`)))
    req.end(bytes)
  })
}
// Match the GUI's page budget fallback. Failed attempts stay inside the measured window.
async function readPage(read) {
  for (let maxBytes = manifest.page.maxBytes; ; maxBytes *= 2) {
    try { return await read({ limit: manifest.page.limit, maxBytes }) }
    catch (error) {
      if (error.code !== 'FILE_TOO_LARGE' || maxBytes >= 4 * 1024 * 1024) throw error
    }
  }
}
const results = []
async function measured(name, links, run, extra = {}) {
  responseCodings.clear()
  const before = snapshot(links), cpu = process.cpuUsage(), start = performance.now()
  const rssBefore = process.memoryUsage().rss
  const details = await run()
  const durationMs = (details.finishedAt ?? performance.now()) - start
  delete details.finishedAt
  const used = process.cpuUsage(cpu)
  if (name.startsWith('history-')) {
    details.encodings = [...responseCodings].sort()
    if (encoding === 'gzip') assert.ok(!responseCodings.has('br'))
    if (name === 'history-remainder') assert.ok(responseCodings.has(encoding === 'gzip' ? 'gzip' : 'br'))
    name += `-${encoding}`
  }
  const row = { ...extra, name, durationMs, cpuMs: (used.user + used.system) / 1000, rssBefore, rssAfter: process.memoryUsage().rss,
    legs: difference(before, snapshot(links)), ...details, parity: true }
  results.push(row)
  console.log(JSON.stringify({ scenario: name, transport: extra.transport, profile: extra.profile, repeat: extra.repeat, durationMs: Math.round(durationMs), legs: row.legs }))
  return details
}

async function historyScenarios(port, links, extra) {
  const agent = new Agent({ keepAlive: true, maxSockets: 4 })
  const global = (command, body = {}) => request(port, `/api/v1/pi/commands/${command}`, body, agent).then(x => x.data)
  const command = (name, body) => request(port, `/api/v1/pi/sessions/${sessionId}/commands/${name}`, body, agent).then(x => x.data)
  const hydrate = (page, disk = false) => hydrateEntryContent(page, (entryId, offset, etag) => {
    const params = { entryId, offset, etag }
    return disk ? global('session.read', { sessionId, query: 'entry.get', params }) : command('entry.get', params)
  })
  const byId = new Map(entries.map(item => [item.id, item]))
  const pages = []
  let first, warm
  try {
    await measured('history-first-page', links, async () => {
      const [health, registry] = await Promise.all([request(port, '/api/v1/host/health', undefined, agent), request(port, '/api/v1/pi/registry', undefined, agent)])
      assert.equal(health.service, 'ompiui-server'); assert.equal(registry.protocolVersion, protocol.PROTOCOL_VERSION)
      const list = await global('session.listAll')
      assert.equal(list.length, corpus.cases.length)
      assert.ok(list.some(x => x.id === sessionId && x.messageCount === selected.messages))
      const preview = await readPage(params => global('session.preview', { sessionId, ...params }))
      first = await hydrate(preview.branch, true)
      assert.ok(first.items.length && first.syncCursor)
      pages.push(first)
      return { itemCount: first.items.length }
    }, extra)
    await measured('history-remainder', links, async () => {
      let page = first, count = first.items.length
      while (page.hasMore) {
        const beforeId = page.items[0].id
        page = await hydrate(await readPage(params => command('branch.get', { ...params, beforeId })))
        count += page.items.length
        assert.ok(page.items.length && count <= entries.length, 'History pagination did not progress')
        pages.push(page)
      }
      return { pageCount: pages.length - 1, itemCount: count - first.items.length }
    }, extra)
    await measured('history-refresh', links, async () => {
      const response = await readPage(params => global('session.preview', { sessionId, ...params,
        syncCursor: first.syncCursor, beforeId: pages.at(-1).items[0].id }))
      warm = await hydrate(response.branch, true)
      return { itemCount: warm.items.length, incremental: Boolean(warm.deltaFrom) }
    }, extra)
    // Keep oracle and disk integrity work out of the latency/CPU samples.
    checkHistory(pages.reverse().flatMap(page => page.items), entries, sessionId)
    for (const page of [...pages, warm]) {
      const owners = page.toolOwners ?? []
      checkHistory(owners, owners.map(item => byId.get(item.id)), sessionId)
    }
    if (warm.deltaFrom) {
      assert.equal(warm.deltaFrom, first.syncCursor)
      assert.equal(warm.items.length, 0)
    } else {
      assert.ok(warm.items.length > 0, 'Empty full refresh')
      checkHistory(warm.items, entries.slice(-first.items.length), sessionId)
    }
    assert.deepEqual(await global('session.attached'), [], 'Browsing started an Agent runtime')
    assertReadOnly()
  } finally { agent.destroy() }
}

// Decoder is the production implementation. Expectations are the original publish()
// envelopes and immutable corpus, never candidate-generated expected values.
const decoderFactory = protocol.createToolUpdateDeltaDecoder ? () => protocol.createToolUpdateDeltaDecoder() : null
async function openEvents(port, stream, cursor, compressed, deltaEnabled) {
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
  const expectCompression = compressed && process.env.WEAKNET_VARIANT === 'candidate'
  assert.equal(ws.extensions.includes('permessage-deflate'), expectCompression, 'Unexpected WS negotiation')
  ws.send(JSON.stringify({ type: 'subscribe', protocolVersion: protocol.PROTOCOL_VERSION, streams: [stream],
    cursors: { [protocol.eventStreamKey(stream)]: cursor }, ...(deltaEnabled ? { toolUpdateDelta: 1 } : {}) }))
  // Application ping follows subscribe on the ordered socket, making subscription readiness explicit.
  ws.send(JSON.stringify({ type: 'ping', protocolVersion: protocol.PROTOCOL_VERSION }))
  await until(() => { if (problem) throw problem; return frames.some(f => f.type === 'pong') }, 'subscription readiness')
  return { ws, frames, arrivals, get problem() { return problem }, async close() { ws.terminate(); await delay(5) } }
}

// Select whole recorded blocks before timing. The JSONL contains final results, not live frames.
function samples() {
  const tools = [], replies = []
  for (const { message } of entries) {
    if (!Array.isArray(message?.content)) continue
    const blocks = message.content.filter(b => b.type === 'text' && b.text?.trim())
    if (message.role === 'toolResult' && message.toolName === 'bash' && !message.isError && message.content.length === 1 && blocks.length) tools.push(blocks[0].text)
    if (message.role === 'assistant') for (const b of blocks) if (b.text.trim().length > 20) replies.push(b.text)
  }
  function percentile(values, q) {
    assert.ok(values.length, 'Missing recorded replay input')
    values.sort((a, b) => Buffer.byteLength(a) - Buffer.byteLength(b))
    return values[Math.ceil(values.length * q) - 1]
  }
  return [
    { name: 'tool-once-p50', text: percentile(tools, .5), once: true },
    { name: 'tool-stream-p95', text: percentile(tools, .95) },
    { name: 'assistant-stream-p90', text: percentile(replies, .9), assistant: true },
  ]
}

async function streamScenario(port, hub, links, extra, sample, mode) {
  const name = `derived-${sample.name}-${mode}`
  const stream = { kind: 'session', id: `${sessionId}-${name}` }
  const connectClient = cursor => openEvents(port, stream, cursor, mode === 'deflate', mode !== 'legacy')
  const source = Array.from(sample.text)
  const { intervalMs, toolChunkChars, assistantChunkChars, replayEvents } = manifest.replay
  const chunkChars = sample.assistant ? assistantChunkChars : toolChunkChars
  const prefixes = []
  if (!sample.once) for (let i = 0; i < source.length; i += chunkChars) prefixes.push(source.slice(0, i + chunkChars).join(''))
  const expected = [], sentAt = new Map()
  const publish = event => {
    const start = performance.now()
    const envelope = hub.publish(stream, 'pi.event', { event, meta: { sessionId: stream.id, sequence: expected.length + 1 }, sharedHistory: true })
    expected.push(envelope); sentAt.set(envelope.cursor.sequence, start)
  }
  const client = await connectClient(hub.getCursor(stream))
  try {
    await measured(name, links, async () => {
      const tool = { toolCallId: 'recorded-bash', toolName: 'bash' }
      const content = text => [{ type: 'text', text }]
      const producer = new MainMessageStream(publish)
      const message = text => ({ id: 'recorded-reply', role: 'assistant', content: content(text), timestamp: 1793534402000 })
      if (sample.assistant) producer.push({ type: 'message_start', message: message('') })
      else publish({ type: 'tool_execution_start', ...tool, args: {} })
      const start = performance.now()
      for (const [i, text] of prefixes.entries()) {
        const wait = start + i * intervalMs - performance.now()
        if (wait > 0) await delay(wait)
        if (sample.assistant) producer.push({ type: 'message_update', message: message(text) })
        else publish(projectToolUpdate({ type: 'tool_execution_update', ...tool, partialResult: { content: content(text) } }))
      }
      if (sample.assistant) producer.push({ type: 'message_end', message: message(sample.text) })
      else publish({ type: 'tool_execution_end', ...tool, result: { content: content(sample.text) }, isError: false })
      producer.clear()
      await until(() => { if (client.problem) throw client.problem; return client.arrivals.size >= expected.length }, 'live events', 60000)
      const lag = expected.map(e => client.arrivals.get(e.cursor.sequence) - sentAt.get(e.cursor.sequence)).sort((a, b) => a - b)
      assert.ok(lag.every(Number.isFinite))
      return { finishedAt: client.arrivals.get(expected.at(-1).cursor.sequence),
        liveP95Ms: lag[Math.ceil(lag.length * .95) - 1], frameCount: expected.length,
        sourceBytes: Buffer.byteLength(sample.text), contentSha256: hash(JSON.stringify(expected.map(e => e.payload))), extensions: client.ws.extensions }
    }, extra)
    const events = client.frames.filter(f => f.channel === 'event').map(f => f.event)
    assert.ok(isDeepStrictEqual(events, expected), 'Live frame parity failure')
    assert.ok(!client.frames.some(f => f.type === 'payload_omitted'))
    const last = events.at(-1).payload.event
    assert.ok((last.message ?? last.result).content[0].text === sample.text, 'Final text differs from recorded block')
  } finally { await client.close() }
  if (sample.once || mode === 'legacy') return
  const cursor = expected[Math.max(0, expected.length - replayEvents - 1)].cursor
  const tail = expected.filter(e => e.cursor.sequence > cursor.sequence)
  await measured(`reconnect-${sample.name}-${mode}`, links, async () => {
    const resumed = await connectClient(cursor)
    try {
      await until(() => { if (resumed.problem) throw resumed.problem; return resumed.arrivals.size >= tail.length }, 'replay')
      assert.ok(isDeepStrictEqual(resumed.frames.filter(f => f.channel === 'event').map(f => f.event), tail), 'Replay parity failure')
      return { finishedAt: resumed.arrivals.get(tail.at(-1).cursor.sequence), frameCount: tail.length,
        contentSha256: hash(JSON.stringify(tail.map(e => e.payload))) }
    } finally { await resumed.close() }
  }, extra)
}

const hub = new EventHub()
const app = createAppServer({ authToken: TOKEN, eventHub: hub, notificationsFile: path.join(fixtureRoot, 'data', 'notifications.json') })
const wss = attachEventWebSocket(app.server, { authToken: TOKEN, eventHub: hub })
const links = {}, cleanup = []
try {
  const appPort = await listen(app.server)
  if (transport === 'relay') {
    const relay = await startRelay({ config: { port: 0, tunnels: [{ id: 'ompiui', key: TOKEN }] }, log() {} })
    cleanup.push(() => relay.close())
    links.backend = createLink(relay.port, manifest.profiles.find(p => p.name === 'unthrottled'))
    const backendPort = await links.backend.start(); cleanup.push(() => links.backend.close())
    let ready = false
    const tunnel = new TunnelClient({ relayUrl: `ws://127.0.0.1:${backendPort}`, key: TOKEN, localPort: appPort,
      onStatus: status => { ready = status.state === 'connected' } }).start()
    cleanup.push(() => tunnel.stop())
    await until(() => ready, 'relay handshake', 15000)
    links.visitor = createLink(relay.port, profile)
  } else links.visitor = createLink(appPort, profile)
  const port = await links.visitor.start(); cleanup.push(() => links.visitor.close())
  const extra = { profile: profile.name, caseId: selected.id, repeat, transport }
  await historyScenarios(port, links, extra)
  // WS negotiation is independent of the HTTP encoding. Run each WS mode once per repeat.
  if (encoding === manifest.encodings[0]) {
    const inputs = samples()
    for (const mode of ['deflate', 'no-deflate']) {
      for (const sample of inputs) await streamScenario(port, hub, links, extra, sample, mode)
    }
    if (profile.name === 'unthrottled') await streamScenario(port, hub, links, extra, inputs[1], 'legacy')
  }
  writeFileSync(process.env.WEAKNET_OUTPUT, JSON.stringify(results))
} finally {
  closeEventWebSocket(wss)
  for (const fn of cleanup.reverse()) await fn()
  await app.dispose()
  rmSync(fixtureRoot, { recursive: true, force: true })
}
