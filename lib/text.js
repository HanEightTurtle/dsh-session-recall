/** Small UTF-16 text helpers shared by rendering, search and paging. */

export const MAX_PARENT_ID_LENGTH = 512

export function isValidParentId(id) {
  return typeof id === 'string' && id.length <= MAX_PARENT_ID_LENGTH && id.trim() !== ''
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id)
}

/** Cut text to at most `budget` UTF-16 code units without splitting a surrogate pair. */
export function cutLength(text, budget) {
  if (budget <= 0) return 0
  if (budget >= text.length) return text.length
  return text.codePointAt(budget - 1) > 0xffff ? budget - 1 : budget
}

/** Split on LF/CRLF/CR and normalize line endings. */
export function splitLines(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  return text.replace(/\r\n?/g, '\n').split('\n')
}

/** Bound a string by UTF-16 code units, appending an ellipsis when cut. */
export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  const count = cutLength(text, Math.max(0, max - 1))
  return `${text.slice(0, count)}…`
}

/** Collapse whitespace for one-line previews. */
export function oneLine(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim()
}

/** Escape a single literal pattern without relying on a Node 24-only API. */
export function literalMatcher(pattern, caseSensitive) {
  return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu')
}
