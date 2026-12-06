import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createSubagentCompatFixture, entries, journalStamps, repoRoot, sha256, SUBAGENT_COMPAT_AUTH_TOKEN } from './subagent-compat-fixture.mjs'

// CI only: build the regular frontend first, install Playwright + Chromium as in
// verify-tui.mjs, then node --import tsx scripts/verify-subagent-gui.mjs --runtime-dir DIR.
// A deterministic provider drives REAL task/yield calls. Never inject app state,
// replay worker frames, copy private sessions, or launch a terminal to stand in for GUI.
const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--runtime-dir') throw new Error('Usage: --runtime-dir DIR')
const require = createRequire(import.meta.url)
const { chromium } = require(require.resolve('playwright', { paths: [process.env.OMPIUI_PLAYWRIGHT_MODULE_DIR || repoRoot] }))
const fixture = await createSubagentCompatFixture(args[1])
const { startOmpiUiServer } = await import('../packages/server/src/start.ts')
const report = { status: 'RUNNING', runtime: fixture.runtime, checks: [], snapshots: [], browserRequests: [], pageErrors: [], screenshots: [] }
let server, browser, context, page
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(label, predicate) {
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) { const result = await predicate(); if (result) return result; await sleep(100) }
  throw new Error(`Timed out: ${label}`)
}
const origin = 'http://127.0.0.1:8800'
async function command(name, params = {}, sessionId) {
  const route = sessionId ? `sessions/${encodeURIComponent(sessionId)}/commands` : 'commands'
  const response = await fetch(`${origin}/api/v1/pi/${route}/${encodeURIComponent(name)}`, {
    method: 'POST', headers: { authorization: `Bearer ${SUBAGENT_COMPAT_AUTH_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(params),
  })
  const body = await response.json()
  assert.ok(response.ok, `${name}: ${JSON.stringify(body)}`)
  return body.data ?? body.command
}
async function screenshot(name) {
  const file = `${name}.png`
  await page.screenshot({ path: path.join(fixture.root, file), fullPage: true })
  report.screenshots.push(file)
}
async function openCompletedTask() {
  const summary = page.getByRole('button', { name: 'Subagent finished', exact: true })
  if (await summary.getAttribute('aria-expanded') === 'false') await summary.click()
  const header = page.getByRole('button', { name: /^Task(?:\s|$)/ }).filter({ has: page.locator('[class*="font-medium"]') }).first()
  if (await header.getAttribute('aria-expanded') === 'false') await header.click()
}
try {
  server = await startOmpiUiServer({ host: '127.0.0.1', port: 8800, authToken: SUBAGENT_COMPAT_AUTH_TOKEN, webRoot: path.join(repoRoot, 'packages/app/dist') }, { installSignalHandlers: false })
  // Authenticate first, then select the project in the regular UI: startup
  // consumes ?token and clears the hash too, so a combined draft URL loses dir.
  // Only the real composer creates/sends this session; no pending draft URL.
  browser = await chromium.launch({ headless: true })
  context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' })
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true })
  page = await context.newPage()
  page.setDefaultTimeout(60000)
  page.on('pageerror', error => report.pageErrors.push(String(error)))
  page.on('request', request => { if (request.method() === 'POST') report.browserRequests.push({ time: Date.now(), url: request.url(), body: request.postData() }) })
  await page.goto(`${origin}/?token=${SUBAGENT_COMPAT_AUTH_TOKEN}`)
  const modelSelector = page.getByRole('button', { name: 'Select model', exact: true })
  await until('initial model catalog ready', () => modelSelector.isEnabled())
  await page.getByRole('button', { name: 'Global', exact: true }).click()
  await page.getByRole('button', { name: 'Add project...', exact: true }).click()
  const projectDialog = page.getByRole('dialog')
  await projectDialog.getByPlaceholder('Type path...', { exact: true }).fill(fixture.structuredCwd)
  // Enter in this picker selects its highlighted child, not necessarily the
  // typed directory. The explicit footer action selects the fixture root.
  await projectDialog.getByRole('button', { name: 'Add current', exact: true }).click()
  await projectDialog.waitFor({ state: 'hidden' })
  await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('dir') === fixture.structuredCwd)
  await modelSelector.click()
  await page.locator('button[data-model-key="subagent-compat:offline"][data-focus-target="item"]').click()
  await page.getByRole('button', { name: 'Native subagent compatibility fixture', exact: true }).waitFor({ state: 'visible' })
  await screenshot('00-project-and-model-selected')
  const composer = page.getByPlaceholder(/^Reply to Agent/)
  await composer.fill('COMPAT_GUI_SPAWN')
  // The default send shortcut is Ctrl+Enter. Clicking the real Send button
  // avoids interpreting a plain Enter newline as a submitted prompt.
  const [sendResponse] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/commands/sendUserMessage')),
    page.getByRole('button', { name: 'Send message', exact: true }).click(),
  ])
  assert.ok(sendResponse.ok(), `GUI send rejected: ${await sendResponse.text()}`)
  assert.equal(sendResponse.request().postDataJSON().text, 'COMPAT_GUI_SPAWN')
  await until('native child provider gate', () => existsSync(fixture.providerEvidence) && entries(fixture.providerEvidence).some(event => event.kind === 'provider-gate-held' && event.gate === 'gui'))
  await page.waitForURL(url => /^#\/session\/(?!pending-)[^?]+/.test(url.hash))
  const parentUrl = page.url()
  const parent = { sessionId: new URL(parentUrl).hash.match(/^#\/session\/([^?]+)/)?.[1], cwd: fixture.structuredCwd }
  assert.ok(parent.sessionId, 'Sending through the composer must navigate to a persisted session')
  report.parent = parent
  const parentState = await command('state.get', {}, parent.sessionId)
  assert.equal(parentState.cwd, fixture.structuredCwd, 'GUI must create the parent in the structured fixture project')
  assert.equal(parentState.model?.provider, 'subagent-compat')
  assert.equal(parentState.model?.id, 'offline')
  report.checks.push('Regular GUI selects the structured project and fixture model, then sends one real composer prompt')
  const readChild = async () => {
    const state = await command('state.get', {}, parent.sessionId)
    return state.subagents?.find(run => run.id === 'YieldChild')
  }
  const running = await until('authoritative native running observation', async () => {
    const run = await readChild()
    return run?.activity === 'running' && run.status === 'running' && run.sessionFile ? run : undefined
  })
  report.snapshots.push({ phase: 'running', run: running })
  const slot = page.getByTestId('task-slot')
  await until('task running status', async () => await slot.getAttribute('data-status') === 'running')
  const badge = slot.getByRole('button', { name: 'task', exact: true })
  assert.match(await badge.getAttribute('class'), /bg-accent-main-100\/20/)
  assert.match(await badge.getAttribute('class'), /text-accent-main-100/)
  const leftRows = page.locator('[data-fork-depth]')
  await until('left automatically shows active child with green dot', async () => await leftRows.locator('.bg-success-100').count() > 0)
  await page.getByRole('button', { name: 'Agent directory', exact: true }).first().click()
  const active = page.getByRole('list', { name: 'Active · 1', exact: true })
  await active.waitFor({ state: 'visible' })
  assert.ok((await active.innerText()).includes('Execution running'))
  assert.equal(await active.locator('.animate-spin').count(), 1)
  await screenshot('01-running-all-surfaces')
  await active.getByRole('button').click()
  const detail = page.getByRole('region', { name: 'GUI observation child', exact: true })
  await detail.getByLabel('Execution running', { exact: true }).waitFor({ state: 'visible' })
  await screenshot('02-independent-child-running')
  report.checks.push('Native running: automatic left green dot, existing light-green task badge, active directory spinner, independent conversation running')

  // Reconnect while the child is genuinely held running; no prompt or runtime
  // creation may be caused by a page reload or read-only independent chat.
  const requestOffset = report.browserRequests.length
  const providerCount = fixture.requests.length
  const before = journalStamps(path.join(fixture.agent, 'sessions'))
  await page.reload()
  await until('running task restored after reconnect', async () => await page.getByTestId('task-slot').getAttribute('data-status') === 'running')
  await until('left child restored after reconnect', async () => await page.locator('[data-fork-depth] .bg-success-100').count() > 0)
  await screenshot('03-running-reconnected')
  assert.equal(fixture.requests.length, providerCount, 'Refresh does not start a model turn')
  assert.deepEqual(journalStamps(path.join(fixture.agent, 'sessions')), before, 'Refresh does not write native journals')
  assert.ok(!report.browserRequests.slice(requestOffset).some(request => /\/commands\/(session\.open|session\.create|prompt|sendUserMessage|subagent\.steer)$/.test(request.url)), 'Refresh only observes existing runtime')
  report.checks.push('Running browser reconnect restores observed state without native writes or new prompts')

  fixture.release('gui')
  const completed = await until('native child confirmed completed', async () => {
    const run = await readChild()
    return run?.status === 'completed' && run.activity === 'idle' && !run.pendingAsync ? run : undefined
  })
  assert.equal(completed.identityAmbiguous, false)
  report.snapshots.push({ phase: 'completed', run: completed })
  await openCompletedTask()
  await until('task completion propagated', async () => await page.getByTestId('task-slot').getAttribute('data-status') === 'completed')
  assert.match(await page.getByTestId('task-slot').getByRole('button', { name: 'task', exact: true }).getAttribute('class'), /bg-accent-secondary-100\/20/)
  await until('automatic left child removed', async () => await page.locator('[data-fork-depth]').count() === 0)
  // Independent detail tabs are not persisted; reopen via the directory.
  await page.getByRole('button', { name: 'Agent directory', exact: true }).first().click()
  const finished = page.getByRole('list', { name: 'Finished · 1', exact: true })
  await finished.waitFor({ state: 'visible' })
  assert.ok((await finished.innerText()).includes('Execution completed'))
  assert.equal(await finished.locator('.animate-spin').count(), 0)
  await screenshot('04-completed-all-surfaces')
  await finished.getByRole('button').click()
  const completedDetail = page.getByRole('region', { name: 'GUI observation child', exact: true })
  await completedDetail.getByRole('button', { name: 'Refresh task history', exact: true }).waitFor({ state: 'visible' })
  await until('independent conversation no longer running', async () => await completedDetail.getByLabel('Execution running', { exact: true }).count() === 0)
  await until('independent native child history visible', async () => (await completedDetail.innerText()).includes('COMPAT_CHILD_YIELD'))
  await screenshot('05-independent-child-completed')
  report.checks.push('Native completion: automatic left row removed, existing blue badge, finished directory, independent chat stopped and child assignment history visible')

  await until('parent quiescent before history browsing', async () => (await command('state.get', {}, parent.sessionId)).isStreaming === false)
  await sleep(1500)
  const completedBefore = journalStamps(path.join(fixture.agent, 'sessions'))
  const completedRequestCount = fixture.requests.length
  const completedOffset = report.browserRequests.length
  await openCompletedTask()
  await page.getByTestId('task-slot').getByRole('button', { name: 'task', exact: true }).click()
  await until('manual historical child selected', () => !page.url().includes(`/session/${parent.sessionId}`))
  await until('selected historical child remains in left list', async () => await page.locator('[data-fork-depth]').count() > 0)
  await screenshot('06-manual-child-history')
  await page.goto(parentUrl)
  await openCompletedTask()
  await until('parent task restored', async () => await page.getByTestId('task-slot').getAttribute('data-status') === 'completed')
  await until('unselected historical child not permanently listed', async () => await page.locator('[data-fork-depth]').count() === 0)
  await page.reload()
  await openCompletedTask()
  await until('completed task restored after reconnect', async () => await page.getByTestId('task-slot').getAttribute('data-status') === 'completed')
  await page.getByRole('button', { name: 'Agent directory', exact: true }).first().click()
  await page.getByRole('list', { name: 'Finished · 1', exact: true }).waitFor({ state: 'visible' })
  await screenshot('07-completed-reconnected')
  assert.deepEqual(journalStamps(path.join(fixture.agent, 'sessions')), completedBefore)
  assert.equal(fixture.requests.length, completedRequestCount)
  assert.ok(!report.browserRequests.slice(completedOffset).some(request => /\/commands\/(session\.open|session\.create|prompt|sendUserMessage|subagent\.steer)$/.test(request.url)))
  assert.ok(readFileSync(completed.sessionFile, 'utf8').includes('REAL_STRUCTURED_YIELD'))
  assert.equal(sha256(readFileSync(fixture.nativeBin)), fixture.nativeBinarySha256)
  assert.deepEqual(fixture.errors, [])
  assert.deepEqual(report.pageErrors, [])
  report.checks.push('Manual history remains selectable without permanently listing all history; completed browser reconnect preserves terminal outcome and journal integrity')
  report.status = 'PASS'
} catch (error) {
  report.status = 'FAIL'
  report.error = error.stack ?? String(error)
  if (page) {
    await screenshot('failure').catch(() => {})
    writeFileSync(path.join(fixture.root, 'failure.html'), await page.content().catch(() => ''))
  }
  process.exitCode = 1
} finally {
  fixture.save('gui-verification.json', { ...report, providerRequests: fixture.requests, providerErrors: fixture.errors })
  try {
    await context?.tracing.stop({ path: path.join(fixture.root, 'gui-trace.zip') })
  } finally {
    try { await browser?.close() } finally {
      try { await fixture.close() } finally { await server?.stop() }
    }
  }
  console.info(`SUBAGENT_GUI_${report.status}: ${path.join(fixture.root, 'gui-verification.json')}`)
}
