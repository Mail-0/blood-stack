import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkActorSql,
  diffSchemaMigrations,
  generateDbBlood,
  generateMigrationFile,
  parseSchemaSource,
} from '../cli/db'
import { extractReadAccess, extractWriteEffects, isQueryAffectedByWrites } from '../host/invalidation'

const sampleSchemaSrc = `namespace db

pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "tasks",
                columns: [
                    stack.Column { name: "id", kind: .Int, primary_key: true, autoincrement: true },
                    stack.Column { name: "owner", kind: .Text },
                    stack.Column { name: "status", kind: .Text, default_sql: "'open'" },
                    stack.Column { name: "priority", kind: .Int },
                    stack.Column { name: "note", kind: .Text, nullable: true },
                ],
                indexes: [
                    stack.Index { name: "idx_tasks_owner", columns: ["owner"] },
                    stack.Index { name: "idx_tasks_owner_status", columns: ["owner", "status"], unique: true },
                ],
            },
        ],
    }
}
`

test('parseSchemaSource parses tables, columns, indexes, and emits diagnostics on errors', () => {
  const parsed = parseSchemaSource(sampleSchemaSrc)
  expect(parsed.diagnostics).toEqual([])
  expect(parsed.schema.tables.length).toBe(1)
  expect(parsed.schema.tables[0].name).toBe('tasks')
  expect(parsed.schema.tables[0].columns.map((c) => [c.name, c.kind, c.nullable])).toEqual([
    ['id', 'Int', false],
    ['owner', 'Text', false],
    ['status', 'Text', false],
    ['priority', 'Int', false],
    ['note', 'Text', true],
  ])
  expect(parsed.schema.tables[0].indexes).toEqual([
    { name: 'idx_tasks_owner', columns: ['owner'], unique: false },
    { name: 'idx_tasks_owner_status', columns: ['owner', 'status'], unique: true },
  ])

  const badIndex = parseSchemaSource(`namespace db
pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "items",
                columns: [stack.Column { name: "id", kind: .Int, primary_key: true }],
                indexes: [stack.Index { name: "idx_missing", columns: ["ghost"] }],
            },
        ],
    }
}`)
  expect(badIndex.diagnostics.some((d) => d.code === 'schema_unknown_index_column')).toBe(true)

  const generated = generateDbBlood(parsed.schema)
  expect(generated).toContain('pub struct TasksRow')
  expect(generated).toContain('pub note: Option<str>')
  expect(generated).toContain('pub fn insert_tasks(mut db: stack.Db, row: NewTasks)')
  expect(generated).toContain('pub fn find_tasks_by_id(mut db: stack.ReadDb, id: i64)')
})

test('diffSchemaMigrations and generateMigrationFile handle tables, columns, indexes, and warnings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-stack-mig-'))
  try {
    const initial = parseSchemaSource(sampleSchemaSrc).schema
    const firstDiff = diffSchemaMigrations(initial, dir)
    expect(firstDiff.inSync).toBe(false)
    expect(firstDiff.statements.length).toBe(3)
    expect(firstDiff.statements[0]).toContain('CREATE TABLE IF NOT EXISTS tasks')
    expect(firstDiff.statements[1]).toContain('CREATE INDEX IF NOT EXISTS idx_tasks_owner')
    expect(firstDiff.statements[2]).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_owner_status')

    const gen1 = generateMigrationFile(initial, dir, 'init_tasks')
    expect(gen1.created).toBe(true)
    expect(gen1.file).toBe('0001_init_tasks.sql')
    expect(readFileSync(join(dir, '0001_init_tasks.sql'), 'utf8')).toContain('CREATE TABLE IF NOT EXISTS tasks')

    const afterGen1 = diffSchemaMigrations(initial, dir)
    expect(afterGen1.inSync).toBe(true)
    expect(afterGen1.statements).toEqual([])

    const updated = structuredClone(initial)
    updated.tables[0].columns.push({
      name: 'archived',
      kind: 'Bool',
      primaryKey: false,
      autoincrement: false,
      nullable: false,
      unique: false,
      defaultSql: '0',
    })
    updated.tables[0].indexes = [
      { name: 'idx_tasks_owner', columns: ['owner'], unique: false },
      { name: 'idx_tasks_priority', columns: ['priority'], unique: false },
    ]

    const secondDiff = diffSchemaMigrations(updated, dir)
    expect(secondDiff.inSync).toBe(false)
    expect(secondDiff.statements).toContain('ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;')
    expect(secondDiff.statements).toContain('CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks (priority);')
    expect(secondDiff.statements).toContain('DROP INDEX IF EXISTS idx_tasks_owner_status;')

    const gen2 = generateMigrationFile(updated, dir, 'add_archived')
    expect(gen2.created).toBe(true)
    expect(gen2.file).toBe('0002_add_archived.sql')
    expect(diffSchemaMigrations(updated, dir).inSync).toBe(true)

    const removedCol = structuredClone(updated)
    removedCol.tables[0].columns = removedCol.tables[0].columns.filter((c) => c.name !== 'note')
    const warnDiff = diffSchemaMigrations(removedCol, dir)
    expect(warnDiff.diagnostics.some((d) => d.code === 'schema_column_removed')).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkActorSql reports unknown tables, unknown columns, param mismatches, and writes in read queries', () => {
  const schema = parseSchemaSource(sampleSchemaSrc).schema
  const validActor = `namespace actors.tasks
pub fn handle(mut ctx: stack.Context<State>) {
    ctx.db.exec("INSERT INTO tasks (owner, status, priority) VALUES (?, ?, ?)", ["alice", "open", "1"])
}
pub fn query_by_owner(mut ctx: stack.QueryContext<State>) -> Result<Vec<Row>, stack.Yield> {
    ctx.db.query<Row>("SELECT id, owner, status FROM tasks WHERE owner = ? LIMIT ?", ["alice", "10"])
}`
  expect(checkActorSql(schema, [{ file: 'app/actors/tasks.blood', actor: 'tasks', src: validActor }])).toEqual([])

  const invalidActor = `namespace actors.tasks
pub fn handle(mut ctx: stack.Context<State>) {
    ctx.db.exec("INSERT INTO ghost_table (owner) VALUES (?)", ["alice"])
    ctx.db.exec("INSERT INTO tasks (owner, nonexistent) VALUES (?, ?)", ["alice", "x"])
    ctx.db.exec("INSERT INTO tasks (owner, status, priority) VALUES (?, ?, ?)", ["alice", "open"])
}
pub fn query_bad(mut ctx: stack.QueryContext<State>) -> Result<Vec<Row>, stack.Yield> {
    ctx.db.query<Row>("SELECT id, missing_col FROM tasks WHERE owner = ?", ["alice", "extra"])
    ctx.db.query<Row>("DELETE FROM tasks WHERE id = ?", ["1"])
}`
  const diags = checkActorSql(schema, [{ file: 'app/actors/tasks.blood', actor: 'tasks', src: invalidActor }])
  const codes = diags.map((d) => d.code)
  expect(codes).toContain('sql_unknown_table')
  expect(codes).toContain('sql_unknown_column')
  expect(codes).toContain('sql_param_mismatch')
  expect(codes).toContain('sql_write_in_query')
  expect(diags.every((d) => d.source === 'db' && d.file === 'app/actors/tasks.blood' && (d.line ?? 0) > 0 && d.actor === 'tasks')).toBe(true)
})

test('row-level and key-predicate invalidation skips provably disjoint writes and triggers affected ones', () => {
  const readAdd = extractReadAccess(
    'SELECT id, action, count, user FROM counter_events WHERE action LIKE ? ORDER BY id DESC LIMIT ?',
    ['add%', '5'],
  )
  const readSub = extractReadAccess(
    'SELECT id, action, count, user FROM counter_events WHERE action LIKE ? ORDER BY id DESC LIMIT ?',
    ['sub%', '5'],
  )
  const readAll = extractReadAccess(
    'SELECT id, action, count, user FROM counter_events ORDER BY id DESC LIMIT ?',
    ['5'],
  )

  const insertAdd = extractWriteEffects([
    {
      sql: 'INSERT INTO counter_events (action, count, user) VALUES (?, ?, ?)',
      params: ['add:3', '3', 'alice'],
    },
  ])

  expect(isQueryAffectedByWrites(readAdd, insertAdd)).toBe(true)
  expect(isQueryAffectedByWrites(readSub, insertAdd)).toBe(false)
  expect(isQueryAffectedByWrites(readAll, insertAdd)).toBe(true)

  const readAlice = extractReadAccess('SELECT id, owner, status FROM tasks WHERE owner = ?', ['alice'])
  const readOpen = extractReadAccess('SELECT id, owner, status FROM tasks WHERE status = ?', ['open'])
  const readHighPriority = extractReadAccess('SELECT id FROM tasks WHERE priority > ?', ['5'])
  const readIds = extractReadAccess('SELECT id FROM tasks WHERE id IN (?, ?)', ['1', '2'])
  const readOr = extractReadAccess('SELECT id FROM tasks WHERE owner = ? OR owner = ?', ['alice', 'bob'])

  const updateBob = extractWriteEffects([
    { sql: 'UPDATE tasks SET priority = ? WHERE owner = ?', params: ['10', 'bob'] },
  ])
  expect(isQueryAffectedByWrites(readAlice, updateBob)).toBe(false)
  expect(isQueryAffectedByWrites(readOr, updateBob)).toBe(true)

  const updateStatusToOpen = extractWriteEffects([
    { sql: 'UPDATE tasks SET status = ? WHERE owner = ?', params: ['open', 'bob'] },
  ])
  expect(isQueryAffectedByWrites(readAlice, updateStatusToOpen)).toBe(false)
  expect(isQueryAffectedByWrites(readOpen, updateStatusToOpen)).toBe(true)

  const deleteOtherId = extractWriteEffects([{ sql: 'DELETE FROM tasks WHERE id = ?', params: ['9'] }])
  expect(isQueryAffectedByWrites(readIds, deleteOtherId)).toBe(false)

  const deleteLowPriority = extractWriteEffects([{ sql: 'DELETE FROM tasks WHERE priority <= ?', params: ['5'] }])
  expect(isQueryAffectedByWrites(readHighPriority, deleteLowPriority)).toBe(false)

  const deleteMatchingId = extractWriteEffects([{ sql: 'DELETE FROM tasks WHERE id = ?', params: ['2'] }])
  expect(isQueryAffectedByWrites(readIds, deleteMatchingId)).toBe(true)

  const deleteAll = extractWriteEffects([{ sql: 'DELETE FROM tasks', params: [] }])
  expect(isQueryAffectedByWrites(readAlice, deleteAll)).toBe(true)

  const writeOtherTable = extractWriteEffects([
    { sql: 'INSERT INTO audit_entries (source_actor, source_key, summary, user) VALUES (?, ?, ?, ?)', params: ['counter', 'k', 's', 'u'] },
  ])
  expect(isQueryAffectedByWrites(readAll, writeOtherTable)).toBe(false)

  const readAdversarialLike = extractReadAccess(
    'SELECT id FROM counter_events WHERE action LIKE ?',
    ['a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%b'],
  )
  const insertLong = extractWriteEffects([
    { sql: 'INSERT INTO counter_events (action, count, user) VALUES (?, ?, ?)', params: ['a'.repeat(40), '1', 'u'] },
  ])
  const start = performance.now()
  expect(isQueryAffectedByWrites(readAdversarialLike, insertLong)).toBe(false)
  expect(performance.now() - start).toBeLessThan(50)
})

test('review regressions: non-literal lists, nullable SQL NULL, concatenated SQL, and unsafe ALTER TABLE', () => {
  const computedIdx = parseSchemaSource(`namespace db
pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "items",
                columns: [stack.Column { name: "id", kind: .Int, primary_key: true }],
                indexes: custom_indexes,
            },
        ],
    }
}`)
  expect(computedIdx.diagnostics.some((d) => d.code === 'schema_non_literal_list')).toBe(true)

  const parsed = parseSchemaSource(sampleSchemaSrc)
  const generated = generateDbBlood(parsed.schema)
  expect(generated).toContain("CASE WHEN ? = '1' THEN ? ELSE NULL END")

  const concatActor = `namespace actors.tasks
pub fn run(mut ctx: stack.Context<State>, clause: str) {
    ctx.db.query<Row>("SELECT id FROM tasks " + clause, [])
}`
  expect(checkActorSql(parsed.schema, [{ file: 'app/actors/tasks.blood', actor: 'tasks', src: concatActor }])).toEqual([])

  const dir = mkdtempSync(join(tmpdir(), 'blood-stack-mig-reg-'))
  try {
    generateMigrationFile(parsed.schema, dir, 'init')
    const unsafeAdd = structuredClone(parsed.schema)
    unsafeAdd.tables[0].columns.push(
      { name: 'req_no_default', kind: 'Text', primaryKey: false, autoincrement: false, nullable: false, unique: false },
      { name: 'uniq_col', kind: 'Text', primaryKey: false, autoincrement: false, nullable: true, unique: true },
    )
    unsafeAdd.tables[0].indexes.push({ name: 'idx_req_no_default', columns: ['req_no_default'], unique: false })
    const diffUnsafe = diffSchemaMigrations(unsafeAdd, dir)
    expect(diffUnsafe.statements).toEqual([])
    expect(diffUnsafe.diagnostics.map((d) => d.code)).toContain('schema_add_notnull_no_default')
    expect(diffUnsafe.diagnostics.map((d) => d.code)).toContain('schema_unsupported_add_column')
    expect(generateMigrationFile(unsafeAdd, dir, 'should_not_create').created).toBe(false)

    writeFileSync(join(dir, '0002_expr_index.sql'), 'CREATE INDEX IF NOT EXISTS idx_tasks_lower_owner ON tasks (lower(owner));\n')
    const afterExprIdx = diffSchemaMigrations(parsed.schema, dir)
    expect(afterExprIdx.inSync).toBe(true)

    const parenSchema = structuredClone(parsed.schema)
    parenSchema.tables[0].columns[2].defaultSql = "('open')"
    expect(diffSchemaMigrations(parenSchema, dir).inSync).toBe(true)

    const constraintChanged = structuredClone(parsed.schema)
    constraintChanged.tables[0].columns[2].defaultSql = "'closed'"
    constraintChanged.tables[0].columns[4].nullable = false
    const diffChanged = diffSchemaMigrations(constraintChanged, dir)
    expect(diffChanged.inSync).toBe(false)
    expect(diffChanged.diagnostics.filter((d) => d.code === 'schema_column_constraint_changed').length).toBe(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
