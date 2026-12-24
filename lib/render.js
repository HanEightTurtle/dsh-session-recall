/** Event-to-line rendering shared by every recall document. */

import { splitLines } from './text.js'

const RECALL_TOOL = 'session_recall'

/** Synthetic user-role context injections skipped unless instructions are requested. */
const SKIPPED_CONTEXT_SOURCES = new Set([
  'time-context',
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'working-directory',
  'plan-mode',
])

/** Bound and sanitize one token embedded in an event header. */
function token(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return fallback
  return text.replace(/[\s\]=]+/gu, '_').slice(0, 64)
}

function pushText(lines, text) {
  if (typeof text !== 'string' || text.length === 0) return
  for (const line of splitLines(text)) lines.push(line)
}

/**
 * Build callId → ordered call list from both assistant tool-call blocks and
 * log-only `tool/call` events. A call id can be reused, so keep each call seq.
 * @param {readonly object[]} events - raw session events.
 * @returns {Map<string, Array<{seq: number, name: string}>>} tool calls by call id.
 */
export function collectToolNames(events) {
  const names = new Map()
  const add = (seq, callId, name) => {
    if (typeof callId !== 'string' || typeof name !== 'string') return
    const calls = names.get(callId)
    if (calls === undefined) names.set(callId, [{ seq, name }])
    else calls.push({ seq, name })
  }
  for (const event of events) {
    if (event?.type === 'tool/call') {
      add(event.seq, event.data?.callId, event.data?.name)
    } else if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type === 'tool-call') add(event.seq, block.id, block.name)
      }
    }
  }
  return names
}

function toolNameBefore(toolNames, callId, seq) {
  const calls = toolNames?.get(callId)
  if (calls === undefined) return undefined
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    if (calls[index].seq < seq) return calls[index].name
  }
  return undefined
}

function recordSpan(spans, kind, start, end) {
  if (spans === undefined || start === end) return
  const previous = spans.at(-1)
  if (previous?.kind === kind && previous.end === start) previous.end = end
  else spans.push({ kind, start, end })
}

function renderBlocks(lines, content, { includeReasoning }, spans) {
  if (typeof content === 'string') {
    const start = lines.length
    pushText(lines, content)
    recordSpan(spans, 'text', start, lines.length)
    return
  }
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const start = lines.length
    switch (block.type) {
      case 'text':
        pushText(lines, block.text)
        break
      case 'reasoning':
        if (includeReasoning) {
          lines.push('[reasoning]')
          pushText(lines, block.text)
        }
        break
      case 'image':
        lines.push('[image omitted]')
        break
      case 'file':
        lines.push('[file omitted]')
        break
      case 'tool-call':
        if (block.name === RECALL_TOOL) break
        lines.push(`[tool_call ${token(block.name, 'unknown')}]`)
        if (typeof block.arguments === 'string') pushText(lines, block.arguments)
        else if (block.arguments !== undefined && block.arguments !== null) {
          pushText(lines, JSON.stringify(block.arguments))
        }
        break
      default:
        // Unknown and unimportant blocks are skipped.
        break
    }
    recordSpan(spans, block.type, start, lines.length)
  }
}

function trimTrailingEmpty(lines) {
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function resultCallId(event) {
  return event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
}

function resultToolName(event, { toolNames, events }) {
  const callId = resultCallId(event)
  if (typeof callId !== 'string') return undefined
  let result = event
  while (true) {
    let previous
    for (const seq of result.sourceEventSeqs ?? []) {
      if (seq >= result.seq) continue
      const source = events?.[seq]
      if (source?.type === 'tool/call' && source.data?.callId === callId) return source.data.name
      if (source?.type === 'tool/result' && resultCallId(source) === callId) previous = source
    }
    if (!previous) return toolNameBefore(toolNames, callId, result.seq)
    result = previous
  }
}

function headerOf(event, status, checkpoint, toolName) {
  const seq = event.seq
  switch (event.type) {
    case 'compaction/summary': {
      const { replacementSeq, startSeq, endSeq } = checkpoint
      return `[seq=${seq} checkpoint replacement_seq=${replacementSeq} surface_span=${startSeq}..${endSeq}]`
    }
    case 'user/message': {
      const source = event.data?.source?.kind
      const sourceTag = typeof source === 'string' && source !== 'user' ? ` source=${token(source, 'unknown')}` : ''
      return `[seq=${seq} user${sourceTag} ${status}]`
    }
    case 'assistant/message':
      return `[seq=${seq} assistant${event.data?.interrupted === true ? ' interrupted' : ''} ${status}]`
    case 'tool/result': {
      const nameTag = toolName ? ` name=${token(toolName, 'tool')}` : ''
      const errorTag = event.data?.message?.isError === true || event.data?.error ? ' error' : ''
      return `[seq=${seq} tool_result${nameTag}${errorTag} ${status}]`
    }
    case 'system/message':
      return `[seq=${seq} system ${status}]`
    case 'developer/message':
      return `[seq=${seq} developer ${status}]`
    default:
      return `[seq=${seq} ${token(event.type, 'event')} ${status}]`
  }
}

/**
 * Render one event into a header plus body lines.
 * @param {object} event - session event.
 * @param {string} status - current/shadowed/compact/pruned token.
 * @param {object} options - render flags, tool lookup and optional checkpoint metadata.
 * @returns {{header: string, body: string[], bodySpans?: object[]} | null} null when skipped.
 */
export function renderEvent(event, status, options) {
  const lines = []
  const bodySpans = event.type === 'assistant/message'
    || (event.type === 'user/message' && event.data?.source?.kind === 'user') ? [] : undefined
  const toolName = event.type === 'tool/result' ? resultToolName(event, options) : undefined
  switch (event.type) {
    case 'compaction/summary':
      if (options.checkpoint === undefined) return null
      renderBlocks(lines, event.data?.summary, options)
      if (lines.length === 0) lines.push('(no summary text)')
      break
    case 'user/message': {
      const sourceKind = event.data?.source?.kind
      if (!options.includeInstructions && SKIPPED_CONTEXT_SOURCES.has(sourceKind)) return null
      if (options.replacementOf !== undefined) {
        // The native summary is separately addressable and does not need to
        // be repeated with the instruction wrapper in the same transcript.
        lines.push(`See native summary seq=${options.replacementOf.summarySeq}.`)
      } else {
        renderBlocks(lines, event.data?.content, options, bodySpans)
      }
      break
    }
    case 'assistant/message':
      renderBlocks(lines, event.data?.message?.content, options, bodySpans)
      break
    case 'tool/result':
      if (toolName === RECALL_TOOL) return null
      renderBlocks(lines, event.data?.message?.content, options)
      break
    case 'system/message':
      if (!options.includeInstructions) return null
      renderBlocks(lines, event.data?.message?.content, options)
      break
    case 'developer/message':
      if (!options.includeInstructions) return null
      renderBlocks(lines, event.data?.message?.content, options)
      break
    default:
      return null
  }
  trimTrailingEmpty(lines)
  if (lines.length === 0) return null
  const header = headerOf(event, status, options.checkpoint, toolName)
  return { header, body: lines, bodySpans }
}
