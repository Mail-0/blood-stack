import { createHash } from 'node:crypto'

export type SqlDialect = 'sqlite' | 'postgres'

export type SqlMigration = {
  name: string
  checksum: string
  statements: string[]
}

export interface RawSqliteExecutor {
  execute(sql: string, ...params: unknown[]): Promise<unknown>
}

export interface RawPostgresTx {
  unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
}

export interface RawPostgresClient {
  unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  begin<T>(fn: (tx: RawPostgresTx) => Promise<T>): Promise<T>
  close?(): Promise<void>
}

export interface SqlConnection {
  readonly dialect: SqlDialect
  readonly schema?: string
  execute<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>
  transaction<T>(fn: (tx: SqlConnection) => Promise<T>): Promise<T>
  listTables(): Promise<{ name: string; sql: string }[]>
  getTableColumns(table: string): Promise<string[]>
  migrate(migrations: SqlMigration[]): Promise<void>
}

export interface SqlDriver {
  readonly dialect: SqlDialect
  forActor(actor: string, actorKey: string, rivetDb: RawSqliteExecutor): SqlConnection
  close(): Promise<void>
}

export function normalizeRows<T = Record<string, unknown>>(rows: unknown): T[] {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row as T
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
      out[k] = typeof v === 'bigint' ? Number(v) : v
    }
    return out as T
  })
}

export function translatePlaceholdersToPostgres(sql: string): string {
  let out = ''
  let paramIndex = 1
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (inLineComment) {
      out += ch
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      out += ch
      if (ch === '*' && next === '/') {
        out += next
        i++
        inBlockComment = false
      }
      continue
    }
    if (inSingle) {
      out += ch
      if (ch === "'") {
        if (next === "'") {
          out += next
          i++
        } else {
          inSingle = false
        }
      }
      continue
    }
    if (inDouble) {
      out += ch
      if (ch === '"') {
        if (next === '"') {
          out += next
          i++
        } else {
          inDouble = false
        }
      }
      continue
    }
    if (ch === '-' && next === '-') {
      inLineComment = true
      out += ch + next
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      out += ch + next
      i++
      continue
    }
    if (ch === "'") {
      inSingle = true
      out += ch
      continue
    }
    if (ch === '"') {
      inDouble = true
      out += ch
      continue
    }
    if (ch === '?') {
      out += `$${paramIndex++}`
      continue
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1
      while (end < sql.length && /[a-zA-Z0-9_]/.test(sql[end])) end++
      const word = sql.slice(i, end)
      const hasTableContext = /\b(?:from|into|table|index|update)\b/i.test(sql)
      out += word === 'user' && hasTableContext ? '"user"' : word
      i = end - 1
      continue
    }
    out += ch
  }

  return out
}

export function translateMigrationForPostgres(stmt: string): string | null {
  const trimmed = stmt.trim()
  if (!trimmed) return null
  if (/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(trimmed) && /\bUSING\s+fts5\b/i.test(trimmed)) {
    return null
  }
  if (/^CREATE\s+TRIGGER\b/i.test(trimmed) && /\b(?:fts5|[a-z0-9_]+_fts)\b|values\s*\(\s*'delete'/i.test(trimmed)) {
    return null
  }
  if (/^INSERT\s+INTO\s+[a-zA-Z0-9_"]*_fts\b/i.test(trimmed)) {
    return null
  }
  const ddl = trimmed
    .replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bINTEGER\b/gi, 'BIGINT')
    .replace(/\bBLOB\b/gi, 'BYTEA')
    .replace(/\bREAL\b/gi, 'DOUBLE PRECISION')
  return translatePlaceholdersToPostgres(ddl)
}

export function actorSchemaName(actor: string, actorKey: string, explicitSchema?: string): string {
  let prefix = 'stack'
  if (explicitSchema && explicitSchema.trim()) {
    const cleaned = explicitSchema.trim()
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleaned)) {
      throw new Error(`invalid STACK_DATABASE_SCHEMA identifier: ${cleaned}`)
    }
    prefix = cleaned.slice(0, 24)
  }
  const safeActor = actor.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24) || 'actor'
  const hash = createHash('sha256').update(`${actor}:${actorKey}`).digest('hex').slice(0, 12)
  return `${prefix}_${safeActor}_${hash}`
}

async function applyTrackedMigrations(conn: SqlConnection, migrations: SqlMigration[]): Promise<void> {
  const intType = conn.dialect === 'postgres' ? 'BIGINT' : 'INTEGER'
  await conn.execute(
    `CREATE TABLE IF NOT EXISTS _stack_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at ${intType} NOT NULL)`,
  )
  await conn.execute(
    `CREATE TABLE IF NOT EXISTS _stack_state (id ${intType} PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at ${intType} NOT NULL)`,
  )
  await conn.execute(
    `CREATE TABLE IF NOT EXISTS _stack_scheduled_jobs (id TEXT PRIMARY KEY, run_at ${intType} NOT NULL, actor TEXT NOT NULL, actor_key TEXT NOT NULL, action TEXT NOT NULL, credential TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts ${intType} NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', created_at ${intType} NOT NULL)`,
  )
  const applied = await conn.execute<{ name: string; checksum: string }>(
    'SELECT name, checksum FROM _stack_migrations',
  )
  const byName = new Map(applied.map((row) => [row.name, row.checksum]))
  for (const migration of migrations) {
    const existing = byName.get(migration.name)
    if (existing !== undefined) {
      if (existing !== migration.checksum) {
        const err = new Error(`migration ${migration.name} was modified after being applied`)
        ;(err as { code?: string }).code = 'migration_checksum_mismatch'
        throw err
      }
      continue
    }
    if (conn.dialect === 'sqlite') {
      await conn.execute('SAVEPOINT stack_migration')
      try {
        for (const stmt of migration.statements) {
          await conn.execute(stmt)
        }
        await conn.execute(
          'INSERT INTO _stack_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
          migration.name,
          migration.checksum,
          Date.now(),
        )
        await conn.execute('RELEASE SAVEPOINT stack_migration')
      } catch (err) {
        await conn.execute('ROLLBACK TO SAVEPOINT stack_migration').catch(() => {})
        await conn.execute('RELEASE SAVEPOINT stack_migration').catch(() => {})
        throw err
      }
    } else {
      await conn.transaction(async (tx) => {
        for (const stmt of migration.statements) {
          const translated = translateMigrationForPostgres(stmt)
          if (!translated) continue
          await tx.execute(translated)
        }
        await tx.execute(
          'INSERT INTO _stack_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
          migration.name,
          migration.checksum,
          Date.now(),
        )
      })
    }
  }
}

export function createSqliteConnection(rivetDb: RawSqliteExecutor): SqlConnection {
  const conn: SqlConnection = {
    dialect: 'sqlite',
    async execute<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      const rows = await rivetDb.execute(sql, ...params)
      return normalizeRows<T>(rows)
    },
    async transaction<T>(fn: (tx: SqlConnection) => Promise<T>): Promise<T> {
      await rivetDb.execute('BEGIN')
      try {
        const result = await fn(conn)
        await rivetDb.execute('COMMIT')
        return result
      } catch (err) {
        await rivetDb.execute('ROLLBACK').catch(() => {})
        throw err
      }
    },
    async listTables() {
      const rows = await conn.execute<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      return rows.map((r) => ({ name: r.name, sql: r.sql ?? '' }))
    },
    async getTableColumns(table: string) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return []
      const info = await conn.execute<{ name: string }>(`PRAGMA table_info("${table}")`)
      return info.map((col) => col.name).filter((col) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col))
    },
    async migrate(migrations: SqlMigration[]) {
      await applyTrackedMigrations(conn, migrations)
    },
  }
  return conn
}

export function createSqliteDriver(): SqlDriver {
  return {
    dialect: 'sqlite',
    forActor(_actor: string, _actorKey: string, rivetDb: RawSqliteExecutor) {
      return createSqliteConnection(rivetDb)
    },
    async close() {},
  }
}

function createPostgresTxConnection(tx: RawPostgresTx, schema: string): SqlConnection {
  const txConn: SqlConnection = {
    dialect: 'postgres',
    schema,
    async execute<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      const pgSql = translatePlaceholdersToPostgres(sql)
      const rows = await tx.unsafe<T>(pgSql, params)
      return normalizeRows<T>(rows)
    },
    async transaction<T>(fn: (inner: SqlConnection) => Promise<T>): Promise<T> {
      await tx.unsafe('SAVEPOINT stack_nested_tx')
      try {
        const res = await fn(txConn)
        await tx.unsafe('RELEASE SAVEPOINT stack_nested_tx')
        return res
      } catch (err) {
        await tx.unsafe('ROLLBACK TO SAVEPOINT stack_nested_tx').catch(() => {})
        await tx.unsafe('RELEASE SAVEPOINT stack_nested_tx').catch(() => {})
        throw err
      }
    },
    async listTables() {
      const rows = await txConn.execute<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name",
        schema,
      )
      return rows.map((r) => ({ name: r.table_name, sql: '' }))
    },
    async getTableColumns(table: string) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return []
      const rows = await txConn.execute<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
        schema,
        table,
      )
      return rows.map((r) => r.column_name).filter((col) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col))
    },
    async migrate(migrations: SqlMigration[]) {
      await applyTrackedMigrations(txConn, migrations)
    },
  }
  return txConn
}

export function createPostgresConnection(client: RawPostgresClient, schema: string): SqlConnection {
  let schemaReady: Promise<void> | null = null
  const ensureSchema = () => {
    if (!schemaReady) {
      schemaReady = client
        .unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
        .then(() => undefined)
        .catch((err) => {
          schemaReady = null
          throw err
        })
    }
    return schemaReady
  }

  const conn: SqlConnection = {
    dialect: 'postgres',
    schema,
    async execute<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      await ensureSchema()
      return client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
        const pgSql = translatePlaceholdersToPostgres(sql)
        const rows = await tx.unsafe<T>(pgSql, params)
        return normalizeRows<T>(rows)
      })
    },
    async transaction<T>(fn: (tx: SqlConnection) => Promise<T>): Promise<T> {
      await ensureSchema()
      return client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
        return fn(createPostgresTxConnection(tx, schema))
      })
    },
    async listTables() {
      const rows = await conn.execute<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name",
        schema,
      )
      return rows.map((r) => ({ name: r.table_name, sql: '' }))
    },
    async getTableColumns(table: string) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return []
      const rows = await conn.execute<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
        schema,
        table,
      )
      return rows.map((r) => r.column_name).filter((col) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col))
    },
    async migrate(migrations: SqlMigration[]) {
      await ensureSchema()
      await applyTrackedMigrations(conn, migrations)
    },
  }
  return conn
}

export function createPostgresDriver(client: RawPostgresClient, explicitSchema?: string): SqlDriver {
  const conns = new Map<string, SqlConnection>()
  return {
    dialect: 'postgres',
    forActor(actor: string, actorKey: string) {
      const schema = actorSchemaName(actor, actorKey, explicitSchema)
      let conn = conns.get(schema)
      if (!conn) {
        conn = createPostgresConnection(client, schema)
        conns.set(schema, conn)
      }
      return conn
    },
    async close() {
      if (typeof client.close === 'function') {
        await client.close()
      }
    },
  }
}

export function createSqlDriverFromEnv(databaseUrl?: string, explicitSchema?: string): SqlDriver {
  const trimmed = (databaseUrl ?? '').trim()
  if (!trimmed) {
    return createSqliteDriver()
  }
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error('STACK_DATABASE_URL must start with postgres:// or postgresql://')
  }
  const pg = new Bun.SQL({ url: trimmed, bigint: true }) as unknown as RawPostgresClient
  return createPostgresDriver(pg, explicitSchema)
}
