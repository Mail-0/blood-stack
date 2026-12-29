export type ParsedCron = {
  expression: string
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

export type CronDiagnostic = {
  source: 'cli' | 'host'
  severity: 'error'
  code: string
  message: string
  file?: string
  line?: number
}

function parseField(
  raw: string,
  min: number,
  max: number,
  fieldName: string,
  normalizeSevenToZero = false,
): { ok: true; values: Set<number>; wildcard: boolean } | { ok: false; error: string } {
  const values = new Set<number>()
  const parts = raw.split(',')
  const wildcard = raw === '*'
  for (const seg of parts) {
    if (!seg) return { ok: false, error: `empty segment in ${fieldName} field` }
    const slashParts = seg.split('/')
    if (slashParts.length > 2) {
      return { ok: false, error: `too many '/' in ${fieldName} field: ${seg}` }
    }
    const base = slashParts[0]
    let step = 1
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) {
        return { ok: false, error: `invalid step in ${fieldName} field: ${seg}` }
      }
      step = Number(slashParts[1])
      if (step <= 0 || step > max) {
        return { ok: false, error: `step out of range in ${fieldName} field: ${seg}` }
      }
    }
    let start: number
    let end: number
    if (base === '*') {
      start = min
      end = max
    } else if (base.includes('-')) {
      const dashParts = base.split('-')
      if (dashParts.length !== 2 || !/^\d+$/.test(dashParts[0]) || !/^\d+$/.test(dashParts[1])) {
        return { ok: false, error: `invalid range in ${fieldName} field: ${seg}` }
      }
      start = Number(dashParts[0])
      end = Number(dashParts[1])
      if (start < min || end > max || start > end) {
        return { ok: false, error: `range ${start}-${end} out of bounds (${min}..${max}) in ${fieldName} field` }
      }
    } else {
      if (!/^\d+$/.test(base)) {
        return { ok: false, error: `invalid value in ${fieldName} field: ${seg}` }
      }
      start = Number(base)
      if (start < min || start > max) {
        return { ok: false, error: `value ${start} out of range (${min}..${max}) in ${fieldName} field` }
      }
      end = slashParts.length === 2 ? max : start
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v)
    }
  }
  if (values.size === 0) {
    return { ok: false, error: `${fieldName} field matched no values` }
  }
  return { ok: true, values, wildcard }
}

export function parseCronExpression(
  expr: string,
): { ok: true; schedule: ParsedCron } | { ok: false; error: string } {
  const trimmed = expr.trim()
  if (!trimmed) {
    return { ok: false, error: 'cron expression cannot be empty' }
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `expected 5-field cron expression (minute hour dom month dow), got ${fields.length} fields`,
    }
  }
  const minRes = parseField(fields[0], 0, 59, 'minute')
  if (!minRes.ok) return minRes
  const hourRes = parseField(fields[1], 0, 23, 'hour')
  if (!hourRes.ok) return hourRes
  const domRes = parseField(fields[2], 1, 31, 'day-of-month')
  if (!domRes.ok) return domRes
  const monthRes = parseField(fields[3], 1, 12, 'month')
  if (!monthRes.ok) return monthRes
  const dowRes = parseField(fields[4], 0, 7, 'day-of-week', true)
  if (!dowRes.ok) return dowRes

  const maxDaysInMonth = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (dowRes.wildcard) {
    let hasValidDate = false
    for (const m of monthRes.values) {
      const limit = maxDaysInMonth[m] ?? 31
      for (const d of domRes.values) {
        if (d <= limit) {
          hasValidDate = true
          break
        }
      }
      if (hasValidDate) break
    }
    if (!hasValidDate) {
      return { ok: false, error: 'cron expression matches no valid calendar date' }
    }
  }

  return {
    ok: true,
    schedule: {
      expression: trimmed,
      minutes: minRes.values,
      hours: hourRes.values,
      daysOfMonth: domRes.values,
      months: monthRes.values,
      daysOfWeek: dowRes.values,
      domWildcard: domRes.wildcard,
      dowWildcard: dowRes.wildcard,
    },
  }
}

export function matchesCron(schedule: ParsedCron, date: Date): boolean {
  const minute = date.getUTCMinutes()
  const hour = date.getUTCHours()
  const dom = date.getUTCDate()
  const month = date.getUTCMonth() + 1
  const dow = date.getUTCDay()
  if (!schedule.minutes.has(minute)) return false
  if (!schedule.hours.has(hour)) return false
  if (!schedule.months.has(month)) return false
  const domMatch = schedule.daysOfMonth.has(dom)
  const dowMatch = schedule.daysOfWeek.has(dow)
  if (!schedule.domWildcard && !schedule.dowWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

export function nextCronRun(schedule: ParsedCron, after: Date = new Date()): Date {
  const candidate = new Date(after.getTime())
  candidate.setUTCSeconds(0, 0)
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1)

  const maxYear = candidate.getUTCFullYear() + 5
  while (candidate.getUTCFullYear() <= maxYear) {
    if (!schedule.months.has(candidate.getUTCMonth() + 1)) {
      candidate.setUTCMonth(candidate.getUTCMonth() + 1, 1)
      candidate.setUTCHours(0, 0, 0, 0)
      continue
    }
    const domMatch = schedule.daysOfMonth.has(candidate.getUTCDate())
    const dowMatch = schedule.daysOfWeek.has(candidate.getUTCDay())
    const dayMatches = !schedule.domWildcard && !schedule.dowWildcard ? domMatch || dowMatch : domMatch && dowMatch
    if (!dayMatches) {
      candidate.setUTCDate(candidate.getUTCDate() + 1)
      candidate.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!schedule.hours.has(candidate.getUTCHours())) {
      candidate.setUTCHours(candidate.getUTCHours() + 1, 0, 0, 0)
      continue
    }
    if (!schedule.minutes.has(candidate.getUTCMinutes())) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1, 0, 0)
      continue
    }
    return candidate
  }
  throw new Error(`cron expression "${schedule.expression}" has no matching date within 5 years`)
}

export function checkCronsSource(source: string, file = 'app/crons.blood'): CronDiagnostic[] {
  const diagnostics: CronDiagnostic[] = []
  const cronRe = /\b[a-z_][a-z0-9_]*\.cron\s*(?:<[^>]+>)?\s*\(\s*"([^"]*)"\s*,\s*"([^"]*)"/g
  for (const match of source.matchAll(cronRe)) {
    const [, name, expr] = match
    const parsed = parseCronExpression(expr)
    if (!parsed.ok) {
      const idx = match.index ?? 0
      const line = source.slice(0, idx).split('\n').length
      diagnostics.push({
        source: 'cli',
        severity: 'error',
        code: 'invalid_cron_expression',
        message: `cron "${name}" has invalid schedule "${expr}": ${parsed.error}`,
        file,
        line,
      })
    }
  }
  const everyRe = /\b[a-z_][a-z0-9_]*\.every\s*(?:<[^>]+>)?\s*\(\s*"([^"]*)"\s*,\s*(\d+)\b/g
  for (const match of source.matchAll(everyRe)) {
    const [, name, rawMs] = match
    if (Number(rawMs) <= 0) {
      const idx = match.index ?? 0
      const line = source.slice(0, idx).split('\n').length
      diagnostics.push({
        source: 'cli',
        severity: 'error',
        code: 'invalid_cron_interval',
        message: `cron "${name}" interval_ms must be > 0`,
        file,
        line,
      })
    }
  }
  return diagnostics
}
