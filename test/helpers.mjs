/** Shared synthetic session logs and context stubs for offline tests. */

import assert from 'node:assert/strict'
import { resolveConfig } from '../lib/config.js'
import { SessionRecallRuntime } from '../lib/runtime.js'

export function setup(events, config = {}, context = {}) {
  const session = new FakeSession(sessionHeader('caller'), events)
  const ctx = createCtx({ liveSessions: [session], ...context })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig(config))
  const agent = fakeAgent(session)
  return { ctx, session, runtime, agent, call: args => runtime.execute(agent, args, SIGNAL) }
}

export function docId(result) {
  const id = /^(?:Read )?doc_id=(s\d+)\b/m.exec(result)?.[1]
  assert.ok(id, `missing doc_id in:\n${result}`)
  return id
}

export function cursorArgs(result, label) {
  const prefix = `${label}: `
  const json = label === undefined
    ? /^  (?:Prompt|Answer) L\d+ seq=\d+ \((\{[^}]+\})\):/m.exec(result)?.[1]
    : result.split('\n').find(line => line.trimStart().startsWith(prefix) || line.includes(`. ${prefix}`))
      ?.split(prefix).at(-1)
  assert.match(json ?? '', /^\{"cursor":"c[\w-]+"\}$/, `missing ${label ?? 'preview'} cursor in:\n${result}`)
  return JSON.parse(json)
}

export function sessionHeader(id, cwd = '/workspace/alpha', extra = {}) {
  return {
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd,
    isSeeded: false,
    ...extra,
  }
}

export class FakeSession {
  constructor(header, events = []) {
    this.header = header
    this.id = header.id
    this.events = events
  }

  get seq() {
    return this.events.length
  }

  async readEvents(fromSeq = 0, toSeqExclusive = undefined) {
    const end = toSeqExclusive === undefined ? this.events.length : Math.min(this.events.length, toSeqExclusive)
    return this.events.slice(fromSeq, end)
  }
}

export function createCtx({
  liveSessions = [],
  persisted = new Map(),
  titles = new Map(),
  cachedTitles = new Map(),
} = {}) {
  const liveById = new Map(liveSessions.map(session => [session.id, session]))
  const ctx = {
    tools: {
      register() { return () => {} },
    },
    get(name) { return this[name] },
    sessions: {
      get(id) { return liveById.get(id) },
      list() { return [...liveById.values()] },
    },
    sessionPersistence: {
      async stat(id) {
        const entry = persisted.get(id)
        if (!entry) return undefined
        return {
          header: entry.header,
          ...(entry.sizeBytes === undefined ? {} : { sizeBytes: entry.sizeBytes }),
          eventCount: entry.events.length,
        }
      },
      async list() {
        return [...persisted.values()].map(entry => ({
          header: entry.header,
          ...(entry.sizeBytes === undefined ? {} : { sizeBytes: entry.sizeBytes }),
          eventCount: entry.events.length,
        }))
      },
      async open(id) {
        const live = liveById.get(id)
        const entry = persisted.get(id)
        const header = live?.header ?? entry?.header
        const events = live ? await live.readEvents() : entry?.events
        if (!header || !Array.isArray(events)) throw new Error('not found')
        let closed = false
        return {
          header,
          async read(offset = 0, length = undefined) {
            const end = length === undefined ? events.length : offset + length
            return { events: events.slice(offset, end) }
          },
          async close() { closed = true },
          get closed() { return closed },
        }
      },
    },
    sessionTitle: {
      get(session) {
        const title = titles.get(session?.id)
        return title === undefined ? undefined : { title }
      },
    },
    sessionProjections: {
      getProjectionsFromCache(header) {
        const title = cachedTitles.get(header.id)
        return title === undefined ? undefined : { values: { title } }
      },
    },
  }
  return ctx
}

export function userEvent(seq, text, options = {}) {
  const { source = { kind: 'user' }, ...rest } = options
  return {
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    type: 'user/message',
    data: {
      id: `user-${seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source,
    },
    surfaceOp: 'append',
    ...rest,
  }
}

export function assistantEvent(seq, blocks, options = {}) {
  return {
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `assistant-${seq}`,
        role: 'assistant',
        content: blocks.map(block => typeof block === 'string' ? { type: 'text', text: block } : block),
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
      stream: [],
    },
    surfaceOp: 'append',
    ...options,
  }
}

export function toolCallEvent(seq, callId, name, args) {
  return {
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name, arguments: args },
  }
}

export function toolResultEvent(seq, callId, contentBlocks, options = {}) {
  const { error, messageExtra = {}, ...rest } = options
  return {
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `tool-${seq}`,
        role: 'tool',
        content: contentBlocks.map(block => typeof block === 'string' ? { type: 'text', text: block } : block),
        source: { kind: 'tool', callId },
        toolCallId: callId,
        ...messageExtra,
      },
      ...(error ? { error } : {}),
    },
    surfaceOp: 'append',
    ...rest,
  }
}

/** Append a native compaction transaction that replaces the given current-surface span. */
export function appendNativeCompaction(events, { startSeq, endSeq, shadowedSeqs, summaryText = 'summary text' }) {
  let next = events.length
  const compactionId = `compaction-${next}`
  const startEvent = {
    seq: next++,
    time: 1_700_000_000_000 + next * 1000,
    type: 'compaction/start',
    data: { compactionId, turn: null },
  }
  const summaryEvent = {
    seq: next++,
    time: 1_700_000_000_000 + next * 1000,
    type: 'compaction/summary',
    data: {
      compactionId,
      summary: [{ type: 'text', text: summaryText }],
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs,
      shadowedTokenCount: 10,
      provider: 'test',
      model: 'test',
    },
  }
  const replacement = {
    seq: next++,
    time: 1_700_000_000_000 + next * 1000,
    type: 'user/message',
    data: {
      id: `checkpoint-${next}`,
      role: 'user',
      content: [{ type: 'text', text: `<compacted-summary>${summaryText}</compacted-summary>` }],
      source: { kind: 'compact-checkpoint', compactionId },
    },
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
  }
  const endEvent = {
    seq: next++,
    time: 1_700_000_000_000 + next * 1000,
    type: 'compaction/end',
    data: { compactionId, turn: null },
  }
  events.push(startEvent, summaryEvent, replacement, endEvent)
  return { startEvent, summaryEvent, replacement, endEvent }
}

export function fakeAgent(session) {
  return { session }
}

/** Issue an internal continuation request, as the plugin's link builders do. */
export function internalCursor(runtime, agent, args) {
  const caller = agent.session
  const documents = runtime.documentsFor(agent)
  const { issue } = runtime.cursors.forCall(agent, caller.header?.id ?? caller.id, documents)
  return JSON.parse(issue(args))
}

export const SIGNAL = new AbortController().signal
