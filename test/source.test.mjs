import assert from 'node:assert/strict'
import test from 'node:test'
import {
  listSessions,
  loadCurrentSnapshot,
  loadSessionSnapshot,
  readSessionHeader,
} from '../lib/source.js'
import {
  SIGNAL,
  FakeSession,
  appendNativeCompaction,
  assistantEvent,
  createCtx,
  sessionHeader,
  toolCallEvent,
  userEvent,
} from './helpers.mjs'

test('any known session id is readable across projects and permission modes', async () => {
  const caller = new FakeSession(sessionHeader('caller', '/workspace/alpha'))
  const targetHeader = sessionHeader('target', '/workspace/beta')
  const targetEvents = [userEvent(0, 'other project evidence')]
  const persisted = new Map([['target', { header: targetHeader, events: targetEvents }]])
  const ctx = createCtx({ liveSessions: [caller], persisted })
  const snapshot = await loadSessionSnapshot(ctx, 'target', SIGNAL)
  assert.equal(snapshot.header, targetHeader)
  assert.deepEqual(snapshot.events, targetEvents)

  const mismatched = createCtx({
    liveSessions: [caller],
    persisted: new Map([['target', { header: sessionHeader('other-id'), events: targetEvents }]]),
  })
  await assert.rejects(loadSessionSnapshot(mismatched, 'target', SIGNAL), /not found or not accessible/)
})

test('current snapshot retains in-step compaction but excludes the invoking assistant and tools', async () => {
  const events = [userEvent(0, 'old question'), assistantEvent(1, ['old answer'])]
  const step = { turn: 2, step: 1 }
  events.push({ seq: 2, type: 'step/start', data: step })
  const { endEvent } = appendNativeCompaction(events, { startSeq: 0, endSeq: 1, shadowedSeqs: [0, 1] })
  const invokingSeq = events.length
  events.push(
    assistantEvent(invokingSeq, [{ type: 'tool-call', id: 'recall', name: 'session_recall', arguments: '{}' }]),
    toolCallEvent(invokingSeq + 1, 'recall', 'session_recall', '{}'),
  )
  const session = new FakeSession(sessionHeader('current'), events)
  const active = await loadCurrentSnapshot(session, SIGNAL)
  assert.equal(active.cutoff, invokingSeq)
  assert.equal(active.events.at(-1), endEvent)
  assert.equal(active.session, session)

  events.push({ seq: events.length, type: 'step/end', data: step })
  const idle = await loadCurrentSnapshot(session, SIGNAL)
  assert.equal(idle.cutoff, events.length)
  assert.deepEqual(idle.events, events)
  assert.equal(active.events.length, invokingSeq)
})

test('a restored step is history, not active in the new live session', async () => {
  const events = [
    { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
    assistantEvent(1, ['interrupted history']),
    { seq: 2, type: 'session/end-seed', data: {} },
  ]
  const session = new FakeSession(sessionHeader('resumed'), events)
  session.firstLiveSeq = 2
  assert.deepEqual((await loadCurrentSnapshot(session, SIGNAL)).events, events)
})

test('current snapshot respects cancellation before and after the live read', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let reads = 0
  const session = {
    header: sessionHeader('current'),
    async readEvents() {
      reads += 1
      controller.abort(reason)
      return []
    },
  }
  const isReason = error => error === reason
  await assert.rejects(loadCurrentSnapshot(session, AbortSignal.abort(reason)), isReason)
  assert.equal(reads, 0)
  await assert.rejects(loadCurrentSnapshot(session, controller.signal), isReason)
  assert.equal(reads, 1)
})

test('cold header lookup uses stat, and snapshot returns its actual read-handle header', async () => {
  const caller = new FakeSession(sessionHeader('caller'))
  const checkedHeader = sessionHeader('target', '/workspace/alpha')
  const readHeader = { ...checkedHeader }
  const events = [userEvent(0, 'stored event')]
  const calls = []
  const ctx = {
    sessions: { get: id => id === caller.id ? caller : undefined },
    sessionPersistence: {
      async stat(id, { signal }) {
        calls.push(['stat', id, signal])
        return { header: checkedHeader, eventCount: 1 }
      },
      async open(id, access, { signal }) {
        calls.push(['open', id, access, signal])
        return {
          header: readHeader,
          async read(offset, length, options) {
            calls.push(['read', offset, length, options.signal])
            return { events }
          },
          async close() { calls.push(['close']) },
        }
      },
    },
  }
  const live = await readSessionHeader(ctx, caller.id, SIGNAL)
  assert.equal(live.session, caller)
  assert.equal((await loadSessionSnapshot(ctx, caller.id, SIGNAL)).session, caller)
  assert.deepEqual(calls, [])

  const info = await readSessionHeader(ctx, 'target', SIGNAL)
  assert.equal(info.header, checkedHeader)
  assert.equal(info.eventCount, 1)
  assert.deepEqual(calls, [['stat', 'target', SIGNAL]])
  const snapshot = await loadSessionSnapshot(ctx, 'target', SIGNAL)
  assert.equal(snapshot.header, readHeader)
  assert.equal(snapshot.session, null)
  assert.equal(snapshot.events, events)
  assert.deepEqual(calls.slice(1), [['open', 'target', 'read', SIGNAL], ['read', 0, undefined, SIGNAL], ['close']])
})

test('cancelled cold snapshots close the read handle without returning events', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let closed = false
  const persistence = {
    async open() {
      return {
        header: sessionHeader('cold'),
        async read() {
          controller.abort(reason)
          return { events: [userEvent(0, 'stored event')] }
        },
        async close() { closed = true },
      }
    },
  }
  const caller = new FakeSession(sessionHeader('caller'))
  await assert.rejects(loadSessionSnapshot({ sessionPersistence: persistence }, 'cold', controller.signal), error => error === reason)
  assert.equal(closed, true)
})

test('list includes every live or persisted session before reading titles', async () => {
  const caller = new FakeSession(sessionHeader('caller'))
  const live = new FakeSession(sessionHeader('same-live', '/workspace/alpha', { createdAt: 2 }))
  const denied = new FakeSession(sessionHeader('other-live', '/workspace/beta', { createdAt: 8 }))
  const persisted = new Map([
    ['cold-hit', { header: sessionHeader('cold-hit', '/workspace/alpha', { createdAt: 3 }), events: [], sizeBytes: 9 }],
    ['cold-miss', { header: sessionHeader('cold-miss', '/workspace/alpha', { createdAt: 1 }), events: [] }],
    ['other-cold', { header: sessionHeader('other-cold', '/workspace/beta'), events: [] }],
    [live.id, { header: live.header, events: [], sizeBytes: 5 }],
  ])
  const ctx = createCtx({ liveSessions: [live, denied], persisted })
  const titleReads = []
  ctx.sessionTitle.get = session => {
    titleReads.push(['live', session.id])
    return { title: `live ${session.id}` }
  }
  ctx.sessionProjections = {
    getProjectionsFromCache(header, keys) {
      titleReads.push(['cache', header.id, keys])
      return header.id === 'cold-hit' ? { values: { title: 'cached title' } } : undefined
    },
  }
  const unexpected = []
  ctx.sessionPersistence.open = () => { unexpected.push('open'); throw new Error('unexpected open') }

  const result = await listSessions(ctx, caller, SIGNAL)
  assert.equal(result.persistedUnavailable, false)
  assert.deepEqual(result.records.map(record => [record.header.id, record.title]), [
    ['caller', 'live caller'],
    ['other-cold', undefined],
    ['other-live', 'live other-live'],
    ['cold-hit', 'cached title'],
    ['same-live', 'live same-live'],
    ['cold-miss', undefined],
  ])
  assert.deepEqual(titleReads, [
    ['live', 'caller'],
    ['cache', 'other-cold', ['title']],
    ['live', 'other-live'],
    ['cache', 'cold-hit', ['title']],
    ['live', 'same-live'],
    ['cache', 'cold-miss', ['title']],
  ])
  const sameRecord = result.records.find(record => record.header.id === 'same-live')
  assert.equal(sameRecord.persisted, true)
  assert.equal(sameRecord.sizeBytes, 5)
  assert.deepEqual(unexpected, [])
})

test('list keeps a caller without a workspace and distinguishes unavailable persistence', async () => {
  const caller = new FakeSession(sessionHeader('caller', ''))
  const other = new FakeSession(sessionHeader('other', ''))
  const ctx = createCtx({ liveSessions: [other] })
  const empty = await listSessions(ctx, caller, SIGNAL)
  assert.equal(empty.persistedUnavailable, false)
  ctx.sessionPersistence.list = async () => { throw new Error('listing failed') }
  const unavailable = await listSessions(ctx, caller, SIGNAL)
  assert.equal(unavailable.persistedUnavailable, true)
  assert.deepEqual(unavailable.records.map(record => record.session), [caller, other])

  const controller = new AbortController()
  const reason = new Error('cancelled')
  ctx.sessionPersistence.list = async ({ signal }) => {
    assert.equal(signal, controller.signal)
    controller.abort(reason)
    return []
  }
  await assert.rejects(listSessions(ctx, caller, controller.signal), error => error === reason)
})

test('non-contiguous live and stored session logs are rejected', async () => {
  const broken = [userEvent(0, 'first'), { ...userEvent(1, 'gap'), seq: 2 }]
  const live = new FakeSession(sessionHeader('live'), broken)
  const persisted = new Map([['broken', { header: sessionHeader('broken'), events: broken }]])
  const ctx = createCtx({ liveSessions: [live], persisted })
  const warnings = []
  ctx.logger = { warn(message) { warnings.push(message) } }
  await assert.rejects(loadCurrentSnapshot(live, SIGNAL, ctx), /session log is unreadable/)
  for (const id of ['broken', 'live']) {
    await assert.rejects(loadSessionSnapshot(ctx, id, SIGNAL), { message: `Session "${id}" is not found or not accessible.` })
  }
  assert.equal(warnings.length, 3)
  assert.match(warnings[0], /read current log failed for session "live": Error \(SESSION_LOG_GAP\)/)
  assert.match(warnings[1], /cold validate failed for session "broken": Error \(SESSION_LOG_GAP\)/)
  assert.match(warnings[2], /live validate failed for session "live": Error \(SESSION_LOG_GAP\)/)
})

test('a history cutoff longer than the log is rejected and logged with a safe code', async () => {
  const events = [userEvent(0, 'only event')]
  const live = new FakeSession(sessionHeader('live'), events)
  const persisted = new Map([['stored', { header: sessionHeader('stored'), events }]])
  const ctx = createCtx({ liveSessions: [live], persisted })
  const warnings = []
  ctx.logger = { warn(message) { warnings.push(message) } }
  await assert.rejects(loadCurrentSnapshot(live, SIGNAL, ctx, 2), /session log is unreadable/)
  await assert.rejects(loadSessionSnapshot(ctx, 'stored', SIGNAL, 2), { message: 'Session "stored" is not found or not accessible.' })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /read current log failed for session "live": Error \(SESSION_LOG_SHORT\)/)
  assert.match(warnings[1], /cold validate failed for session "stored": Error \(SESSION_LOG_SHORT\)/)
})

test('storage warnings omit raw errors and close failures never replace a read outcome', async () => {
  const warnings = []
  let failRead = true
  const ctx = {
    sessions: { get: () => undefined },
    sessionPersistence: {
      async stat() { throw Object.assign(new Error('private detail'), { code: 'EIO' }) },
      async open() {
        return {
          header: sessionHeader('cold'),
          async read() {
            if (failRead) throw Object.assign(new Error('private record'), { code: 'private code', name: 'private name' })
            return { events: [] }
          },
          async close() { throw new TypeError('private close detail') },
        }
      },
    },
    logger: { warn(message) { warnings.push(message) } },
  }
  assert.equal(await readSessionHeader(ctx, 'cold', SIGNAL), null)
  await assert.rejects(loadSessionSnapshot(ctx, 'cold', SIGNAL), { message: 'Session "cold" is not found or not accessible.' })
  failRead = false
  assert.deepEqual((await loadSessionSnapshot(ctx, 'cold', SIGNAL)).events, [])
  assert.equal(warnings.length, 4)
  assert.match(warnings[0], /stat failed for session "cold": Error.*EIO/)
  assert.match(warnings[1], /cold read failed for session "cold": Error/)
  for (const log of warnings.slice(2)) assert.match(log, /cold close failed for session "cold": TypeError/)
  assert.doesNotMatch(warnings.join('\n'), /private/)
})
