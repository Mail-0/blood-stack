export type MutationEvent = {
  id: number
  timestamp: number
  actor: string
  key: string
  action: string
  ok: boolean
  error: string
  stateChanged: boolean
  tables: string[]
  durationMs: number
}

export type InvalidationEvent = {
  id: number
  timestamp: number
  socketId: string
  actor: string
  key: string
  subscriptionId: string
  query: string
  stateHit: boolean
  dbHit: boolean
  depHit: boolean
  tables: string[]
}

const MAX_RECENT_EVENTS = 100

const MUTATING_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'TRIGGER',
])

const ALLOWED_FIRST_KEYWORDS = new Set(['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA'])

const READ_ONLY_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'DATABASE_LIST',
  'COMPILE_OPTIONS',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
])

function stripSqlStringsAndComments(sql: string): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  let inBracket = false
  let inBacktick = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ' '
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        out += ' '
        i++
      }
      continue
    }

    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i++
        else inSingle = false
      }
      continue
    }

    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i++
        else inDouble = false
      }
      continue
    }

    if (inBracket) {
      if (ch === ']') inBracket = false
      continue
    }

    if (inBacktick) {
      if (ch === '`') {
        if (next === '`') i++
        else inBacktick = false
      }
      continue
    }

    if (ch === '-' && next === '-') {
      inLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      out += ' '
      continue
    }

    if (ch === '"') {
      inDouble = true
      out += ' '
      continue
    }

    if (ch === '[') {
      inBracket = true
      out += ' '
      continue
    }

    if (ch === '`') {
      inBacktick = true
      out += ' '
      continue
    }

    out += ch
  }

  return out
}

function stripSqlCommentsAndSingleQuotes(sql: string): string {
  let out = ''
  let inSingle = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ' '
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        out += ' '
        i++
      }
      continue
    }

    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i++
        else inSingle = false
      }
      continue
    }

    if (ch === '-' && next === '-') {
      inLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      out += ' '
      continue
    }

    out += ch
  }

  return out
}

function stripSqlComments(sql: string): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ' '
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        out += ' '
        i++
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
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    out += ch
  }

  return out
}

export function validateReadOnlySql(
  sql: string,
  splitStatements: (input: string) => string[],
): { ok: true; sql: string } | { ok: false; error: string } {
  const trimmed = sql.trim()
  if (!trimmed) return { ok: false, error: 'SQL query is required' }
  const statements = splitStatements(trimmed)
  if (statements.length !== 1) {
    return { ok: false, error: 'only a single read-only SQL statement is allowed' }
  }
  const stmt = statements[0]
  if (/\b_stack_scheduled_jobs\b/i.test(stripSqlCommentsAndSingleQuotes(stmt))) {
    return { ok: false, error: 'direct SQL queries against _stack_scheduled_jobs are not allowed; use the Jobs tab or Table Browser' }
  }
  const cleaned = stripSqlStringsAndComments(stmt)
  const words = cleaned.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)?.map((w) => w.toUpperCase()) ?? []
  if (words.length === 0) {
    return { ok: false, error: 'SQL query is empty' }
  }
  const first = words[0]
  if (!ALLOWED_FIRST_KEYWORDS.has(first)) {
    return { ok: false, error: `read-only query must start with SELECT, WITH, EXPLAIN, or PRAGMA (got ${first})` }
  }
  if (first === 'PRAGMA') {
    const pragmaText = stripSqlComments(stmt).trim()
    const pragmaMatch =
      /^PRAGMA\s+(?:(?:main|temp)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*(?:'[^']*'|"[^"]*"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_]*|\d+)\s*\))?$/i.exec(
        pragmaText,
      )
    if (!pragmaMatch || !READ_ONLY_PRAGMAS.has(pragmaMatch[1].toUpperCase())) {
      return { ok: false, error: 'only read-only PRAGMA inspection statements are allowed' }
    }
    return { ok: true, sql: stmt }
  }
  if (first !== 'EXPLAIN') {
    for (let i = 0; i < words.length; i++) {
      const word = words[i]
      if (MUTATING_KEYWORDS.has(word)) {
        return { ok: false, error: `mutating SQL keyword ${word} is not allowed in read-only queries` }
      }
      if (word === 'REPLACE' && (i === 0 || words[i + 1] === 'INTO')) {
        return { ok: false, error: 'mutating SQL keyword REPLACE is not allowed in read-only queries' }
      }
    }
  }
  return { ok: true, sql: stmt }
}

export function sanitizeScheduledJobRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row
    if ('credential' in row) {
      return { ...row, credential: '[redacted]' }
    }
    return row
  })
}

export class DashboardTracker {
  private nextMutationId = 1
  private nextInvalidationId = 1
  private knownKeys = new Map<string, Set<string>>()
  private mutations: MutationEvent[] = []
  private invalidations: InvalidationEvent[] = []

  recordActorKey(actor: string, key: string) {
    if (!actor || !key || key === '__auth') return
    let keys = this.knownKeys.get(actor)
    if (!keys) {
      keys = new Set()
      this.knownKeys.set(actor, keys)
    }
    keys.add(key)
  }

  getKnownKeys(actor?: string): { actor: string; keys: string[] }[] {
    if (actor) {
      const keys = this.knownKeys.get(actor)
      return [{ actor, keys: keys ? [...keys].sort() : [] }]
    }
    return [...this.knownKeys.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, keys]) => ({ actor: name, keys: [...keys].sort() }))
  }

  recordMutation(ev: Omit<MutationEvent, 'id' | 'timestamp'>) {
    this.recordActorKey(ev.actor, ev.key)
    this.mutations.unshift({
      id: this.nextMutationId++,
      timestamp: Date.now(),
      ...ev,
    })
    if (this.mutations.length > MAX_RECENT_EVENTS) {
      this.mutations.length = MAX_RECENT_EVENTS
    }
  }

  recordInvalidation(ev: Omit<InvalidationEvent, 'id' | 'timestamp'>) {
    this.invalidations.unshift({
      id: this.nextInvalidationId++,
      timestamp: Date.now(),
      ...ev,
    })
    if (this.invalidations.length > MAX_RECENT_EVENTS) {
      this.invalidations.length = MAX_RECENT_EVENTS
    }
  }

  getRecentMutations(limit = 50): MutationEvent[] {
    return this.mutations.slice(0, Math.max(1, Math.min(limit, MAX_RECENT_EVENTS)))
  }

  getRecentInvalidations(limit = 50): InvalidationEvent[] {
    return this.invalidations.slice(0, Math.max(1, Math.min(limit, MAX_RECENT_EVENTS)))
  }
}
