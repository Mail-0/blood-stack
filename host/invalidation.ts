export type PredicateOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'IN' | 'IS_NULL' | 'IS_NOT_NULL' | 'MATCH'

export type ColumnPredicate = {
  column: string
  op: PredicateOp
  value?: string
  values?: string[]
}

export type ReadAccess = {
  table: string
  orGroups: ColumnPredicate[][]
}

export type WriteEffect = {
  table: string
  kind: 'insert' | 'update' | 'delete' | 'unknown'
  values?: Record<string, string | null>
  setColumns?: string[]
  where?: ColumnPredicate[][]
}

type SqlInput = { sql: string; params: string[] }

const PARAM_SENTINEL = '__STACK_PARAM_'

function stripSqlCommentsAndBind(sql: string, params: string[]): { text: string; bound: Map<string, string> } {
  const bound = new Map<string, string>()
  let out = ''
  let paramIdx = 0
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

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
      i += 2
      while (i < sql.length && sql[i] !== '\n') i++
      out += ' '
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i++
      out += ' '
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
      const token = `${PARAM_SENTINEL}${paramIdx}__`
      bound.set(token, params[paramIdx] ?? '')
      paramIdx++
      out += token
      continue
    }

    out += ch
  }

  return { text: out, bound }
}

function splitTopLevelByKeyword(input: string, keyword: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let inSingle = false
  let inDouble = false
  const upperKw = keyword.toUpperCase()
  const kwLen = upperKw.length

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inSingle) {
      if (ch === "'" && input[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"' && input[i + 1] === '"') i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth--
      continue
    }
    if (depth === 0) {
      const slice = input.slice(i, i + kwLen).toUpperCase()
      if (slice === upperKw) {
        const before = i === 0 ? ' ' : input[i - 1]
        const after = i + kwLen >= input.length ? ' ' : input[i + kwLen]
        if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
          parts.push(input.slice(start, i).trim())
          start = i + kwLen
          i += kwLen - 1
        }
      }
    }
  }
  parts.push(input.slice(start).trim())
  return parts.filter((p) => p.length > 0)
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inSingle) {
      if (ch === "'" && input[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"' && input[i + 1] === '"') i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = input.slice(start).trim()
  if (tail.length > 0) parts.push(tail)
  return parts
}

function findTopLevelKeyword(input: string, keywords: string[]): { index: number; keyword: string } | null {
  let depth = 0
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inSingle) {
      if (ch === "'" && input[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"' && input[i + 1] === '"') i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth--
      continue
    }
    if (depth === 0) {
      for (const kw of keywords) {
        const slice = input.slice(i, i + kw.length).toUpperCase()
        if (slice === kw) {
          const before = i === 0 ? ' ' : input[i - 1]
          const after = i + kw.length >= input.length ? ' ' : input[i + kw.length]
          if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
            return { index: i, keyword: kw }
          }
        }
      }
    }
  }
  return null
}

function unwrapParens(expr: string): string {
  let s = expr.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let inSingle = false
    let inDouble = false
    let wrapsWhole = true
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (inSingle) {
        if (ch === "'" && s[i + 1] === "'") i++
        else if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        if (ch === '"' && s[i + 1] === '"') i++
        else if (ch === '"') inDouble = false
        continue
      }
      if (ch === "'") inSingle = true
      else if (ch === '"') inDouble = true
      else if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false
          break
        }
      }
    }
    if (!wrapsWhole) break
    s = s.slice(1, -1).trim()
  }
  return s
}

function cleanColumnName(raw: string): string | null {
  const trimmed = raw.trim()
  const parts = trimmed.split('.')
  const last = parts[parts.length - 1]?.trim() ?? ''
  const unquoted = last.replace(/^["`[]|["`\]]$/g, '')
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(unquoted)) return null
  if (unquoted.startsWith(PARAM_SENTINEL)) return null
  const upper = unquoted.toUpperCase()
  if (upper === 'NULL' || upper === 'TRUE' || upper === 'FALSE') return null
  return unquoted.toLowerCase()
}

function parseValueToken(raw: string, bound: Map<string, string>): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim()
  if (bound.has(trimmed)) return { ok: true, value: bound.get(trimmed)! }
  if (/^NULL$/i.test(trimmed)) return { ok: true, value: null }
  if (/^TRUE$/i.test(trimmed)) return { ok: true, value: '1' }
  if (/^FALSE$/i.test(trimmed)) return { ok: true, value: '0' }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: true, value: trimmed }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return { ok: true, value: trimmed.slice(1, -1).replace(/''/g, "'") }
  }
  return { ok: false }
}

function flipOp(op: PredicateOp): PredicateOp {
  if (op === '<') return '>'
  if (op === '<=') return '>='
  if (op === '>') return '<'
  if (op === '>=') return '<='
  return op
}

function parseAtomPredicate(raw: string, bound: Map<string, string>): ColumnPredicate | null {
  const expr = unwrapParens(raw)

  const isNotNull = expr.match(/^([a-zA-Z_"`[\].0-9]+)\s+IS\s+NOT\s+NULL$/i)
  if (isNotNull) {
    const col = cleanColumnName(isNotNull[1])
    return col ? { column: col, op: 'IS_NOT_NULL' } : null
  }

  const isNull = expr.match(/^([a-zA-Z_"`[\].0-9]+)\s+IS\s+NULL$/i)
  if (isNull) {
    const col = cleanColumnName(isNull[1])
    return col ? { column: col, op: 'IS_NULL' } : null
  }

  const inMatch = expr.match(/^([a-zA-Z_"`[\].0-9]+)\s+IN\s*\((.+)\)$/i)
  if (inMatch) {
    const col = cleanColumnName(inMatch[1])
    if (!col) return null
    const items = splitTopLevelComma(inMatch[2])
    const values: string[] = []
    for (const item of items) {
      const parsed = parseValueToken(item, bound)
      if (!parsed.ok || parsed.value === null) return null
      values.push(parsed.value)
    }
    return { column: col, op: 'IN', values }
  }

  const matchPred = expr.match(/^([a-zA-Z_"`[\].0-9]+)\s+MATCH\s+(.+)$/i)
  if (matchPred) {
    const col = cleanColumnName(matchPred[1])
    const val = parseValueToken(matchPred[2], bound)
    if (col && val.ok && val.value !== null) {
      return { column: col, op: 'MATCH', value: val.value }
    }
    return null
  }

  const likeMatch = expr.match(/^([a-zA-Z_"`[\].0-9]+)\s+LIKE\s+(.+)$/i)
  if (likeMatch) {
    const col = cleanColumnName(likeMatch[1])
    const val = parseValueToken(likeMatch[2], bound)
    if (col && val.ok && val.value !== null) {
      return { column: col, op: 'LIKE', value: val.value }
    }
    return null
  }

  const cmpMatch = expr.match(/^(.+?)\s*(<=|>=|!=|<>|=|<|>)\s*(.+)$/)
  if (cmpMatch) {
    const leftRaw = cmpMatch[1].trim()
    const rawOp = cmpMatch[2] === '<>' ? '!=' : (cmpMatch[2] as PredicateOp)
    const rightRaw = cmpMatch[3].trim()

    const leftCol = cleanColumnName(leftRaw)
    const rightVal = parseValueToken(rightRaw, bound)
    if (leftCol && rightVal.ok && rightVal.value !== null) {
      return { column: leftCol, op: rawOp, value: rightVal.value }
    }

    const rightCol = cleanColumnName(rightRaw)
    const leftVal = parseValueToken(leftRaw, bound)
    if (rightCol && leftVal.ok && leftVal.value !== null) {
      return { column: rightCol, op: flipOp(rawOp), value: leftVal.value }
    }
  }

  return null
}

function parseWhereClause(whereExpr: string, bound: Map<string, string>): ColumnPredicate[][] {
  const cleaned = unwrapParens(whereExpr)
  if (!cleaned) return [[]]
  const orBranches = splitTopLevelByKeyword(cleaned, 'OR')
  const groups: ColumnPredicate[][] = []

  for (const branch of orBranches) {
    const andParts = splitTopLevelByKeyword(unwrapParens(branch), 'AND')
    const preds: ColumnPredicate[] = []
    for (const part of andParts) {
      const atom = parseAtomPredicate(part, bound)
      if (atom) preds.push(atom)
    }
    groups.push(preds)
  }

  return groups.length > 0 ? groups : [[]]
}

export function extractReadAccess(sql: string, params: string[] = []): ReadAccess[] {
  const { text, bound } = stripSqlCommentsAndBind(sql, params)
  if (/\bWITH\b/i.test(text)) return [{ table: '*', orGroups: [[]] }]

  const tables: string[] = []
  const tblRe = /\b(?:FROM|JOIN)\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?/gi
  for (const m of text.matchAll(tblRe)) {
    const tbl = m[1]?.toLowerCase()
    if (tbl && !tables.includes(tbl)) tables.push(tbl)
  }

  if (tables.length === 0) return [{ table: '*', orGroups: [[]] }]
  if (tables.length > 1) return tables.map((table) => ({ table, orGroups: [[]] }))

  const wherePos = findTopLevelKeyword(text, ['WHERE'])
  if (!wherePos) return [{ table: tables[0], orGroups: [[]] }]

  const afterWhere = text.slice(wherePos.index + 5)
  const endClause = findTopLevelKeyword(afterWhere, ['GROUP', 'ORDER', 'LIMIT', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT'])
  const whereBody = (endClause ? afterWhere.slice(0, endClause.index) : afterWhere).replace(/;\s*$/, '').trim()
  return [{ table: tables[0], orGroups: parseWhereClause(whereBody, bound) }]
}

function extractValueTuples(valuesBody: string): string[][] {
  const tuples: string[][] = []
  let i = 0
  while (i < valuesBody.length) {
    while (i < valuesBody.length && valuesBody[i] !== '(') i++
    if (i >= valuesBody.length) break
    let depth = 0
    let inSingle = false
    let inDouble = false
    const start = i + 1
    let end = -1
    for (; i < valuesBody.length; i++) {
      const ch = valuesBody[i]
      if (inSingle) {
        if (ch === "'" && valuesBody[i + 1] === "'") i++
        else if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        if (ch === '"' && valuesBody[i + 1] === '"') i++
        else if (ch === '"') inDouble = false
        continue
      }
      if (ch === "'") inSingle = true
      else if (ch === '"') inDouble = true
      else if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) {
          end = i
          i++
          break
        }
      }
    }
    if (end === -1) break
    tuples.push(splitTopLevelComma(valuesBody.slice(start, end)))
  }
  return tuples
}

export function extractWriteEffects(
  writes: SqlInput[],
  schemaColumns: Record<string, string[]> = {},
): WriteEffect[] {
  const effects: WriteEffect[] = []

  for (const write of writes) {
    const { text, bound } = stripSqlCommentsAndBind(write.sql, write.params)
    const trimmed = text.trim().replace(/;\s*$/, '')

    const insertMatch = trimmed.match(
      /^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?\s*(?:\(([^)]*)\))?\s*VALUES\s*(.+)$/is,
    )
    if (insertMatch) {
      const table = insertMatch[1].toLowerCase()
      const explicitCols = insertMatch[2]
        ? splitTopLevelComma(insertMatch[2]).map((c) => c.replace(/^["`[]|["`\]]$/g, '').toLowerCase())
        : (schemaColumns[table] ?? null)
      const valuesTail = insertMatch[3]
      const endKw = findTopLevelKeyword(valuesTail, ['ON', 'RETURNING'])
      const tuples = extractValueTuples(endKw ? valuesTail.slice(0, endKw.index) : valuesTail)

      if (!explicitCols || tuples.length === 0) {
        effects.push({ table, kind: 'unknown' })
        continue
      }

      for (const tuple of tuples) {
        if (tuple.length !== explicitCols.length) {
          effects.push({ table, kind: 'unknown' })
          continue
        }
        const values: Record<string, string | null> = {}
        for (let i = 0; i < explicitCols.length; i++) {
          const parsed = parseValueToken(tuple[i], bound)
          if (parsed.ok) values[explicitCols[i]] = parsed.value
        }
        effects.push({ table, kind: 'insert', values })
      }
      continue
    }

    const updateMatch = trimmed.match(/^UPDATE(?:\s+OR\s+\w+)?\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?\s+SET\s+(.+)$/is)
    if (updateMatch) {
      const table = updateMatch[1].toLowerCase()
      const body = updateMatch[2]
      const wherePos = findTopLevelKeyword(body, ['WHERE'])
      const returningPos = findTopLevelKeyword(body, ['RETURNING'])
      const setEnd = wherePos ? wherePos.index : (returningPos ? returningPos.index : body.length)
      const setClause = body.slice(0, setEnd)
      const values: Record<string, string | null> = {}
      const setColumns: string[] = []

      for (const assign of splitTopLevelComma(setClause)) {
        const eq = assign.indexOf('=')
        if (eq === -1) continue
        const col = cleanColumnName(assign.slice(0, eq))
        if (!col) continue
        setColumns.push(col)
        const parsed = parseValueToken(assign.slice(eq + 1), bound)
        if (parsed.ok) values[col] = parsed.value
      }

      let where: ColumnPredicate[][] | undefined
      if (wherePos) {
        const afterWhere = body.slice(wherePos.index + 5)
        const retAfter = findTopLevelKeyword(afterWhere, ['RETURNING'])
        const whereBody = (retAfter ? afterWhere.slice(0, retAfter.index) : afterWhere).trim()
        where = parseWhereClause(whereBody, bound)
      }

      effects.push({ table, kind: 'update', values, setColumns, where })
      continue
    }

    const deleteMatch = trimmed.match(/^DELETE\s+FROM\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?(.*)$/is)
    if (deleteMatch) {
      const table = deleteMatch[1].toLowerCase()
      const rest = deleteMatch[2].trim()
      const wherePos = findTopLevelKeyword(rest, ['WHERE'])
      let where: ColumnPredicate[][] | undefined
      if (wherePos) {
        const afterWhere = rest.slice(wherePos.index + 5)
        const retAfter = findTopLevelKeyword(afterWhere, ['RETURNING'])
        const whereBody = (retAfter ? afterWhere.slice(0, retAfter.index) : afterWhere).trim()
        where = parseWhereClause(whereBody, bound)
      }
      effects.push({ table, kind: 'delete', where })
      continue
    }

    const anyTable = trimmed.match(/\b(?:INTO|UPDATE|FROM)\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?/i)
    effects.push({ table: anyTable?.[1]?.toLowerCase() ?? '*', kind: 'unknown' })
  }

  return effects
}

function compareValues(a: string, b: string): number {
  const numRe = /^-?\d+(?:\.\d+)?$/
  if (numRe.test(a) && numRe.test(b)) {
    return Number(a) - Number(b)
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function matchLike(value: string, pattern: string): boolean {
  const s = value.toLowerCase()
  const p = pattern.toLowerCase()
  let si = 0
  let pi = 0
  let starIdx = -1
  let matchIdx = 0

  while (si < s.length) {
    if (pi < p.length && (p[pi] === '_' || p[pi] === s[si])) {
      si++
      pi++
    } else if (pi < p.length && p[pi] === '%') {
      starIdx = pi
      matchIdx = si
      pi++
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx++
      si = matchIdx
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === '%') pi++
  return pi === p.length
}

export function valueMatchesPredicate(val: string | null, pred: ColumnPredicate): boolean {
  if (val === null) return pred.op === 'IS_NULL'
  switch (pred.op) {
    case 'IS_NULL':
      return false
    case 'IS_NOT_NULL':
      return true
    case '=':
      return compareValues(val, pred.value ?? '') === 0
    case '!=':
      return compareValues(val, pred.value ?? '') !== 0
    case '<':
      return compareValues(val, pred.value ?? '') < 0
    case '<=':
      return compareValues(val, pred.value ?? '') <= 0
    case '>':
      return compareValues(val, pred.value ?? '') > 0
    case '>=':
      return compareValues(val, pred.value ?? '') >= 0
    case 'LIKE':
      return matchLike(val, pred.value ?? '')
    case 'IN':
      return (pred.values ?? []).some((v) => compareValues(val, v) === 0)
    case 'MATCH':
      return true
  }
}

function predicatesAreDisjoint(a: ColumnPredicate, b: ColumnPredicate): boolean {
  if (a.op === 'MATCH' || b.op === 'MATCH') return false
  if (a.column !== b.column) return false
  if ((a.op === 'IS_NULL' && b.op === 'IS_NOT_NULL') || (a.op === 'IS_NOT_NULL' && b.op === 'IS_NULL')) return true
  if (a.op === 'IS_NULL' && b.op !== 'IS_NULL') return true
  if (b.op === 'IS_NULL' && a.op !== 'IS_NULL') return true

  if (a.op === '=' && a.value !== undefined) return !valueMatchesPredicate(a.value, b)
  if (b.op === '=' && b.value !== undefined) return !valueMatchesPredicate(b.value, a)

  if (a.op === 'IN' && a.values) return a.values.every((v) => !valueMatchesPredicate(v, b))
  if (b.op === 'IN' && b.values) return b.values.every((v) => !valueMatchesPredicate(v, a))

  if (a.value !== undefined && b.value !== undefined) {
    const cmp = compareValues(a.value, b.value)
    if ((a.op === '<' && b.op === '>') || (a.op === '<' && b.op === '>=') || (a.op === '<=' && b.op === '>')) {
      return cmp <= 0
    }
    if (a.op === '<=' && b.op === '>=') {
      return cmp < 0
    }
    if ((b.op === '<' && a.op === '>') || (b.op === '<' && a.op === '>=') || (b.op === '<=' && a.op === '>')) {
      return cmp >= 0
    }
    if (b.op === '<=' && a.op === '>=') {
      return cmp > 0
    }
  }

  return false
}

function groupsCanOverlap(groupA: ColumnPredicate[], groupB: ColumnPredicate[]): boolean {
  for (const a of groupA) {
    for (const b of groupB) {
      if (predicatesAreDisjoint(a, b)) return false
    }
  }
  return true
}

function readAffectedByWrite(
  read: ReadAccess,
  write: WriteEffect,
  ftsContentMap: Record<string, string> = {},
): boolean {
  if (read.table === '*' || write.table === '*') return true
  const backingTable = ftsContentMap[read.table]
  if (backingTable && backingTable === write.table) return true
  if (read.table !== write.table) return false
  if (read.orGroups.some((g) => g.length === 0 || g.some((p) => p.op === 'MATCH'))) return true

  if (write.kind === 'unknown') return true

  if (write.kind === 'insert') {
    const vals = write.values
    if (!vals) return true
    return read.orGroups.some((group) =>
      group.every((pred) => {
        if (!(pred.column in vals)) return true
        return valueMatchesPredicate(vals[pred.column], pred)
      }),
    )
  }

  if (write.kind === 'delete') {
    if (!write.where) return true
    return read.orGroups.some((rg) => write.where!.some((wg) => groupsCanOverlap(rg, wg)))
  }

  if (write.kind === 'update') {
    if (!write.where) return true
    const oldOverlap = read.orGroups.some((rg) => write.where!.some((wg) => groupsCanOverlap(rg, wg)))
    if (oldOverlap) return true

    const modifiedCols = new Set(write.setColumns ?? Object.keys(write.values ?? {}))
    const newPredsFromSet: ColumnPredicate[] = []
    for (const [col, val] of Object.entries(write.values ?? {})) {
      if (val === null) newPredsFromSet.push({ column: col, op: 'IS_NULL' })
      else newPredsFromSet.push({ column: col, op: '=', value: val })
    }

    for (const wg of write.where) {
      const postGroup = [...wg.filter((p) => !modifiedCols.has(p.column)), ...newPredsFromSet]
      if (read.orGroups.some((rg) => groupsCanOverlap(rg, postGroup))) return true
    }
    return false
  }

  return true
}

export function isQueryAffectedByWrites(
  reads: ReadAccess[],
  writes: WriteEffect[] | undefined,
  fallbackTables: string[] = [],
  ftsContentMap: Record<string, string> = {},
): boolean {
  if (reads.length === 0) return false
  if (writes && writes.length > 0) {
    return writes.some((w) => reads.some((r) => readAffectedByWrite(r, w, ftsContentMap)))
  }
  if (fallbackTables.length === 0) return false
  return reads.some(
    (r) =>
      r.table === '*' ||
      fallbackTables.includes('*') ||
      fallbackTables.includes(r.table) ||
      (ftsContentMap[r.table] !== undefined && fallbackTables.includes(ftsContentMap[r.table])),
  )
}
