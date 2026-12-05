import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PROTOCOL_VERSION, type JsonObject } from "@ompiui/protocol"
import { EventHub } from "../event-hub.ts"
import { COMMAND_HANDLERS, getDriverMode, OmpExtensionUiBridge, type CommandContext } from "@ompiui/omp-worker"
import type { WorkerSession } from "./worker-client.ts"
import type { RuntimeSupervisor } from "./supervisor.ts"
import { SessionHost } from "./session-host.ts"
import type { WorkerEvent } from "@ompiui/omp-worker"

test('routes form requests, reconnect snapshots and typed data responses without rewriting field names', async t => {
  const id = 'form-transport-session'
  const ui = new OmpExtensionUiBridge()
  const responses: JsonObject[] = []
  ui.bind(id, response => responses.push(JSON.parse(JSON.stringify(response))))
  const context = { requireRuntime: () => ({ respondExtensionUi: async (requestId: string, response: JsonObject) => ui.respond(requestId, response) }) } as unknown as CommandContext
  let receive: (event: WorkerEvent) => void = () => {}
  const worker = {
    command: async (type: string, params?: JsonObject) => {
      if (type === 'state.get') return JSON.parse(JSON.stringify({ pendingExtensionUiRequests: ui.listPending() }))
      if (type === 'respondExtensionUi') return COMMAND_HANDLERS.respondExtensionUi!(context, params ?? {})
      return {}
    },
    getSessionId: () => id, getSessionFile: () => undefined, getCwd: () => '.',
    onEvent: (listener: typeof receive) => { receive = listener; return () => {} },
    onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = { onEvent: () => () => {}, open: async () => worker } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)
  const unsubscribe = ui.onEvent(event => receive({ kind: 'event', generation: 'worker-1', sessionId: id, channel: 'extension.ui', event: JSON.parse(JSON.stringify(event)) }))
  t.after(() => { unsubscribe(); ui.cancelAll('runtime_disposed'); host.dispose() })
  await host.openSession('.')
  const stream = { kind: 'session' as const, id }
  const start = hub.getCursor(stream)
  ui.handleOmpRequest(JSON.parse('{"type":"extension_ui_request","id":"1234567890123456","method":"form","html":"<input name=\\"__proto__\\"><input name=\\"constructor\\"><input type=\\"number\\" name=\\"toString\\">","timeout":60000}'))
  const snapshot = await host.sessionQuery(id, 'state.get') as JsonObject
  assert.deepEqual(snapshot.pendingExtensionUiRequests, ui.listPending())
  assert.ok(snapshot.pendingExtensionUiCursor)
  const opened = hub.replaySince(stream, start).events.filter(event => event.channel === 'extension.ui')
  assert.deepEqual(opened.map(event => event.payload), [{ type: 'requested', request: ui.listPending()[0] }])
  const requestId = '1234567890123456'
  await assert.rejects(Promise.resolve(host.executeSessionCommand(id, 'respondExtensionUi', { requestId, response: { data: { invalid: true } } })), { code: 'INVALID_REQUEST' })
  assert.equal(ui.listPending().length, 1)
  assert.equal(responses.length, 0)
  const data = JSON.parse('{"__proto__":"kept","constructor":["one","two"],"toString":2}') as JsonObject
  const params = JSON.parse(JSON.stringify({ requestId, response: { responseId: 'web-response', data } })) as JsonObject
  await host.executeSessionCommand(id, 'respondExtensionUi', params)
  assert.deepEqual(responses, [{ type: 'extension_ui_response', id: requestId, data }])
  assert.equal(Object.hasOwn(responses[0]!.data as JsonObject, '__proto__'), true)
  assert.deepEqual((await host.sessionQuery(id, 'state.get') as JsonObject).pendingExtensionUiRequests, [])
  await assert.rejects(Promise.resolve(host.executeSessionCommand(id, 'respondExtensionUi', params)), { code: 'EXTENSION_UI_CANCELLED' })
  assert.equal(responses.length, 1)
  const settled = hub.replaySince(stream, start).events.filter(event => event.channel === 'extension.ui' && (event.payload as JsonObject).type === 'settled')
  assert.equal(settled.length, 1)
})

test('global settings writes broadcast only after successful catalog completion', async t => {
  let fail = false
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async () => { if (fail) throw new Error('write rejected'); return { saved: true } },
  } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)
  const events: string[] = []
  const unsubscribe = hub.subscribe(event => {
    if (event.channel === 'settings.updated') {
      assert.deepEqual(event.stream, { kind: 'server', id: 'server' })
      events.push(String((event.payload as JsonObject).command))
    }
  })
  t.after(() => { unsubscribe(); host.dispose() })
  const setters: Array<[string, JsonObject]> = [
    ['settings.patch', { cwd: '.', patch: {} }], ['modelRoles.set', { roles: {} }],
    ['title.settings.set', { forkPrompt: 'fork', tinyPrompt: 'tiny', cardPrompt: 'card' }],
    ['preview.settings.set', { subagentThinking: false }],
  ]
  for (const [name, params] of setters) await host.executeGlobalCommand(name, params)
  assert.deepEqual(events, setters.map(([name]) => name))
  for (const [name, params] of setters) {
    fail = true
    await assert.rejects(host.executeGlobalCommand(name, params), /write rejected/)
    fail = false
  }
  await host.executeGlobalCommand('settings.get', { cwd: '.' })
  await host.executeGlobalCommand('modelRoles.get')
  await host.executeGlobalCommand('title.settings.get')
  await host.executeGlobalCommand('preview.settings.get')
  assert.deepEqual(events, setters.map(([name]) => name), 'gets and rejected writes do not invalidate other clients')
})

test("unattributed extension errors go only to the server stream, not the currently attached session", t => {
  let receive!: (event: WorkerEvent) => void
  const supervisor = { onEvent: (listener: (event: WorkerEvent) => void) => { receive = listener; return () => {} } } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)
  t.after(() => host.dispose())
  const server = { kind: "server" as const, id: "server" }
  const session = { kind: "session" as const, id: "new-session" }
  const start = hub.getCursor(server)
  const sessionStart = hub.getCursor(session)
  const frame = { type: "extension_error", extensionPath: "<timer>", event: "timeout_callback", error: "original error\nlast line\n" }
  receive({ kind: "event", channel: "omp.extension_error", generation: "worker", runtimeId: "runtime", event: frame })
  const events = hub.replaySince(server, start).events
  assert.deepEqual(events.map(event => event.channel), ['ui.history', 'omp.extension_error'])
  assert.deepEqual(events[1]?.payload, { workerGeneration: 'worker', runtimeId: 'runtime', frame, sharedHistory: true })
  assert.deepEqual(host.uiHistory.read({ kind: 'diagnostics' }).map(entry => entry.message), [frame.error])
  assert.equal(hub.replaySince(session, sessionStart).events.length, 0)
})

test("relocation rejects immediate submissions before worker capacity and preserves Stop and other sessions", async t => {
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "mock"
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const commands: Array<{ sessionId: string; type: string }> = []
  const worker = (sessionId: string) => ({
    command: async (type: string) => {
      commands.push({ sessionId, type })
      if (type === "moveSession") {
        entered.resolve()
        await release.promise
        throw Object.assign(new Error("Owned move rejected"), { code: "SESSION_BUSY" })
      }
      return {}
    },
    getSessionId: () => sessionId, getSessionFile: () => undefined, getCwd: () => ".",
    onEvent: () => () => {}, onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  }) as unknown as WorkerSession
  let opens = 0
  const supervisor = { onEvent: () => () => {}, open: async () => worker(`move-host-${++opens}`) } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
  })
  await host.openSession(".")
  await host.openSession(join(tmpdir(), "other-move-host"))
  const move = await host.submitSessionCommand("move-host-1", { id: randomUUID(), type: "moveSession", params: { path: "." } })
  const rejectedMove = assert.rejects(move.promise, { code: "SESSION_BUSY" })
  await entered.promise
  const count = commands.length
  for (const type of ["sendUserMessage", "steer", "followUp", "abortAndPrompt"]) {
    await assert.rejects(Promise.resolve(host.executeSessionCommand("move-host-1", type, { text: "keep draft" })), { code: "SESSION_BUSY" })
  }
  assert.equal(commands.length, count)
  await host.executeSessionCommand("move-host-1", "abort")
  await host.executeSessionCommand("move-host-2", "sendUserMessage", { text: "unrelated session" })
  assert.deepEqual(commands.slice(count), [
    { sessionId: "move-host-1", type: "abort" }, { sessionId: "move-host-2", type: "sendUserMessage" },
  ])
  release.resolve()
  await rejectedMove
  await host.executeSessionCommand("move-host-1", "sendUserMessage", { text: "source retry" })
  assert.equal(commands.at(-1)?.type, "sendUserMessage")
})

test("attached previews forward sync cursors and reject excessive page limits before querying", async t => {
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "mock"
  const commands: Array<{ type: string; params?: JsonObject }> = []
  const worker = {
    command: async (type: string, params?: JsonObject) => { commands.push({ type, params }); return {} },
    getSessionId: () => "preview-test",
    getSessionFile: () => undefined,
    getCwd: () => ".",
    onEvent: () => () => {}, onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = { onEvent: () => () => {}, open: async () => worker } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
  })
  await host.openSession(".")
  commands.length = 0
  await host.executeGlobalCommand("session.preview", { sessionId: "preview-test", syncCursor: "baseline", beforeId: "entry", limit: 100 })
  assert.deepEqual(commands.find(command => command.type === "branch.get")?.params,
    { limit: 100, syncCursor: "baseline", beforeId: "entry" })
  const count = commands.length
  await assert.rejects(host.executeGlobalCommand("session.preview", { sessionId: "preview-test", limit: 201 }), { code: "INVALID_REQUEST" })
  assert.equal(commands.length, count)
})

test("viewing an OMP terminal history and syncing a draft never opens a writer", async t => {
  const file = join(tmpdir(), `ompiui-preview-${randomUUID()}.jsonl`)
  const bytes = '{"type":"session","id":"terminal-session"}\n{"type":"message","id":"latest-tui-answer"}\n'
  writeFileSync(file, bytes)
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "omp"
  let opens = 0
  const supervisor = {
    onEvent: () => () => {},
    open: async () => { opens++; throw new Error("Browsing must not start a writer") },
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "terminal-session", cwd: ".", sessionFile: file }
      if (type === "session.read") return { diskPreview: true, readOnly: false }
      throw new Error(`Unexpected catalog command ${type}`)
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
    rmSync(file, { force: true })
  })
  assert.equal((await host.openSession(".", file)).sessionId, "terminal-session")
  await host.sessionQuery("terminal-session", "state.get")
  await host.sessionQuery("terminal-session", "branch.get")
  await host.sessionQuery("terminal-session", "entries.get")
  await host.sessionQuery("terminal-session", "entry.get", { entryId: "latest-tui-answer", offset: 0 });
  await host.sessionQuery("terminal-session", "tree.get")
  await host.sessionQuery("terminal-session", "skills.list")
  await host.sessionQuery("terminal-session", "skills.get", { name: "example", filePath: "example/SKILL.md" })
  await host.sessionQuery("terminal-session", "controls.get")
  await host.sessionQuery("terminal-session", "toolOutput.get", { artifactId: "3", offset: 0 })
  await host.sessionQuery("terminal-session", "subagent.messages", { sessionFile: file })
  await host.sessionQuery("terminal-session", "subagent.messages", {
    sessionFile: file, fromByte: 0, sync: { version: 1, knownBlocks: [] },
  })
  await assert.rejects(Promise.resolve(host.executeSessionCommand('terminal-session', 'subagent.steer', {
    subagentId: 'child', message: 'do not revive the parent', sessionFile: file,
  })), /Subagent not running: child/)
  await host.sessionQuery("terminal-session", "setExtensionEditorState", { text: "draft" })
  const draft = await host.executeSessionCommand("terminal-session", "composerDraft.set", {
    baseVersion: null, text: "shared without a runtime", delivery: "steer",
  }) as JsonObject
  assert.equal((await host.executeSessionCommand("terminal-session", "composerDraft.get") as JsonObject).version, draft.version)
  assert.equal(opens, 0)
  assert.equal(readFileSync(file, "utf8"), bytes)
  writeFileSync(file, `${bytes}{"type":"message","id":"another-tui-answer"}\n`)
  await host.openSession(".", file)
  assert.match(readFileSync(file, "utf8"), /another-tui-answer/)
  assert.equal(opens, 0)
})

test('draft acceptance and extension prefills share one authority without replaying a stale mirror', async t => {
  let receive!: (event: WorkerEvent) => void
  let editorText: string | undefined
  const admitted = Promise.withResolvers<void>()
  const sending = Promise.withResolvers<void>()
  const id = 'shared-draft-test'
  const worker = {
    command: async (type: string, params?: JsonObject) => {
      if (type === 'state.get') return { pendingExtensionUiRequests: [], extensionEditorText: editorText }
      if (type === 'sendUserMessage') {
        assert.equal(params?.composerDraftVersion, undefined, 'host version must not go to native RPC')
        sending.resolve()
        await admitted.promise
      }
      return undefined
    },
    getSessionId: () => id, getSessionFile: () => undefined, getCwd: () => '.',
    onEvent: (fn: typeof receive) => { receive = fn; return () => {} },
    onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = { onEvent: () => () => {}, open: async () => worker } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => host.dispose())
  editorText = 'before attach'
  await host.openSession('.')
  const read = async () => await host.executeSessionCommand(id, 'composerDraft.get') as JsonObject
  const write = async (body: JsonObject) => await host.executeSessionCommand(id, 'composerDraft.set', body) as JsonObject
  const first = await read()
  assert.equal(first.text, 'before attach')
  const send = host.executeSessionCommand(id, 'sendUserMessage', { text: first.text, composerDraftVersion: first.version })
  await sending.promise
  const newer = await write({ baseVersion: first.version, text: 'new other-tab edit', attachments: [], delivery: 'followUp' })
  admitted.resolve()
  await send
  assert.equal((await read()).version, newer.version)
  await host.executeSessionCommand(id, 'sendUserMessage', { text: 'new other-tab edit', composerDraftVersion: newer.version })
  assert.equal((await read()).text, '')
  await host.sessionQuery(id, 'state.get')
  assert.equal((await read()).text, '', 'old prefill must not return after acceptance')
  const late = await write({ baseVersion: newer.version, text: 'typed during send', attachments: [], delivery: 'steer' })
  assert.equal(late.applied, true)
  assert.equal((await read()).text, 'typed during send')
  const editor = (text: string) => receive({ kind: 'event', generation: 'g', sessionId: id, channel: 'extension.ui', event: { type: 'editor', command: { kind: 'set', text } } })
  editor('extension prefill')
  assert.equal((await read()).text, 'extension prefill')
  editor('')
  assert.equal((await read()).text, '')
  assert.equal((await write({ baseVersion: late.version, text: 'late mirror', delivery: 'steer' })).applied, false)
})

test("background job queries on a previewed OMP session never open a writer", async t => {
  const file = join(tmpdir(), `ompiui-jobs-${randomUUID()}.jsonl`)
  writeFileSync(file, '{"type":"session","id":"terminal-session"}\n')
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "omp"
  let opens = 0
  const supervisor = {
    onEvent: () => () => {},
    open: async () => { opens++; throw new Error("Background job queries must not start a writer") },
    catalogCommand: async (type: string, params?: JsonObject) => {
      if (type === "session.findByFile") return { id: "terminal-session", cwd: ".", sessionFile: file }
      if (type === "session.read" && params?.query === "state.get") return { diskPreview: true, readOnly: false }
      throw new Error(`Unexpected catalog command ${type}`)
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
    rmSync(file, { force: true })
  })
  await host.openSession(".", file)
  await assert.rejects(host.sessionQuery("terminal-session", "asyncJobs.get"), { code: "CAPABILITY_DISABLED" })
  await assert.rejects(host.sessionQuery("terminal-session", "asyncJobs.inspect", { jobId: "bg_1" }), { code: "CAPABILITY_DISABLED" })
  assert.equal(opens, 0)
})

test("explicit management initialization restores a cold session without sending a prompt", async t => {
  const file = join(tmpdir(), `ompiui-initialize-${randomUUID()}.jsonl`)
  writeFileSync(file, '{"type":"session","id":"management-session"}\n')
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "omp"
  const commands: string[] = []
  let opens = 0
  const worker = {
    command: async (type: string) => { commands.push(type); return { sessionId: "management-session", isStreaming: false } },
    getSessionId: () => "management-session", getSessionFile: () => file, getCwd: () => ".",
    onEvent: () => () => {}, onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {}, open: async () => { opens++; return worker },
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "management-session", cwd: ".", sessionFile: file }
      if (type === "session.listAll") return [{ id: "management-session", cwd: ".", path: file }]
      if (type === "session.read") return { source: "configuration", compaction: { autoEnabled: false } }
      throw new Error(`Unexpected catalog command ${type}`)
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
    rmSync(file, { force: true })
  })
  await host.openSession(".", file)
  await host.executeSessionCommand("management-session", "controls.get")
  assert.equal(opens, 0)
  await host.executeSessionCommand("management-session", "session.initialize")
  assert.equal(opens, 1)
  assert.ok(commands.every(type => type === "state.get"))
  await host.executeSessionCommand("management-session", "controls.get")
  assert.equal(commands.at(-1), "state.get")
  assert.equal(opens, 1)
})

test("an explicit message attaches a previewed OMP session using its latest history", async t => {
  const file = join(tmpdir(), `ompiui-send-${randomUUID()}.jsonl`)
  const bytes = '{"type":"session","id":"terminal-session"}\n'
  writeFileSync(file, bytes)
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "omp"
  const commands: string[] = []
  let openedBytes: string | undefined
  let opens = 0
  const worker = {
    command: async (type: string) => { commands.push(type); return {} },
    getSessionId: () => "terminal-session",
    getSessionFile: () => file,
    getCwd: () => ".",
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    open: async (_cwd: string, sessionFile: string) => {
      assert.equal(sessionFile, file)
      opens++
      openedBytes = readFileSync(file, "utf8")
      return worker
    },
    catalogCommand: async (type: string, params?: JsonObject) => {
      if (type === "session.findByFile") return { id: "terminal-session", cwd: ".", sessionFile: file }
      if (type === "session.read") {
        assert.equal(params?.query, "state.get")
        return { diskPreview: true, readOnly: false }
      }
      if (type === "session.listAll") return [{ id: "terminal-session", cwd: ".", path: file }]
      throw new Error(`Unexpected catalog command ${type}`)
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
    rmSync(file, { force: true })
  })
  await host.openSession(".", file)
  await host.sessionQuery("terminal-session", "setExtensionEditorState", { text: "draft" })
  assert.equal(opens, 0)
  // 模拟浏览期间官方终端新增记录，主动发送时必须读取最新版原文件。
  const latest = `${bytes}{"type":"message","id":"latest-tui-answer"}\n`
  writeFileSync(file, latest)
  await host.sessionQuery("terminal-session", "sendUserMessage", { text: "continue" })
  assert.equal(opens, 1)
  assert.equal(openedBytes, latest)
  assert.deepEqual(commands, ["state.get", "sendUserMessage"])
})

test("SessionHost notifies the session list when sessions materialize, are renamed, or are updated on disk", async () => {
  const sessionFile = join(tmpdir(), `piui-session-host-${randomUUID()}.jsonl`)
  type TestEvent = { channel: string; head?: unknown; summaryChanged?: boolean; event?: { type?: string; title?: string }; meta?: unknown }
  let emitEvent!: (event: TestEvent) => void
  process.env.OMPIUI_DRIVER = "mock"
  const worker = {
    command: async () => ({}),
    getSessionId: () => "session-1",
    getSessionFile: () => sessionFile,
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: (listener: (event: { channel: string; head?: unknown; event?: { type?: string; title?: string }; meta?: unknown }) => void) => {
      emitEvent = listener
      return () => {}
    },
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string, params?: JsonObject) => {
      if (type === "session.findByFile") return { id: "session-1", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => worker,
  } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)

  const updated: unknown[] = []
  const off = hub.subscribe(event => {
    if (event.channel === "sessions.updated") updated.push(event.payload)
  })

  await host.openSession(".", sessionFile)
  // attach 会发一条 attached；清掉，只观察 head 推进的通知
  updated.length = 0
  // head 但文件未落盘（setSessionName 等只改内存）：不是 materialized，
  // 列表磁盘扫描看不到它——不能广播，否则前端重拉后列表永远不出现。
  emitEvent({ channel: "session.head", head: { revision: 1, entryCount: 1 } })
  assert.equal(updated.length, 0)

  // 文件首次落盘 + head：materialized 必发（列表可扫到）
  writeFileSync(sessionFile, '{"type":"session","version":1}\n')
  emitEvent({ channel: "session.head", head: { revision: 2, entryCount: 2 } })
  assert.equal(updated.length, 1)
  assert.deepEqual(updated[0], {
    sessionId: "session-1",
    materialized: true,
  })

  emitEvent({
    channel: "pi.event",
    event: { type: "session_info_update", title: "Renamed title" },
    meta: { epoch: "test", sequence: 1 },
  })
  assert.equal(updated.length, 2)
  assert.deepEqual(updated[1], { sessionId: "session-1", updated: true })

  // A pure head movement is not a change to the list summary.
  emitEvent({ channel: "session.head", head: { revision: 3 } })
  assert.equal(updated.length, 2)
  // The worker observed a durable update and invalidated its list cache.
  emitEvent({ channel: "session.head", head: { revision: 4, entryCount: 4 }, summaryChanged: true })
  assert.deepEqual(updated[2], { sessionId: "session-1", updated: true })

  const emitPi = (sequence: number, event: JsonObject) => emitEvent({ channel: 'pi.event', event, meta: { epoch: 'test', sequence } })
  emitPi(2, { type: 'agent_start' })
  emitPi(3, { type: 'agent_end', isTerminal: false, awaitingAsyncWork: true })
  assert.deepEqual(host.uiHistory.read({ kind: 'notifications' }), [])
  emitPi(4, { type: 'agent_settled' })
  emitPi(4, { type: 'agent_settled' })
  assert.equal(host.uiHistory.read({ kind: 'notifications' }).length, 1)
  const output = { type: 'command_output', text: 'first line\nlast line\n' }
  emitPi(5, output)
  emitPi(5, output)
  assert.deepEqual(host.uiHistory.read({ kind: 'feedback', sessionId: 'session-1' }).map(entry => entry.message), [output.text])

  delete process.env.OMPIUI_DRIVER
  off()
  host.dispose()
  rmSync(sessionFile, { force: true })
})

test("SessionHost publishes cold session deletion only after catalog success", async t => {
  const hub = new EventHub()
  const updated: unknown[] = []
  const sessionFile = join(tmpdir(), "cold-session.jsonl")
  let shouldFail = true
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      assert.equal(type, "session.delete")
      if (shouldFail) throw new Error("unlink failed")
      return { sessionFile, sessionId: "cold-session" }
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, hub)
  const off = hub.subscribe(event => {
    if (event.channel === "sessions.updated") updated.push(event.payload)
  })
  t.after(() => { off(); return host.dispose() })
  await assert.rejects(host.executeGlobalCommand("session.delete", { cwd: ".", sessionFile }), /unlink failed/)
  assert.deepEqual(updated, [])
  shouldFail = false
  await host.executeGlobalCommand("session.delete", { cwd: ".", sessionFile })
  assert.deepEqual(updated, [{ sessionFile, sessionId: "cold-session", deleted: true }])
})

test("SessionHost rejects reopening a runtime while it is closing", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  let releaseAbort!: () => void
  let opens = 0
  const worker = {
    command: async (type: string) => {
      if (type === "abort") return new Promise<void>(resolve => { releaseAbort = resolve })
      return {}
    },
    getSessionId: () => "session-1",
    getSessionFile: () => "session-1.jsonl",
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "session-1", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => {
      opens += 1
      return worker
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())

  await host.openSession(".", "session-1.jsonl")
  const closing = host.closeSession("session-1")
  await assert.rejects(host.openSession(".", "session-1.jsonl"), { code: "RUNTIME_CLOSING" })

  releaseAbort()
  await closing
  await host.openSession(".", "session-1.jsonl")
  assert.equal(opens, 2)
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost retries a busy session.open attach", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  let opens = 0
  const worker = {
    command: async () => ({}),
    getSessionId: () => "session-1",
    getSessionFile: () => "session-1.jsonl",
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "session-1", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => {
      opens += 1
      if (opens === 1) throw Object.assign(new Error("lock is busy"), { code: "SESSION_BUSY" })
      return worker
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())

  const opened = await host.openSession(".", "session-1.jsonl")
  assert.equal(opened.sessionId, "session-1")
  assert.equal(opens, 2)
  host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost reuses an idle runtime for a session switch", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  let opens = 0
  const worker = {
    command: async (type: string) => {
      if (type === "switchSession") {
        return {
          operation: "switch",
          sourceSessionId: "session-1",
          targetSessionId: "session-2",
          targetSessionFile: "session-2.jsonl",
          targetCwd: ".",
          cancelled: false,
        }
      }
      if (type === "state.get") return { sessionId: "session-2" }
      return {}
    },
    getSessionId: () => "session-1",
    getSessionFile: () => "session-1.jsonl",
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "session-2", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => {
      opens += 1
      return worker
    },
    replaceRuntimeLease: async () => {},
  } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)

  const updated: unknown[] = []
  const off = hub.subscribe(event => {
    if (event.channel === "sessions.updated") updated.push(event.payload)
  })

  await host.openSession(".", "session-1.jsonl")
  const opened = await host.openSession(".", "session-2.jsonl", undefined, "session-1")
  off()

  assert.equal(opens, 1)
  assert.equal(opened.sessionId, "session-2")
  assert.equal(host.getAttached("session-1"), undefined)
  assert.equal(host.getAttached("session-2")?.sessionFile, "session-2.jsonl")

  // runtime 复用必须带 reason 标记——前端据此跳过 pane remap（分屏隔离）
  const replaced = updated.find(p => (p as { replaced?: boolean }).replaced === true)
  assert.ok(replaced, "expected a sessions.updated replaced event")
  assert.deepEqual(replaced, {
    replaced: true,
    sourceSessionId: "session-1",
    targetSessionId: "session-2",
    targetSessionFile: "session-2.jsonl",
    targetCwd: ".",
    reason: "runtime-reuse",
  })
  delete process.env.OMPIUI_DRIVER
  host.dispose()
})

test("SessionHost routes extension commands by name through the runtime registry", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  const executed: Array<{ type: string; params?: unknown }> = []
  const worker = {
    command: async (type: string, params?: unknown) => {
      if (type === "registry.get") {
        return {
          sdkVersion: "18.9.1",
          tools: [],
          activeTools: [],
          commands: [{ name: "my-ext-command", description: "extension command" }],
          extensions: [],
          eventHandlers: [],
        }
      }
      if (type === "state.get") return {}
      executed.push({ type, params })
      return { ok: true }
    },
    getSessionId: () => "session-1",
    getSessionFile: () => "session-1.jsonl",
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "session-1", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => worker,
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  await host.openSession(".", "session-1.jsonl")

  const submitted = await host.executeSessionCommand("session-1", "my-ext-command", { args: "hello" }) as { promise: Promise<unknown> }
  await submitted.promise
  assert.deepEqual(executed, [{ type: "my-ext-command", params: { args: "hello" } }])

  // 注册表里没有的命令仍然响亮 404，不落到 worker。
  await assert.rejects(
    async () => { await host.executeSessionCommand("session-1", "does.not.exist") },
    { code: "UNKNOWN_COMMAND" },
  )
  assert.deepEqual(executed, [{ type: "my-ext-command", params: { args: "hello" } }])
  host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost rejects unknown session commands on a cold session without spawning a worker", async () => {
  let opens = 0
  const supervisor = {
    onEvent: () => () => {},
    open: async () => {
      opens += 1
      throw new Error("should not spawn")
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())

  await assert.rejects(
    async () => { await host.executeSessionCommand("cold-session", "my-ext-command") },
    { code: "UNKNOWN_COMMAND" },
  )
  assert.equal(opens, 0)
  host.dispose()
})

test("SessionHost validates extension tool arguments against Pi's own tool schema", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  const executed: Array<{ type: string; params?: unknown }> = []
  const worker = {
    command: async (type: string, params?: unknown) => {
      if (type === "registry.get") {
        return {
          sdkVersion: "18.9.1",
          tools: [{
            name: "my-tool",
            description: "extension tool",
            parameters: {
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
              additionalProperties: false,
            },
          }],
          activeTools: [],
          commands: [],
          extensions: [],
          eventHandlers: [],
        }
      }
      if (type === "state.get") return {}
      executed.push({ type, params })
      return { ok: true }
    },
    getSessionId: () => "session-1",
    getSessionFile: () => "session-1.jsonl",
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "session-1", cwd: "." }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => worker,
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  await host.openSession(".", "session-1.jsonl")

  // 畸形入参：schema 来自 Pi 的工具定义，在 HTTP 边界响亮 400。
  await assert.rejects(
    async () => { await host.executeSessionCommand("session-1", "my-tool", { value: 42 }) },
    { code: "INVALID_REQUEST" },
  )
  assert.deepEqual(executed, [])

  const submitted = await host.executeSessionCommand("session-1", "my-tool", { value: "ok" }) as { promise: Promise<unknown> }
  await submitted.promise
  assert.deepEqual(executed, [{ type: "my-tool", params: { value: "ok" } }])
  host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost reaps an idle runtime without prewarming", async () => {
  process.env.OMPIUI_DRIVER = "mock"
  let prewarmed = 0
  const worker = {
    command: async (type: string) => type === "state.get" ? { sessionId: "idle-session", isIdle: true, isSettled: true, isStreaming: false } : {},
    getSessionId: () => "idle-session",
    getSessionFile: () => "idle-session.jsonl",
    getCwd: () => "/workspace",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {
      // 句柄 dispose = session.close（关 runtime，不杀进程）
    },
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "idle-session", cwd: "/workspace" }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => worker,
    prewarm: async () => {
      prewarmed += 1
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  await host.openSession("/workspace", "idle-session.jsonl")

  // 把 lastAccess 改成过去，让 reaper 判定该会话空闲
  const lastAccess = (host as unknown as { lastAccess: Map<string, number> }).lastAccess
  lastAccess.set("idle-session", Date.now() - 10 * 60_000)

  try {
    // reaper 每 30s 跑一次，直接触发内部回收逻辑
    const reap = (host as unknown as { reapIdleRuntimes(): Promise<void> }).reapIdleRuntimes
    await reap.call(host)
  } finally {
    delete process.env.OMPIUI_SESSION_IDLE_TTL_MS
  }

  assert.equal(host.getAttached("idle-session"), undefined)
  // 单共享进程架构：回收后不再补预热（worker 常驻，无需预热进程）
  assert.equal(prewarmed, 0)
  host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost piRegistry falls back to the static snapshot while the worker is booting", async () => {
  let catalogCalled = false
  const supervisor = {
    onEvent: () => () => {},
    peekCatalogHandshake: async () => undefined,
    catalogCommand: async () => {
      catalogCalled = true
      throw new Error("worker must not be queried before it is ready")
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  try {
    const registry = await host.piRegistry()
    assert.equal(catalogCalled, false)
    assert.equal(registry.driver, getDriverMode())
    const names = new Set([
      ...registry.globalCommands.map(command => command.name),
      ...registry.sessionCommands.map(command => command.name),
    ])
    // server 注入的能力 + 静态命令表的核心命令必须都在
    for (const required of ["session.open", "session.attached", "session.listAll", "state.get", "prompt", "abort", "registry.get", "registry.describe"]) {
      assert.ok(names.has(required), `missing capability: ${required}`)
    }
  } finally {
    host.dispose()
  }
})

test("SessionHost piRegistry uses the worker snapshot once the handshake is ready", async () => {
  const supervisor = {
    onEvent: () => () => {},
    peekCatalogHandshake: async () => ({ ompVersion: "18.9.1" }),
    catalogCommand: async (type: string) => {
      assert.equal(type, "registry.describe")
      return {
        protocolVersion: PROTOCOL_VERSION,
        revision: 7,
        sdkVersion: "18.9.1",
        driver: "omp",
        globalCommands: [{ name: "registry.describe", scope: "global", source: "ompiui-adapter", description: "", paramsSchema: { type: "object" }, queue: "immediate" }],
        sessionCommands: [],
      }
    },
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  try {
    const registry = await host.piRegistry()
    assert.equal(registry.revision, 7)
    // server 能力仍合并进来
    assert.ok(registry.globalCommands.some(command => command.name === "session.open"))
    assert.ok(registry.sessionCommands.some(command => command.name === "session.close"))
  } finally {
    host.dispose()
  }
})

test("SessionHost mirrors detached subagent registry frames to the server stream", async () => {
  let emitEvent!: (event: { channel: string; event?: unknown }) => void
  const worker = {
    command: async () => ({}),
    getSessionId: () => "session-1",
    getSessionFile: () => undefined,
    getCwd: () => ".",
    updateSessionIdentity: () => {},
    onEvent: (listener: (event: { channel: string; event?: unknown }) => void) => {
      emitEvent = listener
      return () => {}
    },
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    open: async () => worker,
  } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)

  const sessionStream: unknown[] = []
  const serverStream: unknown[] = []
  const off = hub.subscribe(event => {
    if (event.channel !== "omp.subagent") return
    if (event.stream.kind === "session") sessionStream.push(event.payload)
    if (event.stream.kind === "server") serverStream.push(event.payload)
  })

  await host.openSession(".", undefined)

  // lifecycle/progress 注册帧 → 会话流 + server 流镜像（带 sessionId）
  const lifecycleEvent = { kind: "lifecycle", payload: { id: "sa-1", detached: true, status: "started", agent: "task", index: 0 } }
  emitEvent({ channel: "omp.subagent", event: lifecycleEvent })
  assert.equal(sessionStream.length, 1)
  assert.equal(serverStream.length, 1)
  assert.deepEqual(serverStream[0], { ...lifecycleEvent, sessionId: "session-1" })

  // 转录帧体量大：只进会话流，不镜像
  emitEvent({ channel: "omp.subagent", event: { kind: "event", payload: { id: "sa-1", event: { type: "message_end" } } } })
  assert.equal(sessionStream.length, 2)
  assert.equal(serverStream.length, 1)

  off()
  await host.dispose()
})

// ============================================
// 空闲回收：判据问不到答案时绝不回收
// ============================================

// 回归：state.get 失败被当作空闲，正在跑长命令的 runtime 直接被 dispose——
// OMP 落盘 session_exit(dispose) 并把在途工具写成 "Command aborted"，用户看到
// 整条回合突然重置且不再继续，而模型从没拿到那次工具结果。
async function reaperFixture() {
  process.env.OMPIUI_DRIVER = "mock"
  let disposed = 0
  // openSession 本身也会走一次 state.get，回收判据的答复在会话打开后再注入
  let stateGet: () => Promise<JsonObject> = async () => ({ sessionId: "reap-session" })
  const worker = {
    command: async (type: string) => type === "state.get" ? stateGet() : {},
    getSessionId: () => "reap-session",
    getSessionFile: () => "reap-session.jsonl",
    getCwd: () => "/workspace",
    updateSessionIdentity: () => {},
    onEvent: () => () => {},
    onCrash: () => () => {},
    onClose: () => () => {},
    dispose: async () => { disposed += 1 },
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {},
    catalogCommand: async (type: string) => {
      if (type === "session.findByFile") return { id: "reap-session", cwd: "/workspace" }
      if (type === "session.preview") return { state: null }
      return { entries: [] }
    },
    open: async () => worker,
  } as unknown as RuntimeSupervisor
  const host = new SessionHost(supervisor, new EventHub())
  await host.openSession("/workspace", "reap-session.jsonl")
  // 把 lastAccess 推到 TTL 之外，让 runtime 进入回收候选
  const lastAccess = (host as unknown as { lastAccess: Map<string, number> }).lastAccess
  lastAccess.set("reap-session", Date.now() - 10 * 60_000)
  const reap = async () => {
    await (host as unknown as { reapIdleRuntimes(): Promise<void> }).reapIdleRuntimes.call(host)
  }
  return {
    host,
    reap,
    disposed: () => disposed,
    setCheck: (check: () => Promise<JsonObject>) => { stateGet = check },
  }
}

test("SessionHost keeps a runtime whose idle busy-check cannot be answered", async () => {
  const fixture = await reaperFixture()
  fixture.setCheck(async () => {
    throw Object.assign(new Error("Pi worker command timed out: state.get"), { code: "WORKER_RESULT_UNKNOWN" })
  })

  await fixture.reap()

  assert.notEqual(fixture.host.getAttached("reap-session"), undefined)
  assert.equal(fixture.disposed(), 0)
  await fixture.host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost keeps a runtime with pending async work and still reaps a settled one", async () => {
  // isIdle=true 也不够：后台 bash / async task / eval 的结果还没回灌，会话仍会被叫醒
  const pending = await reaperFixture()
  pending.setCheck(async () => ({ sessionId: "reap-session", isIdle: true, isSettled: false, hasPendingAsyncWork: true }))
  await pending.reap()
  assert.notEqual(pending.host.getAttached("reap-session"), undefined)
  assert.equal(pending.disposed(), 0)
  await pending.host.dispose()

  // 对照组：确实收到「无事」的答复时回收行为不变
  const idle = await reaperFixture()
  idle.setCheck(async () => ({ sessionId: "reap-session", isIdle: true, isSettled: true }))
  await idle.reap()
  assert.equal(idle.host.getAttached("reap-session"), undefined)
  assert.equal(idle.disposed(), 1)
  await idle.host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test('SessionHost keeps an unknown settle state and a runtime touched during the idle readback', async () => {
  const unknown = await reaperFixture()
  unknown.setCheck(async () => ({ sessionId: 'reap-session', isIdle: true }))
  await unknown.reap()
  assert.equal(unknown.disposed(), 0)
  await unknown.host.dispose()

  const touched = await reaperFixture()
  touched.setCheck(async () => {
    // Force the access update inside the awaited idle query.
    const internal = touched.host as unknown as { lastAccess: Map<string, number> }
    internal.lastAccess.set('reap-session', Date.now())
    return { sessionId: 'reap-session', isIdle: true, isSettled: true }
  })
  await touched.reap()
  assert.notEqual(touched.host.getAttached('reap-session'), undefined)
  assert.equal(touched.disposed(), 0)
  await touched.host.dispose()
  delete process.env.OMPIUI_DRIVER
})

test("SessionHost replacement retires source activity and rejects late source frames", async t => {
  const previous = process.env.OMPIUI_DRIVER
  process.env.OMPIUI_DRIVER = "mock"
  let identity = "epoch-source"
  let emitEvent!: (event: { channel: string; sessionId: string; event?: unknown }) => void
  const worker = {
    command: async () => ({}),
    getSessionId: () => identity,
    getSessionFile: () => undefined,
    getCwd: () => ".",
    updateSessionIdentity: (next: string) => { identity = next },
    onEvent: (listener: typeof emitEvent) => { emitEvent = listener; return () => {} },
    onCrash: () => () => {}, onClose: () => () => {}, dispose: async () => {},
  } as unknown as WorkerSession
  const supervisor = {
    onEvent: () => () => {}, open: async () => worker, replaceRuntimeLease: async () => {},
  } as unknown as RuntimeSupervisor
  const hub = new EventHub()
  const host = new SessionHost(supervisor, hub)
  t.after(() => {
    host.dispose()
    if (previous === undefined) delete process.env.OMPIUI_DRIVER
    else process.env.OMPIUI_DRIVER = previous
  })
  await host.openSession(".")
  emitEvent({ channel: "session.activity", sessionId: "epoch-source", event: { status: { type: "busy" } } })
  assert.ok(host.getActivitySnapshot().sessions["epoch-source"])
  const attached = host.getAttached("epoch-source")!
  // Test seam for the committed native receipt; the worker and lease boundary are controlled above.
  const internal = host as unknown as { trackReplacement(session: typeof attached, data: JsonObject): Promise<void> }
  await internal.trackReplacement(attached, {
    cancelled: false, sourceSessionId: "epoch-source", targetSessionId: "epoch-target", targetSessionFile: null, targetCwd: ".",
  })
  assert.deepEqual(host.getActivitySnapshot().sessions, {})
  const subagentFrames: unknown[] = []
  const off = hub.subscribe(event => { if (event.channel === "omp.subagent") subagentFrames.push(event.payload) })
  emitEvent({ channel: "session.activity", sessionId: "epoch-source", event: { status: { type: "busy" } } })
  emitEvent({ channel: "omp.subagent", sessionId: "epoch-source", event: { kind: "lifecycle", payload: { id: "late-source", status: "started" } } })
  assert.deepEqual(host.getActivitySnapshot().sessions, {})
  assert.deepEqual(subagentFrames, [])
  emitEvent({ channel: "session.activity", sessionId: "epoch-target", event: { status: { type: "busy" } } })
  assert.ok(host.getActivitySnapshot().sessions["epoch-target"])
  off()
})
