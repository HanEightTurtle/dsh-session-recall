import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendNativeCompaction,
  assistantEvent,
  createCtx,
  cursorArgs,
  docId as docIdOf,
  fakeAgent,
  FakeSession,
  internalCursor,
  sessionHeader,
  setup as setupSession,
  SIGNAL,
  toolCallEvent,
  toolResultEvent,
  userEvent,
} from './helpers.mjs'
import { resolveConfig } from '../lib/config.js'
import { SessionRecallRuntime } from '../lib/runtime.js'

function setup(config = {}, context) {
  const events = [
    userEvent(0, 'question one'),
    assistantEvent(1, ['answer one']),
    toolCallEvent(2, 'call-1', 'read', '{"path":"notes.md"}'),
    toolResultEvent(3, 'call-1', ['line alpha', 'line beta']),
    assistantEvent(4, ['closing one']),
  ]
  appendNativeCompaction(events, {
    startSeq: 0,
    endSeq: 4,
    shadowedSeqs: [0, 1, 3, 4],
    summaryText: 'checkpoint summary',
  })
  events.push(userEvent(events.length, 'after compact question'))
  return setupSession(events, { openPreviewLines: 50, openPreviewChars: 5000, ...config }, context)
}

test('default compact open and outline index checkpoints instead of dumping text', async () => {
  const { runtime, agent } = setup()
  const text = await runtime.execute(agent, { action: 'open', response_length: 'long' }, SIGNAL)
  const id = docIdOf(text)
  assert.match(text, /session:\/\/current\/compact/)
  assert.match(text, /Scope: compact/)
  assert.match(text, /Checkpoints \(1, newest first\)/)
  assert.match(text, /seq=6 replacement_seq=7 surface_span=0\.\.4 \(4 inputs\): checkpoint summary/)
  assert.doesNotMatch(text, /question one|line beta/)
  assert.doesNotMatch(text, /after compact question/)
  const outline = await runtime.execute(agent, { action: 'outline', doc_id: id }, SIGNAL)
  assert.match(outline, /Checkpoints \(1, newest first\)/)
  const evidence = await runtime.execute(agent, { action: 'read_range', doc_id: id, start: 5, end: 7 }, SIGNAL)
  assert.match(evidence, /\[seq=3 tool_result name=read compact\]/)
  assert.match(evidence, /line beta/)
})

test('open and outline limit checkpoint pages, with the same summary templates', async () => {
  const events = [userEvent(0, 'older evidence')]
  const older = appendNativeCompaction(events, {
    startSeq: 0, endSeq: 0, shadowedSeqs: [0], summaryText: 'older checkpoint',
  })
  const nextSeq = events.length
  events.push(userEvent(nextSeq, 'newer evidence'))
  const newer = appendNativeCompaction(events, {
    startSeq: nextSeq, endSeq: nextSeq, shadowedSeqs: [nextSeq], summaryText: 'newer checkpoint',
  })
  const { call } = setupSession(events)
  const args = { limit: 1, response_length: 'medium' }
  const open = await call({ action: 'open', ...args })
  const outline = await call({ action: 'outline', doc_id: docIdOf(open), ...args })
  for (const first of [open, outline]) {
    assert.match(first, /Checkpoints \(2, newest first\)/)
    assert.match(first, new RegExp(`seq=${newer.summaryEvent.seq} .*: newer checkpoint`))
    assert.doesNotMatch(first, /older checkpoint|older evidence|newer evidence/)
    const second = await call(cursorArgs(first, 'More checkpoints'))
    assert.match(second, new RegExp(`seq=${older.summaryEvent.seq} .*: older checkpoint`))
    assert.doesNotMatch(second, /newer checkpoint|More checkpoints:/)
    assert.match(second, /^Summary \+ inputs: call open with .*"session_id":"current".*"checkpoint_seq":<seq>.*$/m)
    assert.doesNotMatch(second, /Summary only|seq_from|seq_to/)
  }
})

test('explicit session_id defaults to all events and marks current vs compact', async () => {
  const { runtime, agent } = setup()
  const text = await runtime.execute(agent, {
    action: 'open',
    session_id: 'current',
    response_length: 'long',
  }, SIGNAL)
  assert.match(text, /session:\/\/current\/all/)
  assert.match(text, /Scope: all/)
  assert.match(text, /\[seq=0 user compact\]/)
  assert.match(text, /\[seq=6 checkpoint replacement_seq=7 surface_span=0\.\.4\]/)
  assert.match(text, /\[seq=7 user source=compact-checkpoint current\]/)
  assert.equal(text.match(/checkpoint summary/g)?.length, 1)
  assert.match(text, /See native summary seq=6/)
  assert.match(text, /\[seq=9 user current\]/)
  assert.match(text, /after compact question/)
  assert.match(text, /5 checkpoint or compacted/)
  assert.match(text, /2 current/)
})

test('open rejects the removed scope all value', async () => {
  const { runtime, agent } = setup()
  await assert.rejects(
    runtime.execute(agent, { action: 'open', scope: 'all' }, SIGNAL),
    /scope must be "compact"/,
  )
  await assert.rejects(
    runtime.execute(agent, { action: 'open', session_id: 'current', scope: 'all' }, SIGNAL),
    /scope must be "compact"/,
  )
})

test('empty/default fields, document-local source selectors and cursor companions are ignored', async () => {
  const { runtime, agent } = setup({ maxRangeLines: 1 })
  const call = args => runtime.execute(agent, args, SIGNAL)
  const defaults = {
    cursor: '', doc_id: '', session_id: '', parent_session_id: '', scope: 'compact', checkpoint_seq: 0,
    pattern: '', case_sensitive: false, group_by: 'turn', limit: 0, start: 0, end: 0,
    response_length: 'short',
  }

  const opened = await call({ ...defaults, action: 'open' })
  assert.match(opened, /Checkpoints \(1, newest first\)/)
  assert.doesNotMatch(opened, /No native checkpoint/)

  const emptySelectors = { ...defaults, scope: '', group_by: '' }
  const full = await call({ ...emptySelectors, action: 'open', session_id: 'current', pattern: 'question' })
  assert.match(full, /Found 2 matches in 2 lines/)
  assert.match(full, /after compact question/)
  for (const args of [
    { action: 'outline', doc_id: docIdOf(opened) },
    { action: 'find', doc_id: docIdOf(full), pattern: 'question' },
  ]) {
    assert.equal(await call({ ...emptySelectors, ...args }), await call(args))
  }

  const filtered = await call({ ...defaults, action: 'open', session_id: 'current', pattern: 'question' })
  assert.match(filtered, /question one/)
  assert.doesNotMatch(filtered, /after compact question/)
  const id = docIdOf(filtered)
  assert.match(await call({ ...defaults, action: 'find', doc_id: id, pattern: 'question' }), /question one/)
  assert.match(await call({ ...defaults, action: 'outline', doc_id: id, group_by: 'turn' }), /Turn outline|No native turns/)
  const range = await call({ ...defaults, action: 'read_range', doc_id: id })
  assert.match(range, /^Read doc_id=/m)
  assert.match(await call({ ...defaults, action: 'list' }), /Sessions \(all projects;/)
  assert.match(await call({ ...defaults, action: 'find', doc_id: id, pattern: 'question', session_id: 'current' }), /question one/)
  assert.match(await call({ ...defaults, action: 'outline', doc_id: id, session_id: 'current' }), /Turn outline|No native turns|Outline|Checkpoints/)
  assert.match(await call({ ...defaults, action: 'read_range', doc_id: id, session_id: 'current' }), /^Read doc_id=/m)

  const cursor = cursorArgs(range, 'Read more')
  assert.match(await call({ ...defaults, ...cursor }), /^Read doc_id=/m)
  assert.match(await call({ ...cursor, action: 'read_range', limit: 30, response_length: 'long' }), /^Read doc_id=/m)

  await assert.rejects(call({ cursor: '' }), /action must be one of/)
  await assert.rejects(call({ ...cursor, nope: 1 }), /Pass only the cursor/)
  await assert.rejects(call({ action: 'find', doc_id: id, pattern: '' }), /find requires a non-empty pattern/)
  await assert.rejects(call({ action: 'open', session_id: 'current', start: 1 }), /only for read_range/)
  await assert.rejects(call({ action: 'open', doc_id: 's1' }), /not used by action/)
  await assert.rejects(call({ action: 'list', scope: 'all' }), /not used by action/)
})

test('open with pattern searches instead of previewing, and its hit cursor stays in the same window', async () => {
  const { runtime, agent } = setup()
  const text = await runtime.execute(agent, {
    action: 'open',
    pattern: 'line',
    limit: 1,
    response_length: 'long',
  }, SIGNAL)
  assert.match(text, /Found 2 matches in 2 lines/)
  assert.match(text, /L\d+ seq=3 char_offset=0: line alpha/)
  assert.doesNotMatch(text, /line beta|question one/)
  const next = await runtime.execute(agent, cursorArgs(text, '1 more matching line'), SIGNAL)
  assert.match(next, /Found 1 match in 1 line/)
  assert.match(next, /L\d+ seq=3 char_offset=0: line beta/)
  assert.doesNotMatch(next, /line alpha|more matching lines?:/)
})

test('current session excludes invoking messages only while their step is open', async () => {
  const { runtime, agent, session: { events } } = setup()
  const cutoff = events.length
  events.push(
    { seq: cutoff, time: 1, type: 'step/start', data: { turn: 2, step: 1 } },
    assistantEvent(cutoff + 1, ['in-progress answer']),
  )
  const summarySeq = events.find(event => event.type === 'compaction/summary').seq
  const compact = await runtime.execute(agent, {
    action: 'open', checkpoint_seq: summarySeq, response_length: 'long',
  }, SIGNAL)
  assert.match(compact, /question one/)
  assert.doesNotMatch(compact, /in-progress answer/)
  const all = await runtime.execute(agent, {
    action: 'open', session_id: 'current', response_length: 'long',
  }, SIGNAL)
  assert.doesNotMatch(all, /in-progress answer/)

  events.push({ seq: events.length, time: 1, type: 'step/end', data: { turn: 2, step: 1 } })
  const idle = await runtime.execute(agent, {
    action: 'open', session_id: 'current', response_length: 'long',
  }, SIGNAL)
  assert.match(idle, /in-progress answer/)
  assert.match(idle, /after compact question/)
})

test('current compact recall sees native compaction performed inside the invoking step', async () => {
  const initial = [
    userEvent(0, 'old question'),
    assistantEvent(1, ['old answer']),
  ]
  // step/start precedes the overflow compaction, then the model message calls this tool.
  initial.push({ seq: 2, time: 1, type: 'step/start', data: { turn: 2, step: 1 } })
  appendNativeCompaction(initial, { startSeq: 0, endSeq: 1, shadowedSeqs: [0, 1] })
  initial.push(
    { seq: initial.length, time: 1, type: 'request/header', data: { header: {} } },
    assistantEvent(initial.length + 1, ['I will recall the compacted detail']),
  )
  const { call } = setupSession(initial)
  const text = await call({ action: 'open', checkpoint_seq: 4, response_length: 'long' })
  assert.match(text, /old question/)
  assert.match(text, /old answer/)
  assert.doesNotMatch(text, /I will recall the compacted detail/)
})

test('any known session is readable across projects', async () => {
  const targetEvents = [userEvent(0, 'target secret'), assistantEvent(1, ['target reply'])]
  const targetHeader = sessionHeader('session-target', '/workspace/beta')
  const passedHeader = sessionHeader('session-passed', '/workspace/alpha')
  const persisted = new Map([
    ['session-target', { header: targetHeader, events: targetEvents }],
  ])
  const { runtime, agent } = setupSession([], {}, { persisted })
  const fullAccess = await runtime.execute(agent, {
    action: 'open', session_id: 'session-target', response_length: 'long',
  }, SIGNAL)
  assert.match(fullAccess, /target secret/)
  const targetDoc = docIdOf(fullAccess)
  assert.match(await runtime.execute(agent, { action: 'outline', doc_id: targetDoc }, SIGNAL), /Outline/)

  persisted.set('session-passed', { header: passedHeader, events: [userEvent(0, 'same workspace')] })
  const same = await runtime.execute(agent, {
    action: 'open', session_id: 'session-passed', response_length: 'long',
  }, SIGNAL)
  assert.match(same, /same workspace/)
  await assert.rejects(
    runtime.execute(agent, { action: 'open', session_id: 'missing-session' }, SIGNAL),
    /not found or not accessible/,
  )
})

test('other sessions prefer live snapshots and close persisted read handles', async () => {
  const caller = new FakeSession(sessionHeader('session-current'))
  const targetEvents = [userEvent(0, 'fallback content')]
  const targetHeader = sessionHeader('session-target', '/workspace/alpha')
  const liveTarget = new FakeSession(targetHeader, targetEvents)

  const ctxLive = createCtx({ liveSessions: [caller, liveTarget] })
  const runtimeLive = new SessionRecallRuntime(ctxLive, resolveConfig())
  const liveText = await runtimeLive.execute(fakeAgent(caller), {
    action: 'open', session_id: 'session-target', response_length: 'long',
  }, SIGNAL)
  assert.match(liveText, /fallback content/)

  const persisted = new Map([['session-target', { header: targetHeader, events: targetEvents }]])
  const ctxPersistence = createCtx({ liveSessions: [caller], persisted })
  let closed = false
  const originalOpen = ctxPersistence.sessionPersistence.open
  ctxPersistence.sessionPersistence.open = async (...args) => {
    const handle = await originalOpen(...args)
    const originalClose = handle.close.bind(handle)
    handle.close = async () => {
      closed = true
      return await originalClose()
    }
    return handle
  }
  const runtimePersistence = new SessionRecallRuntime(ctxPersistence, resolveConfig())
  const persistenceText = await runtimePersistence.execute(fakeAgent(caller), {
    action: 'open', session_id: 'session-target', response_length: 'long',
  }, SIGNAL)
  assert.match(persistenceText, /fallback content/)
  assert.equal(closed, true)
})

test('outline and literal find paginate through cursors; read_range stays inclusive', async () => {
  const { runtime, agent } = setup({ findContextChars: 30 })
  const call = args => runtime.execute(agent, args, SIGNAL)
  const open = await call({ action: 'open', session_id: 'current', response_length: 'long' })
  const id = docIdOf(open)

  const outline = await call({ action: 'outline', doc_id: id, limit: 2 })
  assert.match(outline, /Outline \(7 events, \d+ lines\)/)
  assert.match(outline, /seq=0 user/)
  assert.match(outline, /seq=1 assistant/)
  assert.doesNotMatch(outline, /seq=3 tool_result/)
  const outlinePage = await call(cursorArgs(outline, 'More outline items'))
  assert.match(outlinePage, /seq=3 tool_result/)
  assert.match(outlinePage, /seq=4 assistant/)
  assert.doesNotMatch(outlinePage, /seq=0 user|seq=6 checkpoint/)
  const outlineEnd = await call(cursorArgs(outlinePage, 'More outline items'))
  assert.match(outlineEnd, /seq=6 checkpoint/)
  assert.match(outlineEnd, /seq=7 user/)
  assert.doesNotMatch(outlineEnd, /seq=4 assistant/)
  const outlineLast = await call(cursorArgs(outlineEnd, 'More outline items'))
  assert.match(outlineLast, /seq=9 user/)
  assert.doesNotMatch(outlineLast, /More outline items:/)

  const foundCase = await call({
    action: 'find', doc_id: id, pattern: 'LINE', case_sensitive: true,
  })
  assert.match(foundCase, /No matches/)
  const foundRegex = await call({
    action: 'find', doc_id: id, pattern: '[seq=3',
  })
  assert.match(foundRegex, /Found 1 match/)
  const paged = await call({ action: 'find', doc_id: id, pattern: 'LINE', limit: 1 })
  assert.match(paged, /Found 2 matches in 2 lines/)
  assert.match(paged, /^L\d+ seq=3: line alpha$/m)
  assert.doesNotMatch(paged, /line beta|Search selected history/)
  const next = await call(cursorArgs(paged, '1 more matching line'))
  assert.match(next, /^L\d+ seq=3: line beta$/m)
  assert.doesNotMatch(next, /line alpha|more matching lines?:/)

  const range = await call({ action: 'read_range', doc_id: id, start: 1, end: 2 })
  assert.match(range, /Read doc_id=s\d+ lines 1-2 of \d+/)
  assert.match(range, /1: \[seq=0 user compact\]/)
  assert.match(range, /2: question one/)
  assert.doesNotMatch(range, /^3: |Read more:/m)

  const beyond = await call({ action: 'read_range', doc_id: id, start: 1, end: 9999 })
  assert.match(beyond, /requested end 9999 is beyond/)
  await assert.rejects(
    call({ action: 'read_range', doc_id: id, start: 2, end: 1 }),
    /end must be greater than or equal to start/,
  )
  await assert.rejects(
    call({ action: 'read_range', doc_id: id, start: 9999 }),
    /is past the end of document/,
  )
})

test('both find modes suggest a new document search in the original source selection', async () => {
  const prior = [
    userEvent(0, 'TARGET before the sequence bounds'),
    userEvent(1, `TARGET in the already-read prefix. ${'x'.repeat(2_400)}`),
    userEvent(2, 'TARGET only in a different checkpoint'),
    userEvent(3, 'target wrong case'),
    userEvent(4, 'TARGET beyond the window'),
    userEvent(5, 'TARGET after the sequence bounds'),
  ]
  // The earlier checkpoint's original input (seq 2) is in the bounds but is
  // not a member of the selected checkpoint; its replacement is.
  const other = appendNativeCompaction(prior, { startSeq: 2, endSeq: 2, shadowedSeqs: [2] })
  const { summaryEvent, replacement } = appendNativeCompaction(prior, {
    startSeq: 0, endSeq: 5, shadowedSeqs: [0, 1, other.replacement.seq, 3, 4, 5],
  })
  const persisted = new Map([['prior', { header: sessionHeader('prior'), events: prior }]])
  const { runtime, agent } = setup({ maxDocumentChars: 1_000 }, { persisted })
  const call = args => runtime.execute(agent, args, SIGNAL)
  const split = await call(internalCursor(runtime, agent, {
    action: 'open', session_id: 'prior', checkpoint_seq: replacement.seq, seq_from: 1, seq_to: 4,
  }))
  assert.match(await call(cursorArgs(split, 'Read more')), /TARGET in the already-read prefix/)
  assert.match(split, /Truncation: event seq=1 continues/)
  const tail = await call(cursorArgs(split, 'More history'))
  const doc_id = docIdOf(tail)
  assert.notEqual(doc_id, docIdOf(split))
  assert.match(tail, /Truncation: event seq=1 continues/)
  assert.doesNotMatch(tail, /already-read prefix|beyond the window/)
  const search = { pattern: 'TARGET', case_sensitive: true }
  const selectionLabel = 'Search selected history (new document)'
  for (const groupBy of [undefined, 'turn']) {
    const miss = await call({
      action: 'find', doc_id, ...(groupBy === undefined ? {} : { group_by: groupBy }), ...search,
    })
    assert.match(miss, /No matches/)
    const reopened = await call(cursorArgs(miss, selectionLabel))
    const reopenedId = docIdOf(reopened)
    assert.notEqual(reopenedId, doc_id)
    assert.match(reopened, new RegExp(`session://prior/compact/${summaryEvent.seq}\\b`))
    assert.match(reopened, /L2 seq=4: TARGET beyond the window/)
    assert.doesNotMatch(reopened, /before the sequence bounds|already-read prefix|different checkpoint|wrong case|after the sequence bounds|Continue search:/)

    if (groupBy === undefined) continue
    const earlier = await call({
      action: 'find', doc_id: reopenedId, group_by: groupBy,
      pattern: 'target', case_sensitive: true, response_length: 'medium',
    })
    assert.match(earlier, /No matches in this document window/)
    assert.match(earlier, /Search is limited to this window\. Search selected history \(new document\): /)
    const recovered = await call(cursorArgs(earlier, selectionLabel))
    assert.notEqual(docIdOf(recovered), reopenedId)
    assert.match(recovered, /L2 seq=3 char_offset=0: target wrong case/)
    assert.doesNotMatch(recovered, /^L\d+ seq=4 /m)
  }

  const protectedSearch = cursorArgs(await call({ action: 'find', doc_id, ...search }), selectionLabel)
  persisted.delete('prior')
  await assert.rejects(call(protectedSearch), /not found or not accessible/)
})

test('read_range resumes split lines without splitting emoji or dropping its inclusive end', async () => {
  const longText = `${'a'.repeat(40)}😀${'b'.repeat(80)}`
  const events = [userEvent(0, 'short'), userEvent(1, `${longText}\ninclusive end\noutside requested range`)]
  const { call, ctx, agent } = setupSession(events, { maxRangeChars: 45 })
  const openArgs = { action: 'open', session_id: 'current', response_length: 'long' }
  const doc_id = docIdOf(await call(openArgs))
  const first = await call({ action: 'read_range', doc_id, start: 4, end: 5, response_length: 'medium' })
  assert.match(first, /^4: a{40}…$/m)
  const second = await call(cursorArgs(first, 'Read more'))
  assert.match(second, /^4: 😀b+…$/m)
  const third = await call(cursorArgs(second, 'Read more'))
  const pieces = [first, second, third].map(page => {
    assert.match(page, new RegExp(`Read doc_id=${doc_id} lines 4-4 of 6 \\(\\d+ chars\\):`))
    const piece = /^4: (.+)$/m.exec(page)?.[1]
    assert.ok(piece, page)
    assert.doesNotMatch(piece, /[\uD800-\uDFFF]/u)
    return piece.replace(/…$/, '')
  })
  assert.equal(pieces.join(''), longText)
  const end = await call(cursorArgs(third, 'Read more'))
  assert.match(end, new RegExp(`Read doc_id=${doc_id} lines 5-5 of 6`))
  assert.match(end, /^5: inclusive end$/m)
  assert.doesNotMatch(end, /outside requested range|Read more:/)

  // long without end omits line numbers
  const runtime = new SessionRecallRuntime(ctx, resolveConfig())
  const id = docIdOf(await runtime.execute(agent, openArgs, SIGNAL))
  const bulk = await runtime.execute(agent, {
    action: 'read_range', doc_id: id, response_length: 'long',
  }, SIGNAL)
  assert.doesNotMatch(bulk, /^1: /m)
  assert.match(bulk, /Read doc_id=s\d+ lines 1-6/)
  assert.match(bulk, /^outside requested range$/m)
})

test('seq filters, empty compact history and seq window continuation', async () => {
  const { runtime, agent } = setup({ maxDocumentLines: 8 })
  const filtered = await runtime.execute(agent, internalCursor(runtime, agent, {
    action: 'open', seq_from: 3, seq_to: 4, response_length: 'long',
  }), SIGNAL)
  assert.match(filtered, /\[seq=3 tool_result/)
  assert.doesNotMatch(filtered, /\[seq=0 user/)
  const empty = await runtime.execute(agent, internalCursor(runtime, agent, {
    action: 'open', seq_from: 50, seq_to: 60,
  }), SIGNAL)
  assert.match(empty, /No events matched the selected range/)

  const noCompactEvents = [userEvent(0, 'plain'), assistantEvent(1, ['reply'])]
  const caller2 = new FakeSession(sessionHeader('session-plain'), noCompactEvents)
  const ctx2 = createCtx({ liveSessions: [caller2] })
  const runtime2 = new SessionRecallRuntime(ctx2, resolveConfig())
  const agent2 = fakeAgent(caller2)
  const none = await runtime2.execute(agent2, { action: 'open' }, SIGNAL)
  assert.match(none, /No native checkpoints or pruned events/)
  assert.doesNotMatch(none, /"scope":"all"/)
  const fullHistory = await runtime2.execute(agent2, cursorArgs(none, 'Read full history'), SIGNAL)
  assert.match(fullHistory, /session:\/\/current\/all/)
  assert.match(fullHistory, /plain/)
  assert.match(fullHistory, /reply/)

  const manyEvents = Array.from({ length: 6 }, (_, seq) => userEvent(seq, `event ${seq}`))
  const caller3 = new FakeSession(sessionHeader('session-window'), manyEvents)
  const ctx3 = createCtx({ liveSessions: [caller3] })
  const runtime3 = new SessionRecallRuntime(ctx3, resolveConfig({ maxDocumentLines: 8 }))
  const windowAgent = fakeAgent(caller3)
  const truncated = await runtime3.execute(windowAgent, internalCursor(runtime3, windowAgent, {
    action: 'open', session_id: 'current', seq_to: 4, response_length: 'long',
  }), SIGNAL)
  assert.match(truncated, /Truncation: window ended before later events/)
  assert.match(truncated, /\[seq=3 user current\]/)
  const continued = await runtime3.execute(windowAgent, cursorArgs(truncated, 'More history'), SIGNAL)
  assert.notEqual(docIdOf(continued), docIdOf(truncated))
  assert.match(continued, /session:\/\/current\/all/)
  assert.match(continued, /\[seq=4 user current\]/)
  assert.doesNotMatch(continued, /\[seq=(?:[0-3]|5) user|More history:/)
})

test('document eviction and TTL invalidate both ids and same-document cursors', async () => {
  const { runtime, agent } = setup({ maxDocuments: 1, documentTtlMs: 60_000, openPreviewLines: 1 })
  const call = args => runtime.execute(agent, args, SIGNAL)
  const openArgs = { action: 'open', session_id: 'current' }
  const first = await call(openArgs)
  const firstId = docIdOf(first)
  const firstCursor = cursorArgs(first, 'Read more')
  const second = await call(openArgs)
  const secondId = docIdOf(second)
  assert.notEqual(firstId, secondId)
  await assert.rejects(call(firstCursor), /unknown or expired cursor/i)
  await assert.rejects(
    call({ action: 'outline', doc_id: firstId }),
    /unknown doc_id/,
  )
  await assert.rejects(
    call({ action: 'find', doc_id: secondId, pattern: '' }),
    /non-empty pattern/,
  )

  const secondCursor = cursorArgs(second, 'Read more')
  runtime.documentsFor(agent).get(secondId).lastUsedAt = Date.now() - 120_000
  await assert.rejects(call(secondCursor), /unknown or expired cursor/i)
  await assert.rejects(
    call({ action: 'outline', doc_id: secondId }),
    /unknown doc_id/,
  )
})

test('a session URL is not accepted as a doc_id', async () => {
  const { runtime, agent } = setup()
  await assert.rejects(
    runtime.execute(agent, { action: 'outline', doc_id: 'session://current/compact' }, SIGNAL),
    /is a session URL, not a document id.*returned doc_id/,
  )
})

test('list finds titles from live sessions and the cached cold title cache', async () => {
  const current = new FakeSession(sessionHeader('session-current', '/workspace/alpha', { createdAt: 4_000 }))
  const sameLive = new FakeSession(sessionHeader('session-live-same', '/workspace/alpha', { createdAt: 2_000 }), [userEvent(0, 'same')])
  const other = {
    header: sessionHeader('session-persisted-beta', '/workspace/beta', { createdAt: 3_000 }),
    events: [userEvent(0, 'beta')],
  }
  const olderSame = {
    header: sessionHeader('session-persisted-same', '/workspace/alpha', { createdAt: 1_000 }),
    events: [userEvent(0, 'older')],
  }
  const persisted = new Map([
    [other.header.id, other],
    [olderSame.header.id, olderSame],
    [current.id, { header: current.header, events: [] }],
    [sameLive.id, { header: sameLive.header, events: [] }],
  ])
  const ctx = createCtx({
    liveSessions: [current, sameLive],
    persisted,
    titles: new Map([
      ['session-current', 'Current title'],
      ['session-live-same', 'Same live title'],
      ['session-persisted-beta', 'Persisted title should not load'],
    ]),
    cachedTitles: new Map([
      ['session-persisted-same', 'Prior review'],
      ['session-persisted-beta', 'Other project'],
    ]),
  })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig({ maxListSessions: 2 }))
  const agent = fakeAgent(current)
  const page = await runtime.execute(agent, { action: 'list' }, SIGNAL)
  assert.match(page, /all projects/)
  assert.match(page, /1\. session-current/)
  assert.match(page, /title="Current title"/)
  assert.match(page, /\(current\)/)
  assert.match(page, /2\. session-persisted-beta/)
  assert.match(page, /session-persisted-beta.*title="Other project"/)
  assert.doesNotMatch(page, /session-live-same|session-persisted-same/)
  const next = await runtime.execute(agent, cursorArgs(page, 'More sessions'), SIGNAL)
  assert.match(next, /3\. session-live-same/)
  assert.match(next, /title="Same live title"/)
  assert.match(next, /4\. session-persisted-same/)
  assert.match(next, /title="Prior review"/)
  assert.doesNotMatch(next, /More sessions:/)
  assert.match(next, /Full history: call open with .*"session_id":"<id>".*; checkpoints: call open with .*"scope":"compact".*\(replace <id> with a session id from this list\)\.$/)
  const filtered = await runtime.execute(agent, { action: 'list', pattern: 'same' }, SIGNAL)
  assert.match(filtered, /session-live-same/)
  assert.match(filtered, /session-persisted-same/)
  assert.doesNotMatch(filtered, /session-current/)
  const titled = await runtime.execute(agent, { action: 'list', pattern: 'Current title' }, SIGNAL)
  assert.match(titled, /session-current/)
  const cold = await runtime.execute(agent, { action: 'list', pattern: 'prior review' }, SIGNAL)
  assert.match(cold, /session-persisted-same.*title="Prior review"/)
  const coldOpen = await runtime.execute(agent, { action: 'open', session_id: 'session-persisted-same' }, SIGNAL)
  assert.match(coldOpen, /title="Prior review"/)
})

test('list filters direct children by parent_session_id and matches parentSession with pattern', async () => {
  const parent = new FakeSession(sessionHeader('session-parent', '/workspace/alpha', { createdAt: 5_000 }))
  const rows = [
    {
      header: sessionHeader('child-one', '/workspace/alpha', { createdAt: 4_000, origin: 'subagent', parentSession: parent.id }),
      events: [],
    },
    {
      header: sessionHeader('child-two', '/workspace/alpha', { createdAt: 3_000, origin: 'subagent', parentSession: parent.id }),
      events: [],
    },
    {
      header: sessionHeader('grandchild', '/workspace/alpha', { createdAt: 2_000, origin: 'subagent', parentSession: 'child-one' }),
      events: [],
    },
    {
      header: sessionHeader('adopted', '/workspace/alpha', { createdAt: 1_000, origin: 'subagent', parentSession: 'archived-parent' }),
      events: [],
    },
  ]
  const persisted = new Map(rows.map(row => [row.header.id, row]))
  const runtime = new SessionRecallRuntime(createCtx({ liveSessions: [parent], persisted }), resolveConfig())
  const agent = fakeAgent(parent)
  const call = args => runtime.execute(agent, args, SIGNAL)

  const page = await call({ action: 'list', parent_session_id: 'current', limit: 1, response_length: 'medium' })
  assert.match(page, /^Sessions \(children of session-parent; 2 matching\):$/m)
  assert.match(page, /^1\. child-one \| persisted \| origin=subagent \| parent=session-parent \| created=/m)
  assert.doesNotMatch(page, /grandchild|adopted|child-two/)
  const next = await call(cursorArgs(page, 'More sessions'))
  assert.match(next, /^2\. child-two \| persisted \| origin=subagent \| parent=session-parent \| created=/m)
  assert.doesNotMatch(next, /grandchild|adopted|More sessions:/)

  const grandchildren = await call({ action: 'list', parent_session_id: 'child-one' })
  assert.match(grandchildren, /^Sessions \(children of child-one; 1 matching\):$/m)
  assert.match(grandchildren, /^1\. grandchild \| origin=subagent \| parent=child-one$/m)

  const byParent = await call({ action: 'list', pattern: 'archived-parent' })
  assert.match(byParent, /^1\. adopted \| origin=subagent \| parent=archived-parent$/m)
  assert.doesNotMatch(byParent, /child-one|child-two|grandchild/)
  assert.match(await call({ action: 'list', parent_session_id: 'no-such-parent' }), /No sessions matched/)
})

test('list keeps both parent and title filters across pages and skips unrelated titles', async () => {
  const rows = [
    ['a', 'side', 'caller'],
    ['b', 'subagent', 'other'],
    ['c', 'rewind', 'caller'],
    ['d', undefined, 'caller'],
    ['e', 'subagent', 'caller'],
  ]
  const persisted = new Map(rows.map(([id, origin, parentSession]) =>
    [id, { header: sessionHeader(id, undefined, { origin, parentSession }), events: [] }]))
  const live = new FakeSession(sessionHeader('e', undefined, { origin: 'subagent', parentSession: 'other' }))
  const { ctx, call } = setupSession([], {}, { persisted, liveSessions: [live] })
  const reads = new Set()
  const title = id => { reads.add(id); return id === 'c' ? 'Unrelated' : 'Review' }
  ctx.sessionTitle.get = session => ({ title: title(session.id) })
  ctx.sessionProjections.getProjectionsFromCache = header => ({ values: { title: title(header.id) } })

  const list = { action: 'list', parent_session_id: 'current' }
  const first = await call({ ...list, pattern: 'review', limit: 1 })
  assert.match(first, /2 matching/)
  assert.match(first, /^1\. a \| title="Review" \| origin=side \| parent=caller$/m)
  const second = await call(cursorArgs(first, 'More sessions'))
  assert.match(second, /^2\. d \| title="Review" \| parent=caller$/m)
  assert.doesNotMatch(second, /More sessions:/)
  assert.deepEqual(reads, new Set(['a', 'c', 'd']))
  assert.match(await call(list), /^2\. c \| title="Unrelated" \| origin=rewind \| parent=caller$/m)
})

test('list validates parent ids before looking up metadata and counts UTF-16 units', async () => {
  const { call, ctx } = setupSession([])
  const longest = '😀'.repeat(256)
  assert.match(await call({ action: 'list', parent_session_id: longest }), /No sessions matched/)
  let lookups = 0
  ctx.sessionPersistence.list = async () => { lookups++; return [] }
  for (const parent_session_id of [7, null, '   ', 'p\r', 'p\n2. fake', 'p\u0085', 'p\u2028', 'p\u2029', `${longest}a`]) {
    await assert.rejects(call({ action: 'list', parent_session_id }), /parent_session_id must be/)
  }
  assert.equal(lookups, 0)
})

test('list and detailed open never render extra rows, fields or oversized parent ids', async () => {
  const spoof = 'p | origin=subagent'
  const parents = ['p\n2. fake', 'p\u2028fake', 'x'.repeat(20_000), spoof]
  const persisted = new Map(parents.map((parentSession, index) => {
    const id = `child-${index}`
    return [id, { header: sessionHeader(id, undefined, { parentSession }), events: [userEvent(0, 'hello')] }]
  }))
  const { call } = setupSession([], {}, { persisted })
  const page = await call({ action: 'list', pattern: 'child-' })
  assert.equal(page.match(/^\d+\. child-\d \| parent=<invalid>$/gm)?.length, parents.length)
  assert.doesNotMatch(page, /fake|x{513}|origin=subagent/)
  const exact = await call({ action: 'list', parent_session_id: spoof })
  assert.match(exact, /1 matching/)
  assert.doesNotMatch(exact, /origin=subagent/)
  for (const session_id of persisted.keys()) {
    const opened = await call({ action: 'open', session_id, response_length: 'medium' })
    assert.match(opened, /^Session: .* \| parent=<invalid>$/m)
    assert.doesNotMatch(opened, /fake|x{513}|origin=subagent/)
  }
})

test('list warns when the persisted session list is unavailable', async () => {
  const caller = new FakeSession(sessionHeader('session-live'), [])
  const ctx = createCtx({ liveSessions: [caller] })
  ctx.sessionPersistence.list = async () => { throw new Error('listing failed') }
  const runtime = new SessionRecallRuntime(ctx, resolveConfig())
  const page = await runtime.execute(fakeAgent(caller), { action: 'list' }, SIGNAL)
  assert.match(page, /Persisted session list unavailable; showing live sessions only\./)
  assert.match(page, /1\. session-live/)
})

test('list and transcript searches share literal Unicode folding and preserve spaces', async () => {
  const current = new FakeSession(
    sessionHeader('current-fixture', '/workspace/alpha', { createdAt: 3_000 }),
    [userEvent(0, 'Review [ſign]  notes')],
  )
  const unrelated = { header: sessionHeader('unrelated', '/workspace/alpha', { createdAt: 2_000 }), events: [] }
  const prior = { header: sessionHeader('prior-fixture', '/workspace/alpha', { createdAt: 1_000 }), events: [] }
  const ctx = createCtx({
    liveSessions: [current],
    titles: new Map([[current.id, 'Review [ſign] notes']]),
    persisted: new Map([[prior.header.id, prior], [unrelated.header.id, unrelated]]),
    cachedTitles: new Map([[prior.header.id, 'Prior [ſign] notes']]),
  })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig())
  const agent = fakeAgent(current)
  const call = args => runtime.execute(agent, args, SIGNAL)
  const pattern = ' [SIGN]'
  const open = await call({ action: 'open', session_id: 'current', pattern, response_length: 'medium' })
  assert.match(open, /L2 seq=0 char_offset=6: Review \[ſign\]  notes/)
  assert.match(await call({ action: 'find', doc_id: docIdOf(open), pattern: '  ', response_length: 'medium' }), /L2 seq=0 char_offset=13:/)
  const page = await call({ action: 'list', pattern, limit: 1, response_length: 'medium' })
  assert.match(page, /2 matching/)
  assert.match(page, /1\. current-fixture/)
  assert.doesNotMatch(page, /prior-fixture|unrelated/)
  const next = await call(cursorArgs(page, 'More sessions'))
  assert.match(next, /2 matching/)
  assert.match(next, /2\. prior-fixture.*\| persisted \| created=/)
  assert.doesNotMatch(next, /unrelated|More sessions:/)
  assert.match(await call({ action: 'list', pattern: ` ${pattern}` }), /No sessions matched/)
  assert.match(await call({ action: 'list', pattern: '  ' }), /No sessions matched/)
})

test('open, find and list reject multiline and oversized patterns consistently', async () => {
  const { runtime, agent } = setup()
  const call = args => runtime.execute(agent, args, SIGNAL)
  const open = await call({ action: 'open', pattern: '' })
  assert.match(open, /Checkpoints \(1, newest first\)/)
  assert.match(await call({ action: 'list', pattern: '' }), /1 matching/)
  const doc_id = docIdOf(open)
  for (const [action, extra] of [['open', {}], ['find', { doc_id }], ['list', {}]]) {
    for (const pattern of ['\n', '\rline', 'line\n']) {
      await assert.rejects(call({ action, ...extra, pattern }), /pattern must be a single line/)
    }
    await assert.rejects(call({ action, ...extra, pattern: ' '.repeat(513) }), /at most 512 UTF-16 code units/)
  }
})

test('non-read line starts, read limits, and the retired close action are rejected', async () => {
  const { runtime, agent } = setup()
  const call = args => runtime.execute(agent, args, SIGNAL)
  const doc_id = docIdOf(await call({ action: 'open' }))
  for (const args of [
    { action: 'open' }, { action: 'outline', doc_id }, { action: 'find', doc_id, pattern: 'line' }, { action: 'list' },
  ]) {
    await assert.rejects(call({ ...args, start: 1 }), /\bstart\b/)
  }
  await assert.rejects(call({ action: 'read_range', doc_id, limit: 1 }), /\blimit\b/)
  await assert.rejects(call({ action: 'close', doc_id }), /action must be one of/)
  await assert.rejects(call({ action: 'nope' }), /action must be one of/)
})

test('minimum range budget fits the widest numbered line and an emoji before truncation', async () => {
  assert.throws(() => resolveConfig({ maxDocumentLines: 10, maxRangeChars: 6 }), /maxRangeChars must be at least 7/)
  assert.equal(resolveConfig({ maxDocumentLines: 9, maxRangeChars: 6 }).maxRangeChars, 6)
  const { call } = setupSession([userEvent(0, 'x\n'.repeat(8) + '😀ab')], { maxDocumentLines: 10, maxRangeChars: 7 })
  const doc_id = docIdOf(await call({ action: 'open', session_id: 'current' }))
  const first = await call({ action: 'read_range', doc_id, start: 10, end: 10 })
  assert.match(first, /^10: 😀…$/m)
  assert.match(await call(cursorArgs(first, 'Read more')), /^10: ab$/m)
})

test('invalid config fails loud', () => {
  assert.throws(() => resolveConfig({ unknown: 1 }), /unknown config field/)
  assert.throws(() => resolveConfig({ maxDocuments: 0 }), /positive safe integer/)
  assert.throws(() => resolveConfig({ includeReasoning: 'yes' }), /must be a boolean/)
  assert.throws(() => resolveConfig({ maxDocumentChars: 100 }), /at least 1000/)
  const config = resolveConfig()
  assert.equal(config.maxDocuments, 8)
})
