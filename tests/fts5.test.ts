import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkActorSql,
  diffSchemaMigrations,
  ftsTableToCreateSql,
  ftsTableToTriggerSqls,
  generateDbBlood,
  parseSchemaSource,
  schemaToDdl,
} from '../cli/db'
import { startEngine, startHost } from '../cli/stack'
import { extractReadAccess, extractWriteEffects, isQueryAffectedByWrites } from '../host/invalidation'

const ports = { engine: 6452, runner: 6453, gateway: 8800 }
const token = 'fts-e2e-token'
let host: Awaited<ReturnType<typeof startHost>>

beforeAll(async () => {
  await startEngine('blood-stack-fts-test', ports.engine)
  host = await startHost(ports, { STACK_AUTH_TOKEN: token })
}, 120_000)

afterAll(async () => {
  host.child.kill()
  await host.child.exited
})

const sampleSchemaSrc = `
namespace db

pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "docs",
                columns: [
                    stack.Column { name: "id", kind: .Int, primary_key: true, autoincrement: true },
                    stack.Column { name: "title", kind: .Text },
                    stack.Column { name: "body", kind: .Text },
                ],
                indexes: [],
            },
        ],
        fts_tables: [
            stack.FtsTable {
                name: "docs_fts",
                columns: ["title", "body"],
                content_table: "docs",
                content_rowid: "id",
                tokenize: "porter unicode61",
            },
            stack.FtsTable {
                name: "scratch_fts",
                columns: ["note"],
            },
        ],
    }
}
`

test('FTS5 schema parsing, DDL/trigger generation, and SQLite execution', () => {
  const parsed = parseSchemaSource(sampleSchemaSrc, 'app/db/schema.blood')
  expect(parsed.diagnostics).toEqual([])
  expect(parsed.schema.ftsTables.length).toBe(2)
  expect(parsed.schema.ftsTables[0]?.contentTable).toBe('docs')
  expect(parsed.schema.ftsTables[0]?.tokenize).toBe('porter unicode61')

  const ddl = schemaToDdl(parsed.schema).join('\n')
  expect(ddl).toContain("CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(title, body, content='docs', content_rowid='id', tokenize='porter unicode61');")
  expect(ddl).toContain('CREATE TRIGGER IF NOT EXISTS docs_fts_ai AFTER INSERT ON docs')
  expect(ddl).toContain('CREATE TRIGGER IF NOT EXISTS docs_fts_ad AFTER DELETE ON docs')
  expect(ddl).toContain('CREATE TRIGGER IF NOT EXISTS docs_fts_au AFTER UPDATE ON docs')
  expect(ddl).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS scratch_fts USING fts5(note);')

  const db = new Database(':memory:')
  db.exec(ddl)
  db.query('INSERT INTO docs (title, body) VALUES (?, ?)').run('Bloodlang FTS5', 'Full-text search in SQLite actors')
  db.query('INSERT INTO docs (title, body) VALUES (?, ?)').run('Unrelated', 'Nothing relevant here')
  const matches = db
    .query('SELECT rowid, bm25(docs_fts) AS rank, title, body FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank LIMIT ?')
    .all('search', 10) as Array<{ rowid: number; title: string }>
  expect(matches.length).toBe(1)
  expect(matches[0]?.title).toBe('Bloodlang FTS5')

  db.query('UPDATE docs SET body = ? WHERE id = ?').run('Updated content without keyword', matches[0]!.rowid)
  const afterUpdate = db
    .query('SELECT rowid FROM docs_fts WHERE docs_fts MATCH ?')
    .all('search') as Array<{ rowid: number }>
  expect(afterUpdate.length).toBe(0)
  db.close()
})

test('FTS5 schema validation catches missing content tables and columns', () => {
  const bad = parseSchemaSource(
    `
namespace db
pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "docs",
                columns: [
                    stack.Column { name: "id", kind: .Int, primary_key: true },
                    stack.Column { name: "title", kind: .Text },
                ],
                indexes: [],
            },
        ],
        fts_tables: [
            stack.FtsTable {
                name: "docs_fts",
                columns: ["title", "missing_col"],
                content_table: "docs",
            },
        ],
    }
}
`,
    'schema.blood',
  )
  expect(bad.diagnostics.some((d) => d.code === 'schema_unknown_fts_column')).toBe(true)
})

test('FTS5 migration diffing, typed helper codegen, and checkActorSql MATCH validation', () => {
  const parsed = parseSchemaSource(sampleSchemaSrc, 'app/db/schema.blood')
  const migDir = mkdtempSync(join(tmpdir(), 'blood-stack-fts-'))
  try {
    const initialDiff = diffSchemaMigrations(parsed.schema, migDir)
    expect(initialDiff.statements.some((s) => s.includes('CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts'))).toBe(true)
    expect(initialDiff.statements.some((s) => s.includes('CREATE TRIGGER IF NOT EXISTS docs_fts_ai'))).toBe(true)
    expect(initialDiff.statements.some((s) => s.includes("INSERT INTO docs_fts(docs_fts) VALUES ('rebuild');"))).toBe(true)

    const upgradeDb = new Database(':memory:')
    upgradeDb.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL);')
    upgradeDb.query('INSERT INTO docs (title, body) VALUES (?, ?)').run('Pre-upgrade', 'legacy searchable row')
    upgradeDb.exec(initialDiff.statements.filter((s) => !s.startsWith('CREATE TABLE')).join('\n'))
    const upgraded = upgradeDb
      .query('SELECT rowid, title FROM docs_fts WHERE docs_fts MATCH ?')
      .all('searchable') as Array<{ rowid: number; title: string }>
    expect(upgraded.length).toBe(1)
    expect(upgraded[0]?.title).toBe('Pre-upgrade')
    upgradeDb.exec('DELETE FROM docs')
    expect(upgradeDb.query('SELECT rowid FROM docs_fts WHERE docs_fts MATCH ?').all('searchable').length).toBe(0)
    upgradeDb.close()

    writeFileSync(join(migDir, '0001_init.sql'), `${schemaToDdl(parsed.schema).join('\n')}\n`)
    const cleanDiff = diffSchemaMigrations(parsed.schema, migDir)
    expect(cleanDiff.inSync).toBe(true)
    expect(cleanDiff.statements).toEqual([])
    expect(cleanDiff.diagnostics).toEqual([])
  } finally {
    rmSync(migDir, { recursive: true, force: true })
  }

  const generated = generateDbBlood(parsed.schema)
  expect(generated).toContain('pub struct DocsFtsSearchRow')
  expect(generated).toContain('pub fn search_docs_fts(')
  expect(generated).toContain('WHERE docs_fts MATCH ? ORDER BY rank LIMIT ?')
  expect(generated).toContain('pub fn insert_scratch_fts(')
  expect(generated).toContain('pub fn delete_scratch_fts_by_rowid(')

  const validSql = `
pub fn query_find(mut ctx: stack.QueryContext<State>) -> Result<Vec<Row>, stack.Yield> {
    ctx.db.query<Row>("SELECT rowid, title, body FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank LIMIT ?", ["hello", "5"])
}
`
  expect(checkActorSql(parsed.schema, [{ file: 'app/actors/docs.blood', src: validSql }])).toEqual([])

  const invalidMatchSql = `
pub fn query_bad(mut ctx: stack.QueryContext<State>) -> Result<Vec<Row>, stack.Yield> {
    ctx.db.query<Row>("SELECT id, title FROM docs WHERE title MATCH ?", ["hello"])
}
`
  const badDiags = checkActorSql(parsed.schema, [{ file: 'app/actors/docs.blood', src: invalidMatchSql }])
  expect(badDiags.length).toBe(1)
  expect(badDiags[0]?.code).toBe('sql_invalid_fts_match')

  expect(ftsTableToCreateSql(parsed.schema.ftsTables[0]!)).toContain('USING fts5')
  expect(ftsTableToTriggerSqls(parsed.schema.ftsTables[0]!).length).toBe(3)
})

test('FTS5 reactive invalidation invalidates MATCH reads on content table or FTS table writes', () => {
  const reads = extractReadAccess(
    'SELECT rowid, bm25(audit_entries_fts) AS rank, summary FROM audit_entries_fts WHERE audit_entries_fts MATCH ? ORDER BY rank LIMIT ?',
    ['deploy', '10'],
  )
  expect(reads.length).toBe(1)
  expect(reads[0]?.table).toBe('audit_entries_fts')
  expect(reads[0]?.orGroups.some((group) => group.some((p) => p.op === 'MATCH'))).toBe(true)

  const ftsContentMap = { audit_entries_fts: 'audit_entries' }
  const writeContentTable = extractWriteEffects([
    {
      sql: 'INSERT INTO audit_entries (source_actor, source_key, summary, user) VALUES (?, ?, ?, ?)',
      params: ['counter', 'k1', 'deploy succeeded', 'alice'],
    },
  ])
  const writeUnrelatedTable = extractWriteEffects([
    {
      sql: 'INSERT INTO counter_events (action, count, user) VALUES (?, ?, ?)',
      params: ['add:1', '1', 'alice'],
    },
  ])
  const writeFtsDirectly = extractWriteEffects([
    { sql: 'INSERT INTO audit_entries_fts (summary) VALUES (?)', params: ['direct'] },
  ])

  expect(isQueryAffectedByWrites(reads, writeContentTable, [], ftsContentMap)).toBe(true)
  expect(isQueryAffectedByWrites(reads, writeFtsDirectly, [], ftsContentMap)).toBe(true)
  expect(isQueryAffectedByWrites(reads, writeUnrelatedTable, [], ftsContentMap)).toBe(false)
})

test('E2E: audit_entries_fts MATCH query and reactive /api/sync invalidation on audit_entries write', async () => {
  const key = `fts-${Date.now()}`
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

  const r1 = await fetch(`${host.url}/api/actors/audit/${key}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: { Record: { source_actor: 'counter', source_key: 'main', summary: 'alpha rocket launch' } },
    }),
  })
  expect(r1.status).toBe(200)

  const searchRes = await fetch(
    `${host.url}/api/query/audit/${key}/search?args=${encodeURIComponent(JSON.stringify({ query: 'rocket', limit: 10 }))}`,
    { headers: { authorization: `Bearer ${token}` } },
  )
  expect(searchRes.status).toBe(200)
  const initialRows = JSON.parse(((await searchRes.json()) as { data: string }).data) as Array<{ summary: string }>
  expect(initialRows.length).toBe(1)
  expect(initialRows[0]?.summary).toBe('alpha rocket launch')

  const ws = new WebSocket(`${host.url.replace('http', 'ws')}/api/sync?token=${token}`)
  const messages: Array<{ op: string; updates: Array<{ id: string; data: string }> }> = []
  let wake: (() => void) | null = null
  ws.onmessage = (event) => {
    messages.push(JSON.parse(String(event.data)))
    wake?.()
    wake = null
  }
  const waitFor = async (predicate: () => boolean, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for FTS5 sync transition')
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 100)
      })
    }
  }
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('ws failed'))
  })

  const subId = `audit/${key}/search/{"query":"rocket","limit":10}`
  ws.send(
    JSON.stringify({
      op: 'modify',
      add: [{ id: subId, actor: 'audit', key, query: 'search', args: JSON.stringify({ query: 'rocket', limit: 10 }) }],
      remove: [],
    }),
  )
  await waitFor(() => messages.some((m) => m.updates?.some((u) => u.id === subId)))
  await Bun.sleep(200)

  const r2 = await fetch(`${host.url}/api/actors/audit/${key}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: { Record: { source_actor: 'counter', source_key: 'main', summary: 'beta rocket booster' } },
    }),
  })
  expect(r2.status).toBe(200)

  await waitFor(() =>
    messages.some((m) =>
      m.updates?.some((u) => {
        if (u.id !== subId) return false
        const rows = JSON.parse(u.data) as Array<{ summary: string }>
        return rows.length === 2
      }),
    ),
  )
  ws.close()
}, 20_000)
