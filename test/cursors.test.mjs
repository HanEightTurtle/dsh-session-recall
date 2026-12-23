import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'
import { CursorStore } from '../lib/cursors.js'
import { SessionRecallRuntime } from '../lib/runtime.js'
import { createCtx, fakeAgent, FakeSession, sessionHeader, SIGNAL, userEvent } from './helpers.mjs'

function readCursor(result) {
  const link = /^Read more: (\{"cursor":"[^"]+"\})$/m.exec(result)?.[1]
  assert.ok(link, result)
  return JSON.parse(link)
}

test('cursor requests cannot be combined with other parameters or borrowed by another agent', async () => {
  const session = new FakeSession(sessionHeader('caller'), [userEvent(0, 'first\nsecond\nthird')])
  const agent = fakeAgent(session)
  const runtime = new SessionRecallRuntime(createCtx(), resolveConfig({ openPreviewLines: 2 }))
  const call = args => runtime.execute(agent, args, SIGNAL)
  const follow = readCursor(await call({ action: 'open', session_id: 'current' }))

  await assert.rejects(call({ ...follow, action: 'read_range' }), /Pass only the cursor/)
  await assert.rejects(call({ ...follow, end: 9 }), /Pass only the cursor/)
  await assert.rejects(call({ cursor: '' }), /Pass only the cursor/)
  await assert.rejects(call({}), /action must be one of/)
  await assert.rejects(runtime.execute(fakeAgent(session), follow, SIGNAL), /Unknown or expired cursor/)
  assert.match(await call(follow), /^3: second\n4: third$/m)

  agent.session = new FakeSession(sessionHeader('different'))
  await assert.rejects(call(follow), /Unknown or expired cursor/)
  agent.session = session
  const fresh = readCursor(await call({ action: 'open', session_id: 'current' }))
  assert.notEqual(fresh.cursor, follow.cursor)
  runtime.clear()
  await assert.rejects(call(fresh), /Unknown or expired cursor/)
})

test('cursor cache expires requests and bounds their number without dropping links from a full page', () => {
  const store = new CursorStore(resolveConfig({ maxFindMatches: 100 }))
  const agent = {}
  const documents = new Map()
  const { issue } = store.forCall(agent, 'caller', documents)
  const first = JSON.parse(issue({ action: 'list' })).cursor
  const page = Array.from({ length: 202 }, (_, i) => {
    const args = { action: 'read_range', start: i + 1 }
    return { cursor: JSON.parse(issue(args)).cursor, args }
  })
  const use = () => store.forCall(agent, 'caller', documents).resolve
  const resolve = use()
  assert.throws(() => resolve(first), /Unknown or expired cursor/)
  for (const { cursor, args } of page) assert.deepEqual(resolve(cursor), args)
  const expiring = page.at(-1).cursor
  store.byAgent.get(agent).get(expiring).createdAt -= store.ttlMs + 1
  assert.throws(() => use()(expiring), /Unknown or expired cursor/)
})
