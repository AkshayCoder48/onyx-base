/**
 * OnyxBase — regression test: account-index wire-marker generations.
 *
 * Guards the fix for "telegram log shows v6 architecture files
 * (CLOUDKV_ACCOUNT_INDEX_DOC_V6)": the CURRENT writer must emit V8 marker
 * names (ONYXBASE_ACCOUNT_INDEX_V8 / _DOC_V8, onyxbase-v8-index.json.gz),
 * while the reader must keep parsing EVERY legacy generation (V6, V4 pins
 * written by older deployments — dual-marker read compat, zero migration).
 *
 * Phases (bun scripts/test-index-markers.ts [inline|ref]):
 *   inline (default budget):
 *     1. pinAccountIndex writes the V8 inline marker (pin text prefix)
 *     2. fetchAccountIndex parses the V8 pin back
 *     3. re-pin edits OUR OWN V8 pin in place (no send+pin spam, same msg id)
 *     4. a legacy V6 marker pin still parses
 *     5. a legacy V4 marker pin still parses
 *   ref (TELEGRAM_INDEX_INLINE_BUDGET=200 before import):
 *     6. big index → ref mode: pointer pin + full index doc, resolved back
 *
 * Requires the mock Bot API on 127.0.0.1:4010:
 *   bun scripts/perf/mock-telegram.ts 4010 0
 */
export {}

const phase = process.argv[2] ?? 'inline'
if (phase === 'ref') process.env.TELEGRAM_INDEX_INLINE_BUDGET = '200'

process.env.TELEGRAM_BOT_TOKEN = '100000:AAHtest'
process.env.TELEGRAM_CHAT_ID = '100'
process.env.TELEGRAM_BOT_API_URL = 'http://127.0.0.1:4010'
process.env.VERCEL = '1'

const { pinAccountIndex, fetchAccountIndex } = await import('@/lib/telegram')
import type { AccountIndex } from '@/lib/telegram'

const MOCK = 'http://127.0.0.1:4010'

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/** Direct mock getChat — the raw pin text as the chat listing shows it. */
async function rawPinText(): Promise<string | null> {
  const r = await fetch(`${MOCK}/getChat?chat_id=100`)
  const j = (await r.json()) as { result?: { pinned_message?: { text?: string; message_id?: number } } }
  return j.result?.pinned_message?.text ?? null
}

/** Fabricate a legacy pin exactly as an older deployment wrote it. */
async function fabricateLegacyPin(marker: string, version: number): Promise<void> {
  const idx: AccountIndex = {
    cloudkv: true,
    kind: 'account-index',
    version,
    exportedAt: new Date().toISOString(),
    accounts: { usr_legacy: { userId: 'usr_legacy', format: version, messageId: 1 } as never },
  }
  const text = `${marker}\n${JSON.stringify(idx)}`
  const send = await fetch(`${MOCK}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: '100', text }),
  })
  const sj = (await send.json()) as { ok: boolean; result?: { message_id: number } }
  if (!sj.ok || !sj.result) throw new Error('legacy pin sendMessage failed')
  await fetch(`${MOCK}/pinChatMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: '100', message_id: sj.result.message_id }),
  })
}

function bigIndex(): AccountIndex {
  const accounts: AccountIndex['accounts'] = {}
  for (let i = 0; i < 40; i++) {
    accounts[`usr_big${i}aaaaaaaaaaaaaaaaaaaa`] = {
      userId: `usr_big${i}aaaaaaaaaaaaaaaaaaaa`,
      format: 8,
      messageId: 100 + i,
      core: { fileId: `rig-file-${i}`, messageId: 100 + i, sha: 'a'.repeat(64), bytes: 1234 },
      collections: {
        settings: {
          rev: 2,
          count: 1,
          bytes: 200,
          shards: [{ i: 0, fileId: `rig-shard-${i}`, messageId: 200 + i, bytes: 200, count: 1 }],
          updatedAt: new Date().toISOString(),
        },
      },
      bytes: 1434,
      recordCount: 1,
      updatedAt: new Date().toISOString(),
    } as never
  }
  return { cloudkv: true, kind: 'account-index', version: 8, exportedAt: new Date().toISOString(), accounts }
}

async function main() {
  console.log(`== account-index marker generation test (phase: ${phase}) ==`)
  const idx: AccountIndex = {
    cloudkv: true,
    kind: 'account-index',
    version: 8,
    exportedAt: new Date().toISOString(),
    accounts: {
      usr_m1: { userId: 'usr_m1', format: 8, messageId: 5 } as never,
    },
  }

  if (phase === 'inline') {
    // 1. Writer emits the V8 marker.
    const id1 = await pinAccountIndex(idx)
    const t1 = await rawPinText()
    check('inline pin carries the V8 marker', !!t1 && t1.startsWith('ONYXBASE_ACCOUNT_INDEX_V8'), String(t1).slice(0, 40))
    check('inline pin roundtrips (id)', typeof id1 === 'number' && id1 > 0, `msgId=${id1}`)

    // 2. Reader parses the V8 pin.
    const r2 = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
    check('fetchAccountIndex parses V8 pin', !!r2 && r2.version === 8 && 'usr_m1' in r2.accounts, `version=${r2?.version}`)

    // 3. Re-pin EDITS our own V8 pin in place (recognizes the new marker).
    const idx2: AccountIndex = { ...idx, accounts: { usr_m2: { userId: 'usr_m2', format: 8, messageId: 6 } as never } }
    const id3 = await pinAccountIndex(idx2)
    check('re-pin edits in place (same message id)', id3 === id1, `id1=${id1} id3=${id3}`)

    // 4. Legacy V6 marker pin still parses.
    await fabricateLegacyPin('CLOUDKV_ACCOUNT_INDEX_V6', 6)
    const r4 = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
    check('legacy V6 pin still parses', !!r4 && r4.version === 6 && 'usr_legacy' in r4.accounts, `version=${r4?.version}`)

    // 5. Legacy V4 marker pin still parses.
    await fabricateLegacyPin('CLOUDKV_ACCOUNT_INDEX_V4', 4)
    const r5 = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
    check('legacy V4 pin still parses', !!r5 && r5.version === 4 && 'usr_legacy' in r5.accounts, `version=${r5?.version}`)
  } else {
    // 6. Ref mode: pointer pin + full-index document, resolved back whole.
    const id6 = await pinAccountIndex(bigIndex())
    const t6 = await rawPinText()
    check('ref pin carries the V8 marker', !!t6 && t6.startsWith('ONYXBASE_ACCOUNT_INDEX_V8'), String(t6).slice(0, 40))
    check('ref pin is a pointer', !!t6 && t6.includes('"mode":"ref"') && t6.includes('indexFileId'), '')
    check('ref pin roundtrips (id)', typeof id6 === 'number' && id6 > 0, `msgId=${id6}`)
    const r6 = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
    const acctCount = r6 ? Object.keys(r6.accounts).length : 0
    check('fetchAccountIndex resolves pointer → full index', r6 !== null && acctCount === 40, `accounts=${acctCount}`)
    const firstKey = r6 ? Object.keys(r6.accounts)[0] : ''
    const firstFmt = r6 ? (r6.accounts[firstKey] as { format?: number }).format : undefined
    check('resolved doc entries intact (format 8)', firstFmt === 8, `key=${firstKey} format=${firstFmt}`)
  }

  console.log(`\n== ${passed} passed, ${failed} failed ==`)
  if (failed > 0) process.exit(1)
}

await main()
