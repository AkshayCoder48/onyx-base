import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FUSION_COLLECTIONS, putRecordsBulk } from './records'
import { createSpace, ingestDocument, listSpaces, listDocuments, searchKnowledge, deleteSpace } from './recall'
import { createUser, SYSTEM_COLLECTION_NAMES } from '../data-store'

const HERE = dirname(fileURLToPath(import.meta.url))

test('Recall collections are registered as Fusion system collections and flush to Telegram', () => {
  assert.equal(SYSTEM_COLLECTION_NAMES.has(FUSION_COLLECTIONS.recallSpaces), true)
  assert.equal(SYSTEM_COLLECTION_NAMES.has(FUSION_COLLECTIONS.recallDocs), true)
  assert.equal(SYSTEM_COLLECTION_NAMES.has(FUSION_COLLECTIONS.recallChunks), true)

  const recordsSrc = readFileSync(join(HERE, 'records.ts'), 'utf8')
  const recallSrc = readFileSync(join(HERE, 'recall.ts'), 'utf8')
  assert.equal(recordsSrc.includes('awaitDurabilityGate'), true)
  assert.equal(recordsSrc.includes('upsertRecordsBulk'), true)
  assert.equal(recallSrc.includes('flushFusion'), true)
  assert.equal(recallSrc.includes('putRecordsBulk'), true)
  assert.equal(recallSrc.includes("import('@/lib/file-stream')"), true)
})

test('Recall creates space, ingests doc, searches by content/prefix/filename with accurate indexSize, and deletes cleanly', async () => {
  const tgId = `recall_tg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const created = createUser({
    userId: tgId,
    email: `${tgId}@example.com`,
    password: 'Secret1234!',
    name: 'Recall Tester',
  })
  const user = {
    userId: created.user.userId ?? tgId,
    dbUserId: created.user.id,
    apiKeyId: created.apiKey.id,
    apiKeyName: created.apiKey.name,
    isAdmin: false,
  }

  const space = await createSpace(user, { name: `Telegram Recall Space ${Date.now()}`, searchMode: 'hybrid' })
  assert.equal('id' in space, true)
  if (!('id' in space)) throw new Error(space.error)

  const doc = await ingestDocument(user, space, {
    filename: 'Okshs.md',
    text: 'Authentication Architecture\n\nOnyxBase uses Telegram channels as the sole durable storage backend.',
    source: 'paste',
  })
  assert.equal('id' in doc, true)
  if (!('id' in doc)) throw new Error(doc.error)
  assert.equal(doc.error, null)
  assert.equal(doc.status, 'indexed')
  assert.equal(doc.chunkCount >= 1, true)

  const spaces = await listSpaces(user)
  assert.equal(spaces.some((s) => s.id === space.id && s.docCount === 1 && s.chunkCount >= 1), true)

  const docs = await listDocuments(user, space.id)
  assert.equal(docs.length, 1)

  const exactRes = await searchKnowledge(user, space, { query: 'Telegram storage' })
  assert.equal(exactRes.results.length, 1)
  assert.equal(exactRes.results[0]?.filename, 'Okshs.md')
  assert.equal(exactRes.indexSize.documents, 1)
  assert.equal(exactRes.indexSize.chunks >= 1, true)

  const prefixRes = await searchKnowledge(user, space, { query: 'auth' })
  assert.equal(prefixRes.results.length, 1)

  const filenameRes = await searchKnowledge(user, space, { query: 'Okshs' })
  assert.equal(filenameRes.results.length, 1)

  assert.equal(putRecordsBulk(user, FUSION_COLLECTIONS.recallChunks, []), 0)
  const deleted = await deleteSpace(user, space.id)
  assert.equal(deleted.ok, true)
  assert.equal(deleted.docs, 1)
})
