import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer, request } from 'node:http'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only')
const { createStaticServer } = await import(pathToFileURL(path.resolve('packages/server/src/static.ts')).href)
const root = mkdtempSync(path.join(tmpdir(), 'ompiui-static-integrity-'))
const source = readFileSync(path.resolve('packages/server/src/ws.ts'))
writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Static integrity</title>')
writeFileSync(path.join(root, 'entry-abcdefgh.js'), source)
const serving = createStaticServer(root)
const server = createServer((req, res) => { if (!serving.serve(req, res, new URL(req.url, 'http://localhost').pathname)) { res.writeHead(404); res.end() } })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
async function get(headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/entry-abcdefgh.js', method, headers }, res => {
      const parts = []; res.on('data', x => parts.push(x)); res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(parts) }))
    }); req.on('error', reject); req.end()
  })
}
const decoded = r => r.headers['content-encoding'] === 'br' ? brotliDecompressSync(r.bytes) : r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.bytes) : r.bytes
try {
  const identity = await get()
  assert.equal(identity.status, 200); assert.deepEqual(identity.bytes, source)
  const [br, brTwin, gz] = await Promise.all([get({ 'accept-encoding': 'br, gzip' }), get({ 'accept-encoding': 'br, gzip' }), get({ 'accept-encoding': 'gzip' })])
  assert.equal(br.headers['content-encoding'], 'br')
  assert.equal(gz.headers['content-encoding'], 'gzip')
  for (const response of [br, brTwin, gz]) { assert.deepEqual(decoded(response), source); assert.equal(response.headers.vary, 'Accept-Encoding') }
  assert.equal(br.headers.etag, brTwin.headers.etag); assert.notEqual(br.headers.etag, gz.headers.etag)
  assert.equal((await get({ 'accept-encoding': 'br, gzip', 'if-none-match': br.headers.etag })).status, 304)
  assert.equal((await get({ 'accept-encoding': 'gzip', 'if-none-match': br.headers.etag })).status, 200)
  assert.equal((await get({ 'accept-encoding': 'br;q=0, gzip;q=1' })).headers['content-encoding'], 'gzip')
  const off = await get({ 'accept-encoding': 'br;q=0, gzip;q=0' }); assert.equal(off.headers['content-encoding'], undefined); assert.deepEqual(off.bytes, source)
  const head = await get({ 'accept-encoding': 'br, gzip' }, 'HEAD'); assert.equal(head.bytes.length, 0); assert.equal(head.headers.etag, br.headers.etag); assert.equal(head.headers['content-encoding'], 'br')
  const range = await get({ 'accept-encoding': 'br, gzip', range: 'bytes=3-39' }); assert.equal(range.status, 206); assert.equal(range.headers['content-encoding'], undefined); assert.deepEqual(range.bytes, source.subarray(3, 40))
  const changed = Buffer.concat([source, Buffer.from('\n// content changed\n')]); writeFileSync(path.join(root, 'entry-abcdefgh.js'), changed)
  utimesSync(path.join(root, 'entry-abcdefgh.js'), new Date(), new Date(Date.now() + 2000))
  const updated = await get({ 'accept-encoding': 'br, gzip', 'if-none-match': br.headers.etag }); assert.equal(updated.status, 200); assert.notEqual(updated.headers.etag, br.headers.etag); assert.deepEqual(decoded(updated), changed)
  // A legitimate oversized source-map/text artifact keeps streaming gzip; no whole-file cache.
  const large = Buffer.concat(Array.from({ length: Math.ceil(9 * 1024 * 1024 / source.length) }, () => source))
  writeFileSync(path.join(root, 'entry-abcdefgh.js'), large)
  const streamed = await get({ 'accept-encoding': 'gzip' }); assert.equal(streamed.headers['content-encoding'], 'gzip'); assert.deepEqual(decoded(streamed), large)
  console.log('PASS coordinator-owned static br/gzip integrity, negotiation, HEAD, Range, validators, invalidation, large streaming')
} finally { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }) }
