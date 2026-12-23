import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendNativeCompaction,
  assistantEvent,
  createCtx,
  fakeAgent,
  FakeSession,
  internalCursor,
  sessionHeader,
  SIGNAL,
  toolCallEvent,
  toolResultEvent,
  userEvent,
} from './helpers.mjs'
import { resolveConfig } from '../lib/config.js'
import { SessionRecallRuntime } from '../lib/runtime.js'

function compactFixture(cwd = '/workspace/alpha') {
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
  return { events, header: sessionHeader('session-current', cwd) }
}

function setup(runtimeConfig = {}, ctxOptions = {}) {
  const fixture = compactFixture(ctxOptions.callerCwd)
  const caller = new FakeSession(fixture.header, fixture.events)
  const ctx = createCtx({ liveSessions: [caller], ...ctxOptions })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig({
    openPreviewLines: 50,
    openPreviewChars: 5000,
    ...runtimeConfig,
  }))
  return { ctx, runtime, caller, agent: fakeAgent(caller), events: fixture.events }
}

function docIdOf(text) {
  const match = /\bdoc_id=(s\d+)/.exec(text)
  assert.ok(match, `missing doc_id in:\n${text}`)
  return match[1]
}

function cursorArgs(text, label) {
  const prefix = `${label}: `
  const line = text.split('\n').find(line => line.startsWith(prefix)
    || line.startsWith(`Search is limited to this window. ${prefix}`))
  assert.ok(line, `missing ${label} cursor in:\n${text}`)
  const json = line.slice(line.indexOf(prefix) + prefix.length)
  assert.match(json, /^\{"cursor":"c[^"]+"\}$/)
  return JSON.parse(json)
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
  const caller = new FakeSession(sessionHeader('session-current'), events)
  const runtime = new SessionRecallRuntime(createCtx({ liveSessions: [caller] }), resolveConfig())
  const agent = fakeAgent(caller)
  const call = args => runtime.execute(agent, args, SIGNAL)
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
  const {
    runtime, agent, events, caller,
  } = setup()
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
  const caller = new FakeSession(sessionHeader('session-current'), initial)
  const ctx = createCtx({
    liveSessions: [caller],
    mode: 'danger-full-access',
    stepBoundary: 2,
  })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig({ openPreviewLines: 50, openPreviewChars: 5000 }))
  const text = await runtime.execute(fakeAgent(caller), { action: 'open', checkpoint_seq: 4, response_length: 'long' }, SIGNAL)
  assert.match(text, /old question/)
  assert.match(text, /old answer/)
  assert.doesNotMatch(text, /I will recall the compacted detail/)
})

test('cross-session permission follows original project independently of sandbox mode', async () => {
  const targetEvents = [userEvent(0, 'target secret'), assistantEvent(1, ['target reply'])]
  const targetHeader = sessionHeader('session-target', '/workspace/beta')
  const passedHeader = sessionHeader('session-passed', '/workspace/alpha')
  const caller = new FakeSession(sessionHeader('session-current', '/workspace/alpha'), compactFixture().events)
  const persisted = new Map([
    ['session-target', { header: targetHeader, events: targetEvents }],
  ])
  const ctx = createCtx({
    liveSessions: [caller],
    persisted,
    mode: 'workspace-write',
    titles: new Map([['session-target', 'target title']]),
  })
  const runtime = new SessionRecallRuntime(ctx, resolveConfig())
  const agent = fakeAgent(caller)
  await assert.rejects(
    runtime.execute(agent, { action: 'open', session_id: 'session-target' }, SIGNAL),
    /not found or not accessible/,
  )
  ctx.sandboxPolicy.resolve = () => ({ mode: 'danger-full-access', workspaceRoot: '/workspace/alpha' })
  await assert.rejects(
    runtime.execute(agent, { action: 'open', session_id: 'session-target' }, SIGNAL),
    /not found or not accessible/,
  )
  ctx.sandboxPolicy.resolve = () => ({ mode: 'read-only', workspaceRoot: '/workspace/alpha' })
  persisted.set('session-passed', { header: passedHeader, events: [userEvent(0, 'same workspace')] })
  const same = await runtime.execute(agent, {
    action: 'open', session_id: 'session-passed', response_length: 'long',
  }, SIGNAL)
  assert.match(same, /same workspace/)
  // Missing sessions and unauthorized sessions share one failure message.
  ctx.sandboxPolicy.resolve = () => ({ mode: 'danger-full-access', workspaceRoot: '/workspace/alpha' })
  await assert.rejects(
    runtime.execute(agent, { action: 'open', session_id: 'missing-session' }, SIGNAL),
    /not found or not accessible/,
  )
})

test('other sessions prefer live snapshots and close persisted read handles', async () => {
  const caller = new FakeSession(sessionHeader('session-current'), compactFixture().events)
  const targetEvents = [userEvent(0, 'fallback content')]
  const targetHeader = sessionHeader('session-target', '/workspace/alpha')
  const liveTarget = new FakeSession(targetHeader, targetEvents)

  const ctxLive = createCtx({ liveSessions: [caller, liveTarget], mode: 'danger-full-access' })
  const runtimeLive = new SessionRecallRuntime(ctxLive, resolveConfig())
  const liveText = await runtimeLive.execute(fakeAgent(caller), {
    action: 'open', session_id: 'session-target', response_length: 'long',
  }, SIGNAL)
  assert.match(liveText, /fallback content/)

  const persisted = new Map([['session-target', { header: targetHeader, events: targetEvents }]])
  const ctxPersistence = createCtx({ liveSessions: [caller], persisted, mode: 'danger-full-access' })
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
  persisted.get('prior').header = sessionHeader('prior', '/workspace/beta')
  await assert.rejects(call(protectedSearch), /not found or not accessible/)
})

test('read_range resumes split lines without splitting emoji or dropping its inclusive end', async () => {
  const longText = `${'a'.repeat(40)}😀${'b'.repeat(80)}`
  const events = [userEvent(0, 'short'), userEvent(1, `${longText}\ninclusive end\noutside requested range`)]
  const caller = new FakeSession(sessionHeader('session-current'), events)
  const ctx = createCtx({ liveSessions: [caller] })
  const agent = fakeAgent(caller)
  const openArgs = { action: 'open', session_id: 'current', response_length: 'long' }
  const narrowRuntime = new SessionRecallRuntime(ctx, resolveConfig({ maxRangeChars: 45 }))
  const call = args => narrowRuntime.execute(agent, args, SIGNAL)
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
  const ctx2 = createCtx({ liveSessions: [caller2], mode: 'danger-full-access', stepBoundary: 2 })
  const runtime2 = new SessionRecallRuntime(ctx2, resolveConfig())
  const none = await runtime2.execute(fakeAgent(caller2), { action: 'open' }, SIGNAL)
  assert.match(none, /No native checkpoints or pruned events/)
  assert.match(none, /Call open with .*"session_id":"current"/)
  assert.doesNotMatch(none, /"scope":"all"/)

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

test('list finds titles from live sessions and the authorized cold title cache', async () => {
  const current = new FakeSession(sessionHeader('session-current', '/workspace/alpha', { createdAt: 4_000 }), compactFixture().events)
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
    mode: 'workspace-write',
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
  assert.match(page, /project \/workspace\/alpha/)
  assert.match(page, /1\. session-current/)
  assert.match(page, /title="Current title"/)
  assert.match(page, /\(current\)/)
  assert.match(page, /2\. session-live-same/)
  assert.match(page, /title="Same live title"/)
  assert.doesNotMatch(page, /session-persisted-beta|session-persisted-same/)
  const next = await runtime.execute(agent, cursorArgs(page, 'More sessions'), SIGNAL)
  assert.match(next, /3\. session-persisted-same/)
  assert.match(next, /title="Prior review"/)
  assert.doesNotMatch(next, /session-persisted-beta|More sessions:/)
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

  ctx.sandboxPolicy.resolve = () => ({ mode: 'danger-full-access', workspaceRoot: '/workspace/alpha' })
  const all = await runtime.execute(agent, { action: 'list' }, SIGNAL)
  assert.match(all, /project \/workspace\/alpha/)
  assert.doesNotMatch(all, /session-persisted-beta|Other project/)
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

test('invalid config fails loud', () => {
  assert.throws(() => resolveConfig({ unknown: 1 }), /unknown config field/)
  assert.throws(() => resolveConfig({ maxDocuments: 0 }), /positive safe integer/)
  assert.throws(() => resolveConfig({ includeReasoning: 'yes' }), /must be a boolean/)
  assert.throws(() => resolveConfig({ maxDocumentChars: 100 }), /at least 1000/)
  const config = resolveConfig()
  assert.equal(config.maxDocuments, 8)
})
