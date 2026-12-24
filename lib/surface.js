/**
 * Replay positional surface changes and collect native compaction links.
 */

// Mirrors DSH's surface-eligible message types. Extension records may carry
// opaque fields named surfaceOp, but those fields do not change the surface.
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether one replacement event is the native compaction checkpoint for a
 * previously logged `compaction/summary` event.
 * @param {object} event - replacement event candidate.
 * @param {Map<number, object>} summaries - summary events seen before it.
 * @returns {number | null} matching summary seq, or null when not native compaction.
 */
export function nativeCompactionSummarySeq(event, summaries) {
  if (!event || event.type !== 'user/message') return null
  const source = event.data?.source
  if (source?.kind !== 'compact-checkpoint' || typeof source.compactionId !== 'string') return null
  if (!Array.isArray(event.sourceEventSeqs)) return null
  for (const seq of event.sourceEventSeqs) {
    const summary = summaries.get(seq)
    if (summary && summary.data?.compactionId === source.compactionId) return seq
  }
  return null
}

/**
 * Replay surface operations and report current/shadowed placement.
 * @param {readonly object[]} events - contiguous raw session events in seq order.
 * @returns {{status: Map<number, 'current'|'shadowed'>, compactShadowed: Set<number>, compactions: Array<{replacementSeq: number, summarySeq: number, startSeq: number, endSeq: number, shadowedSeqs: number[]}>, pruneSources: Map<number, number>, pruned: Set<number>}}
 */
export function replaySessionSurface(events) {
  const surface = []
  const status = new Map()
  const compactShadowed = new Set()
  const compactions = []
  const summaries = new Map()
  const pruneSources = new Map()
  const pruned = new Set()

  for (const event of events) {
    const seq = event?.seq
    if (!Number.isInteger(seq) || seq < 0) {
      throw Object.assign(new Error('session-recall: invalid event in session log'), { code: 'SESSION_REPLAY_INVALID' })
    }
    if (event.type === 'compaction/summary') {
      summaries.set(seq, event)
      continue
    }
    if (!SURFACE_EVENT_TYPES.has(event.type)) continue
    const op = event.surfaceOp
    if (op === undefined || op === null) continue
    if (op === 'append') {
      surface.push(seq)
      status.set(seq, 'current')
      continue
    }
    if (typeof op !== 'object' || op.op !== 'replace') {
      throw Object.assign(
        new Error(`session-recall: unsupported surface operation at event seq ${seq}`),
        { code: 'SESSION_REPLAY_UNSUPPORTED' },
      )
    }
    const start = surface.indexOf(op.startSeq)
    const end = surface.indexOf(op.endSeq)
    if (start < 0 || end < 0 || start > end) {
      throw Object.assign(
        new Error(`session-recall: invalid surface replacement at event seq ${seq}`),
        { code: 'SESSION_REPLAY_INVALID' },
      )
    }
    const removed = surface.splice(start, end - start + 1, seq)
    status.set(seq, 'current')
    for (const shadowedSeq of removed) status.set(shadowedSeq, 'shadowed')
    const summarySeq = nativeCompactionSummarySeq(event, summaries)
    if (summarySeq !== null) {
      for (const shadowedSeq of removed) compactShadowed.add(shadowedSeq)
      compactions.push({ replacementSeq: seq, summarySeq, startSeq: op.startSeq, endSeq: op.endSeq, shadowedSeqs: removed })
    }
    // The native pruner writes a shadow-price record immediately before the
    // replacement. A generic tool-result rewrite is not a prune checkpoint.
    const price = events[seq - 1]
    const original = removed[0]
    if (event.type === 'tool/result' && removed.length === 1
      && Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.includes(original)
      && price?.type === 'compaction/prune'
      && price.data?.shadowedRange?.start === original && price.data?.shadowedRange?.end === original) {
      pruneSources.set(seq, original)
      pruned.add(original)
    }
  }

  return {
    status,
    compactShadowed,
    compactions,
    pruneSources,
    pruned,
  }
}

/**
 * Human- and model-facing status token for one event in a selected scope.
 * @param {number} seq - event seq.
 * @param {ReturnType<typeof replaySessionSurface>} replay - replayed surface.
 */
export function eventStatus(seq, replay) {
  if (replay.pruned.has(seq)) return 'pruned'
  if (replay.compactShadowed.has(seq)) return 'compact'
  return replay.status.get(seq) === 'current' ? 'current' : 'shadowed'
}
