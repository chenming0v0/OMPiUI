import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'

if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only')
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(process.env.WEAKNET_PRODUCT_ROOT || process.cwd())
const corpusBytes = readFileSync(path.join(here, 'corpus.json'))
const corpus = JSON.parse(corpusBytes.toString('utf8').replace(/^\uFEFF/, ''))
const fixture = mkdtempSync(path.join(tmpdir(), 'ompiui-weaknet-ui-'))
const workspace = path.join(fixture, 'workspace'), sessionDir = path.join(fixture, 'sessions')
for (const dir of [workspace, sessionDir, path.join(fixture, 'agent'), path.join(fixture, 'data'), path.join(fixture, 'leases')]) mkdirSync(dir, { recursive: true })
Object.assign(process.env, { OMPIUI_DRIVER: 'omp', PI_CODING_AGENT_DIR: path.join(fixture, 'agent'), PI_CODING_AGENT_SESSION_DIR: sessionDir,
  OMPIUI_OMP_SESSION_DIRS: sessionDir, OMPIUI_DATA_DIR: path.join(fixture, 'data'), OMPIUI_SESSION_LEASE_DIR: path.join(fixture, 'leases'),
  OMPIUI_WORKER_HANDSHAKE_TIMEOUT_MS: '60000', OMPIUI_DIAGNOSTICS: '0' })
delete process.env.OMP_PROFILE; delete process.env.PI_PROFILE; delete process.env.OMP_AGENT_DIR
const id = '6a89b3c0-3853-4000-8000-000000000099', marker = 'WEAKNET_COMPLETE_SOURCE_REVIEW_2026'
const text = `${marker}\n\nThe following public project code must remain available in full.\n\n\`\`\`ts\n${corpus.files[2].text.slice(0, 4200)}\n\`\`\`\n\nMath coverage: $a^2+b^2=c^2$.\n\n${corpus.files[3].text.slice(0, 2000)}`
const original = [
  { type: 'session', version: 3, id, cwd: workspace, name: 'Weak-network UI source review', timestamp: '2026-11-01T12:00:00.000Z' },
  { type: 'message', id: 'user-ui', parentId: null, timestamp: '2026-11-01T12:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Explain this code and preserve all output. 请保留完整内容。' }], timestamp: 1793534401000 } },
  { type: 'message', id: 'assistant-ui', parentId: 'user-ui', timestamp: '2026-11-01T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1793534402000 } },
].map(x => JSON.stringify(x)).join('\n') + '\n'
const file = path.join(sessionDir, `${id}.jsonl`); writeFileSync(file, original)
const load = rel => import(pathToFileURL(path.join(root, rel)).href)
const { createAppServer } = await load('packages/server/src/http.ts')
const { attachEventWebSocket, closeEventWebSocket } = await load('packages/server/src/ws.ts')
const pwRequire = createRequire(path.join(process.env.OMPIUI_PLAYWRIGHT_MODULE_DIR, 'package.json'))
const { chromium } = pwRequire('playwright')
const token = 'weaknet-public-fixture-ui-only'
const app = createAppServer({ authToken: token, staticRoot: path.join(root, 'packages/app/dist'), notificationsFile: path.join(fixture, 'data', 'notifications.json') })
const wss = attachEventWebSocket(app.server, { authToken: token, eventHub: app.eventHub })
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
const port = app.server.address().port
const url = `http://127.0.0.1:${port}/?token=${token}#/session/${id}?dir=${encodeURIComponent(workspace)}`
const browser = await chromium.launch({ headless: true })
const rows = []
try {
  for (const locale of ['en-US', 'zh-CN']) for (let repeat = 0; repeat < 5; repeat++) {
    const context = await browser.newContext({ locale, viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 200, downloadThroughput: 512000 / 8, uploadThroughput: 128000 / 8, connectionType: 'cellular3g' })
    for (const cache of ['cold', 'warm']) {
      const responses = new Map(), completions = [], received = new Map(), inflight = new Set(), failures = [], pageErrors = []
      let localBodyBytes = 0
      const started = event => { if (event.request.url.startsWith(`http://127.0.0.1:${port}/`)) inflight.add(event.requestId) }
      const response = event => responses.set(event.requestId, event.response.url)
      const data = event => { if (inflight.has(event.requestId)) { localBodyBytes += event.encodedDataLength; received.set(event.requestId, (received.get(event.requestId) || 0) + event.encodedDataLength) } }
      const finished = event => { completions.push({ requestId: event.requestId, bytes: event.encodedDataLength }); inflight.delete(event.requestId) }
      const failed = event => { failures.push(event); inflight.delete(event.requestId) }
      const pageError = error => pageErrors.push(error.message)
      cdp.on('Network.requestWillBeSent', started); cdp.on('Network.dataReceived', data); cdp.on('Network.responseReceived', response); cdp.on('Network.loadingFinished', finished); cdp.on('Network.loadingFailed', failed); page.on('pageerror', pageError)
      const start = performance.now()
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 })
      // The public token-entry flow intentionally clears query and hash. Navigate
      // normally to the same session after that flow, identically for both refs.
      await page.locator('textarea[placeholder]').first().waitFor({ state: 'visible', timeout: 120000 })
      await page.evaluate(route => { window.location.hash = route }, `/session/${id}?dir=${encodeURIComponent(workspace)}`)
      await page.locator('textarea[placeholder]').first().waitFor({ state: 'visible', timeout: 120000 })
      const shellMs = performance.now() - start
      await page.getByText(marker, { exact: false }).first().waitFor({ state: 'visible', timeout: 120000 })
      await page.waitForFunction(() => { const box = document.querySelector('textarea[placeholder]'); return box && !box.disabled }, null, { timeout: 120000 })
      const firstUsableMs = performance.now() - start
      const placeholder = await page.locator('textarea[placeholder]').first().getAttribute('placeholder')
      assert.ok(placeholder && !placeholder.includes('inputBox.'), 'Untranslated input key flashed/remained')
      assert.equal(await page.locator('#root').innerText().then(t => t.includes(marker)), true)
      const before = await page.locator('textarea[placeholder]').first().inputValue()
      await page.locator('textarea[placeholder]').first().fill('Weak-link draft stays local; 不提交消息。')
      assert.equal(await page.locator('textarea[placeholder]').first().inputValue(), 'Weak-link draft stays local; 不提交消息。')
      await page.locator('textarea[placeholder]').first().fill(before)
      assert.equal(readFileSync(file, 'utf8'), original, 'UI browsing mutated native history')
      const measured = completions.filter(e => responses.get(e.requestId)?.startsWith(`http://127.0.0.1:${port}/`))
      const totalBytes = measured.reduce((n, e) => n + e.bytes, 0)
      const inFlightBodyBytes = [...inflight].reduce((n, id) => n + (received.get(id) || 0), 0)
      rows.push({ locale, repeat, cache, shellMs, firstUsableMs, totalBytes, inFlightBodyBytes, observedBodyBytes: localBodyBytes, inFlightRequests: inflight.size, placeholder, failures: failures.map(f => ({ error: f.errorText, canceled: f.canceled })), pageErrors,
        requests: measured.map(e => ({ url: responses.get(e.requestId)?.replace(/token=[^&#]*/g, 'token=REDACTED'), bytes: e.bytes })), parity: true })
      assert.deepEqual(pageErrors, [], 'Browser runtime error')
      cdp.off('Network.requestWillBeSent', started); cdp.off('Network.dataReceived', data); cdp.off('Network.responseReceived', response); cdp.off('Network.loadingFinished', finished); cdp.off('Network.loadingFailed', failed); page.off('pageerror', pageError)
      // Let already-requested static chunks finish before the warm navigation; do not
      // wait for network-idle (the real application has legitimate periodic requests).
      await page.waitForFunction(() => [...document.querySelectorAll('script[src],link[rel="stylesheet"]')].every(el => el.tagName === 'SCRIPT' || el.sheet), null, { timeout: 120000 })
      console.log(JSON.stringify(rows.at(-1)))
    }
    await context.close()
  }
  writeFileSync(process.env.WEAKNET_UI_OUTPUT || 'weaknet-ui-result.json', JSON.stringify({ productSha: process.env.WEAKNET_PRODUCT_SHA, evaluationSha: process.env.WEAKNET_EVALUATION_SHA,
    corpusSha256: createHash('sha256').update(corpusBytes).digest('hex'), rows, parity: true,
    scope: 'Real built browser UI with CDP 512kbps down/128kbps up/200ms latency, no loss. CDP encodedDataLength for completed responses up to usable editor; in-flight and later lazy resources reported separately by coverage limitation. Not total session bytes.' }, null, 2))
} finally {
  await browser.close(); closeEventWebSocket(wss); await app.dispose(); rmSync(fixture, { recursive: true, force: true })
}
