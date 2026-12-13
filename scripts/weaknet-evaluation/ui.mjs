import assert from 'node:assert/strict'
import { writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { hash, loadFixture, manifest, profile, repeat, selected, transport } from './fixture.mjs'

// Each child process owns one cold server + browser pair. The warm visit shares
// their caches, but starts with a new page, a new CDP session and no old listeners.
const { root, workspace, sessionId, entries, assertReadOnly } = loadFixture()
const locale = process.env.WEAKNET_LOCALE, encoding = process.env.WEAKNET_ENCODING
assert.ok(transport === 'direct' && manifest.ui.locales.includes(locale) && manifest.encodings.includes(encoding))
const load = rel => import(pathToFileURL(path.resolve(rel)).href)
const { createAppServer } = await load('packages/server/src/http.ts')
const { attachEventWebSocket, closeEventWebSocket } = await load('packages/server/src/ws.ts')
const { chromium } = createRequire(path.join(process.env.OMPIUI_PLAYWRIGHT_MODULE_DIR, 'package.json'))('playwright')
const token = 'weaknet-ephemeral-ui-fixture'
const app = createAppServer({ authToken: token, staticRoot: path.resolve('packages/app/dist'), notificationsFile: path.join(root, 'data', 'notifications.json') })
const wss = attachEventWebSocket(app.server, { authToken: token, eventHub: app.eventHub })
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${app.server.address().port}`
const route = `/session/${sessionId}?dir=${encodeURIComponent(workspace)}`
const ids = entries.filter(r => r.type === 'message').map(r => r.id)
// A renderer CSP also covers absolute IP URLs without disabling Chromium's HTTP cache.
app.server.prependListener('request', (_req, res) => {
  res.setHeader('Content-Security-Policy', `default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self' ${origin.replace('http:', 'ws:')}; object-src 'none'; base-uri 'self'`)
})
const browser = await chromium.launch({ headless: true })
const rows = []
try {
  const context = await browser.newContext({ locale, viewport: { width: 1280, height: 900 } })
  const cold = await context.newPage()
  // A recorded message can contain external images. Keep all renderer requests local.
  async function open(cache, page) {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setAcceptedEncodings', { encodings: encoding === 'gzip' ? ['gzip'] : ['br', 'gzip'] })
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: profile.rttMs,
      downloadThroughput: profile.downloadKbps ? profile.downloadKbps * 1000 / 8 : -1,
      uploadThroughput: profile.uploadKbps ? profile.uploadKbps * 1000 / 8 : -1,
    })
    const pending = new Map(), assets = new Set(), encodings = new Set()
    let completedBytes = 0, completed = 0, failures = 0, errors = 0, cancelled = 0, cancelledBytes = 0
    page.on('pageerror', () => { errors++ })
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (!request.url.startsWith(origin + '/')) return
      pending.set(requestId, 0)
      if (request.url.startsWith(origin + '/assets/')) assets.add(requestId)
    })
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      if (!pending.has(requestId)) return
      if (assets.has(requestId)) {
        if (response.status >= 400) failures++
        const coding = response.headers['content-encoding'] ?? response.headers['Content-Encoding']
        if (coding) encodings.add(coding)
      }
    })
    cdp.on('Network.dataReceived', ({ requestId, encodedDataLength }) => {
      if (pending.has(requestId)) pending.set(requestId, pending.get(requestId) + encodedDataLength)
    })
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      if (!pending.delete(requestId)) return
      assets.delete(requestId); completedBytes += encodedDataLength; completed++
    })
    cdp.on('Network.loadingFailed', ({ requestId, canceled }) => {
      if (!pending.has(requestId)) return
      cancelledBytes += pending.get(requestId)
      pending.delete(requestId)
      assets.delete(requestId)
      if (canceled) cancelled++
      else failures++
    })
    const editor = page.locator('textarea[placeholder]').first()
    const start = performance.now()
    await page.goto(`${origin}/?token=${token}#${route}`, { waitUntil: 'domcontentloaded', timeout: 120000 })
    await editor.waitFor({ state: 'visible', timeout: 120000 })
    const shellMs = performance.now() - start
    // Token entry clears the hash. Navigate again as the client would.
    await page.evaluate(hash => { window.location.hash = hash }, route)
    await page.waitForFunction(({ ids, sessionId }) => {
      const editor = document.querySelector('textarea[placeholder]')
      if (!location.hash.startsWith(`#/session/${sessionId}`) || !editor || editor.disabled || editor.readOnly || !editor.getClientRects().length) return false
      const chat = document.querySelector('[data-chat-scroll-root="true"]')
      if (!chat) return false
      const bounds = chat.getBoundingClientRect()
      return [...chat.querySelectorAll('[data-timeline-key], [data-message-id]')].some(row => {
        const id = (row.dataset.messageId ?? row.dataset.timelineKey).replace(/^process-shell:/, '')
        const rect = row.getBoundingClientRect()
        return ids.includes(id) && rect.height > 0 && rect.top < bounds.bottom && rect.bottom > bounds.top && row.innerText.trim().length > 0
      })
    }, { ids, sessionId }, { timeout: 120000 })
    const durationMs = performance.now() - start
    const inFlightBodyBytes = [...pending.values()].reduce((a, b) => a + b, 0)
    const sample = { caseId: selected.id, profile: profile.name, transport, repeat, name: `ui-${locale}-${encoding}-${cache}`,
      durationMs, shellMs, totalBytes: completedBytes + inFlightBodyBytes + cancelledBytes, completed, inFlightBodyBytes, cancelledBytes, pending: pending.size,
      encodings: [...encodings].sort(), cancelled, failures }
    assert.ok(completed && sample.totalBytes > 0, 'Empty browser sample')
    if (encoding === 'gzip') assert.ok(!encodings.has('br'), 'Unexpected Brotli response in gzip-only profile')
    if (cache === 'cold') {
      const expected = encoding === 'br+gzip' && process.env.WEAKNET_VARIANT === 'candidate' ? 'br' : 'gzip'
      assert.ok(encodings.has(expected), `Missing ${expected} static responses`)
    }
    const placeholder = await editor.getAttribute('placeholder')
    assert.ok(placeholder && !placeholder.includes('inputBox.'))
    const before = await editor.inputValue()
    await editor.fill('Local draft 编辑检查')
    assert.ok(await editor.inputValue() === 'Local draft 编辑检查')
    await editor.fill(before)
    // Drain the already requested static set before reusing the cache. Do not
    // wait for background polling to stop, and never count this time in the sample.
    const deadline = performance.now() + 120000
    while (assets.size && performance.now() < deadline) await page.waitForTimeout(25)
    assert.equal(assets.size, 0, 'Static resources did not finish')
    assert.equal(errors, 0, 'Browser exception during session open')
    assert.equal(failures, 0, 'Local HTTP resource failed')
    assertReadOnly()
    rows.push({ ...sample, placeholderSha256: hash(placeholder), parity: true })
  }
  await open('cold', cold)
  await cold.close()
  const warm = await context.newPage()
  await open('warm', warm)
  await context.close()
  writeFileSync(process.env.WEAKNET_OUTPUT, JSON.stringify(rows))
} finally {
  await browser.close(); closeEventWebSocket(wss); await app.dispose()
  rmSync(root, { recursive: true, force: true })
}
