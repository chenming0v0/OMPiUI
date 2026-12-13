import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { corpus, manifest, profile, selected, transport } from './fixture.mjs'
import { compareUi, uiScenarios } from './compare-ui.mjs'

const dir = process.env.WEAKNET_REPORT_DIR
const names = manifest.encodings.flatMap(encoding => ['first-page', 'remainder', 'refresh'].map(stage => `history-${stage}-${encoding}`))
for (const mode of ['deflate', 'no-deflate']) {
  for (const sample of ['tool-once-p50', 'tool-stream-p95', 'assistant-stream-p90']) {
    names.push(`derived-${sample}-${mode}`)
    if (sample !== 'tool-once-p50') names.push(`reconnect-${sample}-${mode}`)
  }
}
if (profile.name === 'unthrottled') names.push('derived-tool-stream-p95-legacy')
if (transport === 'direct') names.push(...uiScenarios())
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
function load(variant) {
  const data = JSON.parse(readFileSync(path.join(dir, `${variant}.json`)))
  assert.equal(data.variant, variant)
  assert.equal(data.productSha, variant === 'baseline' ? manifest.baseline : process.env.GITHUB_SHA)
  assert.equal(data.evaluationSha, process.env.WEAKNET_EVALUATION_SHA)
  assert.equal(data.corpusSha256, corpus.sha256)
  assert.deepEqual(data.manifest, manifest)
  const groups = new Map(names.map(name => [name, new Map()]))
  for (const row of data.rows) {
    assert.ok(row.parity && row.caseId === selected.id && row.transport === transport && row.profile === profile.name)
    const group = groups.get(row.name)
    assert.ok(group && !group.has(row.repeat), `Unexpected or duplicate sample: ${row.name}`)
    assert.equal(row.position, (row.repeat + Number(variant === 'candidate')) % 2)
    group.set(row.repeat, row)
  }
  for (const [name, group] of groups) {
    assert.equal(group.size, manifest.repeats, `Incomplete samples for ${name}`)
    groups.set(name, Array.from({ length: manifest.repeats }, (_, i) => {
      assert.ok(group.has(i), `Missing ${name} repeat ${i}`)
      return group.get(i)
    }))
  }
  return groups
}
const baseline = load('baseline'), candidate = load('candidate')
const scenarios = []
for (const name of names) {
  const before = baseline.get(name), after = candidate.get(name)
  const ui = name.startsWith('ui-')
  for (const [i, row] of before.entries()) {
    if (name.startsWith('derived-') || name.startsWith('reconnect-')) {
      assert.ok(row.contentSha256 && row.frameCount > 0)
      assert.equal(after[i].contentSha256, row.contentSha256, `Stream content differs: ${name}`)
      assert.equal(after[i].frameCount, row.frameCount, `Frame count differs: ${name}`)
    }
    if (name.startsWith('history-first-page-') || name.startsWith('history-remainder-')) {
      assert.ok(row.itemCount > 0)
      assert.equal(after[i].itemCount, row.itemCount, `History window differs: ${name}`)
    }
  }
  function compareMetric(field, toleranceMs) {
    const b = before.map(row => row[field]), c = after.map(row => row[field])
    assert.ok([...b, ...c].every(x => Number.isFinite(x) && x >= 0), `Missing ${field} in ${name}`)
    const pairedDeltaMs = c.map((x, i) => x - b[i])
    const pairedDelta = median(pairedDeltaMs)
    const limit = Math.max(toleranceMs, median(b) * (profile.latencyRegressionMax - 1))
    return { beforeMs: median(b), afterMs: median(c), pairedDeltaMs, medianDeltaMs: pairedDelta,
      allowedIncreaseMs: limit, regression: pairedDelta > limit,
      direction: pairedDelta < -toleranceMs ? 'faster' : pairedDelta > toleranceMs ? 'slower' : 'within-noise' }
  }
  const duration = compareMetric('durationMs', ui ? manifest.goal.uiToleranceMs : manifest.goal.timeToleranceMs)
  const live = name.startsWith('derived-') ? compareMetric('liveP95Ms', manifest.goal.liveToleranceMs) : undefined
  const browser = ui ? compareUi(before, after, compareMetric) : undefined
  const resources = ui ? undefined : { baselineCpuMs: median(before.map(r => r.cpuMs)), candidateCpuMs: median(after.map(r => r.cpuMs)),
    baselineRss: median(before.map(r => r.rssAfter)), candidateRss: median(after.map(r => r.rssAfter)) }
  const legs = ui ? ['browser'] : transport === 'relay' ? ['visitor', 'backend'] : ['visitor']
  for (const leg of legs) {
    const bytes = rows => median(rows.map(row => ui ? row.totalBytes : row.legs[leg].totalBytes))
    const b = bytes(before), c = bytes(after)
    assert.ok(b > 0 && c > 0)
    const latencyRegression = Boolean(duration.regression || live?.regression || browser?.shell.regression)
    // UI and transport use different counting windows. Report both, never sum them.
    scenarios.push({ name, leg, baselineBytes: b, candidateBytes: c, reductionFactor: b / c, reachesFivefold: c <= b / 5,
      byteRegression: c > b * manifest.goal.byteRegressionMax, latencyRegression, duration, live, browser, resources })
  }
}
const latencyPassed = scenarios.every(r => !r.latencyRegression)
const bytesPassed = scenarios.every(r => !r.byteRegression)
const report = { baseline: manifest.baseline, candidate: process.env.GITHUB_SHA, evaluation: process.env.WEAKNET_EVALUATION_SHA,
  corpusSha256: corpus.sha256, profile, case: selected, transport, repeats: manifest.repeats, parity: true,
  latencyPassed, bytesPassed, scenarios, scope: manifest.scenarioScope, network: manifest.networkModel,
  measurement: manifest.byteScope, resourceScope: manifest.resourceScope }
writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
const summary = [`## ${profile.name} / ${selected.id} / ${transport}`, '',
  `Paired samples: ${manifest.repeats}. Latency guard: ${latencyPassed ? 'PASS' : 'FAIL'}. Byte guard: ${bytesPassed ? 'PASS' : 'FAIL'}.`,
  'A pass means no regression beyond tolerance. See the signed paired changes for actual improvement.', '',
  '| Scenario / leg | Bytes before → after | Median ms before → after | Paired Δ ms | Duration | Live p95 ms before → after | Flags |',
  '|---|---:|---:|---:|---|---:|---|', ...scenarios.map(r => {
    const ms = stat => stat ? `${stat.beforeMs.toFixed(1)} → ${stat.afterMs.toFixed(1)}` : '–'
    return `| ${r.name} / ${r.leg} | ${r.baselineBytes} → ${r.candidateBytes} | ${ms(r.duration)} | ${r.duration.medianDeltaMs.toFixed(1)} | ${r.duration.direction} | ${ms(r.live)} | ${r.latencyRegression ? 'TIME' : ''} ${r.byteRegression ? 'BYTES' : ''} |`
  }), '', manifest.scenarioScope, '', manifest.networkModel, ''].join('\n')
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
console.log(summary)
if (!latencyPassed || !bytesPassed) process.exitCode = 1
