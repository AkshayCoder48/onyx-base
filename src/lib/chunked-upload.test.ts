import test from 'node:test'
import assert from 'node:assert/strict'
import {
  planUpload,
  chunkExpectedSize,
  validateChunkRefs,
  MAX_TOTAL_SIZE,
} from './chunked-upload'

test('chunked-upload allows multi-gigabyte uploads beyond 50 MB and 2 GB without throwing', () => {
  const fiveGb = 5 * 1024 * 1024 * 1024
  assert.equal(MAX_TOTAL_SIZE > fiveGb, true)
  const plan = planUpload({
    fileName: 'archive-5gb.tar',
    mimeType: 'application/x-tar',
    size: fiveGb,
  })
  assert.equal(plan.size, fiveGb)
  assert.equal(plan.chunkCount, Math.ceil(fiveGb / plan.chunkSize))
  assert.equal(plan.chunkSize <= 16 * 1024 * 1024, true)
})

test('chunked-upload clamps requested chunkSize safely to 16 MB max chunk ceiling', () => {
  const plan = planUpload({
    fileName: 'huge.bin',
    mimeType: 'application/octet-stream',
    size: 100 * 1024 * 1024,
    chunkSize: 64 * 1024 * 1024,
  })
  assert.equal(plan.chunkSize <= 16 * 1024 * 1024, true)
})

test('chunked-upload computes exact expected chunk byte lengths and validates full ref sets', () => {
  const total = 10_000_000
  const chunkSize = 4 * 1024 * 1024
  const chunkCount = Math.ceil(total / chunkSize)
  assert.equal(chunkCount, 3)
  assert.equal(chunkExpectedSize(total, chunkSize, chunkCount, 0), chunkSize)
  assert.equal(chunkExpectedSize(total, chunkSize, chunkCount, 1), chunkSize)
  assert.equal(chunkExpectedSize(total, chunkSize, chunkCount, 2), total - 2 * chunkSize)

  const valid = validateChunkRefs(chunkCount, [
    { index: 2 },
    { index: 0 },
    { index: 1 },
  ])
  assert.equal(valid.ok, true)

  const missing = validateChunkRefs(chunkCount, [{ index: 0 }])
  assert.equal(missing.ok, false)
})
