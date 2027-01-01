import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail, type AuthenticatedUser } from '@/lib/auth'
import {
  listCollections,
  createCollectionName,
  upsertRecord,
  flushAccountSync,
  resolveChatId,
  resolveBotToken,
  isSystemCollection,
} from '@/lib/data-store'
import { listKeysWithRehydrate, getKey, setKey, deleteKey, logAction } from '@/lib/kv'
import {
  SYSTEM_TABLES_COLLECTION,
  parseSchema,
  schemaToRecordValue,
  parseSchemaFromRecordValue,
  applyFilters,
  parseSort,
  sortRows,
  recordToRow,
  type TableRow,
  type TableSchema,
  type FilterOp,
} from '@/lib/tables'
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLString,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLBoolean,
  GraphQLID,
  graphql,
  parse,
  Kind,
  visit,
} from 'graphql'

export const runtime = 'nodejs'
export const maxDuration = 60

// ─── Complexity + depth guard rails ──────────────────────────────────────────

const MAX_QUERY_FIELDS = 200
const MAX_DEPTH = 6

function complexityOf(source: string): { fields: number; depth: number } | { error: string } {
  let ast: ReturnType<typeof parse>
  try {
    ast = parse(source)
  } catch (err) {
    return { error: `GraphQL parse error: ${(err as Error).message}` }
  }
  let fields = 0
  visit(ast, {
    Field: { enter() { fields++ } },
  })
  let maxDepth = 0
  function depthOf(selectionSet: unknown): number {
    const s = selectionSet as { selections?: Array<{ selectionSet?: unknown }> }
    if (!s || !Array.isArray(s.selections)) return 0
    let best = 0
    for (const sel of s.selections) best = Math.max(best, depthOf(sel.selectionSet))
    return 1 + best
  }
  for (const def of ast.definitions as readonly { selectionSet?: unknown }[]) {
    if (def.selectionSet) maxDepth = Math.max(maxDepth, depthOf(def.selectionSet))
  }
  return { fields, depth: maxDepth }
}

// ─── JSON scalar (dynamic row documents) ─────────────────────────────────────

const GraphQLJson = new GraphQLScalarType({
  name: 'Json',
  description: 'Arbitrary JSON value (dynamic row documents, filters, patches).',
  serialize: (v: unknown) => v,
  parseValue: (v: unknown) => v,
  parseLiteral: (astNode: { kind: string; value?: unknown; values?: readonly unknown[]; fields?: readonly unknown[] }) => {
    switch (astNode.kind) {
      case Kind.STRING: return astNode.value
      case Kind.INT: return Number(astNode.value)
      case Kind.FLOAT: return Number(astNode.value)
      case Kind.BOOLEAN: return Boolean(astNode.value)
      case Kind.NULL: return null
      case Kind.LIST: return (astNode.values ?? []).map((v) => GraphQLJson.parseLiteral(v as never))
      case Kind.OBJECT: {
        const out: Record<string, unknown> = {}
        for (const f of astNode.fields ?? []) {
          const field = f as { name: { value: string }; value: unknown }
          out[field.name.value] = GraphQLJson.parseLiteral(field.value as never)
        }
        return out
      }
      default: return undefined
    }
  },
})

// ─── Row shaping helpers ────────────────────────────────────────────────────

function rowDoc(r: TableRow): Record<string, unknown> {
  const { id, createdAt, updatedAt, ...fields } = r
  return { ...fields }
}

/** Reused row loaders (live data → rows in REST row shape). */
async function loadRows(user: AuthenticatedUser, table: string): Promise<TableRow[]> {
  const records = await listKeysWithRehydrate(user, table)
  return records.map(recordToRow)
}

// ─── Build the auto-generated schema from the LIVE tables ──────────────────

async function buildSchemaFor(user: AuthenticatedUser, req: NextRequest): Promise<GraphQLSchema> {
  // SYSTEM collections (version history, webhook/backup registries, table
  // metadata, buckets…) are engine bookkeeping — GraphQL type names may not
  // start with "__" and none of them belong in the public schema.
  const collections = listCollections(user.dbUserId).filter(
    (c) => c.name !== SYSTEM_TABLES_COLLECTION && !isSystemCollection(c.name),
  )
  const schemaRecords = await listKeysWithRehydrate(user, SYSTEM_TABLES_COLLECTION).catch(() => [])
  const schemas = new Map<string, TableSchema | null>()
  for (const r of schemaRecords) {
    schemas.set(r.key, parseSchemaFromRecordValue(r.value))
  }

  const rowArgs = {
    filter: { type: new GraphQLList(GraphQLJson), description: 'Filters: [{field, op, value}] — ops: eq, neq, gt, gte, lt, lte, like, in, exists.' },
    sort: { type: GraphQLString, description: 'sort=field:asc|desc' },
    limit: { type: GraphQLInt },
    offset: { type: GraphQLInt },
  }

  async function pageOf(args: Record<string, unknown>, table: string): Promise<{
    rows: TableRow[]; total: number; matching: number; limit: number; offset: number; hasMore: boolean
  }> {
    const filters = Array.isArray(args.filter)
      ? (args.filter as Array<{ field: string; op: FilterOp; value: string }>)
      : []
    const limit = Math.max(1, Math.min(1000, (args.limit as number) ?? 50))
    const offset = Math.max(0, (args.offset as number) ?? 0)
    let rows = await loadRows(user, table)
    const total = rows.length
    rows = applyFilters(rows, filters)
    const matching = rows.length
    rows = sortRows(rows, parseSort(new URLSearchParams(args.sort ? `sort=${String(args.sort)}` : '')))
    const page = rows.slice(offset, offset + limit)
    return { rows: page, total, matching, limit, offset, hasMore: offset + page.length < matching }
  }

  const tableMetaType = new GraphQLObjectType({
    name: 'TableMeta',
    fields: {
      name: { type: new GraphQLNonNull(GraphQLString) },
      rows: { type: new GraphQLNonNull(GraphQLInt) },
      createdAt: { type: GraphQLString },
      hasSchema: { type: new GraphQLNonNull(GraphQLBoolean) },
    },
  })

  const columnDefType = new GraphQLObjectType({
    name: 'ColumnDef',
    fields: {
      name: { type: new GraphQLNonNull(GraphQLString) },
      type: { type: new GraphQLNonNull(GraphQLString) },
      primary: { type: GraphQLBoolean },
      unique: { type: GraphQLBoolean },
      nullable: { type: GraphQLBoolean },
      default: { type: GraphQLJson },
    },
  })

  const tableSchemaType = new GraphQLObjectType({
    name: 'TableSchema',
    fields: {
      name: { type: new GraphQLNonNull(GraphQLString) },
      columns: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(columnDefType))) },
      createdAt: { type: GraphQLString },
      updatedAt: { type: GraphQLString },
    },
  })

  const tableDetailType = new GraphQLObjectType({
    name: 'TableDetail',
    fields: {
      name: { type: new GraphQLNonNull(GraphQLString) },
      rows: { type: new GraphQLNonNull(GraphQLInt) },
      createdAt: { type: GraphQLString },
      schema: { type: tableSchemaType },
    },
  })

  const rowPageType = new GraphQLObjectType({
    name: 'RowPage',
    description: 'A page of rows (rows as JSON documents) + pagination meta.',
    fields: {
      rows: { type: new GraphQLNonNull(new GraphQLList(GraphQLJson)), resolve: (p: { rows: TableRow[] }) => p.rows.map((r) => ({ id: r.id, ...rowDoc(r), createdAt: r.createdAt, updatedAt: r.updatedAt })) },
      total: { type: new GraphQLNonNull(GraphQLInt) },
      matching: { type: new GraphQLNonNull(GraphQLInt) },
      limit: { type: new GraphQLNonNull(GraphQLInt) },
      offset: { type: new GraphQLNonNull(GraphQLInt) },
      hasMore: { type: new GraphQLNonNull(GraphQLBoolean) },
    },
  })

  const mutationResultType = new GraphQLObjectType({
    name: 'MutationResult',
    fields: {
      ok: { type: new GraphQLNonNull(GraphQLBoolean) },
      id: { type: GraphQLID },
      error: { type: GraphQLString },
      durable: { type: GraphQLBoolean },
    },
  })

  // Per-table typed row types + root query fields (auto-generated names).
  const queryFields: Record<string, import('graphql').GraphQLFieldConfig<any, any, any>> = {
    tables: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(tableMetaType))),
      resolve: () =>
        collections.map((c) => ({
          name: c.name,
          rows: c.records,
          createdAt: c.createdAt,
          hasSchema: (schemas.get(c.name)?.columns.length ?? 0) > 0,
        })),
    },
    table: {
      type: tableDetailType,
      args: { name: { type: new GraphQLNonNull(GraphQLString) } },
      resolve: (_s: unknown, args: Record<string, unknown>) => {
        const c = collections.find((x) => x.name === (args.name as string))
        if (!c) return null
        const schema = schemas.get(c.name) ?? null
        return { name: c.name, rows: c.records, createdAt: c.createdAt, schema: schema && schema.columns.length > 0 ? schema : null }
      },
    },
    rows: {
      type: new GraphQLNonNull(rowPageType),
      args: { table: { type: new GraphQLNonNull(GraphQLString) }, ...rowArgs },
      resolve: (_s: unknown, args: Record<string, unknown>) => pageOf(args, args.table as string),
    },
    row: {
      type: GraphQLJson,
      args: { table: { type: new GraphQLNonNull(GraphQLString) }, id: { type: new GraphQLNonNull(GraphQLID) } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const rec = await getKey(user, args.id as string, args.table as string)
        if (!rec) return null
        const r = recordToRow(rec)
        return { id: r.id, ...rowDoc(r), createdAt: r.createdAt, updatedAt: r.updatedAt }
      },
    },
  }

  for (const c of collections) {
    const schema = schemas.get(c.name) ?? null
    const safeName = c.name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1')
    if (!schema || schema.columns.length === 0) {
      // Schema-less table: rows as JSON documents.
      queryFields[safeName] = {
        type: new GraphQLNonNull(new GraphQLList(GraphQLJson)),
        args: { ...rowArgs },
        resolve: async (_s: unknown, args: Record<string, unknown>) => {
          const p = await pageOf(args, c.name)
          return p.rows.map((r) => ({ id: r.id, ...rowDoc(r), createdAt: r.createdAt, updatedAt: r.updatedAt }))
        },
      }
      continue
    }
    // Typed row type from the declared columns (JSONB columns → Json scalar).
    const fields: Record<string, import('graphql').GraphQLFieldConfig<any, any, any>> = {
      id: { type: new GraphQLNonNull(GraphQLID) },
      createdAt: { type: GraphQLString },
      updatedAt: { type: GraphQLString },
    }
    for (const col of schema.columns) {
      let t: import('graphql').GraphQLOutputType = GraphQLString
      if (col.type === 'number') t = GraphQLInt
      else if (col.type === 'boolean') t = GraphQLBoolean
      else if (col.type === 'json') t = GraphQLJson
      fields[col.name] = { type: t }
    }
    const typedRow = new GraphQLObjectType({
      name: `Row_${safeName}`,
      description: `Row of table "${c.name}".`,
      fields: () => fields,
    })
    queryFields[safeName] = {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(typedRow))),
      args: { ...rowArgs },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const p = await pageOf(args, c.name)
        return p.rows.map((r) => ({ id: r.id, ...rowDoc(r), createdAt: r.createdAt, updatedAt: r.updatedAt }))
      },
    }
  }

  // ── Mutations (write ops run authorize() with the right scope) ──
  const mutationFields: Record<string, import('graphql').GraphQLFieldConfig<any, any, any>> = {
    insertRow: {
      type: new GraphQLNonNull(mutationResultType),
      args: { table: { type: new GraphQLNonNull(GraphQLString) }, data: { type: new GraphQLNonNull(GraphQLJson) } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const table = args.table as string
        const z = authorize(user, req, { scope: 'write', table })
        if (!z.ok) return { ok: false, error: z.message }
        const data = (args.data && typeof args.data === 'object' && !Array.isArray(args.data)
          ? args.data
          : { value: args.data }) as Record<string, unknown>
        const id = typeof data.id === 'string' || typeof data.id === 'number' ? String(data.id) : undefined
        const fields = { ...data }
        delete fields.id
        const key = id ?? `row_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
        const res = await setKey(user, { collection: table, key, json: fields, source: 'api' })
        return { ok: true, id: key, durable: res.durable }
      },
    },
    updateRow: {
      type: new GraphQLNonNull(mutationResultType),
      args: { table: { type: new GraphQLNonNull(GraphQLString) }, id: { type: new GraphQLNonNull(GraphQLID) }, patch: { type: new GraphQLNonNull(GraphQLJson) } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const table = args.table as string
        const z = authorize(user, req, { scope: 'write', table })
        if (!z.ok) return { ok: false, error: z.message }
        const current = await getKey(user, args.id as string, table)
        if (!current) return { ok: false, error: `Row "${String(args.id)}" does not exist.` }
        const currentFields = (typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value)
          ? current.value
          : { value: current.value }) as Record<string, unknown>
        const merged = { ...currentFields, ...(args.patch as Record<string, unknown>) }
        const res = await setKey(user, { collection: table, key: args.id as string, json: merged, source: 'api' })
        return { ok: true, id: args.id as string, durable: res.durable }
      },
    },
    deleteRow: {
      type: new GraphQLNonNull(mutationResultType),
      args: { table: { type: new GraphQLNonNull(GraphQLString) }, id: { type: new GraphQLNonNull(GraphQLID) } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const table = args.table as string
        const z = authorize(user, req, { scope: 'delete', table })
        if (!z.ok) return { ok: false, error: z.message }
        const res = await deleteKey(user, args.id as string, table, 'api')
        if (!res.removed) return { ok: false, error: `Row "${String(args.id)}" does not exist.` }
        return { ok: true, id: args.id as string, durable: res.durable }
      },
    },
    createTable: {
      type: new GraphQLNonNull(mutationResultType),
      args: { name: { type: new GraphQLNonNull(GraphQLString) }, schema: { type: GraphQLJson } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const z = authorize(user, req, { scope: 'write' })
        if (!z.ok) return { ok: false, error: z.message }
        const check = parseSchema(String(args.name), args.schema)
        if (!check.ok) return { ok: false, error: check.error }
        const created = createCollectionName(user.dbUserId, check.schema.name)
        if (!created.ok) return { ok: false, error: created.error }
        if (check.schema.columns.length > 0) {
          const chatId = resolveChatId(user.dbUserId)
          const botToken = resolveBotToken(user.dbUserId)
          const botApiBaseUrl = ''
          upsertRecord(user.dbUserId, user.userId, {
            collection: SYSTEM_TABLES_COLLECTION,
            key: check.schema.name,
            value: schemaToRecordValue(check.schema),
            valueType: 'json',
            chatId,
            botToken,
            botApiBaseUrl,
          })
        }
        const durable = await flushAccountSync(user.userId).catch(() => false)
        await logAction(user, 'collection.create', undefined, `table=${check.schema.name} (graphql)`, 'api')
        return { ok: true, id: check.schema.name, durable }
      },
    },
    dropTable: {
      type: new GraphQLNonNull(mutationResultType),
      args: { name: { type: new GraphQLNonNull(GraphQLString) } },
      resolve: async (_s: unknown, args: Record<string, unknown>) => {
        const z = authorize(user, req, { scope: 'delete' })
        if (!z.ok) return { ok: false, error: z.message }
        const { deleteCollection, deleteRecord, findRecord } = await import('@/lib/data-store')
        const chatId = resolveChatId(user.dbUserId)
        const botToken = resolveBotToken(user.dbUserId)
        const botApiBaseUrl = ''
        if (findRecord(user.dbUserId, SYSTEM_TABLES_COLLECTION, String(args.name))) {
          deleteRecord(user.dbUserId, SYSTEM_TABLES_COLLECTION, String(args.name), chatId, botToken, botApiBaseUrl)
        }
        const removed = deleteCollection(user.dbUserId, String(args.name), chatId, botToken, botApiBaseUrl)
        if (removed === null) return { ok: false, error: `Table "${String(args.name)}" does not exist.` }
        const durable = await flushAccountSync(user.userId).catch(() => false)
        await logAction(user, 'collection.delete', undefined, `table=${String(args.name)} rows=${removed} (graphql)`, 'api')
        return { ok: true, id: args.name as string, durable }
      },
    },
  }

  return new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: () => queryFields }),
    mutation: new GraphQLObjectType({ name: 'Mutation', fields: () => mutationFields }),
  })
}

/**
 * POST /api/v1/graphql — the auto-generated GraphQL API.
 * Body: { "query": "…", "variables"?: {...}, "operationName"?: "…" }
 * Auth: Bearer kv_live_xxx (same authorize() policy as REST).
 *
 * The schema is generated from the account's LIVE tables on every request:
 * create/drop a table or declare a schema and the very next request reflects
 * it — no stale schema responses, no manual registration. Depth + field-count
 * limits guard against expensive queries.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  let body: { query?: string; variables?: Record<string, unknown>; operationName?: string }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return fail('Expected a JSON body: { query, variables?, operationName? }.', 400)
  }
  if (!body.query || typeof body.query !== 'string') {
    return fail('A GraphQL "query" string is required.', 400)
  }

  const c = complexityOf(body.query)
  if ('error' in c) return fail(c.error, 400)
  if (c.fields > MAX_QUERY_FIELDS) {
    return fail(`Query selects ${c.fields} fields — the limit is ${MAX_QUERY_FIELDS}. Split the query.`, 400, { code: 'complexity_limited' })
  }
  if (c.depth > MAX_DEPTH) {
    return fail(`Query depth ${c.depth} exceeds the limit of ${MAX_DEPTH}.`, 400, { code: 'depth_limited' })
  }

  const schema = await buildSchemaFor(user, req)
  const result = await graphql({
    schema,
    source: body.query,
    variableValues: body.variables,
    operationName: body.operationName,
  })
  if (result.errors && result.errors.length > 0) {
    return Response.json(
      { ok: false, errors: result.errors.map((e) => e.message) },
      { status: 200 },
    )
  }
  return Response.json({ ok: true, data: result.data })
}

/** GET /api/v1/graphql — small introspection summary (which query fields exist). */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  const schema = await buildSchemaFor(user, req)
  const qType = schema.getQueryType()
  const mType = schema.getMutationType()
  return ok({
    queries: qType ? Object.keys(qType.getFields()) : [],
    mutations: mType ? Object.keys(mType.getFields()) : [],
    limits: { maxDepth: MAX_DEPTH, maxQueryFields: MAX_QUERY_FIELDS },
    note: 'POST { query, variables? } — the schema is generated from your live tables on every request.',
  })
}

export const POST = withAccount(POST_handler)
export const GET = withAccount(GET_handler)
