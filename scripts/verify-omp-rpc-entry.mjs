import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { OmpRpcClient, unwrapResponse } from "../packages/omp-worker/dist/omp/rpc-client.js"
import { OmpExtensionUiBridge } from "../packages/omp-worker/dist/omp/omp-extension-ui.js"

const formHtml = '<form><label>Notes <textarea name="notes">default</textarea></label><label>Count <input type="number" name="count" value="3"></label><label><input type="checkbox" name="targets" value="web" checked>Web</label><label><input type="checkbox" name="targets" value="desktop">Desktop</label></form>'

// Exercise official formDialog parsing as well as our bridge, without a model or user session.
async function verifyFormDialog(client, scenario) {
  const bridge = new OmpExtensionUiBridge()
  bridge.bind("isolated-form", response => client.writeExtensionUiResponse(response))
  let receivedForm = false
  let timer
  let onFrame
  const completed = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`HTML ask ${scenario} did not complete`)), 20_000)
    bridge.onEvent(event => {
      if (event.type !== "requested") return
      assert.equal(event.request.kind, "form")
      assert.equal(event.request.html, formHtml)
      assert.equal(bridge.listPending()[0], event.request)
      receivedForm = true
      if (scenario === "submit") bridge.respond(event.request.requestId, { data: { notes: "中文 answer", count: 7, targets: ["desktop"] } })
      if (scenario === "cancel") bridge.respond(event.request.requestId, { cancelled: true })
    })
    onFrame = frame => {
      try {
        if (frame.type !== "extension_ui_request") return
        if (frame.method === "notify" && frame.message.startsWith("FORM_RESULT:")) {
          assert.ok(receivedForm, "official form request reached the bridge")
          const result = JSON.parse(frame.message.slice("FORM_RESULT:".length))
          if (scenario === "submit") assert.deepEqual(result, { data: { notes: "中文 answer", count: 7, targets: ["desktop"] } })
          if (scenario === "cancel") assert.equal(result, null)
          if (scenario === "timeout") assert.deepEqual(result, { data: { notes: "default", count: 3, targets: ["web"] }, timedOut: true })
          assert.equal(bridge.listPending().length, 0)
          resolve()
        } else bridge.handleOmpRequest(frame)
      } catch (error) { reject(error) }
    }
    client.on("frame", onFrame)
  })
  try {
    await Promise.all([completed, client.request({ type: "prompt", message: `/ompiui-form-fixture ${scenario}` }).then(unwrapResponse)])
    console.info(`PASS: official HTML form ${scenario}, bridge lifecycle and structured response`)
  } finally {
    clearTimeout(timer)
    client.off("frame", onFrame)
    bridge.cancelAll("runtime_disposed", false)
  }
}

// 真实 OMP 入口验收：使用隔离目录和无持久化 RPC，不调用模型服务。
const root = mkdtempSync(path.join(tmpdir(), "ompiui rpc entry space-"))
const bins = process.argv.slice(2)
if (!bins.length) bins.push("omp")
try {
  for (const [index, bin] of bins.entries()) {
    const agent = path.join(root, `agent-${index}`)
    mkdirSync(agent)
    writeFileSync(path.join(agent, "models.yml"), JSON.stringify({
      providers: {
        "entry-fixture": {
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "offline-entry-fixture",
          api: "openai-completions",
          models: [{
            id: "offline", name: "Offline", reasoning: false, input: ["text"],
            contextWindow: 128000, maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }))
    writeFileSync(path.join(agent, "config.yml"), JSON.stringify({
      modelRoles: { default: "entry-fixture/offline" },
    }))
    const extension = path.join(agent, "form-fixture.mjs")
    writeFileSync(extension, `export default function (pi) {
      pi.registerCommand('ompiui-form-fixture', {
        description: 'Isolated HTML form RPC acceptance; no model call',
        handler: async (scenario, ctx) => {
          const result = await ctx.ui.formDialog(${JSON.stringify(formHtml)}, scenario.trim() === 'timeout' ? { timeout: 150 } : undefined);
          ctx.ui.notify('FORM_RESULT:' + JSON.stringify(result ?? null), 'info');
        }
      });
    }`)
    const client = new OmpRpcClient({
      cwd: root,
      bin,
      args: ["--no-session", "--extension", extension],
      env: {
        PI_CODING_AGENT_DIR: agent,
        OMP_AGENT_DIR: undefined,
        OMP_PROFILE: undefined,
        PI_PROFILE: undefined,
        PI_CODING_AGENT_SESSION_DIR: undefined,
      },
    })
    try {
      await client.waitForReady()
      unwrapResponse(await client.request({ type: "negotiate_protocol", protocolVersion: 2 }))
      const state = unwrapResponse(await client.request({ type: "get_state" }))
      assert.ok(state && typeof state === "object")
      if (process.platform === "win32") assert.match(client.proc.spawnfile, /\.exe$/i)
      console.info(`PASS: RPC ready, protocol negotiation and state via ${bin}`)
      console.info(`Direct argv command: ${JSON.stringify(client.proc.spawnargs)}`)
      for (const scenario of ["submit", "cancel", "timeout"]) await verifyFormDialog(client, scenario)
    } finally {
      await client.close()
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
