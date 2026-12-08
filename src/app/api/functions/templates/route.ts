import { uok } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/functions/templates — starter function templates (PRD: "Function
 *                               templates"). Each is a ready-to-store client-side
 *                               function body.
 * POST /api/functions/import    — import functions from a previously exported
 *                               export (single { name, code } or array; bulk PRD:
 *                               "Import and export functions"). Existing names
 *                               are skipped (not overwritten) unless ?force=1.
 */

const FN_COLLECTION = 'functions'
const fnKey = (name: string) => `fn:${name}`

export const TEMPLATES: Array<{ name: string; description: string; params: Array<{ name: string; optional: boolean; default?: unknown }>; code: string }> = [
  {
    name: 'welcome',
    description: 'Compose a welcome message from a user profile.',
    params: [{ name: 'profile', optional: false }],
    code: `// client-side function (runs in the browser via the SDK)\nexport default async function run(input) {\n  const name = input.profile?.name ?? 'stranger'\n  return { message: 'Welcome, ' + name + '!' }\n}`,
  },
  {
    name: 'visitor-counter',
    description: 'Read a counter, bump it in the browser, write it back.',
    params: [{ name: 'key', optional: false }],
    code: `export default async function run(input) {\n  const current = await this.kv.get(input.key) // SDK injects its client as "this"\n  const next = (Number(current?.value ?? 0) || 0) + 1\n  await this.kv.set(input.key, next)\n  return { visits: next }\n}`,
  },
  {
    name: 'gravatar-url',
    description: 'Pure helper: build a gravatar-style hash URL (no network).',
    params: [{ name: 'email', optional: false }],
    code: `async function digest(s) {\n  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))\n  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')\n}\nexport default async function run(input) {\n  return { url: 'https://gravatar.com/avatar/' + await digest(input.email.trim().toLowerCase()) }\n}`,
  },
]

export async function GET() {
  return uok({ templates: TEMPLATES.map(({ name, description, params }) => ({ name, description, params })), count: TEMPLATES.length })
}

