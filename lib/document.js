/** Select source events and open a bounded, line-addressable snapshot. */

import { eventStatus } from './surface.js'
import { collectToolNames, renderEvent } from './render.js'
import { cutLength, literalMatcher, oneLine, truncate } from './text.js'
import { buildTurnIndex } from './turns.js'

function checkpointMembers(checkpoint, pruneSources) {
  const seqs = new Set([checkpoint.summarySeq])
  for (const root of checkpoint.shadowedSeqs) {
    for (let seq = root; seq !== undefined && !seqs.has(seq); seq = pruneSources.get(seq)) seqs.add(seq)
  }
  return seqs
}

/** Take complete lines where possible; a cursor is an offset in the original body. */
function takeBody(body, offset, maxLines, maxChars) {
  const lines = []
  let pos = offset
  let chars = 0
  let splitLineStart = null
  while (pos < body.length && lines.length < maxLines) {
    const nextBreak = body.indexOf('\n', pos)
    const end = nextBreak < 0 ? body.length : nextBreak
    const separator = lines.length > 0 ? 1 : 0
    const remaining = maxChars - chars - separator
    if (remaining < 0) break
    if (end - pos > remaining) {
      const keep = cutLength(body, pos + remaining) - pos
      if (keep > 0) {
        splitLineStart = pos
        lines.push(body.slice(pos, pos + keep))
        pos += keep
      }
      break
    }
    lines.push(body.slice(pos, end))
    chars += separator + end - pos
    pos = nextBreak < 0 ? end : end + 1
  }
  return { lines, nextOffset: pos < body.length ? pos : null, splitLineStart }
}

/** Translate original body block spans to the visible (possibly split) lines. */
function visibleBodySpans(spans, body, offset, headerLine, count) {
  if (!spans?.length || count === 0) return undefined
  let first = 0
  if (offset > 0) {
    for (let lf = body.indexOf('\n'); lf !== -1 && lf < offset; lf = body.indexOf('\n', lf + 1)) first += 1
  }
  const last = first + count
  const base = headerLine + 1 - first
  const visible = []
  for (const { kind, start, end } of spans) {
    if (end <= first) continue
    if (start >= last) break
    visible.push({ kind, start: base + Math.max(start, first), end: base + Math.min(end, last) })
  }
  return visible
}

/** Find the first matching line over the selected source, not the output window. */
function seekMatch(filtered, render, { pattern, caseSensitive, eventOffset, seqFrom, config, signal }) {
  const regex = literalMatcher(pattern, caseSensitive)
  for (let index = 0; index < filtered.length; index += 1) {
    signal?.throwIfAborted()
    const event = filtered[index]
    const rendered = render(event)
    if (rendered === null) continue
    const offset = event.seq === seqFrom ? eventOffset : 0
    let lines = rendered.body
    if (offset > 0) {
      const rest = lines.join('\n').slice(offset)
      lines = rest.length > 0 ? rest.split('\n') : []
    }
    let absolute = offset
    for (let lineIndex = -1; lineIndex < lines.length; lineIndex += 1) {
      const isHeader = lineIndex < 0
      const line = isHeader ? rendered.header : lines[lineIndex]
      // A split event resumes in its body; the already-passed header stays
      // visible as line 1 but is not searchable history anymore.
      if (!(isHeader && offset > 0)) {
        regex.lastIndex = 0
        const match = regex.exec(line)
        if (match) {
          const bodyRoom = config.maxDocumentChars - rendered.header.length - 1
          const matchOffset = absolute + match.index
          const needsFocus = lineIndex >= 0 && (lineIndex + 2 > config.maxDocumentLines
            || matchOffset - offset + match[0].length > bodyRoom)
          const beforeMatch = Math.min(64, Math.max(0, bodyRoom - match[0].length))
          const bodyOffset = needsFocus
            ? absolute + cutLength(line, Math.max(0, match.index - beforeMatch))
            : offset
          return { index, rendered, bodyOffset, line: needsFocus ? 2 : lineIndex + 2 }
        }
      }
      if (lineIndex >= 0) absolute += line.length + 1
    }
  }
  return null
}

/** Build one snapshot and exact source continuation; seq bounds are inclusive. */
export function buildDocumentWindow({
  events, scope, replay, checkpoint, seqFrom, seqTo, requestedOffset = 0, search, config, signal,
}) {
  const summaries = new Map(replay.compactions.map(item => [item.summarySeq, item]))
  const replacements = new Map(replay.compactions.map(item => [item.replacementSeq, item]))
  const members = checkpoint ? checkpointMembers(checkpoint, replay.pruneSources) : null
  const toolNames = collectToolNames(events)
  const options = { events, toolNames, includeReasoning: config.includeReasoning, includeInstructions: config.includeInstructions }
  const statusOf = seq => summaries.has(seq) ? 'compact' : eventStatus(seq, replay)
  const render = event => renderEvent(event, statusOf(event.seq), {
    ...options, checkpoint: summaries.get(event.seq), replacementOf: replacements.get(event.seq),
  })
  const inScope = events.filter(({ seq }) => {
    if (members !== null) return members.has(seq)
    if (summaries.has(seq)) return true
    if (scope === 'compact') return replay.compactShadowed.has(seq) || replay.pruned.has(seq)
    return replay.status.has(seq)
  })
  const filtered = inScope.filter(({ seq }) => (seqFrom === undefined || seq >= seqFrom)
    && (seqTo === undefined || seq <= seqTo))
  let eventOffset = 0
  if (requestedOffset > 0) {
    const first = filtered[0]?.seq === seqFrom ? render(filtered[0]) : null
    const body = first?.body.join('\n') ?? ''
    if (requestedOffset > body.length) {
      throw new Error(`event_offset is past the end of the renderable body at seq ${seqFrom}`)
    }
    eventOffset = cutLength(body, requestedOffset)
  }
  const focus = search ? seekMatch(filtered, render, { ...search, seqFrom, eventOffset, config, signal }) : null
  const firstIndex = focus?.index ?? 0

  const statusCounts = { current: 0, shadowed: 0, compact: 0, pruned: 0 }
  for (const event of filtered) statusCounts[statusOf(event.seq)] += 1

  const lines = []
  const eventMeta = []
  let chars = 0
  let skippedCount = 0
  let next = null
  let truncatedEventSeq = null

  for (let index = firstIndex; index < filtered.length; index += 1) {
    signal?.throwIfAborted()
    const event = filtered[index]
    const rendered = index === focus?.index ? focus.rendered : render(event)
    if (rendered === null) {
      skippedCount += 1
      continue
    }
    const offset = index === focus?.index ? focus.bodyOffset : event.seq === seqFrom ? eventOffset : 0
    const body = rendered.body.join('\n')
    const roomLines = config.maxDocumentLines - lines.length - 1
    const roomChars = config.maxDocumentChars - chars - (lines.length > 0 ? 1 : 0) - rendered.header.length
    const chunk = roomLines < 0 || roomChars < 0 ? null
      : takeBody(body, offset, roomLines, roomChars - 1)
    if (chunk === null || (chunk.nextOffset !== null && lines.length > 0)) {
      next = { seq: event.seq, offset }
      break
    }

    const bodyPartial = offset > 0 || chunk.nextOffset !== null
    // V8 slices can pin the entire oversized body for the lifetime of this window.
    if (bodyPartial) chunk.lines = structuredClone(chunk.lines)
    const headerLine = lines.length + 1
    chars += (lines.length > 0 ? 1 : 0) + rendered.header.length
    lines.push(rendered.header)
    for (const line of chunk.lines) {
      lines.push(line)
      chars += 1 + line.length
    }
    const previewLine = chunk.lines.find(line => /\S/u.test(line)) ?? ''
    eventMeta.push({
      seq: event.seq, type: event.type, status: statusOf(event.seq), headerLine, endLine: lines.length,
      preview: truncate(oneLine(previewLine), 80),
      human: event.type === 'user/message' && event.data?.source?.kind === 'user',
      checkpoint: summaries.has(event.seq) || replacements.has(event.seq),
      bodyPartial,
      bodySpans: visibleBodySpans(rendered.bodySpans, body, offset, headerLine, chunk.lines.length),
    })

    if (chunk.nextOffset !== null) {
      truncatedEventSeq = event.seq
      next = { seq: event.seq, offset: chunk.nextOffset }
      // Keep a modest overlap only for a literal crossing a split line; the
      // ordinary (non-search) cursor always resumes at the exact unread char.
      if (search && chunk.splitLineStart !== null) {
        const overlap = Math.max(offset + 1, chunk.splitLineStart, chunk.nextOffset - search.pattern.length + 1)
        // Round this lower bound forward if it splits a surrogate pair. The
        // Unicode matcher cannot start inside the pair; rounding backward could
        // repeat a complete match from the previous window.
        next.searchOffset = cutLength(body, overlap) === overlap ? overlap : overlap + 1
      }
      break
    }
  }

  return {
    lines,
    events: eventMeta,
    turns: buildTurnIndex(events, eventMeta, lines, replay.pruneSources, render, signal),
    chars,
    truncated: next !== null,
    truncatedEventSeq,
    next,
    search: search === undefined ? null : {
      found: focus !== null,
      start: focus?.line,
      focused: focus !== null && (firstIndex !== 0 || focus.bodyOffset !== eventOffset),
    },
    availableCount: inScope.length,
    filteredCount: filtered.length,
    renderedCount: eventMeta.length,
    skippedCount,
    statusCounts,
  }
}
