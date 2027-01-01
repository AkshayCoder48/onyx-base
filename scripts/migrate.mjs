// Copy records from an old (Bot API) OnyxBase deployment into V10 and verify. Never deletes anything.
// OLD_URL OLD_KEY NEW_URL NEW_KEY node scripts/migrate.mjs
import { isDeepStrictEqual } from 'node:util'

const { OLD_URL, OLD_KEY, NEW_URL, NEW_KEY } = process.env
if (!OLD_URL || !OLD_KEY || !NEW_URL || !NEW_KEY) throw new Error('Set OLD_URL, OLD_KEY, NEW_URL, NEW_KEY.')

async function call(base, key, path, body) {
  for (;;) {
    const res = await fetch(base.replace(/\/$/, '') + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, Number(res.headers.get('retry-after') || 30) * 1000))
      continue
    }
    const json = await res.json()
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(json)}`)
    return json
  }
}
// unwrap { data: { records, data: {...} } } response envelopes
const exported = (j) => j?.data?.data ?? j?.data ?? j

const source = exported(await call(OLD_URL, OLD_KEY, '/api/backup/export'))
const entries = Object.entries(source)
console.log(`Exported ${entries.length} records.`)
for (let i = 0; i < entries.length; i += 500) {
  await call(NEW_URL, NEW_KEY, '/api/backup/import', { data: Object.fromEntries(entries.slice(i, i + 500)) })
  console.log(`Imported ${Math.min(i + 500, entries.length)}/${entries.length}`)
}
const copy = exported(await call(NEW_URL, NEW_KEY, '/api/backup/export'))
const bad = entries.filter(([k, v]) => !isDeepStrictEqual(copy[k], v)).map(([k]) => k)
if (bad.length) {
  console.error(`VERIFICATION FAILED for ${bad.length} records:`, bad.slice(0, 20))
  process.exit(1)
}
console.log(`Verified: all ${entries.length} records match.`)
