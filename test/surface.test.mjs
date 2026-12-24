import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendNativeCompaction,
  assistantEvent,
  toolCallEvent,
  toolResultEvent,
  userEvent,
} from './helpers.mjs'
import { nativeCompactionSummarySeq, replaySessionSurface } from '../lib/surface.js'
import { collectToolNames, renderEvent } from '../lib/render.js'

function baseEvents() {
  const events = [
    userEvent(0, 'hello'),
    assistantEvent(1, ['answer']),
    toolCallEvent(2, 'call-1', 'read', '{"path":"a"}'),
    toolResultEvent(3, 'call-1', ['full result']),
  ]
  // Prune replacement at seq 5 shadows seq 3; it must not count as compaction.
  events.push(
    {
      seq: 4,
      time: 1_700_000_004_000,
      type: 'compaction/prune',
      data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 2 },
    },
    toolResultEvent(5, 'call-1', ['pruned result'], {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
      sourceEventSeqs: [3],
    }),
    assistantEvent(6, ['tail']),
  )
  const compaction = appendNativeCompaction(events, {
    startSeq: 0,
    endSeq: 5,
    shadowedSeqs: [0, 1, 5],
  })
  events.push(userEvent(11, 'after'))
  return { events, compaction }
}

test('replay separates native compaction from prune and tracks current surface', () => {
  const { events, compaction } = baseEvents()
  const replay = replaySessionSurface(events)
  assert.deepEqual([...replay.compactShadowed].sort((a, b) => a - b), [0, 1, 5])
  assert.equal(replay.compactions.length, 1)
  assert.equal(replay.compactions[0].replacementSeq, compaction.replacement.seq)
  assert.equal(replay.compactions[0].summarySeq, compaction.summaryEvent.seq)
  assert.deepEqual(replay.compactions[0].shadowedSeqs, [0, 1, 5])
  assert.equal(replay.status.get(0), 'shadowed')
  assert.equal(replay.status.get(5), 'shadowed')
  assert.equal(replay.status.get(compaction.replacement.seq), 'current')
  assert.equal(replay.status.get(6), 'current')
  assert.equal(replay.status.get(11), 'current')
  assert.equal(replay.status.get(3), 'shadowed')
  assert.equal(replay.compactShadowed.has(3), false)
})

test('opaque metadata on ignorable extension records never changes the surface', () => {
  const extension = (seq, surfaceOp) => ({
    seq, time: seq, type: 'plugin:fixture/metadata', ignorable: true, data: {}, surfaceOp,
  })
  const events = [
    userEvent(0, 'original'),
    extension(1, 'extension-local'),
    extension(2, 'append'),
    extension(3, { op: 'replace', startSeq: 0, endSeq: 0 }),
    userEvent(4, 'retained'),
  ]
  const { replacement } = appendNativeCompaction(events, { startSeq: 0, endSeq: 0, shadowedSeqs: [0] })
  const replay = replaySessionSurface(events)
  assert.deepEqual([...replay.status], [[0, 'shadowed'], [4, 'current'], [replacement.seq, 'current']])
  assert.deepEqual(replay.compactions[0].shadowedSeqs, [0])
})

test('nested compaction includes the older checkpoint node but not its own shadowed set', () => {
  const { events, compaction } = baseEvents()
  const second = appendNativeCompaction(events, {
    startSeq: compaction.replacement.seq,
    endSeq: compaction.replacement.seq,
    shadowedSeqs: [compaction.replacement.seq],
  })
  const replay = replaySessionSurface(events)
  assert.deepEqual(
    [...replay.compactShadowed].sort((a, b) => a - b),
    [0, 1, 5, compaction.replacement.seq],
  )
  assert.equal(replay.compactions.length, 2)
  assert.equal(second.replacement.seq, replay.compactions[1].replacementSeq)
})

test('non-native replacement and checkpoint marker without a matching summary are not compact', () => {
  const events = [
    userEvent(0, 'a'),
    {
      seq: 1,
      time: 1_700_000_001_000,
      type: 'user/message',
      data: {
        id: 'manual-1',
        role: 'user',
        content: [{ type: 'text', text: 'manual summary' }],
        source: { kind: 'manual-fold' },
      },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
      sourceEventSeqs: [0],
    },
    {
      seq: 2,
      time: 1_700_000_002_000,
      type: 'user/message',
      data: {
        id: 'checkpoint-2',
        role: 'user',
        content: [{ type: 'text', text: 'orphan checkpoint' }],
        source: { kind: 'compact-checkpoint', compactionId: 'missing' },
      },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      sourceEventSeqs: [1],
    },
  ]
  const replay = replaySessionSurface(events)
  assert.equal(replay.compactShadowed.size, 0)
  assert.equal(replay.compactions.length, 0)
  assert.equal(replay.status.get(0), 'shadowed')
  assert.equal(replay.status.get(1), 'shadowed')
  assert.equal(replay.status.get(2), 'current')
  assert.equal(nativeCompactionSummarySeq(events[1], new Map()), null)
})

test('replay throws on a replacement range outside the current surface', () => {
  const events = [
    userEvent(0, 'a'),
    {
      seq: 1,
      time: 1,
      type: 'user/message',
      data: { content: [], source: { kind: 'compact-checkpoint', compactionId: 'x' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 9 },
      sourceEventSeqs: [0],
    },
  ]
  assert.throws(() => replaySessionSurface(events), error =>
    error.code === 'SESSION_REPLAY_INVALID' && /invalid surface replacement/.test(error.message))
})

test('render skips reasoning and instructions by default and keeps tool evidence', () => {
  const events = [
    userEvent(0, 'hello', { source: { kind: 'compact-checkpoint', compactionId: 'c1' } }),
    assistantEvent(1, [
      { type: 'reasoning', text: 'private thought' },
      { type: 'text', text: 'visible answer' },
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a"}' },
      { type: 'image', attachment: { id: 'img' } },
    ]),
    toolResultEvent(2, 'call-1', ['result text', { type: 'image', attachment: { id: 'img2' } }], {
      error: { name: 'ToolError', code: 'E_FAIL' },
    }),
    {
      seq: 3,
      time: 1,
      type: 'system/message',
      data: { turn: 1, step: 1, message: { id: 's', role: 'system', content: [{ type: 'text', text: 'system text' }], source: { kind: 'system-prompt' } } },
    },
  ]
  const toolNames = collectToolNames(events)
  assert.deepEqual(toolNames.get('call-1'), [{ seq: 1, name: 'read' }])
  const options = { toolNames, includeReasoning: false, includeInstructions: false }
  const user = renderEvent(events[0], 'compact', options)
  assert.equal(user.header, '[seq=0 user source=compact-checkpoint compact]')
  assert.deepEqual(user.body, ['hello'])
  const assistant = renderEvent(events[1], 'compact', options)
  assert.equal(assistant.header, '[seq=1 assistant compact]')
  assert.deepEqual(assistant.body, [
    'visible answer',
    '[tool_call read]',
    '{"path":"a"}',
    '[image omitted]',
  ])
  const result = renderEvent(events[2], 'compact', options)
  assert.equal(result.header, '[seq=2 tool_result name=read error compact]')
  assert.deepEqual(result.body, ['result text', '[image omitted]'])
  assert.equal(renderEvent(events[3], 'compact', options), null)

  const withDetails = { toolNames, includeReasoning: true, includeInstructions: true }
  const detailedAssistant = renderEvent(events[1], 'compact', withDetails)
  assert.deepEqual(detailedAssistant.body, [
    '[reasoning]',
    'private thought',
    'visible answer',
    '[tool_call read]',
    '{"path":"a"}',
    '[image omitted]',
  ])
  const system = renderEvent(events[3], 'current', withDetails)
  assert.equal(system.header, '[seq=3 system current]')
  assert.deepEqual(system.body, ['system text'])
})

test('empty and unimportant events render to null', () => {
  const events = [
    assistantEvent(0, [{ type: 'reasoning', text: 'only thought' }]),
    userEvent(1, 'plain text'),
    userEvent(2, 'time reminder', { source: { kind: 'time-context' } }),
  ]
  const toolNames = new Map()
  assert.equal(renderEvent(events[0], 'compact', { toolNames, includeReasoning: false, includeInstructions: false }), null)
  const user = renderEvent(events[1], 'compact', { toolNames, includeReasoning: false, includeInstructions: false })
  assert.equal(user.header, '[seq=1 user compact]')
  assert.equal(renderEvent(events[2], 'compact', { toolNames, includeReasoning: false, includeInstructions: false }), null)
  const withInstructions = renderEvent(events[2], 'compact', { toolNames, includeReasoning: false, includeInstructions: true })
  assert.equal(withInstructions.header, '[seq=2 user source=time-context compact]')
})

test('a reused call id does not relabel an older result without a source chain', () => {
  const events = [
    toolCallEvent(0, 'reused', 'session_recall', '{}'),
    toolResultEvent(1, 'reused', ['old recall output']),
    toolCallEvent(2, 'reused', 'read', '{}'),
    toolResultEvent(3, 'reused', ['new read output']),
  ]
  const options = {
    events, toolNames: collectToolNames(events), includeReasoning: false, includeInstructions: false,
  }
  assert.equal(renderEvent(events[1], 'current', options), null)
  const fresh = renderEvent(events[3], 'current', options)
  assert.equal(fresh.header, '[seq=3 tool_result name=read current]')
  assert.deepEqual(fresh.body, ['new read output'])
})

test('a later prune resolves a reused call id at the original result, not the rewrite', () => {
  for (const [original, later] of [['read', 'session_recall'], ['session_recall', 'read']]) {
    const events = [
      toolCallEvent(0, 'same', original, '{}'), toolResultEvent(1, 'same', ['original']),
      toolCallEvent(2, 'same', later, '{}'), toolResultEvent(3, 'same', ['unrelated']),
      { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: 1, end: 1 } } },
      toolResultEvent(5, 'same', ['shortened'], {
        sourceEventSeqs: [1], surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      }),
    ]
    const result = renderEvent(events[5], 'current', { events, toolNames: collectToolNames(events) })
    if (original === 'read') assert.equal(result?.header, '[seq=5 tool_result name=read current]')
    else assert.equal(result, null)
  }
})
