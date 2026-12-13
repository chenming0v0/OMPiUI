import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only')
export const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url)))
export const corpus = JSON.parse(readFileSync(new URL('./corpus.json', import.meta.url)))
export const hash = value => createHash('sha256').update(value).digest('hex')
export const profile = manifest.profiles.find(p => p.name === process.env.WEAKNET_PROFILE)
export const selected = corpus.cases.find(c => c.id === process.env.WEAKNET_CASE)
export const transport = process.env.WEAKNET_TRANSPORT
export const repeat = Number(process.env.WEAKNET_REPEAT)

// Independent disk preview oracle. Branch indices were frozen at export, before either product runs.
const dropped = new Set(['title', 'title_change', 'model_usage', 'session', 'session_init'])
function preview(record) {
  if (!dropped.has(record.type)) return record
  const { id, parentId, timestamp, type } = record
  return { type: 'omp.dropped', id, parentId: parentId ?? null, timestamp: timestamp ?? '', droppedType: type,
    ...(type === 'session_init' && typeof record.resolvedModel === 'string' ? { resolvedModel: record.resolvedModel } : {}) }
}

export function loadFixture() {
  assert.ok(profile && selected && manifest.transports.includes(transport))
  assert.ok(Number.isInteger(repeat) && repeat >= 0 && repeat < manifest.repeats)
  const bytes = readFileSync(process.env.WEAKNET_CORPUS)
  assert.equal(hash(bytes), corpus.sha256, 'Wrong session fixture')
  const data = JSON.parse(bytes)
  assert.equal(data.version, manifest.version)
  assert.deepEqual(data.cases.map(item => item.id), corpus.cases.map(item => item.id))
  const { sessionId, records, active } = data.cases.find(item => item.id === selected.id)
  assert.equal(records.length, selected.records)
  assert.equal(records.filter(row => row.type === 'message').length, selected.messages)
  const entries = active.map(i => preview(records[i]))
  assert.equal(entries.length, selected.activeRecords)
  assert.equal(entries.filter(row => row.type === 'message').length, selected.activeMessages)
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'ompiui-network-'))
  const dir = name => path.join(root, name)
  for (const name of ['agent', 'sessions', 'data', 'workspace', 'leases']) mkdirSync(dir(name))
  Object.assign(process.env, {
    OMPIUI_DRIVER: 'omp', PI_CODING_AGENT_DIR: dir('agent'), PI_CODING_AGENT_SESSION_DIR: dir('sessions'),
    OMPIUI_OMP_SESSION_DIRS: dir('sessions'), OMPIUI_DATA_DIR: dir('data'), OMPIUI_SESSION_LEASE_DIR: dir('leases'),
    OMPIUI_WORKER_HANDSHAKE_TIMEOUT_MS: '60000', OMPIUI_DIAGNOSTICS: '0',
  })
  delete process.env.OMP_PROFILE; delete process.env.PI_PROFILE; delete process.env.OMP_AGENT_DIR
  const workspace = dir('workspace')
  const snapshots = data.cases.map(item => {
    const file = path.join(dir('sessions'), `${item.sessionId}.jsonl`)
    const text = item.records.map(r => JSON.stringify(r.type === 'session' ? { ...r, cwd: workspace, name: item.id } : r)).join('\n') + '\n'
    writeFileSync(file, text, { mode: 0o600 })
    return { file, digest: hash(text), mtime: statSync(file).mtimeMs }
  })
  function assertReadOnly() {
    for (const { file, digest, mtime } of snapshots) {
      assert.equal(statSync(file).mtimeMs, mtime, 'Browsing wrote to the fixture')
      assert.equal(hash(readFileSync(file)), digest, 'Browsing changed the fixture')
    }
  }
  return { root, workspace, sessionId, entries, assertReadOnly }
}

// External blobs are deliberately absent. Verify each projected reference against its
// original location and hash before restoring the reference for exact content comparison.
export function checkHistory(items, expected, sessionId) {
  assert.equal(items.length, expected.length, 'History length differs')
  for (const [i, item] of items.entries()) {
    const message = item.message
    if (message) {
      let detailIndex = 0
      function restore(block, source, blockIndex) {
        if (!block || typeof block !== 'object') return
        if (typeof block.data === 'string' && (block.type === 'image' || block.mimeType?.startsWith?.('image/'))) {
          const index = source === 'details' ? detailIndex++ : blockIndex
          const ref = block.attachment
          assert.ok(block.data === '' && ref?.sessionId === sessionId && ref.entryId === item.id &&
            ref.blockIndex === index && ref.source === source && ref.epoch && /^"[a-f0-9]{64}"$/.test(ref.etag), 'Invalid attachment reference')
          block.data = `blob:sha256:${ref.etag.slice(1, -1)}`
          delete block.attachment
        } else if (source === 'details') {
          for (const child of Object.values(block)) restore(child, source)
        }
      }
      if (Array.isArray(message.content)) message.content.forEach((block, j) => restore(block, 'content', j))
      restore(message.details, 'details')
    }
    // Avoid dumping real messages into CI logs on failure.
    assert.ok(isDeepStrictEqual(item, expected[i]), `Content or order differs at entry ${i}`)
  }
}
