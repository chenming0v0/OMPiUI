import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// CI-only component/browser regression: real ask renderers and application CSS.
// RPC submission/cancel/reconnect remain covered by HtmlAskDialogCard and native RPC CI.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = path.join(root, 'packages/app')
const output = path.join(root, '.slim/ask-gui')
const require = createRequire(import.meta.url)
const { chromium } = require(require.resolve('playwright', { paths: [process.env.OMPIUI_PLAYWRIGHT_MODULE_DIR || root] }))
const fixture = await mkdtemp(path.join(app, 'ask-gui-'))
let server, browser
const errors = []
try {
  await mkdir(output, { recursive: true })
  await writeFile(path.join(fixture, 'index.html'), '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>')
  await writeFile(path.join(fixture, 'main.tsx'), `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import '../src/i18n'
import { themeStore } from '../src/store/themeStore'
import { NativeAskQuestion } from '../src/features/chat/NativeAskQuestion'
import { HtmlAskFormFields } from '../src/features/chat/HtmlAskFormFields'
import { parseHtmlAsk, initialHtmlAskDraft, htmlAskData } from '../src/features/chat/htmlAskForm'
themeStore.init()
const form = parseHtmlAsk('<form><p>测试 ask 工具：请填写或取消。</p><fieldset><legend>测试通道</legend><label><input type="radio" name="channel" value="ok" checked>正常回复</label><label><input type="radio" name="channel" value="cancel">取消表单</label></fieldset><label><input type="checkbox" name="extras" value="notify">同时测试多选项</label><label>数量 <input type="number" name="count" value="1" min="1"></label><label>备注 <input type="text" name="note" placeholder="可留空"></label><label>地区 <select name="region"><option value="local">本机</option><option value="remote">远程</option><option value="disabled" disabled>不可用</option></select></label></form>')
function Fixture() {
  const [drafts, setDrafts] = useState(() => initialHtmlAskDraft(form))
  const [answer, setAnswer] = useState({ id: 'legacy', selectedOptions: ['正常回复'] })
  const [custom, setCustom] = useState(false)
  return <main className="h-full overflow-auto bg-bg-100 p-6 text-text-100">
    <div className="mx-auto grid max-w-5xl gap-8 md:grid-cols-2">
      <section aria-label="旧 ask"><h1 className="mb-4">旧 ask</h1><NativeAskQuestion question={{ id: 'legacy', question: '测试通道', options: [{ label: '正常回复' }, { label: '取消表单' }] }} answer={answer} custom={custom} disabled={false} onChange={setAnswer} onCustomChange={setCustom} /></section>
      <section aria-label="HTML ask"><h1 className="mb-4">HTML ask</h1><HtmlAskFormFields form={form} drafts={drafts} disabled={false} showErrors={false} onChange={(index, draft) => setDrafts(previous => previous.map((value, position) => position === index ? draft : value))} /><output aria-label="表单数据" className="mt-6 block break-all text-xs text-text-400">{JSON.stringify(htmlAskData(form, drafts))}</output></section>
    </div>
  </main>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
`)
  server = await createServer({ root: app, configFile: path.join(app, 'vite.config.ts'), server: { host: '127.0.0.1', port: 0, strictPort: false } })
  await server.listen()
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN', colorScheme: 'dark' })
  page.on('pageerror', error => errors.push(String(error)))
  await page.goto(`${server.resolvedUrls.local[0]}${path.basename(fixture)}/index.html`)
  const html = page.getByRole('region', { name: 'HTML ask', exact: true })
  const legacy = page.getByRole('region', { name: '旧 ask', exact: true })
  await html.getByRole('button', { name: '正常回复', exact: true }).waitFor()
  assert.equal(await html.getByText('测试通道', { exact: true }).count(), 1)
  assert.equal(await html.getByText('extras', { exact: true }).count(), 0)
  assert.equal(await html.getByRole('button', { name: '不可用', exact: true }).isDisabled(), true)
  const selectedStyle = locator => locator.evaluate(element => {
    const style = getComputedStyle(element)
    return [style.backgroundColor, style.borderColor, style.borderRadius, style.fontSize, style.padding, style.color]
  })
  assert.deepEqual(await selectedStyle(html.getByRole('button', { name: '正常回复', exact: true })), await selectedStyle(legacy.getByRole('button', { name: '正常回复', exact: true })))
  await page.screenshot({ path: path.join(output, 'desktop-dark.png'), fullPage: true })
  await html.getByRole('button', { name: '取消表单', exact: true }).click()
  await html.getByRole('button', { name: '同时测试多选项', exact: true }).click()
  await html.getByRole('button', { name: '远程', exact: true }).click()
  assert.deepEqual(JSON.parse(await html.getByLabel('表单数据').innerText()), { channel: 'cancel', extras: 'notify', count: 1, note: '', region: 'remote' })
  await html.getByRole('button', { name: /其他/ }).click()
  await html.getByRole('textbox', { name: /自定义/ }).fill('自定义回复')
  assert.equal(JSON.parse(await html.getByLabel('表单数据').innerText()).channel, '自定义回复')
  for (const colorScheme of ['dark', 'light']) {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.screenshot({ path: path.join(output, `mobile-${colorScheme}.png`), fullPage: true })
  }
  assert.deepEqual(errors, [])
  console.log('PASS: shared chip appearance, HTML choice values, disabled option, custom answer, mobile layout, dark/light screenshots')
} finally {
  await browser?.close()
  await server?.close()
  await rm(fixture, { recursive: true, force: true })
}
