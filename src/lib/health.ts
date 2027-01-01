/**
 * The `/api/health` wire contract, shared by the route and every dashboard
 * consumer (Overview + Settings · Diagnostics share the ['health'] cache key).
 */
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy'
export type ComponentStatus = HealthStatus | 'offline'
export type HealthComponent = 'api' | 'database' | 'telegram' | 'realtime'

export interface HealthResponse {
  ok: boolean
  status: HealthStatus
  components: Record<HealthComponent, ComponentStatus>
  details: Partial<Record<HealthComponent, string>>
  timestamp?: string
  elapsedMs?: number
  requestId?: string
}

const LEVELS: readonly string[] = ['healthy', 'degraded', 'unhealthy', 'offline']
const level = (v: unknown): ComponentStatus =>
  typeof v === 'string' && LEVELS.includes(v) ? (v as ComponentStatus) : 'offline'

/**
 * Make any payload safe to render: a partial response (older deployment, stale
 * cache, proxy page) must never crash a view.
 */
export function normalizeHealth(raw: unknown): HealthResponse {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<HealthResponse>
  const c: Partial<HealthResponse['components']> = r.components ?? {}
  const status = level(r.status)
  return {
    ...r,
    ok: r.ok === true,
    status: status === 'offline' ? 'degraded' : status,
    components: {
      api: level(c.api),
      database: level(c.database),
      telegram: level(c.telegram),
      realtime: level(c.realtime),
    },
    details: r.details ?? {},
  }
}
