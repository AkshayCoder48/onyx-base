import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * POST /api/ai/v1/images/generations — OpenAI-shaped image generation.
 *
 * Body: { model, prompt, n?, size?, response_format?: 'url'|'b64_json' }
 * Models (free, keyless): gpt-image-2, nano-banana-2, flux-2-flex —
 * also accepted with their legacy ids (fgpt-gpt-image-2, …) or the
 * canonical fg/<upstream> ids.
 *
 * Response: OpenAI images shape `{ created, data: [{ url | b64_json }] }`
 * so the OpenAI SDK's images API works directly.
 */
async function POST_handler(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const prompt = String(body.prompt ?? '').trim()
  if (!prompt) return jsonError('invalid_request_error', 'Field `prompt` is required.', 400)
  if (prompt.length > 4000) return jsonError('invalid_request_error', 'Prompt too long (max 4000 chars).', 400)

  const { MODELS } = await import('@/lib/ai/providers/registry')
  const rawModel = String(body.model ?? 'gpt-image-2').trim()

  // Resolve: exact upstream id, legacy fgpt-* id, or canonical fg/<upstream>.
  const imageModels = MODELS.filter((m) => m.modality === 'text-to-image')
  const match =
    imageModels.find((m) => m.upstream === rawModel) ??
    imageModels.find((m) => m.id === rawModel) ??
    imageModels.find((m) => `fg/${m.upstream}` === rawModel)
  if (!match) {
    return jsonError('model_not_found', `Unknown image model "${rawModel}". Available: ${imageModels.map((m) => m.upstream).join(', ')}.`, 404)
  }

  const n = Math.min(Math.max(Number(body.n ?? 1), 1), 4)
  const size = typeof body.size === 'string' && /^\d{2,4}x\d{2,4}$/.test(body.size) ? body.size : '1024x1024'
  const responseFormat = body.response_format === 'b64_json' ? 'b64_json' : 'url'

  const { freeGptProvider } = await import('@/lib/ai/providers/freegpt')
  if (!freeGptProvider.generateImage) {
    return jsonError('api_error', 'Image generation is not available on this provider.', 501)
  }
  try {
    const r = await freeGptProvider.generateImage({
      model: { upstream: match.upstream },
      prompt,
      n,
      size,
    })
    const datum: Record<string, string> = responseFormat === 'b64_json'
      ? { b64_json: r.b64 ?? '' }
      : { url: r.url ?? '' }
    return new Response(JSON.stringify({
      created: Math.floor(Date.now() / 1000),
      model: match.upstream,
      data: [{ ...datum, revised_prompt: prompt }],
    }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return jsonError('api_error', `Image generation failed: ${msg}`, 502)
  }
}

/** OpenAI-style error envelope (matches /api/ai/v1/chat/completions). */
function jsonError(type: string, message: string, status: number): Response {
  return new Response(JSON.stringify({ error: { type, message, code: type } }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export const POST = withAccount(POST_handler)
