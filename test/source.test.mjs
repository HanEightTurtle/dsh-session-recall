import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canReadOtherSession,
  listAuthorizedSessions,
  loadCurrentSnapshot,
  loadSessionSnapshot,
  readSessionHeader,
  sessionWorkspace,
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

test('cross-session recall requires an exact, nonempty header cwd match', () => {
  const caller = new FakeSession(sessionHeader('caller', '/workspace/alpha'))
  assert.equal(sessionWorkspace(caller), '/workspace/alpha')
  assert.equal(canReadOtherSession(caller, sessionHeader('peer', '/workspace/alpha')), true)
  for (const cwd of ['', null, '/workspace/alpha/', '/workspace/alpha/child', '/workspace/Alpha']) {
    assert.equal(canReadOtherSession(caller, sessionHeader('peer', cwd)), false)
  }
  for (const cwd of ['', undefined, null, 123]) {
    const session = new FakeSession(sessionHeader('legacy', '/ignored', { cwd }))
    assert.equal(sessionWorkspace(session), null)
    assert.equal(canReadOtherSession(session, session.header), false)
  }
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
  assert.equal((await loadSessionSnapshot(ctx, caller, caller.id, SIGNAL)).session, caller)
  assert.deepEqual(calls, [])

  const info = await readSessionHeader(ctx, 'target', SIGNAL)
  assert.equal(info.header, checkedHeader)
  assert.equal(info.eventCount, 1)
  assert.equal(canReadOtherSession(caller, info.header), true)
  assert.deepEqual(calls, [['stat', 'target', SIGNAL]])
  const snapshot = await loadSessionSnapshot(ctx, caller, 'target', SIGNAL)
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
  await assert.rejects(loadSessionSnapshot({ sessionPersistence: persistence }, caller, 'cold', controller.signal), error => error === reason)
  assert.equal(closed, true)
})

test('list filters by original workspace before reading live or cached titles', async () => {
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
  ctx.workingDirectory.get = () => { unexpected.push('cwd'); return '/workspace/beta' }
  ctx.sandboxPolicy.resolve = () => { unexpected.push('policy'); return { mode: 'danger-full-access' } }
  ctx.sessionPersistence.open = () => { unexpected.push('open'); throw new Error('unexpected open') }
  ctx.sessionQuery.readSession = () => { unexpected.push('query'); throw new Error('unexpected query') }

  const result = await listAuthorizedSessions(ctx, caller, SIGNAL)
  assert.equal(result.persistedUnavailable, false)
  assert.deepEqual(result.records.map(record => [record.header.id, record.title]), [
    ['caller', 'live caller'], ['cold-hit', 'cached title'], ['same-live', 'live same-live'], ['cold-miss', undefined],
  ])
  assert.deepEqual(titleReads, [
    ['live', 'caller'], ['cache', 'cold-hit', ['title']], ['live', 'same-live'], ['cache', 'cold-miss', ['title']],
  ])
  assert.equal(result.records[2].persisted, true)
  assert.equal(result.records[2].sizeBytes, 5)
  assert.deepEqual(unexpected, [])
})

test('list keeps a caller without a workspace and distinguishes unavailable persistence', async () => {
  const caller = new FakeSession(sessionHeader('caller', ''))
  const other = new FakeSession(sessionHeader('other', ''))
  const ctx = createCtx({ liveSessions: [other] })
  const empty = await listAuthorizedSessions(ctx, caller, SIGNAL)
  assert.equal(empty.persistedUnavailable, false)
  ctx.sessionPersistence.list = async () => { throw new Error('listing failed') }
  const unavailable = await listAuthorizedSessions(ctx, caller, SIGNAL)
  assert.equal(unavailable.persistedUnavailable, true)
  assert.deepEqual(unavailable.records.map(record => record.session), [caller])

  const controller = new AbortController()
  const reason = new Error('cancelled')
  ctx.sessionPersistence.list = async ({ signal }) => {
    assert.equal(signal, controller.signal)
    controller.abort(reason)
    return []
  }
  await assert.rejects(listAuthorizedSessions(ctx, caller, controller.signal), error => error === reason)
})
