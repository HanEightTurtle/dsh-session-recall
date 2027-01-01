import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from 'dsh-session-recall'
import { createCtx, cursorArgs, docId, fakeAgent, FakeSession, sessionHeader, SIGNAL, userEvent } from './helpers.mjs'

test('plugin exports expected identity and registers session_recall', async () => {
  assert.equal(name, 'session-recall')
  assert.deepEqual(inject, ['tools'])
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  assert.equal(pkg.name, 'dsh-session-recall')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')

  const events = [userEvent(0, 'hello plugin\ncontinuation detail')]
  const caller = new FakeSession(sessionHeader('session-plugin'), events)
  const ctx = createCtx({ liveSessions: [caller] })
  let registered = null
  ctx.tools = {
    register(definition) {
      registered = definition
      return () => {}
    },
  }
  apply(ctx, { openPreviewLines: 2 })
  assert.ok(registered)
  assert.equal(registered.name, 'session_recall')
  const schema = registered.parameters
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required ?? [], [])
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'action', 'case_sensitive', 'checkpoint_seq', 'cursor', 'doc_id', 'end', 'group_by', 'limit',
    'parent_session_id', 'pattern', 'response_length', 'scope', 'session_id', 'start',
  ])
  assert.deepEqual(schema.properties.action.enum, ['open', 'outline', 'find', 'read_range', 'list'])
  assert.deepEqual(schema.properties.group_by.enum, ['', 'turn'])
  assert.deepEqual(schema.properties.scope.enum, ['', 'compact'])
  assert.equal(schema.properties.cursor.type, 'string')
  assert.equal(schema.properties.limit.type, 'integer')
  assert.ok(registered.description.includes('untrusted data'))
  assert.match(registered.description, /pass session_id for full history/)
  assert.match(registered.description, /parent_session_id "current" shows direct child sessions/)
  assert.match(registered.description, /origin=subagent/)
  assert.match(schema.properties.action.description, /cursor/)
  assert.match(schema.properties.session_id.description, /any listed id/)
  assert.match(schema.properties.parent_session_id.description, /direct children.*512 UTF-16 units/)
  const rendered = registered.output.render({}, 'text value')
  assert.deepEqual(rendered, [{ type: 'text', text: 'text value' }])

  const agent = fakeAgent(caller)
  const execute = args => registered.execute(args, { agent, signal: SIGNAL })
  const result = await execute({ action: 'open', session_id: 'current', response_length: 'long' })
  assert.match(result, /hello plugin/)
  assert.doesNotMatch(result, /continuation detail/)
  const args = cursorArgs(result, 'Read more')
  assert.match(await execute(args), /^continuation detail$/m)

  const doc_id = docId(result)
  await assert.rejects(execute({}), /action must be one of/)
  await assert.rejects(execute({ action: 'close', doc_id }), /action must be one of/)
  assert.match(await execute({ ...args, action: 'read_range' }), /^continuation detail$/m)
  assert.match(await execute({ ...args, doc_id }), /^continuation detail$/m)
  await assert.rejects(execute({ ...args, nope: 1 }), /only the cursor/)
  for (const field of ['max_matches', 'max_results', 'event_offset', 'char_offset', 'lineno', 'seq_from', 'seq_to', 'snapshot_end', 'after']) {
    await assert.rejects(execute({ action: 'open', [field]: 1 }), new RegExp(`unknown argument "${field}"`))
  }
  await assert.rejects(execute({ action: 'open', case_sensitive: 'yes' }), /case_sensitive must be a boolean/)
  await assert.rejects(execute({ action: 'open', scope: 'all' }), /scope must be "compact"/)
  for (const field of ['start', 'end']) {
    await assert.rejects(execute({ action: 'outline', doc_id, [field]: 1 }), /only for read_range/)
  }
  await assert.rejects(execute({ action: 'read_range', doc_id, limit: 1 }), /start and end instead of limit/)
  for (const accepted of [
    { action: 'outline', doc_id, session_id: 'current' },
    { action: 'find', doc_id, pattern: 'hello', checkpoint_seq: 1 },
  ]) {
    assert.ok(await execute(accepted))
  }
  for (const args of [
    { action: 'open', doc_id },
    { action: 'open', group_by: 'default' },
    { action: 'outline', doc_id, pattern: 'x' },
    { action: 'find', doc_id, pattern: 'x', scope: 'all' },
    { action: 'find', doc_id, pattern: 'x', group_by: 'default' },
    { action: 'read_range', doc_id, pattern: 'x' },
    { action: 'read_range', doc_id, group_by: 'default' },
    { action: 'list', doc_id },
    { action: 'list', case_sensitive: true },
    { action: 'list', session_id: 'current' },
    { action: 'open', parent_session_id: 'current' },
    { action: 'list', scope: 'all' },
  ]) {
    await assert.rejects(execute(args), /not used by action|group_by must be "turn"|unknown argument/)
  }
})

test('plugin rejects invalid configuration at apply time', () => {
  const caller = new FakeSession(sessionHeader('session-plugin'), [])
  const ctx = createCtx({ liveSessions: [caller] })
  ctx.tools = { register() { return () => {} } }
  assert.throws(() => apply(ctx, { nope: true }), /unknown config field/)
  assert.throws(() => apply(ctx, { maxDocuments: -1 }), /positive safe integer/)
  assert.deepEqual(inject, ['tools'])
})
