/**
 * ZAI client shim — web_search tool backend.
 *
 * OnyxBase does not bundle the z-ai-web-dev-sdk. The web_search tool stays
 * REGISTERED (its schema is part of the tool registry surface) but executes
 * honestly: when ZAI_BASE_URL + ZAI_API_KEY are NOT configured, the tool
 * reports "not configured" instead of fabricating results. When they ARE
 * set, we call the function-invoke endpoint directly over HTTP — the same
 * contract the SDK uses, without the SDK dependency.
 */

interface SearchItem {
  title: string
  url: string
  snippet: string
  host_name: string
  rank: number
  date: string
  favicon: string
}

export interface ZaiClient {
  functions: {
    invoke: (
      name: 'web_search',
      args: { query: string; num?: number; recency_days?: number },
    ) => Promise<SearchItem[]>
  }
}

export default {
  async create(): Promise<ZaiClient> {
    const baseUrl = process.env.ZAI_BASE_URL
    const apiKey = process.env.ZAI_API_KEY
    if (!baseUrl || !apiKey) {
      throw new Error(
        'Web search is not configured: set ZAI_BASE_URL and ZAI_API_KEY to enable the web_search tool. All other tools work without it.',
      )
    }
    const root = baseUrl.replace(/\/+$/, '')
    return {
      functions: {
        invoke: async (_name: 'web_search', args: { query: string; num?: number; recency_days?: number }) => {
          const res = await fetch(`${root}/functions/invoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ name: 'web_search', arguments: args }),
          })
          if (!res.ok) {
            throw new Error(`ZAI web_search failed (HTTP ${res.status}).`)
          }
          const data = (await res.json()) as { results?: SearchItem[] } | SearchItem[]
          if (Array.isArray(data)) return data
          return data.results ?? []
        },
      },
    }
  },
}
