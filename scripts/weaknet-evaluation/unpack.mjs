import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { corpus, hash } from './fixture.mjs'

// Only this isolated CI step receives the secret. No product code is loaded here.
const key = Buffer.from(process.env.WEAKNET_CORPUS_KEY ?? '', 'base64')
assert.equal(key.length, 32, 'Configure WEAKNET_CORPUS_KEY for the approved fixture')
const encrypted = readFileSync(process.argv[2])
const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12))
decipher.setAuthTag(encrypted.subarray(12, 28))
const payload = gunzipSync(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]))
assert.equal(hash(payload), corpus.sha256, 'Unrecognized history export')
writeFileSync(process.env.WEAKNET_CORPUS, payload, { mode: 0o600, flag: 'wx' })
