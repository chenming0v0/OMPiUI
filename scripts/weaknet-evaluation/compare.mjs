import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'
const [baselineFile, candidateFile, outputFile] = process.argv.slice(2)
const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
const candidate = JSON.parse(readFileSync(candidateFile, 'utf8'))
assert.equal(baseline.parity, true)
assert.equal(candidate.parity, true)
assert.equal(candidate.corpusSha256, baseline.corpusSha256, 'Frozen corpus differs')
assert.equal(candidate.evaluationSha, baseline.evaluationSha, 'Evaluation version differs')
assert.deepEqual(candidate.manifest, baseline.manifest, 'Workload parameters differ')
const key = r => [r.transport, r.profile, r.name].join('/')
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const group = rows => {
  const groups = new Map()
  for (const row of rows) { const k = key(row); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(row) }
  return groups
}
const left = group(baseline.rows), right = group(candidate.rows)
assert.deepEqual([...right.keys()].sort(), [...left.keys()].sort(), 'Scenario set differs')
const scenarios = []
for (const [k, before] of left) {
  const after = right.get(k)
  assert.equal(after.length, before.length, 'Repeat count differs')
  assert.ok(before.every(x => x.parity) && after.every(x => x.parity))
  for (let i = 0; i < before.length; i++) {
    if (before[i].contentSha256) assert.equal(after[i].contentSha256, before[i].contentSha256, `Content changed: ${k}`)
    if (before[i].frameCount) assert.equal(after[i].frameCount, before[i].frameCount, `Frame loss: ${k}`)
  }
  for (const leg of Object.keys(before[0].legs)) {
    const b = median(before.map(x => x.legs[leg].totalBytes)), c = median(after.map(x => x.legs[leg].totalBytes))
    const latencyBefore = median(before.map(x => x.durationMs)), latencyAfter = median(after.map(x => x.durationMs))
    scenarios.push({ scenario: k, leg, baselineBytes: b, candidateBytes: c, ratio: c / b, reductionFactor: b / c,
      baselineMedianMs: latencyBefore, candidateMedianMs: latencyAfter, latencyRatio: latencyAfter / latencyBefore,
      baselineCpuMs: median(before.map(x => x.cpuMs)), candidateCpuMs: median(after.map(x => x.cpuMs)),
      baselineRss: median(before.map(x => x.rssAfter)), candidateRss: median(after.map(x => x.rssAfter)),
      byteRange: { baseline: before.map(x => x.legs[leg].totalBytes), candidate: after.map(x => x.legs[leg].totalBytes) },
      reachesFivefold: c <= b * baseline.manifest.goal.candidateToBaselineMax,
      withinByteGuardrail: c <= b * baseline.manifest.goal.perScenarioByteRegressionMax })
  }
}
const totals = []
for (const transport of ['direct', 'relay']) for (const profile of baseline.manifest.profiles.map(x => x.name)) {
  for (const leg of transport === 'relay' ? ['visitor', 'backend'] : ['visitor']) {
    const rows = scenarios.filter(x => x.scenario.startsWith(`${transport}/${profile}/`) && x.leg === leg && !x.scenario.endsWith('-legacy') && !x.scenario.endsWith('-no-deflate'))
    const b = rows.reduce((n, x) => n + x.baselineBytes, 0), c = rows.reduce((n, x) => n + x.candidateBytes, 0)
    totals.push({ transport, profile, leg, baselineBytes: b, candidateBytes: c, ratio: c / b, reductionFactor: b / c, reachesFivefold: c <= b * .2 })
  }
}
const report = { baseline: baseline.productSha, candidate: candidate.productSha, evaluation: candidate.evaluationSha,
  corpusSha256: candidate.corpusSha256, scope: baseline.manifest.byteScope, parity: true, scenarios, totals,
  aggregateFivefold: totals.every(x => x.reachesFivefold) && scenarios.every(x => x.withinByteGuardrail),
  note: 'A green workflow proves identical-content execution and report generation, NOT that the 5x target was achieved. Inspect reachesFivefold, all per-scenario results and costs. Metrics exclude native-mobile/public-DSH/TLS/IP and UI boot unless separately measured.' }
writeFileSync(outputFile, JSON.stringify(report, null, 2) + '\n')
const lines = ['# Frozen weak-network comparison', '', `Content parity: PASS. Entire declared workload 5× target: **${report.aggregateFivefold ? 'ACHIEVED' : 'NOT ACHIEVED'}**.`, '', '| Scenario / leg | Baseline bytes | Candidate bytes | Reduction | Baseline ms | Candidate ms |', '|---|---:|---:|---:|---:|---:|', ...scenarios.map(x => `| ${x.scenario} / ${x.leg} | ${x.baselineBytes} | ${x.candidateBytes} | ${x.reductionFactor.toFixed(2)}× | ${x.baselineMedianMs.toFixed(0)} | ${x.candidateMedianMs.toFixed(0)} |`), '', report.note]
console.log(lines.join('\n'))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n')
