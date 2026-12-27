import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendNativeCompaction, assistantEvent, cursorArgs, docId, FakeSession, internalCursor, sessionHeader, setup,
  toolCallEvent, toolResultEvent, userEvent,
} from './helpers.mjs'

async function checkpointError(call, args) {
  let message
  await assert.rejects(call({ action: 'open', ...args }), error => {
    message = error.message
    return message.startsWith(`No native checkpoint at seq ${args.checkpoint_seq}.`)
  })
  return message
}

test('short results keep navigation while details are opt-in', async () => {
  const events = [userEvent(0, 'Migration error\nOriginal detail')]
  appendNativeCompaction(events, { startSeq: 0, endSeq: 0, shadowedSeqs: [0], summaryText: 'Migration reviewed' })
  const { call } = setup(events, {}, { titles: new Map([['caller', 'Migration review']]) })
  const index = await call({ action: 'open' })
  assert.match(index, /Checkpoints \(1, newest first\)/)
  assert.match(index, /Summary \+ inputs: call open with .*"checkpoint_seq":<seq>/)
  assert.doesNotMatch(index, /Summary only:|^Session:|^Scope:|^Size:/m)

  const opened = await call({ action: 'open', pattern: 'migration error' })
  assert.match(opened, /^doc_id=s\d+ \(session:\/\/current\/compact\) title="Migration review" — \d+ lines$/m)
  assert.match(opened, /^L2 seq=0: Migration error$/m)
  assert.doesNotMatch(opened, /char_offset=|Read hit:|created=/)
  const read = { action: 'read_range', doc_id: docId(opened), start: 2, end: 3 }
  const text = await call(read)
  assert.match(text, /2: Migration error\n3: Original detail/)
  assert.doesNotMatch(text, /\(\d+ chars\)/)
  assert.match(await call({ ...read, response_length: 'medium' }), /\(\d+ chars\)/)

  const detailed = await call({ action: 'open', response_length: 'medium' })
  assert.match(detailed, /^Session: .*created=/m)
  assert.match(detailed, /^Size: \d+ lines, \d+ chars/m)
  assert.doesNotMatch(detailed, /Summary only|seq_from|seq_to/)
  assert.doesNotMatch(await call({ action: 'list' }), /created=/)
  assert.match(await call({ action: 'list', response_length: 'medium' }), /created=/)
})

test('a compact miss offers a wider search retaining the pattern, case and limit', async () => {
  const query = { action: 'open', pattern: 'Active evidence', case_sensitive: true, limit: 1 }
  for (const compacted of [false, true]) {
    const events = [userEvent(0, 'Old conversation')]
    if (compacted) appendNativeCompaction(events, { startSeq: 0, endSeq: 0, shadowedSeqs: [0] })
    events.push(userEvent(events.length, 'active evidence in the wrong case'))
    events.push(userEvent(events.length, `${query.pattern}\nActive evidence second line`))
    const { call } = setup(events)
    const miss = await call(query)
    assert.doesNotMatch(miss, /^L\d+ seq=\d+: Active evidence/m)
    const widened = await call(cursorArgs(miss, 'Search all history'))
    assert.match(widened, /Found 2 matches in 2 lines/)
    assert.match(widened, /^L\d+ seq=\d+: Active evidence$/m)
    assert.doesNotMatch(widened, /wrong case|second line/)
    const next = await call(cursorArgs(widened, '1 more matching line'))
    assert.match(next, /^L\d+ seq=\d+: Active evidence second line$/m)
    for (const bounds of [{ session_id: 'current', scope: 'compact' }, { scope: 'compact' }]) {
      const missCompact = await call({ ...query, ...bounds })
      const reopened = await call(cursorArgs(missCompact, 'Search all history'))
      assert.match(reopened, /Found 2 matches in 2 lines/)
      assert.match(reopened, /^L\d+ seq=\d+: Active evidence$/m)
    }
    assert.match(await call({ ...query, session_id: 'current' }), /^L\d+ seq=\d+: Active evidence$/m)
  }
})

test('checkpoint outline identifies cold session and uses native summary and exact source membership', async () => {
  const events = [
    userEvent(0, 'old original'), assistantEvent(1, ['old reply']),
    userEvent(2, 'selected question'), assistantEvent(3, ['selected reply']), userEvent(4, 'retained tail'),
  ]
  const first = appendNativeCompaction(events, {
    startSeq: 0, endSeq: 1, shadowedSeqs: [0, 1], summaryText: 'first summary',
  })
  const second = appendNativeCompaction(events, {
    startSeq: first.replacement.seq, endSeq: 3,
    shadowedSeqs: [first.replacement.seq, 2, 3], summaryText: 'second summary',
  })
  const persisted = new Map([['prior', { header: sessionHeader('prior'), events }]])
  const { call } = setup([], {}, { persisted })
  const overview = await call({ action: 'open', session_id: 'prior', scope: 'compact', limit: 1 })
  assert.match(overview, /Checkpoints \(2, newest first\)/)
  assert.match(overview, /second summary/)
  assert.doesNotMatch(overview, /first summary|selected reply/)
  assert.match(overview, /call open with .*"session_id":"prior".*"checkpoint_seq":<seq>/)
  const older = await call(cursorArgs(overview, 'More checkpoints'))
  assert.match(older, /first summary/)
  assert.doesNotMatch(older, /second summary|More checkpoints:/)

  const selected = await call({ action: 'open', session_id: 'prior', checkpoint_seq: second.replacement.seq, response_length: 'long' })
  assert.match(selected, new RegExp(`session://prior/compact/${second.summaryEvent.seq}`))
  assert.match(selected, /selected question|selected reply/)
  assert.match(selected, /See native summary seq=6/)
  assert.doesNotMatch(selected, /old original|retained tail/)
  for (const scope of [{ scope: 'compact' }, {}]) {
    const summary = await call({
      action: 'open', session_id: 'prior', ...scope,
      pattern: 'first summary',
    })
    assert.match(summary, /L2 seq=6: first summary/)
  }
  const error = await checkpointError(call, { session_id: 'prior', checkpoint_seq: 4 })
  assert.match(error, /Available checkpoints \(newest first\): seq=10 replacement_seq=11; seq=6 replacement_seq=7\./)
  appendNativeCompaction(events, { startSeq: 4, endSeq: 4, shadowedSeqs: [4] })
  const list = await call(cursorArgs(error, 'Checkpoint list'))
  assert.match(list, /Checkpoints \(2, newest first\)/)
  assert.match(list, /second summary/)
  assert.match(list, /first summary/)
})

test('checkpoint errors cap previews by detail but page the entire snapshot at the requested limit', async () => {
  const events = []
  const { call } = setup(events)
  const pairs = []
  for (let i = 0; i < 11; i += 1) {
    const seq = events.length
    events.push(userEvent(seq, 'input'))
    const { summaryEvent, replacement } = appendNativeCompaction(events, { startSeq: seq, endSeq: seq, shadowedSeqs: [seq] })
    pairs.unshift(`seq=${summaryEvent.seq} replacement_seq=${replacement.seq}`)
  }
  const error = await checkpointError(call, { checkpoint_seq: 1, limit: 1 })
  const pair = /seq=\d+ replacement_seq=\d+/g
  assert.deepEqual(error.match(pair), pairs.slice(0, 3))
  assert.match(error, /… \(8 more\)/)
  for (const response_length of ['medium', 'long']) {
    const detailed = await checkpointError(call, { checkpoint_seq: 1, response_length })
    assert.deepEqual(detailed.match(pair), pairs.slice(0, 10))
    assert.match(detailed, /… \(1 more\)/)
  }
  let page = await call(cursorArgs(error, 'Checkpoint list'))
  for (const [i, expected] of pairs.entries()) {
    if (i > 0) page = await call(cursorArgs(page, 'More checkpoints'))
    assert.deepEqual(page.match(pair), [expected])
  }
  assert.doesNotMatch(page, /More checkpoints:/)
})

test('compact and single-checkpoint misses widen the same target snapshot', async () => {
  const events = [userEvent(0, 'old detail'), userEvent(1, 'TARGET in history')]
  const persisted = new Map([['prior', { header: sessionHeader('prior'), events }]])
  const { call } = setup([], {}, { persisted })
  const query = { action: 'open', session_id: 'prior', scope: 'compact', pattern: 'TARGET' }
  const misses = [await call(query)]
  const { summaryEvent, replacement } = appendNativeCompaction(events, { startSeq: 0, endSeq: 0, shadowedSeqs: [0] })
  for (const checkpoint_seq of [summaryEvent.seq, replacement.seq]) misses.push(await call({ ...query, checkpoint_seq }))
  events.push(userEvent(events.length, 'TARGET after cutoff'))
  for (const miss of misses) {
    const widened = await call(cursorArgs(miss, 'Search all history'))
    assert.match(widened, /session:\/\/prior\/all/)
    assert.match(widened, /TARGET in history/)
    assert.doesNotMatch(widened, /after cutoff/)
  }
})

test('unknown checkpoint without native checkpoints offers a full-history cursor', async () => {
  const { call } = setup([userEvent(0, 'plain question')])
  const error = await checkpointError(call, { checkpoint_seq: 9 })
  assert.match(error, /No native checkpoints in session "caller"\./)
  const full = await call(cursorArgs(error, 'Read full history'))
  assert.match(full, /session:\/\/current\/all/)
  assert.match(full, /plain question/)
})

test('unknown checkpoint without checkpoints preserves the search and cutoff', async () => {
  const events = [userEvent(0, 'target wrong case'), userEvent(1, 'TARGET first\nTARGET second')]
  const { call } = setup(events)
  const error = await checkpointError(call, { checkpoint_seq: 9, pattern: 'TARGET', case_sensitive: true, limit: 1 })
  events.push(userEvent(2, 'TARGET after cutoff'))
  const hits = await call(cursorArgs(error, 'Search all history'))
  assert.match(hits, /Found 2 matches in 2 lines/)
  assert.match(hits, /TARGET first/)
  assert.doesNotMatch(hits, /TARGET second/)
  assert.match(await call(cursorArgs(hits, '1 more matching line')), /TARGET second/)
})

test('selected checkpoint previews use only the summary text in the document window', async () => {
  const events = [userEvent(0, `checkpoint input ${'y'.repeat(1_500)}`)]
  const { summaryEvent } = appendNativeCompaction(events, {
    startSeq: 0, endSeq: 0, shadowedSeqs: [0], summaryText: `summary head ${'x'.repeat(1_500)} SUMMARY_TAIL`,
  })
  const { call } = setup(events, { maxDocumentChars: 1_000 })
  const args = { action: 'open', checkpoint_seq: summaryEvent.seq }
  const opened = await call(args)
  assert.match(opened, /Checkpoint: seq=2/)
  assert.doesNotMatch(opened, /summary head|SUMMARY_TAIL/)
  const body = await call({ action: 'read_range', doc_id: docId(opened), start: 2, end: 2 })
  assert.match(body, /checkpoint input/)

  const first = await call({ ...args, pattern: 'checkpoint input' })
  const tail = await call(cursorArgs(first, 'Continue search'))
  assert.match(tail, /No matches in the selected history/)
  assert.doesNotMatch(tail, /Search all history:/)

  const focused = await call({ ...args, pattern: 'SUMMARY_TAIL' })
  assert.match(focused, /^Checkpoint: seq=2 .*SUMMARY_TAIL/m)
  assert.doesNotMatch(focused, /summary head/)

  // The unfiltered compact index is a source index, not a document preview.
  const index = await call({ action: 'open' })
  assert.match(index, /Checkpoints \(1, newest first\)/)
  assert.match(index, /^seq=2 .*summary head/m)
  assert.match(index, /Summary \+ inputs: call open with .*"checkpoint_seq":<seq>/)
  assert.doesNotMatch(index, /Summary only|seq_from|seq_to/)
})

test('prune-only logs retain original evidence and a later checkpoint follows the prune link', async () => {
  const events = [
    userEvent(0, 'question'), assistantEvent(1, ['finding evidence']), toolCallEvent(2, 'read-id', 'read', '{}'),
    toolResultEvent(3, 'read-id', ['the original evidence'], { sourceEventSeqs: [2] }),
    { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3] } },
    toolResultEvent(5, 'read-id', ['shortened output'], {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3],
    }),
  ]
  const { call } = setup(events)
  const pruned = await call({ action: 'open', pattern: 'original evidence' })
  assert.match(pruned, /L2 seq=3: the original evidence/)
  const evidence = await call({ action: 'read_range', doc_id: docId(pruned), start: 1, end: 2 })
  assert.match(evidence, /\[seq=3 tool_result name=read pruned\]/)
  const cp = appendNativeCompaction(events, { startSeq: 0, endSeq: 5, shadowedSeqs: [0, 1, 5] })
  const linked = await call({ action: 'open', checkpoint_seq: cp.summaryEvent.seq, pattern: 'original evidence' })
  assert.match(linked, /seq=3: the original evidence/)
})

test('open searches past a full initial window and focuses on a match inside a huge line', async () => {
  const inner = `old-only prefix ${'x'.repeat(9_000)}NEEDLE at the end`
  const { call } = setup([
    userEvent(0, inner), userEvent(1, 'later unique evidence'),
  ], { maxDocumentChars: 1_000 })
  const later = await call({ action: 'open', session_id: 'current', pattern: 'later unique' })
  assert.match(later, /L2 seq=1: later unique evidence/)
  const focused = await call({ action: 'open', session_id: 'current', pattern: 'NEEDLE', case_sensitive: true })
  assert.match(focused, /L2 seq=0: .*NEEDLE/)
  const doc_id = docId(focused)
  const hit = await call(cursorArgs(focused, 'Read hit'))
  assert.equal(docId(hit), doc_id)
  assert.match(hit, /^2: NEEDLE at the end$/m)
  const outline = await call({ action: 'outline', doc_id })
  assert.match(outline, /^L1 seq=0 .*NEEDLE/m)
  assert.doesNotMatch(outline, /old-only prefix/)
})

test('open search honors the source sequence bound and returns local document coordinates', async () => {
  const { runtime, agent, call } = setup([userEvent(0, 'target once'), userEvent(1, 'target twice')])
  const source = internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', pattern: 'target', seq_from: 1,
  })
  const answer = await call(source)
  assert.match(answer, /L2 seq=1: target twice/)
  assert.doesNotMatch(answer, /target once/)
})

test('public history links retain the original log prefix across appends and compaction', async () => {
  for (const session_id of ['current', 'live', 'stored']) {
    const step = { turn: 1, step: 1 }
    const events = [{ seq: 0, type: 'step/start', data: step }, userEvent(1, `HIT ${'x'.repeat(1600)}`)]
    if (session_id === 'current') events.push(assistantEvent(2, ['invoking assistant']))
    const { call } = setup(session_id === 'current' ? events : [], { maxDocumentChars: 1000 }, {
      liveSessions: [new FakeSession(sessionHeader('live'), events)],
      persisted: new Map([['stored', { header: sessionHeader('stored'), events }]]),
    })
    const open = { action: 'open', session_id }
    const preview = await call(open)
    const search = await call({ ...open, pattern: 'HIT' })
    const local = await call({ action: 'find', doc_id: docId(preview), pattern: 'LATER' })
    const searches = [cursorArgs(search, 'Continue search'), cursorArgs(local, 'Search selected history (new document)')]
    if (session_id === 'current') {
      searches.push(cursorArgs(await call({ action: 'open', pattern: 'LATER' }), 'Search all history'))
    }

    events.push({ seq: events.length, type: 'step/end', data: step })
    appendNativeCompaction(events, { startSeq: 1, endSeq: 1, shadowedSeqs: [1] })
    events.push(userEvent(events.length, 'HIT LATER'))
    const tail = await call(cursorArgs(preview, 'More history'))
    assert.match(tail, /\[seq=1 user current\]/)
    assert.doesNotMatch(tail, /invoking assistant|checkpoint|LATER/)
    for (const cursor of searches) assert.match(await call(cursor), /No matches in the selected history/)
    assert.match(await call({ ...open, pattern: 'LATER' }), /HIT LATER/)
  }
})

test('a split event resumes at the exact UTF-16 body boundary and retains the upper bound', async () => {
  const prefix = 'first-window-only '
  const first = prefix + 'x'.repeat(1_000 - '[seq=0 user current]'.length - 2 - prefix.length)
  const suffix = `😀${'y'.repeat(150)} end of event`
  const { runtime, agent, call } = setup([userEvent(0, first + suffix), userEvent(1, 'outside requested range')],
    { maxDocumentChars: 1_000 })
  const source = internalCursor(runtime, agent, { action: 'open', session_id: 'current', seq_to: 0 })
  const text = await call(source)
  assert.match(text, /event seq=0 continues/)
  const read = await call({ action: 'read_range', doc_id: docId(text), start: 2, end: 2 })
  assert.equal(/^2: (.*)$/m.exec(read)?.[1], first)
  const next = await call(cursorArgs(text, 'More history'))
  assert.equal(/^2: (.*)$/m.exec(next)?.[1], suffix)
  assert.doesNotMatch(next, /outside requested range|More history:/)
  const outline = await call({ action: 'outline', doc_id: docId(next) })
  assert.match(outline, /^L1 seq=0 user current: 😀y/m)
  assert.doesNotMatch(outline, /first-window-only/)
})

test('preview, read and selected-history continuations preserve the selected detail level and source range', async () => {
  const { runtime, agent, call } = setup([userEvent(0, `TARGET ${'x'.repeat(1_300)}\ninside range`), userEvent(1, 'outside range')],
    { maxDocumentChars: 1_000, openPreviewChars: 80 })
  const source = internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', seq_to: 0, response_length: 'medium',
  })
  const preview = await call(source)
  const doc_id = docId(preview)
  const more = await call(cursorArgs(preview, 'Read more'))
  assert.equal(docId(more), doc_id)
  assert.match(more, /^Read doc_id=s\d+ lines 2-2 of 2 \(\d+ chars\):$/m)
  assert.match(more, /^2: TARGET /m)
  const read = await call({ action: 'read_range', doc_id, start: 2, end: 2, response_length: 'medium' })
  for (const text of [preview, read]) {
    const next = await call(cursorArgs(text, 'More history'))
    assert.match(next, /^Session: .*created=/m)
    assert.doesNotMatch(next, /outside range|More history:/)
    const nextBody = await call({ action: 'read_range', doc_id: docId(next), start: 3, end: 3 })
    assert.match(nextBody, /^3: inside range$/m)
  }
  const find = await call({ action: 'find', doc_id, pattern: 'outside range', response_length: 'medium' })
  assert.match(find, /^Search is limited to this window\. Search selected history \(new document\): /m)
  const selected = await call(cursorArgs(find, 'Search selected history (new document)'))
  assert.notEqual(docId(selected), doc_id)
  assert.match(selected, /^Scope: all —/m)
  assert.match(selected, /No matches in the selected history/)
})

test('search continuation retains range, case, limit and detail while revisiting a literal that crosses a cut', async () => {
  const bodyRoom = 1_000 - '[seq=0 user current]'.length - 1
  const prefix = 'TARGET '
  const overlapStart = bodyRoom - 'TARGET'.length + 1
  const body = `${prefix}${'x'.repeat(overlapStart - 1 - prefix.length)}😀TARGET at the edge\nlowercase target\nTARGET next hit\nTARGET third hit`
  const { runtime, agent, call } = setup([userEvent(0, body), userEvent(1, 'TARGET in another event')],
    { maxDocumentChars: 1_000 })
  const args = internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', pattern: 'TARGET', case_sensitive: true, seq_to: 0, limit: 1,
    response_length: 'medium',
  })
  const text = await call(args)
  assert.match(text, /Found 1 match in 1 line/)
  const endOfWindow = await call({ action: 'read_range', doc_id: docId(text), start: 2, end: 2 })
  assert.equal(/^2: (.*)$/m.exec(endOfWindow)?.[1], body.slice(0, bodyRoom))
  const ordinary = await call(cursorArgs(endOfWindow, 'More history'))
  assert.equal(/^2: (.*)$/m.exec(ordinary)?.[1], body.slice(bodyRoom).split('\n', 1)[0])
  assert.doesNotMatch(ordinary, /Continue search:|TARGET in another event/)

  const next = await call(cursorArgs(text, 'Continue search'))
  assert.match(next, /Found 3 matches in 3 lines/)
  assert.match(next, /^L2 seq=0 char_offset=0: TARGET at the edge$/m)
  assert.doesNotMatch(next, /lowercase target|TARGET next hit|TARGET third hit|TARGET in another event/)
  const pageTwo = await call(cursorArgs(next, '2 more matching lines'))
  assert.match(pageTwo, /^L\d+ seq=0 char_offset=0: TARGET next hit$/m)
  assert.doesNotMatch(pageTwo, /TARGET at the edge|TARGET third hit/)
  const pageThree = await call(cursorArgs(pageTwo, '1 more matching line'))
  assert.match(pageThree, /^L\d+ seq=0 char_offset=0: TARGET third hit$/m)
  assert.doesNotMatch(pageThree, /more matching line/)
})

test('search continuation does not repeat a complete emoji at the window cut', async () => {
  const bodyRoom = 1_000 - '[seq=0 user current]'.length - 1
  const { call } = setup([userEvent(0, `${'x'.repeat(bodyRoom - 2)}😀 remaining body`)], { maxDocumentChars: 1_000 })
  const args = { action: 'open', session_id: 'current', pattern: '😀' }
  const first = await call(args)
  assert.match(first, /Found 1 match in 1 line/)
  const next = await call(cursorArgs(first, 'Continue search'))
  assert.match(next, /No matches in the selected history/)
  const body = await call({ action: 'read_range', doc_id: docId(next), start: 2, end: 2 })
  assert.equal(/^2: (.*)$/m.exec(body)?.[1], ' remaining body')
})

test('search continuation does not rematch an already-passed event header', async () => {
  const body = `current hello ${'x'.repeat(1_600)}`
  const { call } = setup([userEvent(0, body)], { maxDocumentChars: 1_000 })
  const first = await call({
    action: 'open', session_id: 'current', pattern: 'current', response_length: 'long',
  })
  assert.match(first, /^L1 seq=0 char_offset=\d+: \[seq=0 user current\]$/m)
  assert.match(first, /^L2 seq=0 char_offset=0: current hello/m)
  const second = await call(cursorArgs(first, 'Continue search'))
  assert.match(second, /No matches in the selected history/)
  assert.doesNotMatch(second, /^L1 seq=0 char_offset=\d+: \[seq=0 user current\]/m)
  const visibleHeader = await call({ action: 'read_range', doc_id: docId(second), start: 1, end: 1 })
  assert.match(visibleHeader, /^1: \[seq=0 user current\]$/m)
})

test('default case-insensitive search follows Unicode simple case folding', async () => {
  const { call } = setup([userEvent(0, 'Die Straße in Berlin')])
  const opened = await call({
    action: 'open', session_id: 'current', pattern: 'STRAẞE', response_length: 'long',
  })
  assert.match(opened, /Found 1 match in 1 line/)
  const doc_id = docId(opened)
  const found = await call({ action: 'find', doc_id, pattern: 'STRAẞE' })
  assert.match(found, /Found 1 match in 1 line/)
  const exact = await call({ action: 'find', doc_id, pattern: 'STRAẞE', case_sensitive: true })
  assert.match(exact, /No matches/)
})

test('read pagination resumes without splitting an emoji and preserves the inclusive range end', async () => {
  const prefix = 'match one '.repeat(4)
  const { call } = setup([userEvent(0, `${prefix}😀 exact tail`), userEvent(1, 'not in range')], { maxRangeChars: 45 })
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const read = await call({ action: 'read_range', doc_id, start: 2, end: 2 })
  assert.equal(/^2: (.*)…$/m.exec(read)?.[1], prefix)
  const next = await call(cursorArgs(read, 'Read more'))
  assert.equal(docId(next), doc_id)
  assert.match(next, /^2: 😀 exact tail$/m)
  assert.doesNotMatch(next, /Read more:|^3:|not in range/m)
})

test('find and outline cursors keep the document, filters and page size', async () => {
  const { call } = setup([
    userEvent(0, 'match one'), userEvent(1, 'match two'), userEvent(2, 'MATCH excluded'), userEvent(3, 'match three'),
  ])
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const match = await call({ action: 'find', doc_id, pattern: 'match', case_sensitive: true, limit: 1 })
  assert.match(match, /^L2 seq=0: match one$/m)
  const next = await call(cursorArgs(match, '2 more matching lines'))
  assert.match(next, /^L4 seq=1: match two$/m)
  assert.doesNotMatch(next, /match one|MATCH excluded|match three/)
  const last = await call(cursorArgs(next, '1 more matching line'))
  assert.match(last, /^L8 seq=3: match three$/m)
  assert.doesNotMatch(last, /more matching line/)

  const outline = await call({ action: 'outline', doc_id, limit: 1 })
  assert.match(outline, /^L1 seq=0 user current: match one$/m)
  assert.doesNotMatch(outline, /seq=[123]/)
  const nextOutline = await call(cursorArgs(outline, 'More outline items'))
  assert.match(nextOutline, /^L3 seq=1 user current: match two$/m)
  assert.doesNotMatch(nextOutline, /seq=[023]/)
})

test('list cursors keep the metadata filter, page size and detail', async () => {
  const cachedTitles = new Map([
    ['a', 'Shared title a'], ['b', 'Unrelated title'], ['c', 'Shared title c'], ['d', 'Shared title d'],
  ])
  const persisted = new Map([...cachedTitles.keys()].map(id => [id, { header: sessionHeader(id), events: [] }]))
  const { call } = setup([], {}, { persisted, cachedTitles })
  const list = await call({ action: 'list', pattern: 'shared title', limit: 1, response_length: 'medium' })
  assert.match(list, /^1\. a \| title="Shared title a" \| persisted \| created=/m)
  assert.doesNotMatch(list, /^2\./m)
  const next = await call(cursorArgs(list, 'More sessions'))
  assert.match(next, /^2\. c \| title="Shared title c" \| persisted \| created=/m)
  assert.doesNotMatch(next, /^3\.|Unrelated title/m)
  const last = await call(cursorArgs(next, 'More sessions'))
  assert.match(last, /^3\. d \| title="Shared title d" \| persisted \| created=/m)
  assert.doesNotMatch(last, /More sessions:/)
  assert.match(last, /^Full history: call open with .*"session_id":"<id>".*; checkpoints: call open with .*"scope":"compact".*\(replace <id> with a session id from this list\)\.$/m)
})

test('list resumes after the last sort key and reads only page titles without a filter', async () => {
  const cachedTitles = new Map([['a', 'match A'], ['b', 'match B'], ['c', 'match C']])
  const persisted = new Map([...cachedTitles.keys()].map(id => [id, { header: sessionHeader(id), events: [] }]))
  const { ctx, call } = setup([], {}, { persisted, cachedTitles })
  const reads = []
  const get = ctx.sessionProjections.getProjectionsFromCache
  ctx.sessionProjections.getProjectionsFromCache = header => { reads.push(header.id); return get(header) }
  const list = { action: 'list', limit: 1 }
  const first = await call(list)
  assert.match(first, /1\. a /)
  assert.deepEqual(reads, ['a'])
  const newer = sessionHeader('newer')
  newer.createdAt += 1
  persisted.set(newer.id, { header: newer, events: [] })
  assert.match(await call(cursorArgs(first, 'More sessions')), /^\d+\. b /m)
  assert.deepEqual(reads, ['a', 'b'])

  const filtered = await call({ ...list, pattern: 'match' })
  cachedTitles.set('a', 'renamed')
  const second = await call(cursorArgs(filtered, 'More sessions'))
  assert.match(second, /^\d+\. b /m)
  persisted.delete('b')
  const last = await call(cursorArgs(second, 'More sessions'))
  assert.match(last, /^\d+\. c /m)
  assert.doesNotMatch(last, /More sessions:/)
})

test('find returns a directly readable hit on long lines and skips historical recall output', async () => {
  const { call } = setup([
    userEvent(0, `${'x'.repeat(9_500)}needle source`),
    assistantEvent(1, [{ type: 'tool-call', id: 'old-recall', name: 'session_recall', arguments: '{"pattern":"needle"}' }]),
    toolCallEvent(2, 'old-recall', 'session_recall', '{}'),
    toolResultEvent(3, 'old-recall', ['needle repeated in old recall output'], { sourceEventSeqs: [2] }),
    { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3] } },
    toolResultEvent(5, 'old-recall', ['needle repeated in pruned recall output'], {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3],
    }),
    toolCallEvent(6, 'old-recall', 'read', '{}'), // reused id must not change the old result's attribution
    toolResultEvent(7, 'old-recall', ['different tool evidence'], { sourceEventSeqs: [6] }),
  ])
  const empty = await call({ action: 'open' })
  assert.match(empty, /No renderable events/)
  const miss = await call({ action: 'open', pattern: 'needle' })
  assert.match(miss, /Search all history:/)
  assert.doesNotMatch(miss, /Read full history:/)
  const doc_id = docId(await call(cursorArgs(empty, 'Read full history')))
  const hit = await call({ action: 'find', doc_id, pattern: 'needle', response_length: 'medium' })
  assert.match(hit, /Found 1 match in 1 line/)
  assert.match(hit, /^L2 seq=0 char_offset=9500: .*needle source$/m)
  const read = await call(cursorArgs(hit, 'Read hit'))
  assert.equal(docId(read), doc_id)
  assert.match(read, /^2: needle source$/m)
  assert.doesNotMatch(read, /different tool evidence|Read more:/)
  const text = await call({ action: 'read_range', doc_id, start: 3 })
  assert.match(text, /different tool evidence/)
  assert.doesNotMatch(text, /session_recall|repeated/)
})

test('direct and cursor follow-ups revalidate their targets when the target disappears', async () => {
  const same = { header: sessionHeader('target'), events: [userEvent(0, `prior evidence ${'x'.repeat(1_100)}`)] }
  const persisted = new Map([['target', same]])
  const { call } = setup([], { maxDocumentChars: 1_000, openPreviewLines: 1 }, { persisted })
  const request = { action: 'open', session_id: 'target' }
  for (const action of ['outline', 'find', 'read_range']) {
    const doc_id = docId(await call(request))
    persisted.delete('target')
    const args = { action, doc_id, ...(action === 'find' ? { pattern: 'prior' } : {}) }
    await assert.rejects(call(args), /not found or not accessible/)
    await assert.rejects(call({ action: 'outline', doc_id }), /unknown doc_id/)
    persisted.set('target', same)
  }
  const opened = await call(request)
  const cached = cursorArgs(opened, 'Read more')
  const nextWindow = cursorArgs(opened, 'More history')
  persisted.delete('target')
  await assert.rejects(call(nextWindow), /not found or not accessible/)
  await assert.rejects(call(cached), /not found or not accessible/)
  await assert.rejects(call(cached), /unknown or expired cursor/i)
  await assert.rejects(call({ action: 'outline', doc_id: docId(opened) }), /unknown doc_id/)
})

test('open checks the selected cold source header before attempting to read its events', async () => {
  const { call, ctx } = setup([])
  const checked = sessionHeader('target')
  const foreign = sessionHeader('wrong-id', '/workspace/beta')
  const operations = []
  ctx.sessionPersistence.stat = async () => ({ header: checked })
  ctx.sessionPersistence.open = async (id, access) => {
    operations.push(['open', id, access])
    return {
      header: foreign,
      async read() { operations.push(['read']); return { events: [] } },
      async close() { operations.push(['close']) },
    }
  }
  const args = { action: 'open', session_id: 'target' }
  const inaccessible = { message: 'Session "target" is not found or not accessible.' }
  await assert.rejects(call(args), inaccessible)
  assert.deepEqual(operations, [['open', 'target', 'read'], ['close']])

  operations.length = 0
  ctx.sessionPersistence.stat = async () => ({ header: checked })
  ctx.sessionPersistence.open = async () => {
    throw Object.assign(new Error('missing from storage'), { name: 'SessionPersistenceNotFoundError' })
  }
  await assert.rejects(call(args), inaccessible)
})
