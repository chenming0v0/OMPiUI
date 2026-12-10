import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 只在 CI 中运行：使用真实 Ask 渲染器和应用样式验证交互与提交数据。
// RPC 的取消、重连另由组件和原生 RPC 的 CI 用例覆盖。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = path.join(root, 'packages/app')
const output = path.join(root, '.slim/ask-gui')
const require = createRequire(import.meta.url)
const { chromium } = require(require.resolve('playwright', { paths: [process.env.OMPIUI_PLAYWRIGHT_MODULE_DIR || root] }))
const fixture = await mkdtemp(path.join(app, 'ask-gui-'))
let server, browser, mobileContext, mobilePage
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
import { ExtensionUiDialogCard } from '../src/features/chat/ExtensionUiDialogCard'
import { HtmlAskFormFields } from '../src/features/chat/HtmlAskFormFields'
import { parseHtmlAsk, initialHtmlAskDraft, htmlAskData } from '../src/features/chat/htmlAskForm'
import { extensionUiStore } from '../src/omp/extensionUiStore'
import { ToolPartView } from '../src/features/message/parts/ToolPartView'
import { useInlineAskRequests } from '../src/features/chat/InlineAskRequests'
import { InlineAskRequestsContext } from '../src/features/chat/nativeAskContext'
import { ChatViewportProvider, useChatViewportController } from '../src/features/chat/chatViewport'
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
const richQuestions = [
  { id: 'task', header: '任务', question: '这次要做什么？当前在 dev 分支（工作区干净，最新提交是「内联原生问卷并移除重复交互」）。', options: [
    { label: '修一个具体 bug（我给现象/日志）', description: '你描述现象、会话 ID 或报错，我用 npm run diagnostics 做代码定位根因后修' },
    { label: '继续打磨原生交互对齐（问卷/工具行/状态）', description: '沿方向继续对齐官方 TUI 的行为与显示' },
    { label: '新功能 / 界面改动', description: '需要你说清目标界面、入口和验收标准' },
    { label: '审阅现有改动或提 PR', description: '我读代码，指出风险并给出修复，或者准备 dev → main 的发布流程' },
  ] },
  { id: 'scope', header: '范围', question: '改动的边界偏好？', options: [
    { label: '最小改动，只碰必要文件', description: '不做顺手重构，干净切掉旧不生效范围' },
    { label: '顺手清理相关死代码/旧路径', description: '涉及到的旧分支、兼容层、废弃再导出一起删掉' },
    { label: '允许拆成多个提交', description: '逻辑改动与清理分离，便于审阅和回滚' },
  ] },
  { id: 'verify', header: '验证', question: '验证方式（仓库规则禁止本地测试/smoke 脚本，只能靠 CI 和实际运行界面）？', options: [
    { label: '我来跑界面并提供反馈', description: '我改完说明要验证的点，你启动应用确认' },
    { label: '推送后看 CI 结果', description: '我提交并推送，读 Actions 日志确认；失败再修' },
    { label: '先只出方案，不动代码', description: '给出定位、改法和风险，等你确认再改' },
  ] },
]
const richHtml = '<form>' + richQuestions.map(q => '<fieldset><legend>' + q.header + '</legend><p>' + q.question + '</p>' + q.options.map((option, i) => '<label><input type="radio" name="' + q.id + '" value="' + i + '">' + option.label + '<small>' + option.description + '</small></label>').join('') + '</fieldset>').join('') + '</form>'
// 现场短问卷保留原始题目与选项结构。
const realHtml = '<form><p>ask 工具连通性测试。选几个选项并提交即可。</p><fieldset><legend>测试类型</legend><label><input type="radio" name="test_type" value="render" checked> 仅渲染验证</label><label><input type="radio" name="test_type" value="submit"> 完整提交流程</label><label><input type="radio" name="test_type" value="cancel"> 我点了取消</label></fieldset><fieldset><legend>收到的控件类型</legend><label><input type="checkbox" name="controls" value="radio" checked> 单选</label><label><input type="checkbox" name="controls" value="checkbox"> 复选</label><label><input type="checkbox" name="controls" value="number"> 数字输入</label><label><input type="checkbox" name="controls" value="text"> 文本输入</label></fieldset><label>数字字段测试 <input type="number" name="number_test" value="42" min="0" max="100"></label><label>文本字段测试 <input type="text" name="text_test" placeholder="随便写点什么"></label></form>'
const labelledHtml = '<form><fieldset><legend>移动端选项</legend><label for="default"><input id="default" type="radio" name="channel" value="default" checked>默认选项</label><label for="changed"><input id="changed" type="radio" name="channel" value="changed">改选此项</label></fieldset></form>'
const cardsHtml = '<form><booldeck yes="修复" no="忽略"><card name="first"><p>第一项问题</p><pre>需要保留的上下文</pre></card><card name="second"><p>第二项问题</p></card><card name="third" yes="保留" no="移除"><p>第三项问题</p></card></booldeck></form>'
const richMode = new URLSearchParams(location.search).get('rich')
const requestedStyle = new URLSearchParams(location.search).get('style')
if (requestedStyle === 'classic' || requestedStyle === 'compact') themeStore.setToolCardStyle(requestedStyle)
const requestHtml = richMode === 'real' ? realHtml : richMode === 'labels' ? labelledHtml : richMode === 'cards' ? cardsHtml : richHtml
const richRequest = { sessionId: 'rich-ask', requestId: 'rich-request', workerGeneration: 'worker-1', title: 'Ask', createdAt: new Date().toISOString(), ...(richMode === 'legacy' ? { kind: 'ask', questions: richQuestions } : { kind: 'form', html: requestHtml }) }
const richExecution = { call: { type: 'toolCall', id: 'rich-call', name: 'ask', arguments: richMode === 'legacy' ? { questions: richQuestions } : { html: requestHtml } }, isRunning: true }
const richTimeline = [{ kind: 'tool_result', entryId: 'rich-start', timestamp: Date.now(), execution: richExecution }]
function RichTool() {
  const ask = useInlineAskRequests(richRequest.sessionId, richTimeline)
  return <InlineAskRequestsContext.Provider value={ask.value}>
    <ToolPartView execution={richExecution} partKey="rich-ask" compact defaultExpanded />
    {ask.dialogs}
  </InlineAskRequestsContext.Provider>
}
function RichFixture() {
  const viewport = useChatViewportController({ sidebarExpanded: false, rightPanelOpen: false, requestedRightPanelWidth: 450 })
  return <ChatViewportProvider value={viewport.value}><main ref={viewport.surfaceRef} className="min-h-full bg-bg-100 px-6 py-12 text-text-100"><div className={richMode === 'real' ? 'mx-auto max-w-[500px]' : 'mx-auto max-w-[700px]'}><RichTool /></div></main></ChatViewportProvider>
}
const dockKind = new URLSearchParams(location.search).get('dock')
const dockCases = {
  ask: { kind: 'ask', questions: richQuestions.slice(1, 2) },
  form: { kind: 'form', html: realHtml },
  labels: { kind: 'form', html: labelledHtml },
  select: { kind: 'select', options: ['预览', '稳定'], optionDetails: [{ description: '先给体验用户试用' }], title: '选择发布通道' },
  confirm: { kind: 'confirm', title: '确认发布安排', message: '要将预览版本加入本次发布清单吗？' },
  input: { kind: 'input', title: '填写发布名称', placeholder: '输入本次发布名称' },
  editor: { kind: 'editor', title: '编辑发布说明', prefill: '预览发布' },
}
function DockFixture({ request }) {
  return <main className="flex h-dvh flex-col justify-end bg-bg-100 p-2 text-text-100">
    <div className="mx-auto w-full max-w-3xl"><ExtensionUiDialogCard request={request} /></div>
  </main>
}
const rootView = createRoot(document.getElementById('root')!)
if (dockKind) {
  const request = { sessionId: 'dock-ask', requestId: dockKind, createdAt: new Date().toISOString(), title: '提问', ...dockCases[dockKind] }
  extensionUiStore.requestOpened(request)
  rootView.render(<DockFixture request={request} />)
} else if (richMode) {
  extensionUiStore.requestOpened(richRequest)
  rootView.render(<RichFixture />)
} else {
  rootView.render(<Fixture />)
}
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
  const metrics = locator => locator.evaluate(element => {
    const { width, height } = element.getBoundingClientRect()
    return { width, height, font: parseFloat(getComputedStyle(element).fontSize) }
  })
  async function checkControl(locator, minWidth = 0) {
    const { width, height, font } = await metrics(locator)
    assert.ok(width >= minWidth && height >= 44 && font >= 16,
      `控件应达到 ${minWidth} × 44 和 16px 字号，实际为 ${width} × ${height} 和 ${font}px`)
  }
  const selectedStyle = locator => locator.evaluate(element => {
    const style = getComputedStyle(element)
    return [style.backgroundColor, style.borderColor, style.borderRadius, style.fontSize, style.padding, style.color]
  })
  assert.deepEqual(await selectedStyle(html.getByRole('button', { name: '正常回复', exact: true })), await selectedStyle(legacy.getByRole('button', { name: '正常回复', exact: true })))
  await page.screenshot({ path: path.join(output, 'basic-desktop-dark.png'), fullPage: true })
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
    await page.screenshot({ path: path.join(output, `basic-mobile-${colorScheme}.png`), fullPage: true })
  }
  // 通过完整的内联工具行验证，覆盖实际滚动、Portal 和展开状态。
  const fixtureUrl = `${server.resolvedUrls.local[0]}${path.basename(fixture)}/index.html`
  // Android UA 进入实际的移动端展开分支，所有选项都通过触摸激活。
  mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36', locale: 'zh-CN', colorScheme: 'dark' })
  mobilePage = await mobileContext.newPage()
  mobilePage.on('pageerror', error => errors.push(String(error)))
  await mobilePage.goto(`${fixtureUrl}?rich=legacy`)
  const mobileDialog = mobilePage.getByRole('dialog')
  await mobileDialog.waitFor()
  const mobileChoice = mobileDialog.getByRole('button', { name: /修一个具体 bug/ })
  await mobileChoice.tap()
  assert.equal(await mobileChoice.getAttribute('aria-pressed'), 'true', '移动端触摸应能选中 Ask 选项')
  const mobileOtherChoice = mobileDialog.getByRole('button', { name: /新功能 \/ 界面改动/ })
  await mobileOtherChoice.tap()
  assert.equal(await mobileChoice.getAttribute('aria-pressed'), 'false', '移动端单选切换应取消原选项')
  assert.equal(await mobileOtherChoice.getAttribute('aria-pressed'), 'true', '移动端触摸应选中新选项')
  await mobilePage.route('**/api/v1/pi/sessions/**/commands/respondExtensionUi', route => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"data":null}' }))
  const submitMobile = async expected => {
    const [submission] = await Promise.all([
      mobilePage.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/commands/respondExtensionUi')),
      mobilePage.getByRole('dialog').getByRole('button', { name: '提交', exact: true }).tap(),
    ])
    assert.deepEqual(submission.postDataJSON().response.data, expected)
  }
  for (const query of ['rich=labels', 'dock=labels']) {
    await mobilePage.goto(`${fixtureUrl}?${query}`)
    const dialog = mobilePage.getByRole('dialog')
    const first = dialog.getByRole('button', { name: '默认选项', exact: true })
    const changed = dialog.getByRole('button', { name: '改选此项', exact: true })
    await changed.tap()
    assert.equal(await first.getAttribute('aria-pressed'), 'false')
    assert.equal(await changed.getAttribute('aria-pressed'), 'true')
    await submitMobile({ channel: 'changed' })
  }
  for (const query of ['rich=real', 'dock=form']) {
    await mobilePage.goto(`${fixtureUrl}?${query}`)
    const dialog = mobilePage.getByRole('dialog')
    await dialog.getByRole('button', { name: '完整提交流程', exact: true }).tap()
    await dialog.getByRole('button', { name: '复选', exact: true }).tap()
    await submitMobile({ test_type: 'submit', controls: ['radio', 'checkbox'], number_test: 42, text_test: '' })
  }
  await mobilePage.goto(`${fixtureUrl}?rich=cards`)
  const firstCard = mobilePage.getByRole('group', { name: '第一项问题', exact: true })
  const secondCard = mobilePage.getByRole('group', { name: '第二项问题', exact: true })
  const thirdCard = mobilePage.getByRole('group', { name: '第三项问题', exact: true })
  const cdp = await mobileContext.newCDPSession(mobilePage)
  const swipeCard = async (card, direction) => {
    const content = card.locator('[data-ask-card-content]')
    await content.scrollIntoViewIfNeeded()
    const box = await content.boundingBox()
    assert.ok(box && box.width > 150)
    const x = box.x + box.width / 2 - direction * 50
    const y = box.y + Math.min(box.height / 2, 30)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] })
    for (const delta of [20, 50, 100]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + direction * delta, y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  await swipeCard(firstCard, 1)
  assert.equal(await firstCard.getByRole('button', { name: '修复', exact: true }).getAttribute('aria-pressed'), 'true')
  await swipeCard(secondCard, -1)
  assert.equal(await secondCard.getByRole('button', { name: '忽略', exact: true }).getAttribute('aria-pressed'), 'true')
  await thirdCard.getByRole('button', { name: '保留', exact: true }).tap()
  await thirdCard.getByRole('button', { name: /跳过/ }).tap()
  await mobilePage.screenshot({ path: path.join(output, 'booldeck-mobile-touch.png'), fullPage: true })
  await submitMobile({ first: true, second: false })
  await cdp.detach()
  await mobileContext.close()
  mobileContext = undefined
  mobilePage = undefined
  for (const mode of ['legacy', 'html']) {
    await page.setViewportSize({ width: 1000, height: 900 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto(`${fixtureUrl}?rich=${mode}`)
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    assert.equal(await page.getByRole('dialog').count(), 1)
    for (const heading of ['任务', '范围', '验证']) assert.equal(await dialog.getByText(heading, { exact: true }).count(), 1)
    const bug = dialog.getByRole('button', { name: /修一个具体 bug/ })
    const description = bug.getByText('你描述现象、会话 ID 或报错，我用 npm run diagnostics 做代码定位根因后修', { exact: true })
    await description.waitFor({ state: 'visible' })
    assert.ok((await metrics(description)).font >= 14, '选项说明应清晰可读')
    assert.ok((await metrics(dialog.getByText('改动的边界偏好？', { exact: true }))).font >= 18, '问题正文应使用问卷标题字号')
    const buttonBox = await bug.boundingBox()
    const descriptionBox = await description.boundingBox()
    assert.ok(descriptionBox.y > buttonBox.y + 10, 'option description must be below the title')
    assert.equal(await dialog.getByRole('button', { name: /其他/ }).count(), 3)
    assert.equal(await dialog.getByRole('button', { name: '提交', exact: true }).isVisible(), true)
    await page.screenshot({ path: path.join(output, `${mode}-questionnaire-desktop-dark.png`), fullPage: true })
    await bug.click()
    await dialog.getByRole('button', { name: /最小改动，只碰必要文件/ }).click()
    await dialog.getByRole('button', { name: /推送后看 CI 结果/ }).click()
    assert.equal(await dialog.getByRole('button', { name: '提交', exact: true }).isEnabled(), true)
    for (const colorScheme of ['dark', 'light']) {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      const bounds = await bug.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390, 'long option must fit the mobile viewport')
      await page.screenshot({ path: path.join(output, `${mode}-questionnaire-mobile-${colorScheme}.png`), fullPage: true })
    }
  }
  const realLayouts = []
  for (const style of ['classic', 'compact']) {
    await page.setViewportSize({ width: 1000, height: 900 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto(`${fixtureUrl}?rich=real&style=${style}`)
    const dialog = page.getByRole('dialog')
    const first = dialog.getByRole('button', { name: '仅渲染验证', exact: true })
    await first.waitFor()
    await checkControl(first, 128)
    await checkControl(dialog.getByRole('button', { name: '复选', exact: true }), 128)
    await checkControl(dialog.getByLabel('数字字段测试'))
    await checkControl(dialog.getByLabel('文本字段测试'))
    const box = await first.boundingBox()
    const heading = await dialog.getByText('测试类型', { exact: true }).evaluate(element => {
      const style = getComputedStyle(element)
      return { fontSize: parseFloat(style.fontSize), color: style.color }
    })
    assert.ok(heading.fontSize >= 18, '独立的分组标题本身就是题目')
    realLayouts.push({ width: box.width, height: box.height, heading, style: await selectedStyle(first) })
    assert.equal(await dialog.getByLabel('数字字段测试').inputValue(), '42')
    await page.screenshot({ path: path.join(output, `real-request-${style}-desktop-dark.png`), fullPage: true })
    await dialog.getByRole('button', { name: '完整提交流程', exact: true }).click()
    assert.equal(await first.getAttribute('aria-pressed'), 'false')
    assert.equal(await dialog.getByRole('button', { name: '完整提交流程', exact: true }).getAttribute('aria-pressed'), 'true')
    await dialog.getByRole('button', { name: '复选', exact: true }).click()
    assert.equal(await dialog.getByRole('button', { name: '单选', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.equal(await dialog.getByRole('button', { name: '复选', exact: true }).getAttribute('aria-pressed'), 'true')
    for (const colorScheme of ['dark', 'light']) {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      await checkControl(dialog.getByRole('button', { name: '复选', exact: true }), 128)
      await checkControl(dialog.getByRole('button', { name: '提交', exact: true }))
      await page.screenshot({ path: path.join(output, `real-request-${style}-mobile-${colorScheme}.png`), fullPage: true })
    }
  }
  assert.deepEqual(realLayouts[0], realLayouts[1], 'classic and compact must render the same pending ask')
  // 六种请求均通过实际停靠组件渲染，同时核对窄屏滚动和操作区的可用空间。
  for (const [layout, width, height] of [['desktop', 1000, 900], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: 'dark' })
    for (const kind of ['ask', 'form', 'select', 'confirm', 'input', 'editor']) {
      await page.goto(`${fixtureUrl}?dock=${kind}`)
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      const shell = page.locator('.questionnaire-dock')
      const heading = shell.getByRole('heading')
      assert.ok((await metrics(heading)).font >= 18, `${kind} 标题字号`)
      const primary = dialog.getByRole('button', { name: kind === 'confirm' ? '确认' : '提交', exact: true })
      await checkControl(primary)
      await checkControl(dialog.getByRole('button', { name: ['ask', 'form'].includes(kind) ? '跳过' : '取消', exact: true }))
      if (kind === 'select') {
        const described = dialog.getByRole('button', { name: /预览/ })
        const plain = dialog.getByRole('button', { name: '稳定', exact: true })
        await checkControl(described, 128)
        const textRow = await described.locator('.questionnaire-description').boundingBox()
        const blankRow = await plain.locator('.questionnaire-description').boundingBox()
        assert.ok(textRow && blankRow && textRow.height >= 14 && Math.abs(blankRow.height - textRow.height) < 1,
          `${layout} 的空说明应保留一行说明文字的高度`)
      }
      if (kind === 'ask' || kind === 'form') await checkControl(dialog.getByRole('button', { name: /其他/ }).first(), 128)
      if (kind === 'confirm') assert.ok((await metrics(dialog.getByText('要将预览版本加入本次发布清单吗？'))).font >= 16)
      if (kind === 'input' || kind === 'editor') await checkControl(dialog.getByRole('textbox'))
      const bounds = await shell.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `${kind} 在 ${layout} 上应能完整显示`)
      await primary.scrollIntoViewIfNeeded()
      await shell.screenshot({ path: path.join(output, `${kind}-dock-${layout}.png`) })
    }
  }
  assert.deepEqual(errors, [])
  console.log('PASS: 六种请求的大字方框、桌面与手机布局、实际短问卷、长说明、默认值、多选和自定义回答')
} finally {
  await mobilePage?.close()
  await mobileContext?.close()
  await browser?.close()
  await server?.close()
  await rm(fixture, { recursive: true, force: true })
}
