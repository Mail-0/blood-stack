export type EnvBaseType = 'str' | 'i64' | 'u64' | 'f64' | 'bool'

export type EnvFieldType = EnvBaseType | `Option<${EnvBaseType}>`

export type EnvValue = string | number | boolean | null

export type EnvFieldSpec = {
  name: string
  type: EnvFieldType
  hasDefault: boolean
  defaultValue?: EnvValue
  line: number
}

export type EnvDiagnostic = {
  source: 'cli' | 'host'
  severity: 'error'
  code: string
  message: string
  file?: string
  line?: number
}

const VALID_BASE_TYPES = new Set<EnvBaseType>(['str', 'i64', 'u64', 'f64', 'bool'])

function extractBaseType(type: EnvFieldType): { base: EnvBaseType; optional: boolean } {
  const m = type.match(/^Option<(.+)>$/)
  if (m) return { base: m[1] as EnvBaseType, optional: true }
  return { base: type as EnvBaseType, optional: false }
}

function parseBloodLiteral(
  raw: string,
  type: EnvFieldType,
): { ok: true; value: EnvValue } | { ok: false; error: string } {
  const trimmed = raw.trim()
  const { base, optional } = extractBaseType(type)
  if (optional) {
    if (trimmed === '.None' || trimmed === 'Option.None') {
      return { ok: true, value: null }
    }
    const someMatch = trimmed.match(/^(?:Option)?\.Some\((.+)\)$/)
    if (!someMatch) {
      return { ok: false, error: `invalid default for ${type}: expected .None or .Some(...)` }
    }
    return parseBloodLiteral(someMatch[1], base)
  }
  if (base === 'str') {
    const strMatch = trimmed.match(/^"((?:[^"\\]|\\.)*)"$/)
    if (!strMatch) return { ok: false, error: `invalid str default literal: ${trimmed}` }
    return {
      ok: true,
      value: strMatch[1].replace(/\\(.)/g, (_, ch: string) => {
        if (ch === 'n') return '\n'
        if (ch === 'r') return '\r'
        if (ch === 't') return '\t'
        return ch
      }),
    }
  }
  if (base === 'bool') {
    if (trimmed === 'true') return { ok: true, value: true }
    if (trimmed === 'false') return { ok: true, value: false }
    return { ok: false, error: `invalid bool default literal: ${trimmed}` }
  }
  if (base === 'i64') {
    const cleaned = trimmed.replace(/_/g, '')
    if (!/^-?\d+$/.test(cleaned)) return { ok: false, error: `invalid i64 default literal: ${trimmed}` }
    const num = Number(cleaned)
    if (!Number.isSafeInteger(num)) return { ok: false, error: `i64 default out of safe integer range: ${trimmed}` }
    return { ok: true, value: num }
  }
  if (base === 'u64') {
    const cleaned = trimmed.replace(/_/g, '')
    if (!/^\d+$/.test(cleaned)) return { ok: false, error: `invalid u64 default literal: ${trimmed}` }
    const num = Number(cleaned)
    if (!Number.isSafeInteger(num) || num < 0) return { ok: false, error: `u64 default out of range: ${trimmed}` }
    return { ok: true, value: num }
  }
  const cleaned = trimmed.replace(/_/g, '')
  const num = Number(cleaned)
  if (!Number.isFinite(num)) return { ok: false, error: `invalid f64 default literal: ${trimmed}` }
  return { ok: true, value: num }
}

export function parseEnvSchema(
  source: string,
  file = 'app/env.blood',
): { fields: EnvFieldSpec[]; diagnostics: EnvDiagnostic[] } {
  const fields: EnvFieldSpec[] = []
  const diagnostics: EnvDiagnostic[] = []
  const lines = source.split('\n')
  let inEnvStruct = false
  let braceDepth = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    if (!inEnvStruct) {
      if (/^\s*pub\s+struct\s+Env\s*\{/.test(line)) {
        inEnvStruct = true
        braceDepth = 1
      }
      continue
    }
    for (const ch of line) {
      if (ch === '{') braceDepth++
      else if (ch === '}') braceDepth--
    }
    if (braceDepth <= 0) {
      inEnvStruct = false
      break
    }
    const fieldMatch = line.match(/^\s*pub\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=\s]+)(?:\s*=\s*(.+?))?\s*$/)
    if (!fieldMatch) continue
    const [, name, rawType, rawDefault] = fieldMatch
    const trimmedType = rawType.trim()
    let parsedType: EnvFieldType | null = null
    if (VALID_BASE_TYPES.has(trimmedType as EnvBaseType)) {
      parsedType = trimmedType as EnvBaseType
    } else {
      const optMatch = trimmedType.match(/^Option<([A-Za-z0-9_]+)>$/)
      if (optMatch && VALID_BASE_TYPES.has(optMatch[1] as EnvBaseType)) {
        parsedType = `Option<${optMatch[1] as EnvBaseType}>`
      }
    }
    if (!parsedType) {
      diagnostics.push({
        source: 'cli',
        severity: 'error',
        code: 'unsupported_env_type',
        message: `env field ${name} has unsupported type "${trimmedType}" (expected str, i64, u64, f64, bool, or Option<...>)`,
        file,
        line: lineNo,
      })
      continue
    }
    if (rawDefault !== undefined) {
      const lit = parseBloodLiteral(rawDefault, parsedType)
      if (!lit.ok) {
        diagnostics.push({
          source: 'cli',
          severity: 'error',
          code: 'invalid_env_default',
          message: `env field ${name}: ${lit.error}`,
          file,
          line: lineNo,
        })
        continue
      }
      fields.push({ name, type: parsedType, hasDefault: true, defaultValue: lit.value, line: lineNo })
    } else {
      fields.push({ name, type: parsedType, hasDefault: false, line: lineNo })
    }
  }

  return { fields, diagnostics }
}

export function parseEnvValue(
  raw: string,
  base: EnvBaseType,
  key: string,
): { ok: true; value: string | number | boolean } | { ok: false; error: string } {
  if (base === 'str') {
    return { ok: true, value: raw }
  }
  const trimmed = raw.trim()
  if (base === 'bool') {
    const lower = trimmed.toLowerCase()
    if (lower === 'true' || lower === '1' || lower === 'yes') return { ok: true, value: true }
    if (lower === 'false' || lower === '0' || lower === 'no') return { ok: true, value: false }
    return { ok: false, error: `env var ${key} must be a boolean (true/false/1/0/yes/no), got "${raw}"` }
  }
  if (base === 'i64') {
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, error: `env var ${key} must be an i64 integer, got "${raw}"` }
    }
    const num = Number(trimmed)
    if (!Number.isSafeInteger(num)) {
      return { ok: false, error: `env var ${key} is out of safe integer range, got "${raw}"` }
    }
    return { ok: true, value: num }
  }
  if (base === 'u64') {
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, error: `env var ${key} must be a non-negative u64 integer, got "${raw}"` }
    }
    const num = Number(trimmed)
    if (!Number.isSafeInteger(num) || num < 0) {
      return { ok: false, error: `env var ${key} is out of safe unsigned integer range, got "${raw}"` }
    }
    return { ok: true, value: num }
  }
  if (!trimmed || !Number.isFinite(Number(trimmed))) {
    return { ok: false, error: `env var ${key} must be a finite f64 number, got "${raw}"` }
  }
  return { ok: true, value: Number(trimmed) }
}

export function resolveEnv(
  fields: EnvFieldSpec[],
  lookup: (key: string) => string | undefined,
  options: { strictRequired?: boolean; source?: 'cli' | 'host'; file?: string } = {},
): { values: Record<string, EnvValue>; diagnostics: EnvDiagnostic[] } {
  const strictRequired = options.strictRequired ?? true
  const source = options.source ?? 'host'
  const file = options.file ?? 'app/env.blood'
  const values: Record<string, EnvValue> = {}
  const diagnostics: EnvDiagnostic[] = []

  for (const field of fields) {
    const raw = lookup(field.name)
    const { base, optional } = extractBaseType(field.type)
    const isEmpty = raw === undefined || raw === ''
    if (isEmpty) {
      if (field.hasDefault) {
        values[field.name] = field.defaultValue ?? null
      } else if (optional) {
        values[field.name] = null
      } else if (base === 'str') {
        values[field.name] = ''
      } else if (strictRequired) {
        diagnostics.push({
          source,
          severity: 'error',
          code: 'missing_env_var',
          message: `required typed env var ${field.name} (${field.type}) is not set`,
          file,
          line: field.line,
        })
      } else {
        values[field.name] = base === 'bool' ? false : 0
      }
      continue
    }
    const parsed = parseEnvValue(raw, base, field.name)
    if (!parsed.ok) {
      diagnostics.push({
        source,
        severity: 'error',
        code: 'invalid_env_value',
        message: parsed.error,
        file,
        line: field.line,
      })
      continue
    }
    values[field.name] = parsed.value
  }

  return { values, diagnostics }
}

export function fallbackEnvSchema(envKeys: string[]): EnvFieldSpec[] {
  return envKeys.map((name, idx) => ({
    name,
    type: 'str' as const,
    hasDefault: true,
    defaultValue: '',
    line: idx + 1,
  }))
}
