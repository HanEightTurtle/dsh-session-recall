/** Join native turn boundaries to the actual lines in a recall window. */

import { oneLine, truncate } from './text.js'

const TURN_MESSAGES = new Set(['assistant/message', 'tool/result', 'system/message', 'developer/message'])
const END_KINDS = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'])
const PROMPT_BLOCKS = new Set(['text', 'image', 'file'])

function belongsToTurn(event, number) {
  if (event.type === 'user/message') return event.surfaceOp === 'append' && event.data?.source?.kind !== 'compact-checkpoint'
  if (!TURN_MESSAGES.has(event.type) || event.data?.turn !== number) return false
  // System/developer updates created for this turn can replace older context.
  // Tool-result rewrites instead need a native prune link to infer ownership.
  return event.surfaceOp === 'append' || (event.surfaceOp?.op === 'replace'
    && (event.type === 'system/message' || event.type === 'developer/message'))
}

function nonblank(text) {
  return typeof text === 'string' && /\S/u.test(text)
}

/** Only excerpts and ranges from text blocks that made it into the window. */
function textAnchor(item, lines, limit, attachments = false) {
  let fallback
  for (const span of item?.bodySpans ?? []) {
    if (span.kind !== 'text') {
      if (attachments && !fallback && (span.kind === 'image' || span.kind === 'file')) {
        fallback = { seq: item.seq, start: span.start, end: span.end - 1, preview: lines[span.start - 1] }
      }
      continue
    }
    for (let start = span.start; start < span.end; start += 1) {
      const line = lines[start - 1]
      if (nonblank(line)) {
        return { seq: item.seq, start, end: span.end - 1, preview: truncate(oneLine(line), limit) }
      }
    }
  }
  return fallback
}

/** Fold the authorized source prefix; never retain raw events or off-window text. */
export function buildTurnIndex(events, visible, lines, pruneSources, render, signal) {
  if (visible.length === 0) return []
  const bySeq = new Map(visible.map(item => [item.seq, item]))
  const toolOwners = new Map()
  const turns = []
  let active
  for (const event of events) {
    signal?.throwIfAborted()
    const number = event.data?.turn
    if (event.type === 'turn/start' && Number.isSafeInteger(number) && number >= 0) {
      if (active?.number === number) continue
      if (active) active.bodyEnd = event.seq
      active = { number, seq: event.seq, bodyEnd: events.length, state: 'unfinished', partial: false }
      turns.push(active)
      continue
    }
    if (event.type === 'turn/end' && active && number === active.number) {
      const kind = event.data?.reason?.kind
      active.state = END_KINDS.has(kind) ? kind : 'ended'
      active.bodyEnd = event.seq
      active = undefined
      continue
    }

    // A prune replacement can be logged much later, even during another turn.
    // The linked original owns it; the physical placement does not.
    const original = pruneSources.get(event.seq)
    const ownMessage = active !== undefined && belongsToTurn(event, active.number)
    const owner = original !== undefined ? toolOwners.get(original) : ownMessage ? active : undefined
    if (owner === undefined) continue
    if (event.type === 'tool/result') toolOwners.set(event.seq, owner)
    if (ownMessage && event.type === 'user/message' && event.data?.source?.kind === 'user') {
      owner.promptSeq ??= event.seq
    }
    if (ownMessage && event.type === 'assistant/message') {
      // An empty or reasoning-only final message must not promote earlier
      // tool-directed progress text into an answer.
      owner.answerSeq = event.seq
      owner.answerInterrupted = event.data?.interrupted === true
    }
    const item = bySeq.get(event.seq)
    if (item !== undefined) {
      item.turnSeq = owner.seq
      owner.firstLine ??= item.headerLine
      owner.partial ||= item.bodyPartial
    } else if (!owner.partial && render(event) !== null) {
      // Renderable content owned by this turn (including a prune rewrite
      // logged later) is absent from the current window.
      owner.partial = true
    }
  }

  const index = []
  for (const turn of turns) {
    if (turn.firstLine === undefined) continue
    const prompt = textAnchor(bySeq.get(turn.promptSeq), lines, 50, true)
    const answerItem = turn.state === 'completed' && !turn.answerInterrupted ? bySeq.get(turn.answerSeq) : undefined
    const answer = textAnchor(answerItem, lines, 120)
    if (answer !== undefined) answerItem.answer = true
    const { number, seq, firstLine, state, partial } = turn
    index.push({ number, seq, firstLine, state, partial, prompt, answer })
  }
  return index
}

/** Distinguish answers from tool arguments, reasoning and event headers. */
export function hitRole(item, line) {
  if (line === item.headerLine) return 'other'
  if (item.checkpoint) return 'checkpoint'
  if (item.type === 'tool/result') return 'tool_result'
  const spans = item.bodySpans ?? []
  let low = 0
  let high = spans.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const span = spans[mid]
    if (line < span.start) high = mid - 1
    else if (line >= span.end) low = mid + 1
    else {
      if (span.kind === 'tool-call') return 'tool_call'
      if (item.human && PROMPT_BLOCKS.has(span.kind)) return 'prompt'
      if (item.type === 'assistant/message' && span.kind === 'text') return item.answer ? 'answer' : 'assistant'
      break
    }
  }
  return 'other'
}
