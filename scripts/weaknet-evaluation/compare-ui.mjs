import assert from 'node:assert/strict'
import { manifest } from './fixture.mjs'

export function uiScenarios() {
  const names = []
  for (const locale of manifest.ui.locales) for (const coding of manifest.encodings) {
    for (const cache of manifest.ui.caches) names.push(`ui-${locale}-${coding}-${cache}`)
  }
  return names
}

export function compareUi(before, after, compareMetric) {
  assert.ok([...before, ...after].every(row => row.placeholderSha256))
  assert.deepEqual(before.map(r => r.placeholderSha256), after.map(r => r.placeholderSha256), 'Input translation changed')
  const shell = compareMetric('shellMs', manifest.goal.uiToleranceMs)
  return { shell, beforeEncodings: before.map(r => r.encodings), afterEncodings: after.map(r => r.encodings),
    scope: 'Built Chromium UI on loopback. Cold browser and server, then warm browser and server. Completed response bytes plus in-flight bodies through first editable session.' }
}
