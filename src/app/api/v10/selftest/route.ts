/** Live round-trip against the caller's Saved Messages, with real latency numbers. */
import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateOrRespond, ok } from '@/lib/auth'
import { KVStore } from '@/lib/kvdb/engine'
import { currentContext } from '@/lib/mtproto/context'
import { apiCredentials } from '@/lib/mtproto/core'

export const runtime = 'nodejs'
export const maxDuration = 60

export const POST = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  apiCredentials()
  const { transport } = currentContext().account
  const steps: { step: string; ms: number; ok: boolean; detail?: string }[] = []
  const time = async (step: string, fn: () => Promise<boolean>) => {
    const t = performance.now()
    let good = false
    let detail: string | undefined
    try {
      good = await fn()
    } catch (e) {
      detail = e instanceof Error ? e.message : String(e)
    }
    steps.push({ step, ms: Math.round((performance.now() - t) * 100) / 100, ok: good, detail })
  }
  // message-level probe that never touches the real database index
  const marker = `onyx-selftest-${Date.now()}`
  let id = 0
  await time('persistent write (send)', async () => (id = (await transport.send(`#onyxtest\n${marker}`)).id) > 0)
  await time('persistent read (get by id)', async () => !!(await transport.get([id]))[0]?.text.includes(marker))
  await time('update (edit)', () => transport.edit(id, `#onyxtest\n${marker}-v2`))
  await time('delete', async () => {
    await transport.del([id])
    return (await transport.get([id]))[0] === null
  })
  let docId = 0
  await time('file upload', async () => (docId = (await transport.sendDoc(Buffer.from(marker), 'onyx-selftest.txt', '#onyxtest')).id) > 0)
  await time('file download', async () => (await transport.download(docId))?.toString() === marker)
  if (docId) await transport.del([docId]).catch(() => {})
  const kv = new KVStore(transport)
  await time('database load (index + records)', async () => (await kv.ensure(), true))
  await time('cached read', async () => (await kv.ensure(), kv.peek('ds:user'), true))
  return ok({ passed: steps.every((s) => s.ok), steps })
})
