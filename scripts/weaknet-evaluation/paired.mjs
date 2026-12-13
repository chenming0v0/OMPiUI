import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { corpus, manifest, profile, selected, transport } from './fixture.mjs'

assert.ok(profile && selected && manifest.transports.includes(transport))
const dirs = { baseline: process.env.WEAKNET_BASELINE_ROOT, candidate: process.cwd() }
const results = { baseline: [], candidate: [] }
const outputDir = process.env.WEAKNET_REPORT_DIR
const output = path.join(outputDir, 'sample.json')
const variants = Object.keys(dirs)
const shas = { baseline: manifest.baseline, candidate: process.env.GITHUB_SHA }
for (const variant of variants) {
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirs[variant], encoding: 'utf8' }).trim()
  assert.equal(actual, shas[variant], `Wrong ${variant} checkout`)
}

function pair(repeat, script, locale = '', encoding = '') {
  const order = repeat % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']
  for (const [position, variant] of order.entries()) {
    console.log(`${profile.name}/${selected.id}/${transport} #${repeat + 1} ${variant} ${script} ${locale} ${encoding}`)
    rmSync(output, { force: true })
    // Never forward product logs or assertion dumps containing message text to public CI logs.
    try {
      execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL(script, import.meta.url))], {
        cwd: dirs[variant], stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, WEAKNET_REPEAT: String(repeat), WEAKNET_LOCALE: locale,
          WEAKNET_ENCODING: encoding, WEAKNET_OUTPUT: output, WEAKNET_VARIANT: variant },
      })
    } catch (error) {
      const frame = String(error.stderr ?? '').match(/(?:run|ui|fixture)\.mjs:\d+:\d+/)?.[0]
      throw new Error(`${variant} ${script} failed at ${frame ?? 'startup'} (exit ${error.status})`)
    }
    const rows = JSON.parse(readFileSync(output))
    assert.ok(rows.length > 0)
    for (const row of rows) {
      assert.equal(row.repeat, repeat)
      assert.equal(row.caseId, selected.id)
      assert.equal(row.transport, transport)
      assert.equal(row.profile, profile.name)
      results[variant].push({ ...row, position })
    }
  }
}

for (let repeat = 0; repeat < manifest.repeats; repeat++) {
  for (const encoding of manifest.encodings) pair(repeat, 'run.mjs', '', encoding)
  if (transport === 'direct') {
    for (const locale of manifest.ui.locales) for (const encoding of manifest.encodings) {
      pair(repeat, 'ui.mjs', locale, encoding)
    }
  }
}
rmSync(output, { force: true })
for (const variant of variants) {
  writeFileSync(path.join(outputDir, `${variant}.json`), JSON.stringify({
    variant, productSha: shas[variant], evaluationSha: process.env.WEAKNET_EVALUATION_SHA,
    corpusSha256: corpus.sha256, manifest, rows: results[variant],
  }, null, 2))
}
