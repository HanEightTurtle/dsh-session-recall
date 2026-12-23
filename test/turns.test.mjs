import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'
import { SessionRecallRuntime } from '../lib/runtime.js'
import {
  appendNativeCompaction, assistantEvent, createCtx, fakeAgent, FakeSession, internalCursor, sessionHeader,
  SIGNAL, toolResultEvent, userEvent,
} from './helpers.mjs'

function setup(events, options = {}) {
  const session = new FakeSession(sessionHeader('caller'), events)
  const runtime = new SessionRecallRuntime(createCtx({ liveSessions: [session] }), resolveConfig(options))
  const agent = fakeAgent(session)
  return { session, runtime, agent, call: args => runtime.execute(agent, args, SIGNAL) }
}

const begin = (seq, turn) => ({ seq, type: 'turn/start', data: { turn } })
const end = (seq, turn, kind = 'completed') => ({ seq, type: 'turn/end', data: { turn, reason: { kind } } })
const tool = (id, args) => ({ type: 'tool-call', id, name: 'read', arguments: args })

function reply(seq, turn, blocks, data = {}) {
  const event = assistantEvent(seq, blocks)
  return { ...event, data: { ...event.data, ...data, turn } }
}

function docId(result) {
  const id = /^doc_id=(s\d+)/m.exec(result)?.[1]
  assert.ok(id, result)
  return id
}

function cursorArgs(result, label) {
  const prefix = `${label}: `
  const json = label === undefined
    ? /\((\{"cursor":"c[^"]+"\})\)/.exec(result)?.[1]
    : result?.split('\n').map(line => line.trimStart()).find(line => line.startsWith(prefix))?.slice(prefix.length)
  assert.match(json ?? '', /^\{"cursor":"c[^"]+"\}$/, `missing ${label ?? 'preview'} cursor in:\n${result}`)
  return JSON.parse(json)
}

test('turn outline uses native boundaries and settled text, with directly readable Q/A positions', async () => {
  const { call } = setup([
    begin(0, 1), userEvent(1, 'original question'),
    reply(2, 1, ['intermediate progress']), userEvent(3, 'steering question'),
    reply(4, 1, [tool('answer-call', 'not the answer'), { type: 'reasoning', text: 'not public text' }, 'completed answer\nsecond line']),
    { seq: 5, type: 'step/end', data: { turn: 1, step: 1 } }, end(6, 1),
    begin(7, 2), userEvent(8, 'aborted question'), reply(9, 2, ['aborted draft']), end(10, 2, 'aborted'),
    begin(11, 3), userEvent(12, 'unfinished question'), reply(13, 3, ['still drafting']),
  ], { includeReasoning: true })
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const args = { action: 'outline', doc_id }
  const outline = await call({ ...args, group_by: 'turn' })
  assert.match(outline, /Turn outline \(3 visible turns/)
  assert.match(outline, /Turn 1 turn_seq=0 first_line=L1 \(completed\)/)
  assert.match(outline, /Turn 2 turn_seq=7 .*\(aborted\)/)
  assert.match(outline, /Turn 3 turn_seq=11 .*\(unfinished\)/)
  assert.doesNotMatch(outline, /steering question|intermediate progress|not the answer|not public text|aborted draft|still drafting/)
  const question = /^  Prompt L\d+ seq=1 .*: original question$/m.exec(outline)?.[0]
  const answer = /^  Answer L\d+ seq=4 .*: completed answer$/m.exec(outline)?.[0]
  assert.match(await call(cursorArgs(question)), /\d+: original question$/m)
  const quoted = await call(cursorArgs(answer))
  assert.match(quoted, /\d+: completed answer\n\d+: second line$/m)
  assert.doesNotMatch(quoted, /tool_call|not public text|Read more:/)
  assert.equal((outline.match(/^  Answer /gm) ?? []).length, 1)
  const aborted = await call({ action: 'find', doc_id, group_by: 'turn', pattern: 'aborted draft' })
  assert.match(aborted, /assistant=1/)
  assert.doesNotMatch(aborted, /answer=|  Answer /)

  const old = await call(args)
  assert.match(old, /Outline \(\d+ events/)
  await assert.rejects(call({ ...args, group_by: 'default' }), /group_by must be "turn"/)
  await assert.rejects(call({ ...args, group_by: 'role' }), /group_by must be "turn"/)
})

test('grouped find counts literal role hits, pages whole groups, and preserves UTF-16 read cursors', async () => {
  const { call } = setup([
    begin(0, 1), userEvent(1, 'Needle question'),
    reply(2, 1, ['working', tool('scan', '{"term":"Needle"}')]),
    toolResultEvent(3, 'scan', ['🧪 Needle Needle\nlog sibling', 'Needle another']),
    reply(4, 1, [tool('other-scan', 'Needle arg'), '  Needle settled']), end(5, 1),
    userEvent(6, 'Needle loose'),
    begin(7, 2), userEvent(8, 'Needle followup'), reply(9, 2, ['needle lowercase only']), end(10, 2),
  ])
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const query = {
    action: 'find', doc_id, group_by: 'turn', pattern: 'Needle', case_sensitive: true, limit: 1, response_length: 'medium',
  }
  const first = await call(query)
  assert.match(first, /Found 9 matches in 8 lines .*\(2 turns, 1 outside-turn event\)/)
  assert.match(first, /Turn 1 turn_seq=0/)
  assert.match(first, /Hits: 7 in 6 lines \(answer=1, prompt=1, tool_result=3, tool_call=2\)/)
  assert.doesNotMatch(first, /^Outside turn:|^Turn 2/m)
  const evidence = /^  tool_result L\d+ seq=3 char_offset=3: .*\n    (Read hit: .*)$/m.exec(first)?.[1]
  const excerpt = await call(cursorArgs(evidence, 'Read hit'))
  assert.match(excerpt, /\d+: Needle Needle\n\d+: log sibling\n\d+: Needle another$/m)
  assert.doesNotMatch(excerpt, /🧪|settled|Read more:/)
  const second = await call(cursorArgs(first, 'More matching groups'))
  assert.match(second, /^Outside turn: L\d+ seq=6 user current/m)
  assert.doesNotMatch(second, /^Turn /m)
  const third = await call(cursorArgs(second, 'More matching groups'))
  assert.match(third, /Turn 2 turn_seq=7/)
  assert.match(third, /Hits: 1 in 1 line \(prompt=1\)/)
  assert.match(third, /prompt L\d+ seq=8 char_offset=0: Needle followup/)
  assert.doesNotMatch(third, /More matching groups|^Turn 1|^Outside turn:/m)
  assert.match(await call({ ...query, pattern: 'missing punctuation?' }), /No matches in this document window/)

  const outline = await call({ action: 'outline', doc_id, group_by: 'turn', limit: 1, response_length: 'medium' })
  assert.match(outline, /Turn outline \(2 visible turns/)
  assert.doesNotMatch(outline, /Turn 2 turn_seq=7/)
  const moreTurns = await call(cursorArgs(outline, 'More turns'))
  assert.match(moreTurns, /Turn 2 turn_seq=7/)
  assert.doesNotMatch(moreTurns, /Turn 1 turn_seq=0|More turns:/)
  const plainQuery = { ...query }
  delete plainQuery.group_by
  const plain = await call(plainQuery)
  assert.match(plain, /L2 seq=1 char_offset=0: Needle question/)
  assert.doesNotMatch(plain, /turn_seq/)
  const nextLine = await call(cursorArgs(plain, '7 more matching lines'))
  assert.match(nextLine, /^L6 seq=2 char_offset=\d+: .*Needle/m)
  assert.doesNotMatch(nextLine, /Needle question|turn_seq/)
})

test('filtered, truncated and search-focused turn previews never substitute or leak absent text', async () => {
  const { runtime, agent, call } = setup([
    begin(0, 1), userEvent(1, 'QUESTION_NOT_VISIBLE_IN_FOCUS'), reply(2, 1, ['EARLIER_PROGRESS']),
    reply(3, 1, [tool('scan', 'ARGS_NOT_VISIBLE_IN_FOCUS'), `ANSWER_HEAD ${'x'.repeat(2_200)} 😀 FOCUS_HIT\nvisible ending`]),
    end(4, 1),
  ], { maxDocumentChars: 1_000 })
  const leading = await call({ action: 'open', session_id: 'current' })
  const continuation = await call(cursorArgs(leading, 'More history'))
  assert.notEqual(docId(continuation), docId(leading))
  assert.match(continuation, /\[seq=3 assistant current\]/)
  assert.doesNotMatch(continuation, /QUESTION_NOT_VISIBLE_IN_FOCUS|EARLIER_PROGRESS/)
  const preview = await call({ action: 'outline', doc_id: docId(leading), group_by: 'turn' })
  assert.match(preview, /\(completed, partial\)/)
  assert.match(preview, /Prompt .*QUESTION_NOT_VISIBLE_IN_FOCUS/)
  assert.doesNotMatch(preview, /  Answer |EARLIER_PROGRESS|ANSWER_HEAD/)

  const middle = await call(internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', seq_from: 2, seq_to: 2,
  }))
  const partial = await call({ action: 'outline', doc_id: docId(middle), group_by: 'turn' })
  assert.match(partial, /Turn 1 turn_seq=0 .*\(completed, partial\)/)
  assert.doesNotMatch(partial, /Prompt |Answer |QUESTION_NOT_VISIBLE|FOCUS_HIT/)

  const focus = await call({ action: 'open', session_id: 'current', pattern: 'FOCUS_HIT' })
  const query = { doc_id: docId(focus), group_by: 'turn' }
  const outline = await call({ ...query, action: 'outline' })
  assert.match(outline, /\(completed, partial\)/)
  assert.match(outline, /Answer L2 seq=3 .*FOCUS_HIT/)
  assert.doesNotMatch(outline, /Prompt |QUESTION_NOT_VISIBLE|ANSWER_HEAD|ARGS_NOT_VISIBLE|EARLIER_PROGRESS/)
  const answer = await call(cursorArgs(outline))
  assert.match(answer, /Read doc_id=s\d+ lines 2-3 of \d+/)
  assert.match(answer, /^2: .*FOCUS_HIT\n3: visible ending$/m)
  assert.doesNotMatch(answer, /ANSWER_HEAD|ARGS_NOT_VISIBLE|Read more:/)
  const search = await call({ ...query, action: 'find', pattern: 'FOCUS_HIT', case_sensitive: true })
  assert.match(search, /answer L2 seq=3: .*FOCUS_HIT/)
  assert.match(await call(cursorArgs(search, 'Read hit')), /^2: FOCUS_HIT\n3: visible ending$/m)
})

test('native prune replacements belong to the original turn; checkpoints remain outside turns', async () => {
  const events = [
    begin(0, 1), userEvent(1, 'old question'), reply(2, 1, [tool('scan', '{}')]),
    toolResultEvent(3, 'scan', ['Needle original']), reply(4, 1, ['old answer']), end(5, 1),
    begin(6, 2), userEvent(7, 'new question'),
    { seq: 8, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 } } },
    toolResultEvent(9, 'scan', ['Needle shortened'], {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3],
    }),
    reply(10, 2, ['Needle new answer']), end(11, 2),
  ]
  const { summaryEvent } = appendNativeCompaction(events, {
    startSeq: 1, endSeq: 4, shadowedSeqs: [1, 2, 9, 4], summaryText: 'Needle checkpoint',
  })
  const { runtime, agent, call } = setup(events)
  const compact = await call({ action: 'open' })
  assert.match(compact, /Checkpoints \(1, newest first\)/)
  const doc_id = docId(compact)
  assert.match(await call({ action: 'outline', doc_id }), /Checkpoints \(1, newest first\)/)
  const turns = await call({ action: 'outline', doc_id, group_by: 'turn' })
  assert.match(turns, /Turn 1 turn_seq=0 .*\(completed\)/)
  assert.doesNotMatch(turns, /Turn 2|Needle checkpoint/)
  const grouped = await call({ action: 'find', group_by: 'turn', doc_id, pattern: 'Needle' })
  assert.match(grouped, /Found 3 matches in 3 lines .*\(1 turn, 1 outside-turn event\)/)
  assert.match(grouped, /Hits: 2 in 2 lines \(tool_result=2\)/)
  assert.match(grouped, new RegExp(`Outside turn: L\\d+ seq=${summaryEvent.seq} checkpoint`))
  const shortened = await call(internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', seq_from: 9, seq_to: 9,
  }))
  const replacement = await call({ action: 'find', group_by: 'turn', doc_id: docId(shortened), pattern: 'shortened' })
  assert.match(replacement, /Turn 1 turn_seq=0 .*\(completed, partial\)/)
  assert.match(replacement, /tool_result L2 seq=9: Needle shortened/)
  assert.match(await call(cursorArgs(replacement, 'Read hit')), /^2: shortened$/m)
  assert.doesNotMatch(replacement, /Turn 2|^Outside turn:|^  Prompt|^  Answer/m)
  const summary = await call(internalCursor(runtime, agent, {
    action: 'open', checkpoint_seq: summaryEvent.seq, seq_from: summaryEvent.seq,
  }))
  assert.match(await call({ action: 'outline', group_by: 'turn', doc_id: docId(summary) }), /No native turns represented/)
})

test('a late prune rewrite outside the window marks its original turn partial', async () => {
  const events = [
    begin(0, 1), userEvent(1, 'old question'), reply(2, 1, [tool('scan', '{}')]),
    toolResultEvent(3, 'scan', ['original output']), reply(4, 1, ['old answer']), end(5, 1),
    begin(6, 2), userEvent(7, 'new question'),
    { seq: 8, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3] } },
    toolResultEvent(9, 'scan', ['shortened output'], {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3],
    }),
    reply(10, 2, ['new answer']), end(11, 2),
  ]
  const { runtime, agent, call } = setup(events)
  const windowed = await call(internalCursor(runtime, agent, {
    action: 'open', session_id: 'current', seq_from: 0, seq_to: 5, response_length: 'long',
  }))
  const windowedOutline = await call({ action: 'outline', group_by: 'turn', doc_id: docId(windowed) })
  assert.match(windowedOutline, /Turn 1 turn_seq=0 .*\(completed, partial\)/)
  const full = await call({ action: 'open', session_id: 'current', response_length: 'long' })
  const fullOutline = await call({ action: 'outline', group_by: 'turn', doc_id: docId(full) })
  assert.match(fullOutline, /Turn 1 turn_seq=0 .*\(completed\)/)
})

test('grouped find avoids duplicate previews and treats event headers as other', async () => {
  const simple = setup([
    begin(0, 1), userEvent(1, 'Needle question'), reply(2, 1, ['Needle answer']), end(3, 1),
  ])
  const simpleId = docId(await simple.call({ action: 'open', session_id: 'current', response_length: 'long' }))
  const found = await simple.call({
    action: 'find', doc_id: simpleId, group_by: 'turn', pattern: 'Needle', case_sensitive: true,
  })
  assert.match(found, /Hits: 2 in 2 lines \(answer=1, prompt=1\)/)
  assert.doesNotMatch(found, /^  Prompt |^  Answer /m)
  assert.equal((found.match(/Needle question/g) ?? []).length, 1)
  assert.equal((found.match(/Needle answer/g) ?? []).length, 1)

  const withTool = setup([
    begin(0, 1), userEvent(1, 'question'), reply(2, 1, [tool('scan', '{}')]),
    toolResultEvent(3, 'scan', ['result body']), end(4, 1),
  ])
  const toolId = docId(await withTool.call({ action: 'open', session_id: 'current', response_length: 'long' }))
  const headerHit = await withTool.call({
    action: 'find', doc_id: toolId, group_by: 'turn', pattern: 'tool_result', case_sensitive: true,
  })
  assert.match(headerHit, /\(other=1\)/)
  assert.doesNotMatch(headerHit, /tool_result=1/)
})

test('turns span seed markers but stop at the current step cutoff', async () => {
  const { call, session } = setup([
    begin(0, 7), userEvent(1, 'inherited question'), reply(2, 7, ['inherited draft']),
    { seq: 3, type: 'session/end-seed', data: {} }, end(4, 7, 'forked'),
    begin(5, 8), userEvent(6, 'active question'), { seq: 7, type: 'step/start', data: { turn: 8, step: 1 } },
    reply(8, 8, ['CURRENT STEP NOT VISIBLE']),
  ])
  session.firstLiveSeq = 4
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const outline = await call({ action: 'outline', group_by: 'turn', doc_id })
  assert.match(outline, /Turn 7 turn_seq=0 .*\(forked\)/)
  assert.match(outline, /Turn 8 turn_seq=5 .*\(unfinished\)/)
  assert.match(outline, /Prompt .*active question/)
  assert.doesNotMatch(outline, /Answer |CURRENT STEP NOT VISIBLE|inherited draft/)
  assert.match(await call({ action: 'find', group_by: 'turn', doc_id, pattern: 'CURRENT STEP' }), /No matches/)
})

test('attachment-only first prompts are not replaced by steering; interrupted text is not an answer', async () => {
  const picture = userEvent(1, '')
  picture.data.content = [{ type: 'image', attachment: {} }]
  const { call } = setup([
    begin(0, 1), picture, userEvent(2, 'later steering'),
    reply(3, 1, ['earlier draft']), reply(4, 1, ['truncated text'], { interrupted: true }), end(5, 1),
  ])
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const outline = await call({ action: 'outline', group_by: 'turn', doc_id })
  assert.match(outline, /Prompt L2 seq=1 .*: \[image omitted\]/)
  assert.doesNotMatch(outline, /later steering|  Answer |earlier draft|truncated text/)
})

test('a completed turn with a reasoning-only closing message does not promote old progress', async () => {
  const { call } = setup([
    begin(0, 1), userEvent(1, 'question'), reply(2, 1, ['only progress', tool('call', '{}')]),
    toolResultEvent(3, 'call', ['tool output']), reply(4, 1, [{ type: 'reasoning', text: 'only reasoning' }]), end(5, 1),
  ])
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const saved = await call({ action: 'outline', group_by: 'turn', doc_id })
  assert.match(saved, /\(completed\)/)
  assert.doesNotMatch(saved, /Answer |only progress|only reasoning/)
  const matches = await call({ action: 'find', group_by: 'turn', doc_id, pattern: 'only progress' })
  assert.match(matches, /\(assistant=1\)/)
})

test('a visible system replacement is grouped with the turn that issued the update', async () => {
  const system = (seq, turn, text, surfaceOp) => ({
    seq, type: 'system/message', surfaceOp,
    data: { turn, step: 1, message: { content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
  })
  const { call } = setup([
    begin(0, 1), userEvent(1, 'first question'), system(2, 1, 'original instructions', 'append'),
    reply(3, 1, ['first answer']), end(4, 1),
    begin(5, 2), userEvent(6, 'another question'),
    system(7, 2, 'reset instructions', { op: 'replace', startSeq: 2, endSeq: 2 }),
    reply(8, 2, ['another answer']), end(9, 2),
  ], { includeInstructions: true })
  const doc_id = docId(await call({ action: 'open', session_id: 'current' }))
  const found = await call({ action: 'find', group_by: 'turn', doc_id, pattern: 'reset instructions' })
  assert.match(found, /Turn 2 turn_seq=5 .*\(completed\)/)
  assert.match(found, /other L\d+ seq=7/)
  assert.doesNotMatch(found, /^Turn 1|^Outside turn:/m)
})
