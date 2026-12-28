import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type DbDiagnostic = {
  source: 'compiler' | 'wasm' | 'host' | 'db' | 'cli'
  severity: 'error' | 'warning' | 'advice'
  code: string
  message: string
  file?: string
  line?: number
  column?: number
  actor?: string
  key?: string
}

export type ColumnKind = 'Int' | 'Text' | 'Real' | 'Bool' | 'Blob'

export type ColumnDef = {
  name: string
  kind: ColumnKind
  primaryKey: boolean
  autoincrement: boolean
  nullable: boolean
  unique: boolean
  defaultSql: string
}

export type IndexDef = {
  name: string
  columns: string[]
  unique: boolean
}

export type TableDef = {
  name: string
  columns: ColumnDef[]
  indexes: IndexDef[]
}

export type FtsTableDef = {
  name: string
  columns: string[]
  contentTable: string
  contentRowid: string
  tokenize: string
}

export type SchemaDef = {
  tables: TableDef[]
  ftsTables: FtsTableDef[]
}

export type ExtractedSqlCall = {
  method: 'exec' | 'query'
  sql: string
  paramCount: number
  hasLiteralParams: boolean
  line: number
  column: number
}

const IDENT_RE = /^[a-z][a-z0-9_]*$/
const VALID_KINDS = new Set<ColumnKind>(['Int', 'Text', 'Real', 'Bool', 'Blob'])

function lineColAt(src: string, index: number): { line: number; column: number } {
  let line = 1
  let col = 1
  for (let i = 0; i < index && i < src.length; i++) {
    if (src[i] === '\n') {
      line++
      col = 1
    } else {
      col++
    }
  }
  return { line, column: col }
}

function skipWsAndComments(src: string, pos: number): number {
  let i = pos
  while (i < src.length) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(src.length, i + 2)
      continue
    }
    break
  }
  return i
}

function readBloodString(src: string, pos: number): { value: string; end: number } | null {
  if (src[pos] === '"') {
    let i = pos + 1
    let out = ''
    while (i < src.length) {
      const ch = src[i]
      if (ch === '\\' && i + 1 < src.length) {
        const next = src[i + 1]
        if (next === 'n') out += '\n'
        else if (next === 'r') out += '\r'
        else if (next === 't') out += '\t'
        else out += next
        i += 2
        continue
      }
      if (ch === '"') return { value: out, end: i + 1 }
      out += ch
      i++
    }
    return null
  }
  if (src[pos] === 'r') {
    let hashes = 0
    let i = pos + 1
    while (i < src.length && src[i] === '#') {
      hashes++
      i++
    }
    if (src[i] !== '"') return null
    i++
    const closing = '"' + '#'.repeat(hashes)
    const endIdx = src.indexOf(closing, i)
    if (endIdx === -1) return null
    return { value: src.slice(i, endIdx), end: endIdx + closing.length }
  }
  return null
}

function findMatchingDelim(src: string, openPos: number, openCh: string, closeCh: string): number {
  let depth = 0
  let i = openPos
  while (i < src.length) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '"' || (ch === 'r' && (src[i + 1] === '"' || src[i + 1] === '#'))) {
      const str = readBloodString(src, i)
      if (str) {
        i = str.end
        continue
      }
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '/' && body[i + 1] === '/') {
      i += 2
      while (i < body.length && body[i] !== '\n') i++
      continue
    }
    if (ch === '/' && body[i + 1] === '*') {
      i += 2
      while (i + 1 < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '"' || (ch === 'r' && (body[i + 1] === '"' || body[i + 1] === '#'))) {
      const str = readBloodString(body, i)
      if (str) {
        i = str.end
        continue
      }
    }
    if (ch === '(') paren++
    else if (ch === ')') paren--
    else if (ch === '[') bracket++
    else if (ch === ']') bracket--
    else if (ch === '{') brace++
    else if (ch === '}') brace--
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      const seg = body.slice(start, i).trim()
      if (seg.length > 0) parts.push(seg)
      start = i + 1
    }
    i++
  }
  const tail = body.slice(start).trim()
  if (tail.length > 0) parts.push(tail)
  return parts
}

function parseStructFields(body: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const part of splitTopLevelCommas(body)) {
    const colon = part.indexOf(':')
    if (colon === -1) continue
    const key = part.slice(0, colon).trim()
    const val = part.slice(colon + 1).trim()
    fields[key] = val
  }
  return fields
}

function parseStringLiteral(raw: string): string | null {
  const trimmed = raw.trim()
  const parsed = readBloodString(trimmed, 0)
  if (!parsed || skipWsAndComments(trimmed, parsed.end) !== trimmed.length) return null
  return parsed.value
}

function parseBoolLiteral(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  return fallback
}

function parseListItems(raw: string | undefined): string[] | null {
  if (raw === undefined) return []
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  return splitTopLevelCommas(trimmed.slice(1, -1))
}

function extractStructBody(expr: string, expectedNames: string[]): string | null {
  const trimmed = expr.trim()
  const braceIdx = trimmed.indexOf('{')
  if (braceIdx === -1 || !trimmed.endsWith('}')) return null
  const head = trimmed.slice(0, braceIdx).trim()
  if (!expectedNames.includes(head)) return null
  return trimmed.slice(braceIdx + 1, -1)
}

export function parseSchemaSource(
  src: string,
  file = 'app/db/schema.blood',
): { schema: SchemaDef; diagnostics: DbDiagnostic[] } {
  const diagnostics: DbDiagnostic[] = []
  const tables: TableDef[] = []
  const seenTables = new Set<string>()
  const seenIndexes = new Set<string>()

  let openBrace = -1
  let closeBrace = -1
  for (const m of src.matchAll(/\b(?:stack\.)?Schema\s*\{/g)) {
    if (m.index === undefined) continue
    const before = src.slice(Math.max(0, m.index - 20), m.index).trimEnd()
    if (before.endsWith('->')) continue
    openBrace = src.indexOf('{', m.index)
    closeBrace = findMatchingDelim(src, openBrace, '{', '}')
    break
  }
  if (openBrace === -1) {
    diagnostics.push({
      source: 'db',
      severity: 'error',
      code: 'schema_missing_root',
      message: 'expected stack.Schema { tables: [...] } declaration in schema file',
      file,
      line: 1,
      column: 1,
    })
    return { schema: { tables: [], ftsTables: [] }, diagnostics }
  }
  if (closeBrace === -1) {
    diagnostics.push({
      source: 'db',
      severity: 'error',
      code: 'schema_syntax_error',
      message: 'unclosed stack.Schema block',
      file,
      ...lineColAt(src, openBrace),
    })
    return { schema: { tables: [], ftsTables: [] }, diagnostics }
  }

  const schemaFields = parseStructFields(src.slice(openBrace + 1, closeBrace))
  const tableItems = parseListItems(schemaFields.tables)
  if (tableItems === null) {
    diagnostics.push({
      source: 'db',
      severity: 'error',
      code: 'schema_non_literal_list',
      message: `tables must be a literal [...] list`,
      file,
    })
    return { schema: { tables: [], ftsTables: [] }, diagnostics }
  }

  for (const item of tableItems) {
    const tableBody = extractStructBody(item, ['stack.Table', 'Table'])
    if (tableBody === null) {
      diagnostics.push({
        source: 'db',
        severity: 'error',
        code: 'schema_invalid_table',
        message: `expected stack.Table { ... } entry, got: ${item.slice(0, 60)}`,
        file,
      })
      continue
    }
    const tf = parseStructFields(tableBody)
    const tableName = tf.name ? parseStringLiteral(tf.name) : null
    if (!tableName || !IDENT_RE.test(tableName)) {
      diagnostics.push({
        source: 'db',
        severity: 'error',
        code: 'schema_invalid_table_name',
        message: `invalid table name: ${tf.name ?? '(missing)'}`,
        file,
      })
      continue
    }
    if (seenTables.has(tableName)) {
      diagnostics.push({
        source: 'db',
        severity: 'error',
        code: 'schema_duplicate_table',
        message: `duplicate table declaration: ${tableName}`,
        file,
      })
      continue
    }
    seenTables.add(tableName)

    const columns: ColumnDef[] = []
    const seenCols = new Set<string>()
    const rawColItems = parseListItems(tf.columns)
    if (rawColItems === null) {
      diagnostics.push({
        source: 'db',
        severity: 'error',
        code: 'schema_non_literal_list',
        message: `columns on table ${tableName} must be a literal [...] list`,
        file,
      })
      continue
    }
    for (const colItem of rawColItems) {
      const colBody = extractStructBody(colItem, ['stack.Column', 'Column'])
      if (colBody === null) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_column',
          message: `expected stack.Column { ... } in table ${tableName}`,
          file,
        })
        continue
      }
      const cf = parseStructFields(colBody)
      const colName = cf.name ? parseStringLiteral(cf.name) : null
      if (!colName || !IDENT_RE.test(colName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_column_name',
          message: `invalid column name in table ${tableName}: ${cf.name ?? '(missing)'}`,
          file,
        })
        continue
      }
      if (seenCols.has(colName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_duplicate_column',
          message: `duplicate column ${colName} in table ${tableName}`,
          file,
        })
        continue
      }
      seenCols.add(colName)

      const rawKind = (cf.kind ?? '').trim().replace(/^(?:stack\.)?ColumnType\./, '').replace(/^\./, '') as ColumnKind
      if (!VALID_KINDS.has(rawKind)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_column_type',
          message: `invalid column type for ${tableName}.${colName}: ${cf.kind ?? '(missing)'}`,
          file,
        })
        continue
      }

      const defaultSql = cf.default_sql ? (parseStringLiteral(cf.default_sql) ?? '') : ''
      columns.push({
        name: colName,
        kind: rawKind,
        primaryKey: parseBoolLiteral(cf.primary_key, false),
        autoincrement: parseBoolLiteral(cf.autoincrement, false),
        nullable: parseBoolLiteral(cf.nullable, false),
        unique: parseBoolLiteral(cf.unique, false),
        defaultSql,
      })
    }

    const indexes: IndexDef[] = []
    const rawIndexItems = parseListItems(tf.indexes)
    if (rawIndexItems === null) {
      diagnostics.push({
        source: 'db',
        severity: 'error',
        code: 'schema_non_literal_list',
        message: `indexes on table ${tableName} must be a literal [...] list`,
        file,
      })
      continue
    }
    for (const idxItem of rawIndexItems) {
      const idxBody = extractStructBody(idxItem, ['stack.Index', 'Index'])
      if (idxBody === null) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_index',
          message: `expected stack.Index { ... } in table ${tableName}`,
          file,
        })
        continue
      }
      const idxf = parseStructFields(idxBody)
      const idxName = idxf.name ? parseStringLiteral(idxf.name) : null
      if (!idxName || !IDENT_RE.test(idxName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_index_name',
          message: `invalid index name in table ${tableName}: ${idxf.name ?? '(missing)'}`,
          file,
        })
        continue
      }
      if (seenIndexes.has(idxName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_duplicate_index',
          message: `duplicate index declaration: ${idxName}`,
          file,
        })
        continue
      }
      seenIndexes.add(idxName)

      const idxCols: string[] = []
      const rawIdxColItems = parseListItems(idxf.columns)
      if (rawIdxColItems === null) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_non_literal_list',
          message: `columns on index ${idxName} (table ${tableName}) must be a literal [...] list`,
          file,
        })
        continue
      }
      for (const rawCol of rawIdxColItems) {
        const parsedCol = parseStringLiteral(rawCol)
        if (!parsedCol || !seenCols.has(parsedCol)) {
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_unknown_index_column',
            message: `index ${idxName} on ${tableName} references unknown column ${parsedCol ?? rawCol}`,
            file,
          })
          continue
        }
        idxCols.push(parsedCol)
      }
      if (idxCols.length === 0) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_empty_index',
          message: `index ${idxName} on ${tableName} must specify at least one column`,
          file,
        })
        continue
      }
      indexes.push({
        name: idxName,
        columns: idxCols,
        unique: parseBoolLiteral(idxf.unique, false),
      })
    }

    tables.push({ name: tableName, columns, indexes })
  }

  const ftsTables: FtsTableDef[] = []
  const tableColsByName = new Map<string, Set<string>>(
    tables.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]),
  )
  const rawFtsItems = parseListItems(schemaFields.fts_tables)
  if (rawFtsItems === null) {
    diagnostics.push({
      source: 'db',
      severity: 'error',
      code: 'schema_non_literal_list',
      message: `fts_tables must be a literal [...] list`,
      file,
    })
  } else {
    for (const ftsItem of rawFtsItems) {
      const ftsBody = extractStructBody(ftsItem, ['stack.FtsTable', 'FtsTable'])
      if (ftsBody === null) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_fts_table',
          message: `expected stack.FtsTable { ... } entry, got: ${ftsItem.slice(0, 60)}`,
          file,
        })
        continue
      }
      const ff = parseStructFields(ftsBody)
      const ftsName = ff.name ? parseStringLiteral(ff.name) : null
      if (!ftsName || !IDENT_RE.test(ftsName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_invalid_fts_name',
          message: `invalid FTS5 table name: ${ff.name ?? '(missing)'}`,
          file,
        })
        continue
      }
      if (seenTables.has(ftsName)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_duplicate_table',
          message: `duplicate table/FTS declaration: ${ftsName}`,
          file,
        })
        continue
      }
      seenTables.add(ftsName)

      const contentTable = ff.content_table ? (parseStringLiteral(ff.content_table) ?? '') : ''
      const contentRowid = ff.content_rowid ? (parseStringLiteral(ff.content_rowid) ?? 'id') : 'id'
      const tokenize = ff.tokenize ? (parseStringLiteral(ff.tokenize) ?? '') : ''

      if (contentTable && !tableColsByName.has(contentTable)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_unknown_fts_content_table',
          message: `FTS5 table ${ftsName} references unknown content_table ${contentTable}`,
          file,
        })
        continue
      }
      if (contentTable && contentRowid !== 'rowid' && !tableColsByName.get(contentTable)!.has(contentRowid)) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_unknown_fts_rowid',
          message: `FTS5 table ${ftsName} references unknown content_rowid ${contentRowid} on ${contentTable}`,
          file,
        })
        continue
      }

      const rawFtsCols = parseListItems(ff.columns)
      if (rawFtsCols === null) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_non_literal_list',
          message: `columns on FTS5 table ${ftsName} must be a literal [...] list`,
          file,
        })
        continue
      }
      const ftsCols: string[] = []
      const seenFtsCols = new Set<string>()
      for (const rawCol of rawFtsCols) {
        const parsedCol = parseStringLiteral(rawCol)
        if (!parsedCol || !IDENT_RE.test(parsedCol)) {
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_invalid_fts_column',
            message: `invalid column in FTS5 table ${ftsName}: ${parsedCol ?? rawCol}`,
            file,
          })
          continue
        }
        if (seenFtsCols.has(parsedCol)) {
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_duplicate_column',
            message: `duplicate column ${parsedCol} in FTS5 table ${ftsName}`,
            file,
          })
          continue
        }
        if (contentTable && !tableColsByName.get(contentTable)!.has(parsedCol)) {
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_unknown_fts_column',
            message: `FTS5 table ${ftsName} references unknown column ${parsedCol} on content_table ${contentTable}`,
            file,
          })
          continue
        }
        seenFtsCols.add(parsedCol)
        ftsCols.push(parsedCol)
      }
      if (ftsCols.length === 0) {
        diagnostics.push({
          source: 'db',
          severity: 'error',
          code: 'schema_empty_fts_columns',
          message: `FTS5 table ${ftsName} must specify at least one column`,
          file,
        })
        continue
      }
      ftsTables.push({
        name: ftsName,
        columns: ftsCols,
        contentTable,
        contentRowid: contentRowid || 'id',
        tokenize,
      })
    }
  }

  return { schema: { tables, ftsTables }, diagnostics }
}

export function loadSchemaFile(root: string): { schema: SchemaDef | null; diagnostics: DbDiagnostic[] } {
  const schemaPath = join(root, 'app/db/schema.blood')
  if (!existsSync(schemaPath)) return { schema: null, diagnostics: [] }
  return parseSchemaSource(readFileSync(schemaPath, 'utf8'), 'app/db/schema.blood')
}

export function columnKindToSql(kind: ColumnKind): string {
  switch (kind) {
    case 'Int':
    case 'Bool':
      return 'INTEGER'
    case 'Text':
      return 'TEXT'
    case 'Real':
      return 'REAL'
    case 'Blob':
      return 'BLOB'
  }
}

export function columnToSql(col: ColumnDef): string {
  let sql = `${col.name} ${columnKindToSql(col.kind)}`
  if (col.primaryKey) {
    sql += ' PRIMARY KEY'
    if (col.autoincrement) sql += ' AUTOINCREMENT'
  } else if (!col.nullable) {
    sql += ' NOT NULL'
  }
  if (col.unique && !col.primaryKey) {
    sql += ' UNIQUE'
  }
  if (col.defaultSql) {
    sql += ` DEFAULT ${col.defaultSql}`
  }
  return sql
}

export function tableToCreateSql(table: TableDef): string {
  const cols = table.columns.map((c) => `    ${columnToSql(c)}`).join(',\n')
  return `CREATE TABLE IF NOT EXISTS ${table.name} (\n${cols}\n);`
}

export function indexToCreateSql(tableName: string, idx: IndexDef): string {
  const prefix = idx.unique ? 'CREATE UNIQUE INDEX IF NOT EXISTS' : 'CREATE INDEX IF NOT EXISTS'
  return `${prefix} ${idx.name} ON ${tableName} (${idx.columns.join(', ')});`
}

export function ftsTableToCreateSql(fts: FtsTableDef): string {
  const args = [...fts.columns]
  if (fts.contentTable) {
    const rowid = fts.contentRowid || 'id'
    args.push(`content='${fts.contentTable}'`)
    args.push(`content_rowid='${rowid}'`)
  }
  if (fts.tokenize) {
    args.push(`tokenize='${fts.tokenize}'`)
  }
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${fts.name} USING fts5(${args.join(', ')});`
}

export function ftsTableToTriggerSqls(fts: FtsTableDef): string[] {
  if (!fts.contentTable) return []
  const rowid = fts.contentRowid || 'id'
  const cols = fts.columns.join(', ')
  const newCols = fts.columns.map((c) => `new.${c}`).join(', ')
  const oldCols = fts.columns.map((c) => `old.${c}`).join(', ')
  return [
    `CREATE TRIGGER IF NOT EXISTS ${fts.name}_ai AFTER INSERT ON ${fts.contentTable} BEGIN\n    INSERT INTO ${fts.name}(rowid, ${cols}) VALUES (new.${rowid}, ${newCols});\nEND;`,
    `CREATE TRIGGER IF NOT EXISTS ${fts.name}_ad AFTER DELETE ON ${fts.contentTable} BEGIN\n    INSERT INTO ${fts.name}(${fts.name}, rowid, ${cols}) VALUES ('delete', old.${rowid}, ${oldCols});\nEND;`,
    `CREATE TRIGGER IF NOT EXISTS ${fts.name}_au AFTER UPDATE ON ${fts.contentTable} BEGIN\n    INSERT INTO ${fts.name}(${fts.name}, rowid, ${cols}) VALUES ('delete', old.${rowid}, ${oldCols});\n    INSERT INTO ${fts.name}(rowid, ${cols}) VALUES (new.${rowid}, ${newCols});\nEND;`,
  ]
}

export function schemaToDdl(schema: SchemaDef): string[] {
  const stmts: string[] = []
  for (const table of schema.tables) {
    stmts.push(tableToCreateSql(table))
    for (const idx of table.indexes) {
      stmts.push(indexToCreateSql(table.name, idx))
    }
  }
  for (const fts of schema.ftsTables ?? []) {
    stmts.push(ftsTableToCreateSql(fts))
    stmts.push(...ftsTableToTriggerSqls(fts))
  }
  return stmts
}

type LiveColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number; unique?: boolean }
type LiveIndexInfo = { name: string; table: string; columns: string[]; unique: boolean; expression?: boolean }

function normalizeSqliteType(raw: string): string {
  const up = raw.trim().toUpperCase()
  if (up.includes('INT')) return 'INTEGER'
  if (up.includes('CHAR') || up.includes('CLOB') || up.includes('TEXT')) return 'TEXT'
  if (up.includes('REAL') || up.includes('FLOA') || up.includes('DOUB')) return 'REAL'
  if (up.includes('BLOB') || up === '') return 'BLOB'
  return up
}

function normalizeDefaultSql(raw: string | null | undefined): string | null {
  let s = raw?.trim() ?? ''
  if (!s) return null
  while (s.startsWith('(') && s.endsWith(')') && findMatchingDelim(s, 0, '(', ')') === s.length - 1) {
    s = s.slice(1, -1).trim()
  }
  return s || null
}

function parseLiveFtsSql(name: string, sql: string): FtsTableDef | null {
  const match = sql.match(/^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s+USING\s+fts5\s*\(([\s\S]*)\)\s*$/i)
  if (!match) return null
  const parts = splitTopLevelCommas(match[1])
  const columns: string[] = []
  let contentTable = ''
  let contentRowid = 'id'
  let tokenize = ''
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq === -1) {
      const col = part.trim().split(/\s+/)[0]?.replace(/^["`[]|["`\]]$/g, '').toLowerCase()
      if (col) columns.push(col)
      continue
    }
    const key = part.slice(0, eq).trim().toLowerCase()
    const val = part.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
    if (key === 'content') contentTable = val.toLowerCase()
    else if (key === 'content_rowid') contentRowid = val.toLowerCase()
    else if (key === 'tokenize') tokenize = val
  }
  return { name, columns, contentTable, contentRowid, tokenize }
}

export function inspectMigrationsSchema(migrationsDir: string): {
  tables: Map<string, Map<string, LiveColumnInfo>>
  indexes: Map<string, LiveIndexInfo>
  ftsTables: Map<string, FtsTableDef>
  triggers: Set<string>
} {
  const db = new Database(':memory:')
  try {
    if (existsSync(migrationsDir)) {
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
      for (const file of files) {
        const sql = readFileSync(join(migrationsDir, file), 'utf8').trim()
        if (sql) db.exec(sql)
      }
    }

    const tables = new Map<string, Map<string, LiveColumnInfo>>()
    const ftsTables = new Map<string, FtsTableDef>()
    const ftsShadowTables = new Set<string>()
    const tableRows = db
      .query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_stack_%'")
      .all() as { name: string; sql: string | null }[]

    for (const row of tableRows) {
      if (row.sql) {
        const parsedFts = parseLiveFtsSql(row.name, row.sql)
        if (parsedFts) {
          const key = row.name.toLowerCase()
          ftsTables.set(key, parsedFts)
          for (const suffix of ['_data', '_idx', '_content', '_docsize', '_config']) {
            ftsShadowTables.add(`${key}${suffix}`)
          }
        }
      }
    }

    for (const { name } of tableRows) {
      const key = name.toLowerCase()
      if (ftsTables.has(key) || ftsShadowTables.has(key)) continue
      const cols = (
        db.query(`PRAGMA table_xinfo("${name}")`).all() as (LiveColumnInfo & { hidden?: number })[]
      ).filter((c) => c.hidden !== 1)
      const uniqueCols = new Set<string>()
      const idxList = db.query(`PRAGMA index_list("${name}")`).all() as { name: string; unique: number; origin: string }[]
      for (const idx of idxList) {
        if (idx.unique === 1 && idx.origin === 'u') {
          const idxCols = db.query(`PRAGMA index_info("${idx.name}")`).all() as { name: string | null }[]
          if (idxCols.length === 1 && idxCols[0].name) uniqueCols.add(idxCols[0].name.toLowerCase())
        }
      }
      tables.set(
        key,
        new Map(cols.map((c) => [c.name.toLowerCase(), { ...c, unique: uniqueCols.has(c.name.toLowerCase()) }])),
      )
    }

    const indexes = new Map<string, LiveIndexInfo>()
    const idxRows = db
      .query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name NOT LIKE '_stack_%'")
      .all() as { name: string; tbl_name: string; sql: string }[]

    for (const row of idxRows) {
      if (ftsShadowTables.has(row.tbl_name.toLowerCase())) continue
      const info = db.query(`PRAGMA index_info("${row.name}")`).all() as { seqno: number; name: string | null }[]
      info.sort((a, b) => a.seqno - b.seqno)
      const expression = info.some((c) => !c.name)
      indexes.set(row.name.toLowerCase(), {
        name: row.name,
        table: row.tbl_name.toLowerCase(),
        columns: info.map((c) => (c.name ? c.name.toLowerCase() : '')),
        unique: /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(row.sql),
        expression,
      })
    }

    const triggers = new Set<string>()
    const trigRows = db
      .query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name NOT LIKE '_stack_%'")
      .all() as { name: string }[]
    for (const row of trigRows) {
      triggers.add(row.name.toLowerCase())
    }

    return { tables, indexes, ftsTables, triggers }
  } finally {
    db.close()
  }
}

export function diffSchemaMigrations(
  schema: SchemaDef,
  migrationsDir: string,
): { inSync: boolean; statements: string[]; diagnostics: DbDiagnostic[] } {
  const live = inspectMigrationsSchema(migrationsDir)
  const statements: string[] = []
  const diagnostics: DbDiagnostic[] = []
  const declaredTables = new Set<string>()
  const declaredIndexes = new Set<string>()

  for (const table of schema.tables) {
    const tblKey = table.name.toLowerCase()
    declaredTables.add(tblKey)
    const liveCols = live.tables.get(tblKey)

    if (!liveCols) {
      statements.push(tableToCreateSql(table))
      for (const idx of table.indexes) {
        declaredIndexes.add(idx.name.toLowerCase())
        statements.push(indexToCreateSql(table.name, idx))
      }
      continue
    }

    const declaredCols = new Set<string>()
    const skippedCols = new Set<string>()
    for (const col of table.columns) {
      const colKey = col.name.toLowerCase()
      declaredCols.add(colKey)
      const existing = liveCols.get(colKey)
      if (!existing) {
        if (col.primaryKey || col.unique) {
          skippedCols.add(colKey)
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_unsupported_add_column',
            message: `cannot emit ALTER TABLE ADD COLUMN for ${table.name}.${col.name} with PRIMARY KEY or UNIQUE; add a manual migration or separate UNIQUE index`,
            file: 'app/db/schema.blood',
          })
        } else if (!col.nullable && !col.defaultSql) {
          skippedCols.add(colKey)
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'schema_add_notnull_no_default',
            message: `cannot emit ALTER TABLE ADD COLUMN for NOT NULL column ${table.name}.${col.name} without default_sql; set default_sql, make it nullable, or write a manual migration`,
            file: 'app/db/schema.blood',
          })
        } else {
          statements.push(`ALTER TABLE ${table.name} ADD COLUMN ${columnToSql(col)};`)
        }
      } else {
        const expectedType = normalizeSqliteType(columnKindToSql(col.kind))
        const actualType = normalizeSqliteType(existing.type)
        if (expectedType !== actualType) {
          diagnostics.push({
            source: 'db',
            severity: 'warning',
            code: 'schema_column_type_changed',
            message: `column ${table.name}.${col.name} type changed (${actualType} -> ${expectedType}); manual table rebuild migration required`,
            file: 'app/db/schema.blood',
          })
        }
        const diffs: string[] = []
        const expectedPk = col.primaryKey ? 1 : 0
        const actualPk = existing.pk > 0 ? 1 : 0
        if (expectedPk !== actualPk) {
          diffs.push(`primary_key (${actualPk === 1} -> ${expectedPk === 1})`)
        }
        if (!col.primaryKey && existing.pk === 0) {
          const expectedNotNull = col.nullable ? 0 : 1
          if (expectedNotNull !== existing.notnull) {
            diffs.push(`nullable (${existing.notnull === 0} -> ${col.nullable})`)
          }
        }
        const expectedUnique = Boolean(col.unique && !col.primaryKey)
        const actualUnique = Boolean(existing.unique)
        if (expectedUnique !== actualUnique) {
          diffs.push(`unique (${actualUnique} -> ${expectedUnique})`)
        }
        const expectedDefault = normalizeDefaultSql(col.defaultSql)
        const actualDefault = normalizeDefaultSql(existing.dflt_value)
        if (expectedDefault !== actualDefault) {
          diffs.push(`default (${actualDefault ?? 'none'} -> ${expectedDefault ?? 'none'})`)
        }
        if (diffs.length > 0) {
          diagnostics.push({
            source: 'db',
            severity: 'warning',
            code: 'schema_column_constraint_changed',
            message: `column ${table.name}.${col.name} constraints changed (${diffs.join(', ')}); manual table rebuild migration required`,
            file: 'app/db/schema.blood',
          })
        }
      }
    }

    for (const existingCol of liveCols.keys()) {
      if (!declaredCols.has(existingCol)) {
        diagnostics.push({
          source: 'db',
          severity: 'warning',
          code: 'schema_column_removed',
          message: `column ${table.name}.${existingCol} exists in migrations but not in app/db/schema.blood; add an explicit migration to drop it`,
          file: 'app/db/schema.blood',
        })
      }
    }

    for (const idx of table.indexes) {
      const idxKey = idx.name.toLowerCase()
      declaredIndexes.add(idxKey)
      const existingIdx = live.indexes.get(idxKey)
      const wantedCols = idx.columns.map((c) => c.toLowerCase())
      if (wantedCols.some((c) => skippedCols.has(c))) continue
      if (!existingIdx) {
        statements.push(indexToCreateSql(table.name, idx))
      } else if (
        existingIdx.expression ||
        existingIdx.table !== tblKey ||
        existingIdx.unique !== idx.unique ||
        existingIdx.columns.length !== wantedCols.length ||
        existingIdx.columns.some((c, i) => c !== wantedCols[i])
      ) {
        statements.push(`DROP INDEX IF EXISTS ${idx.name};`)
        statements.push(indexToCreateSql(table.name, idx))
      }
    }
  }

  for (const [idxKey, existingIdx] of live.indexes) {
    if (!existingIdx.expression && !declaredIndexes.has(idxKey) && declaredTables.has(existingIdx.table)) {
      statements.push(`DROP INDEX IF EXISTS ${existingIdx.name};`)
    }
  }

  const declaredFts = new Set<string>()
  for (const fts of schema.ftsTables ?? []) {
    const ftsKey = fts.name.toLowerCase()
    declaredFts.add(ftsKey)
    const existing = live.ftsTables.get(ftsKey)
    if (!existing) {
      statements.push(ftsTableToCreateSql(fts))
      statements.push(...ftsTableToTriggerSqls(fts))
      if (fts.contentTable) {
        statements.push(`INSERT INTO ${fts.name}(${fts.name}) VALUES ('rebuild');`)
      }
      continue
    }
    const wantedCols = fts.columns.map((c) => c.toLowerCase())
    const colsChanged =
      existing.columns.length !== wantedCols.length ||
      existing.columns.some((c, i) => c !== wantedCols[i])
    const contentChanged =
      existing.contentTable !== fts.contentTable.toLowerCase() ||
      (fts.contentTable !== '' && existing.contentRowid !== (fts.contentRowid || 'id').toLowerCase())
    const tokenizeChanged = existing.tokenize !== fts.tokenize
    if (colsChanged || contentChanged || tokenizeChanged) {
      diagnostics.push({
        source: 'db',
        severity: 'warning',
        code: 'schema_fts_changed',
        message: `FTS5 table ${fts.name} definition changed; manual rebuild migration required`,
        file: 'app/db/schema.blood',
      })
    } else if (fts.contentTable) {
      const expectedTriggers = ftsTableToTriggerSqls(fts)
      const trigNames = [`${ftsKey}_ai`, `${ftsKey}_ad`, `${ftsKey}_au`]
      for (let i = 0; i < trigNames.length; i++) {
        if (!live.triggers.has(trigNames[i])) {
          statements.push(expectedTriggers[i])
        }
      }
    }
  }

  for (const liveTable of live.tables.keys()) {
    if (!declaredTables.has(liveTable)) {
      diagnostics.push({
        source: 'db',
        severity: 'warning',
        code: 'schema_table_removed',
        message: `table ${liveTable} exists in migrations but not in app/db/schema.blood; add an explicit migration to drop it`,
        file: 'app/db/schema.blood',
      })
    }
  }

  for (const liveFts of live.ftsTables.keys()) {
    if (!declaredFts.has(liveFts)) {
      diagnostics.push({
        source: 'db',
        severity: 'warning',
        code: 'schema_table_removed',
        message: `FTS5 table ${liveFts} exists in migrations but not in app/db/schema.blood; add an explicit migration to drop it`,
        file: 'app/db/schema.blood',
      })
    }
  }

  return {
    inSync: statements.length === 0 && diagnostics.length === 0,
    statements,
    diagnostics,
  }
}

export function generateMigrationFile(
  schema: SchemaDef,
  migrationsDir: string,
  slug = 'schema_update',
): { created: boolean; file?: string; statements: string[]; diagnostics: DbDiagnostic[] } {
  const diff = diffSchemaMigrations(schema, migrationsDir)
  if (diff.statements.length === 0 || diff.diagnostics.some((d) => d.severity === 'error')) {
    return { created: false, statements: [], diagnostics: diff.diagnostics }
  }
  mkdirSync(migrationsDir, { recursive: true })
  const existing = readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
  const lastNum = existing.length > 0 ? Number(existing[existing.length - 1].slice(0, 4)) : 0
  const nextPrefix = String(lastNum + 1).padStart(4, '0')
  const cleanSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'schema_update'
  const filename = `${nextPrefix}_${cleanSlug}.sql`
  const fullPath = join(migrationsDir, filename)
  writeFileSync(fullPath, `${diff.statements.join('\n\n')}\n`)
  return {
    created: true,
    file: filename,
    statements: diff.statements,
    diagnostics: diff.diagnostics,
  }
}

function toPascalCase(snake: string): string {
  return snake
    .split('_')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')
}

function columnBloodType(col: ColumnDef): string {
  let base: string
  switch (col.kind) {
    case 'Int':
      base = 'i64'
      break
    case 'Text':
    case 'Blob':
      base = 'str'
      break
    case 'Real':
      base = 'f64'
      break
    case 'Bool':
      base = 'bool'
      break
  }
  return col.nullable ? `Option<${base}>` : base
}

function isCopyColumn(col: ColumnDef): boolean {
  return col.kind === 'Int' || col.kind === 'Real' || col.kind === 'Bool'
}

function paramExprsForCol(col: ColumnDef, prefix = 'row'): string[] {
  const accessor = `${prefix}.${col.name}`
  if (col.nullable) {
    const present = `if ${accessor} is .Some(_) { "1" } else { "0" }`
    const value =
      col.kind === 'Text' || col.kind === 'Blob'
        ? `if ${accessor} is .Some(v) { v.clone() } else { "" }`
        : `if ${accessor} is .Some(v) { "$v" } else { "" }`
    return [present, value]
  }
  if (col.kind === 'Text' || col.kind === 'Blob') return [`${accessor}.clone()`]
  return [`"\${${accessor}}"`]
}

function singleParamExpr(col: ColumnDef, varName: string): string {
  if (col.kind === 'Text' || col.kind === 'Blob') return `${varName}.clone()`
  return `"\$${varName}"`
}

export function generateDbBlood(schema: SchemaDef): string {
  const sections: string[] = ['namespace db.tables']

  for (const table of schema.tables) {
    const pascal = toPascalCase(table.name)
    const rowName = `${pascal}Row`
    const newName = `New${pascal}`
    const rowCopy = table.columns.every(isCopyColumn) ? ', Copy' : ''
    const rowFields = table.columns.map((c) => `    pub ${c.name}: ${columnBloodType(c)}`).join('\n')

    const insertCols = table.columns.filter((c) => !(c.primaryKey && c.autoincrement))
    const newCopy = insertCols.every(isCopyColumn) ? ', Copy' : ''
    const newFields = insertCols.map((c) => `    pub ${c.name}: ${columnBloodType(c)}`).join('\n')

    const colNames = table.columns.map((c) => c.name)
    const colListSql = colNames.join(', ')
    const colLiterals = colNames.map((n) => `"${n}"`).join(', ')

    const insertColSql = insertCols.map((c) => c.name).join(', ')
    const insertPlaceholders = insertCols
      .map((c) => (c.nullable ? "CASE WHEN ? = '1' THEN ? ELSE NULL END" : '?'))
      .join(', ')
    const insertParams = insertCols.flatMap((c) => paramExprsForCol(c)).join(', ')

    const pkCols = table.columns.filter((c) => c.primaryKey)
    const pkCol = pkCols.length === 1 ? pkCols[0] : null
    const orderClause = pkCol ? ` ORDER BY ${pkCol.name} DESC` : ''

    const pkHelpers = pkCol
      ? `

pub fn find_${table.name}_by_${pkCol.name}(mut db: stack.ReadDb, ${pkCol.name}: ${columnBloodType(pkCol)}) -> Result<Vec<${rowName}>, stack.Yield> {
    db.query<${rowName}>(
        "SELECT ${colListSql} FROM ${table.name} WHERE ${pkCol.name} = ?",
        [${singleParamExpr(pkCol, pkCol.name)}],
    )
}

pub fn delete_${table.name}_by_${pkCol.name}(mut db: stack.Db, ${pkCol.name}: ${columnBloodType(pkCol)}) {
    db.exec(
        "DELETE FROM ${table.name} WHERE ${pkCol.name} = ?",
        [${singleParamExpr(pkCol, pkCol.name)}],
    )
}`
      : ''

    sections.push(`@derive(std.Json${rowCopy})
pub struct ${rowName} {
${rowFields}
}

@derive(std.Json${newCopy})
pub struct ${newName} {
${newFields}
}

pub fn ${table.name}_table() -> str { "${table.name}" }

pub fn ${table.name}_columns() -> Vec<str> { [${colLiterals}] }

pub fn insert_${table.name}(mut db: stack.Db, row: ${newName}) {
    db.exec(
        "INSERT INTO ${table.name} (${insertColSql}) VALUES (${insertPlaceholders})",
        [${insertParams}],
    )
}

pub fn list_${table.name}(mut db: stack.ReadDb, limit: i64) -> Result<Vec<${rowName}>, stack.Yield> {
    db.query<${rowName}>(
        "SELECT ${colListSql} FROM ${table.name}${orderClause} LIMIT ?",
        ["$limit"],
    )
}${pkHelpers}`)
  }

  for (const fts of schema.ftsTables ?? []) {
    const pascal = toPascalCase(fts.name)
    const rowName = `${pascal}SearchRow`
    const colFields = fts.columns.map((c) => `    pub ${c}: str`).join('\n')
    const colListSql = fts.columns.join(', ')
    const colLiterals = fts.columns.map((c) => `"${c}"`).join(', ')
    const standaloneHelpers =
      fts.contentTable === ''
        ? `

@derive(std.Json)
pub struct New${pascal} {
${colFields}
}

pub fn insert_${fts.name}(mut db: stack.Db, row: New${pascal}) {
    db.exec(
        "INSERT INTO ${fts.name} (${colListSql}) VALUES (${fts.columns.map(() => '?').join(', ')})",
        [${fts.columns.map((c) => `row.${c}.clone()`).join(', ')}],
    )
}

pub fn delete_${fts.name}_by_rowid(mut db: stack.Db, rowid: i64) {
    db.exec(
        "DELETE FROM ${fts.name} WHERE rowid = ?",
        ["$rowid"],
    )
}`
        : ''

    sections.push(`@derive(std.Json)
pub struct ${rowName} {
    pub rowid: i64
    pub rank: f64
${colFields}
}

pub fn ${fts.name}_table() -> str { "${fts.name}" }

pub fn ${fts.name}_columns() -> Vec<str> { [${colLiterals}] }

pub fn search_${fts.name}(mut db: stack.ReadDb, query: str, limit: i64) -> Result<Vec<${rowName}>, stack.Yield> {
    db.query<${rowName}>(
        "SELECT rowid, bm25(${fts.name}) AS rank, ${colListSql} FROM ${fts.name} WHERE ${fts.name} MATCH ? ORDER BY rank LIMIT ?",
        [query.clone(), "$limit"],
    )
}${standaloneHelpers}`)
  }

  return `${sections.join('\n\n')}\n`
}

export function extractSqlCallsFromBlood(src: string): ExtractedSqlCall[] {
  const calls: ExtractedSqlCall[] = []
  const re = /\.db\.(exec|query)\s*(?:<[^>]*>)?\s*\(/g

  for (const match of src.matchAll(re)) {
    const method = match[1] as 'exec' | 'query'
    const openParen = (match.index ?? 0) + match[0].length - 1
    const closeParen = findMatchingDelim(src, openParen, '(', ')')
    if (closeParen === -1) continue

    const argsStart = skipWsAndComments(src, openParen + 1)
    const str = readBloodString(src, argsStart)
    if (!str) continue

    const { line, column } = lineColAt(src, argsStart)
    const afterSql = skipWsAndComments(src, str.end)
    if (src[afterSql] !== ',' && src[afterSql] !== ')') continue
    let paramCount = 0
    let hasLiteralParams = false

    if (src[afterSql] === ',') {
      const secondArgStart = skipWsAndComments(src, afterSql + 1)
      if (src[secondArgStart] === '[') {
        const closeBracket = findMatchingDelim(src, secondArgStart, '[', ']')
        if (closeBracket !== -1) {
          hasLiteralParams = true
          const items = splitTopLevelCommas(src.slice(secondArgStart + 1, closeBracket))
          paramCount = items.length
        }
      }
    }

    calls.push({
      method,
      sql: str.value,
      paramCount,
      hasLiteralParams,
      line,
      column,
    })
  }

  return calls
}

function classifySqliteError(message: string): string {
  if (/unable to use function MATCH/i.test(message)) return 'sql_invalid_fts_match'
  if (/no such table:/i.test(message)) return 'sql_unknown_table'
  if (/no such column:/i.test(message) || /has no column named/i.test(message)) return 'sql_unknown_column'
  if (/\d+\s+values for\s+\d+\s+columns/i.test(message)) return 'sql_column_count_mismatch'
  return 'sql_syntax_error'
}

export function checkActorSql(
  schema: SchemaDef,
  actorFiles: Array<{ file: string; actor: string; src: string }>,
): DbDiagnostic[] {
  const diagnostics: DbDiagnostic[] = []
  const db = new Database(':memory:')
  try {
    for (const ddl of schemaToDdl(schema)) {
      db.exec(ddl)
    }

    for (const { file, actor, src } of actorFiles) {
      const calls = extractSqlCallsFromBlood(src)
      for (const call of calls) {
        if (
          call.method === 'query' &&
          /^\s*(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)\b/i.test(call.sql)
        ) {
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: 'sql_write_in_query',
            message: `read-only db.query cannot execute write statement`,
            file,
            line: call.line,
            column: call.column,
            actor,
          })
          continue
        }

        try {
          const stmt = db.prepare(call.sql)
          const expected = stmt.paramsCount
          stmt.finalize()
          if (/\bMATCH\b/i.test(call.sql)) {
            const ftsNames = new Set(schema.ftsTables.map((f) => f.name.toLowerCase()))
            const referenced = [...call.sql.matchAll(/\b(?:FROM|JOIN)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)["'`\]]?/gi)].map(
              (m) => m[1]!.toLowerCase(),
            )
            if (!referenced.some((t) => ftsNames.has(t))) {
              diagnostics.push({
                source: 'db',
                severity: 'error',
                code: 'sql_invalid_fts_match',
                message: `MATCH requires an FTS5 virtual table declared in fts_tables`,
                file,
                line: call.line,
                column: call.column,
                actor,
              })
            }
          }
          if (call.hasLiteralParams && call.paramCount !== expected) {
            diagnostics.push({
              source: 'db',
              severity: 'error',
              code: 'sql_param_mismatch',
              message: `SQL query expects ${expected} parameter(s) but ${call.paramCount} provided`,
              file,
              line: call.line,
              column: call.column,
              actor,
            })
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          diagnostics.push({
            source: 'db',
            severity: 'error',
            code: classifySqliteError(message),
            message,
            file,
            line: call.line,
            column: call.column,
            actor,
          })
        }
      }
    }
  } finally {
    db.close()
  }
  return diagnostics
}

export function checkProjectSql(root: string): DbDiagnostic[] {
  const { schema, diagnostics } = loadSchemaFile(root)
  if (!schema || diagnostics.length > 0) return diagnostics

  const diff = diffSchemaMigrations(schema, join(root, 'app/db/migrations'))
  const driftDiags: DbDiagnostic[] = diff.diagnostics.filter((d) => d.severity === 'error')
  if (diff.statements.length > 0) {
    driftDiags.push({
      source: 'db',
      severity: 'error',
      code: 'schema_migration_drift',
      message: `app/db/schema.blood has ${diff.statements.length} unmigrated change(s) missing from app/db/migrations; run \`bun run db:generate\``,
      file: 'app/db/schema.blood',
    })
  }

  const actorsDir = join(root, 'app/actors')
  if (!existsSync(actorsDir)) return driftDiags
  const actorFiles = readdirSync(actorsDir)
    .filter((f) => f.endsWith('.blood') && !f.endsWith('_tests.blood'))
    .sort()
    .map((f) => ({
      file: `app/actors/${f}`,
      actor: f.slice(0, -'.blood'.length),
      src: readFileSync(join(actorsDir, f), 'utf8'),
    }))

  return [...driftDiags, ...checkActorSql(schema, actorFiles)]
}
