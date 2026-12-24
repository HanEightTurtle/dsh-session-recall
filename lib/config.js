/** Plugin configuration defaults, validation and per-call response budgets. */

export const DEFAULTS = Object.freeze({
  maxDocuments: 8,
  documentTtlMs: 30 * 60 * 1000,
  maxDocumentLines: 20_000,
  maxDocumentChars: 500_000,
  maxRangeLines: 80,
  maxRangeChars: 6_000,
  maxFindMatches: 20,
  findContextChars: 90,
  openPreviewLines: 12,
  openPreviewChars: 1_200,
  maxOutlineItems: 50,
  maxListSessions: 20,
  includeReasoning: false,
  includeInstructions: false,
})

const POSITIVE_INTEGER_FIELDS = [
  'maxDocuments',
  'documentTtlMs',
  'maxDocumentLines',
  'maxDocumentChars',
  'maxRangeLines',
  'maxRangeChars',
  'maxFindMatches',
  'findContextChars',
  'openPreviewLines',
  'openPreviewChars',
  'maxOutlineItems',
  'maxListSessions',
]

const BOOLEAN_FIELDS = ['includeReasoning', 'includeInstructions']

/**
 * Validate and detach one plugin config object.
 * @param {unknown} raw - row config supplied by the profile.
 * @returns {Readonly<Record<string, unknown>>} complete resolved configuration.
 */
export function resolveConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('session-recall: config must be an object')
  }
  const known = new Set([...POSITIVE_INTEGER_FIELDS, ...BOOLEAN_FIELDS])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`session-recall: unknown config field "${key}"`)
  }
  const resolved = { ...DEFAULTS }
  for (const field of POSITIVE_INTEGER_FIELDS) {
    if (raw[field] === undefined) continue
    if (!Number.isSafeInteger(raw[field]) || raw[field] < 1) {
      throw new Error(`session-recall: ${field} must be a positive safe integer`)
    }
    resolved[field] = raw[field]
  }
  for (const field of BOOLEAN_FIELDS) {
    if (raw[field] === undefined) continue
    if (typeof raw[field] !== 'boolean') {
      throw new Error(`session-recall: ${field} must be a boolean`)
    }
    resolved[field] = raw[field]
  }
  if (resolved.maxDocumentLines < 8) throw new Error('session-recall: maxDocumentLines must be at least 8')
  if (resolved.maxDocumentChars < 1_000) throw new Error('session-recall: maxDocumentChars must be at least 1000')
  const minRangeChars = `${resolved.maxDocumentLines}: 😀…`.length
  if (resolved.maxRangeChars < minRangeChars) throw new Error(`session-recall: maxRangeChars must be at least ${minRangeChars}`)
  return resolved
}

const RESPONSE_BUDGETS = Object.freeze({
  short: Object.freeze({
    maxOutlineItems: 10,
    openPreviewLines: 6,
    openPreviewChars: 600,
    maxFindMatches: 10,
    findContextChars: 75,
    maxRangeLines: 30,
    maxRangeChars: 2_000,
    maxListSessions: 10,
  }),
  medium: Object.freeze({
    maxOutlineItems: 24,
    openPreviewLines: 10,
    openPreviewChars: 1_000,
    maxFindMatches: 15,
    findContextChars: 90,
    maxRangeLines: 60,
    maxRangeChars: 4_500,
    maxListSessions: 15,
  }),
})

const BUDGET_FIELDS = Object.keys(RESPONSE_BUDGETS.short)

/**
 * Validate `response_length` and compute one call's effective result budgets.
 * @param {string} level - `short`, `medium` or `long`.
 * @param {Record<string, unknown>} config - resolved plugin config.
 */
export function budgetsFor(level, config) {
  const responseLength = level === undefined ? 'short' : level
  if (responseLength !== 'short' && responseLength !== 'medium' && responseLength !== 'long') {
    throw new Error('response_length must be one of short, medium, long')
  }
  const budgets = { responseLength }
  const profile = RESPONSE_BUDGETS[responseLength]
  for (const field of BUDGET_FIELDS) {
    budgets[field] = profile === undefined ? config[field] : Math.min(config[field], profile[field])
  }
  return budgets
}
