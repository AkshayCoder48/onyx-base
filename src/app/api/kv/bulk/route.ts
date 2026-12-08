/** /api/kv/bulk — direct re-export of the POST handler (PRD §8 KV alias). */
import * as inner from '../../keys/bulk/route'

export const POST = inner.POST
export const runtime = 'nodejs'
export const maxDuration = 60
