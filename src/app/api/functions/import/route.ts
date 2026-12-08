import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'
import scanCodeForSecrets from '@/lib/functions-guard'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/functions/import — import functions from a previous export
 * (single { name, code } or { functions: [...] }; PRD: "Import and export
 * functions"). Existing names are skipped (not overwritten) unless ?force=1.
 */

const FN_COLLECTION = 'functions'
const fnKey = (name: string) => `fn:${name}`

export async function POST(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const items: Array<Record<string, unknown>> = Array.isArray(body.functions) ? body.functions : [body]
  const force = req.nextUrl.searchParams.get('force') === '1'
  const results: Array<{ name: string; imported: boolean; reason?: string }> = []
  const { getKey, setKey } = await import('@/lib/kv')

  for (const item of items) {
    const name = String(item.name ?? '').trim()
    if (!name || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) || name.length > 64) {
      results.push({ name: name || '(invalid)', imported: false, reason: 'invalid name' })
      continue
    }
    const code = String(item.code ?? '').trim()
    if (!code) {
      results.push({ name, imported: false, reason: 'missing code' })
      continue
    }
    const secret = scanCodeForSecrets(code)
    if (secret) {
      results.push({ name, imported: false, reason: 'credential pattern detected — refused' })
      continue
    }
    const existing = await getKey(cred.cred.user, fnKey(name), FN_COLLECTION)
    if (existing && !force) {
      results.push({ name, imported: false, reason: 'already exists (use ?force=1 to overwrite)' })
      continue
    }
    const value = {
      name,
      description: item.description ? String(item.description).slice(0, 500) : null,
      version: 1,
      params: Array.isArray(item.params) ? item.params : [],
      permission: item.permission === 'public' ? 'public' : 'private',
      template: item.template ? String(item.template) : null,
      code,
      importedAt: new Date().toISOString(),
    }
    if (valueTooLarge(value)) {
      results.push({ name, imported: false, reason: `exceeds ${MAX_VALUE_BYTES}-byte limit` })
      continue
    }
    await setKey(cred.cred.user, { key: fnKey(name), collection: FN_COLLECTION, json: value, tags: ['function'] })
    results.push({ name, imported: true })
  }
  const imported = results.filter((r) => r.imported).length
  return uok({ results, imported, skipped: results.length - imported }, imported > 0 ? 201 : 200)
}
