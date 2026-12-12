import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'
const [beforePath, afterPath, output] = process.argv.slice(2)
const before = JSON.parse(readFileSync(beforePath, 'utf8'))
const after = JSON.parse(readFileSync(afterPath, 'utf8'))
assert.equal(before.parity, true); assert.equal(after.parity, true)
assert.equal(before.corpusSha256, after.corpusSha256)
assert.equal(before.evaluationSha, after.evaluationSha)
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const rows = []
for (const locale of ['en-US', 'zh-CN']) for (const cache of ['cold', 'warm']) {
  const b = before.rows.filter(r => r.locale === locale && r.cache === cache)
  const c = after.rows.filter(r => r.locale === locale && r.cache === cache)
  assert.equal(b.length, 5); assert.equal(c.length, 5)
  assert.ok(b.every(r => r.parity) && c.every(r => r.parity))
  assert.deepEqual(c.map(r => r.placeholder), b.map(r => r.placeholder), 'User-visible translation changed')
  const baselineBytes = median(b.map(r => r.totalBytes + r.inFlightBodyBytes))
  const candidateBytes = median(c.map(r => r.totalBytes + r.inFlightBodyBytes))
  const baselineUsableMs = median(b.map(r => r.firstUsableMs)), candidateUsableMs = median(c.map(r => r.firstUsableMs))
  rows.push({ locale, cache, baselineBytes, candidateBytes, byteRatio: candidateBytes / baselineBytes,
    baselineUsableMs, candidateUsableMs, latencyRatio: candidateUsableMs / baselineUsableMs,
    baselineShellMs: median(b.map(r => r.shellMs)), candidateShellMs: median(c.map(r => r.shellMs)),
    baselineRanges: b.map(r => ({ bytes: r.totalBytes + r.inFlightBodyBytes, ms: r.firstUsableMs })),
    candidateRanges: c.map(r => ({ bytes: r.totalBytes + r.inFlightBodyBytes, ms: r.firstUsableMs })) })
}
const result = { before: before.productSha, after: after.productSha, evaluation: after.evaluationSha, parity: true, rows,
  scope: 'Built browser UI, 512kbps down/128kbps up/200ms CDP latency. Completed response encoded sizes plus received in-flight bodies up to editable first session. Not whole-session traffic; native device and public relay not exercised.' }
writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
const summary = ['# Real browser cold/warm comparison', '', '| Locale | Cache | Before bytes | After bytes | Before usable ms | After usable ms |', '|---|---|---:|---:|---:|---:|', ...rows.map(r => `| ${r.locale} | ${r.cache} | ${r.baselineBytes} | ${r.candidateBytes} | ${r.baselineUsableMs.toFixed(0)} | ${r.candidateUsableMs.toFixed(0)} |`), '', result.scope].join('\n')
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n')
