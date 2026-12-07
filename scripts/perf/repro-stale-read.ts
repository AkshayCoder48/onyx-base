/**
 * Repro: read-after-update staleness flake from v8-fusion-test.
 * setKey(dark) → setKey(light) → getKey must return light.
 * Loops N fresh accounts; prints which iteration flips stale.
 */
export {}

process.env.TELEGRAM_BOT_TOKEN = '100000:AAHtest'
process.env.TELEGRAM_CHAT_ID = '100'
process.env.TELEGRAM_BOT_API_URL = 'http://127.0.0.1:4010'
process.env.VERCEL = '1'

const ds = await import('@/lib/data-store')
const { setKey, getKey } = await import('@/lib/kv')

async function runOnce(i: number): Promise<boolean> {
  const email = `repro-${Date.now()}-${i}@example.com`
  const created = ds.createUser({
    userId: `usr_repro${i}${Date.now().toString(36)}`,
    name: 'Repro',
    email,
    password: 'repro-password',
  })
  const user = {
    dbUserId: created.user.id,
    userId: created.user.userId,
    apiKeyId: created.apiKey.id,
    apiKeyName: created.apiKey.name,
    isAdmin: false,
  }
  const s1 = await setKey(user, { collection: 'settings', key: 'theme', raw: 'dark', source: 'test' })
  const g1 = await getKey(user, 'theme', 'settings')
  const s2 = await setKey(user, { collection: 'settings', key: 'theme', raw: 'light', source: 'test' })
  const g2 = await getKey(user, 'theme', 'settings')
  const ok = g2?.value === 'light'
  console.log(
    `iter ${i}: s1.durable=${s1.durable}(${s1.syncMs}ms) g1=${String(g1?.value)} s2.durable=${s2.durable}(${s2.syncMs}ms) g2=${String(g2?.value)} ${ok ? 'OK' : '** STALE **'}`,
  )
  return ok
}

let stale = 0
const N = Number(process.argv[2] ?? 12)
for (let i = 0; i < N; i++) {
  if (!(await runOnce(i))) stale++
}
console.log(`\n${N - stale}/${N} clean, ${stale} stale`)
process.exit(stale > 0 ? 1 : 0)
