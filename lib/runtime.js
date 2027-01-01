/** Per-agent document store and session_recall action dispatch. */

import { budgetsFor } from './config.js'
import {
  checkpointListHint,
  formatFind,
  formatList,
  formatOpen,
  formatOutline,
  formatReadRange,
  fullHistoryHint,
  optionalBoolean,
  optionalNonNegative,
  optionalPattern,
} from './actions.js'
import { CursorStore } from './cursors.js'
import { buildDocumentWindow } from './document.js'
import {
  assertTargetAccess,
  listSessions,
  loadCurrentSnapshot,
  loadSessionSnapshot,
  readSessionHeader,
  titleOfSession,
} from './source.js'
import { isValidParentId, MAX_PARENT_ID_LENGTH, oneLine, truncate } from './text.js'
import { SESSION_RECALL_PARAMETERS } from './tool.js'

const ACTIONS = new Set(SESSION_RECALL_PARAMETERS.properties.action.enum)
const ACTION_PARAMETERS = {
  open: new Set(['action', 'session_id', 'scope', 'checkpoint_seq', 'pattern', 'case_sensitive', 'limit', 'response_length']),
  outline: new Set(['action', 'doc_id', 'group_by', 'limit', 'response_length']),
  find: new Set(['action', 'doc_id', 'pattern', 'case_sensitive', 'group_by', 'limit', 'response_length']),
  read_range: new Set(['action', 'doc_id', 'start', 'end', 'response_length']),
  list: new Set(['action', 'pattern', 'parent_session_id', 'limit', 'response_length']),
}

// Some models echo every schema property with its empty/default value; treat
// those as omitted while keeping non-default unused or unknown fields rejected.
const EMPTY_DEFAULTS = {
  cursor: '',
  doc_id: '',
  session_id: '',
  parent_session_id: '',
  scope: '',
  group_by: '',
  pattern: '',
  checkpoint_seq: 0,
  start: 0,
  end: 0,
  limit: 0,
  case_sensitive: false,
}
const UNUSED_DEFAULTS = {
  scope: 'compact',
  group_by: 'turn',
  response_length: 'short',
}
const DOC_LOCAL_ACTIONS = new Set(['outline', 'find', 'read_range'])
const DOC_LOCAL_SOURCE_FIELDS = new Set(['session_id', 'scope', 'checkpoint_seq'])

function isEmptyDefault(key, value) {
  return Object.hasOwn(EMPTY_DEFAULTS, key) && EMPTY_DEFAULTS[key] === value
}

// Document-local actions are bound by doc_id; valid source selectors echoed
// from an earlier open call are ignored instead of failing the request.
function isIgnorableDocSourceArg(key, value) {
  if (key === 'session_id') return typeof value === 'string'
  if (key === 'scope') return value === 'compact'
  if (key === 'checkpoint_seq') return Number.isSafeInteger(value) && value >= 0
  return false
}

function validateRequest(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Provide an action or a cursor')
  }
  const request = {}
  for (const [key, value] of Object.entries(args)) {
    if (!isEmptyDefault(key, value)) request[key] = value
  }
  if (Object.hasOwn(request, 'cursor')) {
    const unknown = Object.keys(request).find(key => key !== 'cursor'
      && !Object.hasOwn(SESSION_RECALL_PARAMETERS.properties, key))
    if (typeof request.cursor !== 'string' || request.cursor.length === 0 || unknown !== undefined) {
      throw new Error('Pass only the cursor string returned by session_recall, without an action or other fields')
    }
    return { cursor: request.cursor }
  }
  if (!ACTIONS.has(request.action)) throw new Error(`action must be one of ${[...ACTIONS].join(', ')}, or pass a cursor alone`)
  for (const key of Object.keys(request)) {
    if (!Object.hasOwn(SESSION_RECALL_PARAMETERS.properties, key)) {
      throw new Error(`unknown argument ${JSON.stringify(key)}; use limit for page size and cursor for continuation`)
    }
  }
  const allowed = ACTION_PARAMETERS[request.action]
  for (const key of Object.keys(request)) {
    if (allowed.has(key)) continue
    if (DOC_LOCAL_ACTIONS.has(request.action) && DOC_LOCAL_SOURCE_FIELDS.has(key)
      && isIgnorableDocSourceArg(key, request[key])) {
      delete request[key]
      continue
    }
    if (Object.hasOwn(UNUSED_DEFAULTS, key) && request[key] === UNUSED_DEFAULTS[key]) {
      delete request[key]
      continue
    }
    if (key === 'start' || key === 'end') {
      throw new Error('start and end are only for read_range; follow a cursor to page other actions')
    }
    if (key === 'limit') throw new Error('Use start and end instead of limit for read_range')
    throw new Error(`argument ${JSON.stringify(key)} is not used by action ${JSON.stringify(request.action)}`)
  }
  if (Object.hasOwn(request, 'limit') && (!Number.isSafeInteger(request.limit) || request.limit < 1)) {
    throw new Error('limit must be a positive safe integer')
  }
  return request
}

function checkpointEntry(checkpoint, preview = '') {
  const { summarySeq, replacementSeq, startSeq, endSeq, shadowedSeqs } = checkpoint
  return { summarySeq, replacementSeq, startSeq, endSeq, sourceCount: shadowedSeqs.length, preview }
}

function availableCheckpointSeqs(compactions, responseLength) {
  const limit = responseLength === 'short' ? 3 : 10
  const shown = compactions.slice(-limit).reverse().map(item =>
    `seq=${item.summarySeq} replacement_seq=${item.replacementSeq}`)
  const remaining = compactions.length - shown.length
  if (remaining > 0) shown.push(`… (${remaining} more)`)
  return shown
}

function summaryPreview(summary) {
  const firstText = Array.isArray(summary) ? summary.find(block => block?.type === 'text')?.text : summary
  return typeof firstText === 'string' ? structuredClone(truncate(oneLine(firstText.slice(0, 240)), 80)) : ''
}

export class SessionRecallRuntime {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.documents = new WeakMap()
    this.cursors = new CursorStore(config)
    this.counter = 0
  }

  clear() {
    this.documents = new WeakMap()
    this.cursors.clear()
  }

  documentsFor(agent) {
    let documents = this.documents.get(agent)
    if (documents === undefined) {
      documents = new Map()
      this.documents.set(agent, documents)
    }
    return documents
  }

  sweep(documents) {
    const now = Date.now()
    for (const [id, doc] of documents) {
      if (now - doc.lastUsedAt > this.config.documentTtlMs) documents.delete(id)
    }
  }

  evictIfNeeded(documents) {
    while (documents.size >= this.config.maxDocuments) {
      let oldestId = null
      let oldestAt = Infinity
      for (const [id, doc] of documents) {
        if (doc.lastUsedAt < oldestAt) {
          oldestAt = doc.lastUsedAt
          oldestId = id
        }
      }
      if (oldestId === null) break
      documents.delete(oldestId)
    }
  }

  async execute(agent, rawArgs, signal) {
    signal?.throwIfAborted()
    if (!agent || !agent.session) {
      throw new Error('session_recall requires an agent-bound session')
    }
    const request = validateRequest(rawArgs)
    const documents = this.documentsFor(agent)
    this.sweep(documents)
    const caller = agent.session
    const { issue, resolve } = this.cursors.forCall(agent, caller.header?.id ?? caller.id, documents)
    const args = Object.hasOwn(request, 'cursor') ? resolve(request.cursor) : request
    const action = args.action
    if (action === 'open') return await this.open(agent, documents, args, signal, issue)
    if (action === 'list') return await this.list(agent, args, signal, issue)
    const docId = args.doc_id
    if (typeof docId !== 'string' || docId.trim().length === 0) {
      throw new Error('doc_id is required for this action')
    }
    const doc = documents.get(docId)
    if (doc === undefined) {
      if (/^session:\/\//u.test(docId)) {
        throw new Error(`doc_id ${JSON.stringify(docId)} is a session URL, not a document id; call open again and pass the returned doc_id (for example "s1")`)
      }
      throw new Error(`unknown doc_id ${JSON.stringify(docId)} (expired or evicted); call open again to get a new document`)
    }
    const budgets = budgetsFor(args.response_length, this.config)
    if (doc.targetSessionId !== caller.header?.id) {
      const target = await readSessionHeader(this.ctx, doc.targetSessionId, signal)
      signal?.throwIfAborted()
      try {
        assertTargetAccess(doc.targetSessionId, target?.header)
      } catch (error) {
        documents.delete(docId)
        throw error
      }
      if (documents.get(docId) !== doc) throw new Error(`unknown doc_id ${JSON.stringify(docId)}; call open again`)
    }
    doc.lastUsedAt = Date.now()
    switch (action) {
      case 'outline':
        return formatOutline(doc, args, budgets, issue)
      case 'find':
        return formatFind(doc, args, budgets, issue)
      case 'read_range':
        return formatReadRange(doc, args, budgets, issue)
      default:
        throw new Error(`unsupported action ${JSON.stringify(action)}`)
    }
  }

  async open(agent, documents, args, signal, issue) {
    const config = this.config
    const budgets = budgetsFor(args.response_length, config)
    if (args.session_id !== undefined && args.session_id !== null && typeof args.session_id !== 'string') {
      throw new Error('session_id must be a string')
    }
    const sessionArg = typeof args.session_id === 'string' ? args.session_id : undefined
    if (sessionArg !== undefined && sessionArg.trim().length === 0) {
      throw new Error('session_id must not be empty')
    }
    const scope = args.scope
    if (scope !== undefined && scope !== null && scope !== 'compact') {
      throw new Error('scope must be "compact" or ""')
    }
    const hasSessionId = sessionArg !== undefined
    const checkpointSeq = optionalNonNegative(args.checkpoint_seq, 'checkpoint_seq')
    const resolvedScope = scope ?? (hasSessionId && checkpointSeq === undefined ? 'all' : 'compact')
    const seqFrom = optionalNonNegative(args.seq_from, 'seq_from')
    const seqTo = optionalNonNegative(args.seq_to, 'seq_to')
    const eventOffset = optionalNonNegative(args.event_offset, 'event_offset')
    if (eventOffset !== undefined && seqFrom === undefined) throw new Error('event_offset requires seq_from')
    if (seqFrom !== undefined && seqTo !== undefined && seqFrom > seqTo) {
      throw new Error('seq_from must be less than or equal to seq_to')
    }
    const pattern = optionalPattern(args.pattern)
    const caseSensitive = optionalBoolean(args.case_sensitive, 'case_sensitive') === true
    const search = pattern !== undefined ? {
      pattern,
      caseSensitive,
      limit: args.limit,
    } : undefined

    const caller = agent.session
    const callerId = caller.header?.id ?? caller.id
    const isCurrent = !hasSessionId || sessionArg === 'current' || sessionArg === callerId
    const targetId = isCurrent ? callerId : sessionArg
    if (!isCurrent) {
      const target = await readSessionHeader(this.ctx, targetId, signal)
      assertTargetAccess(targetId, target?.header)
    }

    const snapshot = isCurrent
      ? await loadCurrentSnapshot(caller, signal, this.ctx, args.snapshot_end)
      : await loadSessionSnapshot(this.ctx, targetId, signal, args.snapshot_end)
    signal?.throwIfAborted()
    if (!isCurrent) assertTargetAccess(targetId, snapshot.header)
    const { replay } = snapshot
    const source = { sessionId: isCurrent ? 'current' : targetId, snapshotEnd: snapshot.events.length }
    const checkpoint = checkpointSeq === undefined ? undefined : replay.compactions.find(item =>
      item.summarySeq === checkpointSeq || item.replacementSeq === checkpointSeq)
    if (checkpointSeq !== undefined && checkpoint === undefined) {
      const reason = `No native checkpoint at seq ${checkpointSeq}.`
      const available = availableCheckpointSeqs(replay.compactions, budgets.responseLength)
      if (available.length === 0) {
        throw new Error(`${reason} No native checkpoints in session ${JSON.stringify(targetId)}. ${fullHistoryHint(issue, budgets, source, search)}`)
      }
      const hint = checkpointListHint(issue, budgets, source, args.limit)
      throw new Error(`${reason} Available checkpoints (newest first): ${available.join('; ')}. ${hint}`)
    }
    const window = buildDocumentWindow({
      events: snapshot.events,
      scope: resolvedScope,
      replay,
      checkpoint,
      seqFrom,
      seqTo,
      requestedOffset: eventOffset,
      search,
      config,
      signal,
    })
    const url = `session://${isCurrent ? 'current' : encodeURIComponent(targetId)}/${resolvedScope}${checkpoint ? `/${checkpoint.summarySeq}` : ''}`
    const compactStart = resolvedScope === 'compact' && seqFrom === undefined && seqTo === undefined
    const fallback = compactStart && (window.search?.found === false || window.renderedCount === 0)
      ? fullHistoryHint(issue, budgets, source, search)
      : undefined

    if (window.renderedCount === 0) {
      const selection = `session ${JSON.stringify(targetId)} (${resolvedScope} scope)`
      const hint = fallback ? ` ${fallback}` : ''
      if (window.availableCount === 0) {
        if (resolvedScope === 'compact') {
          return `No native checkpoints or pruned events in ${selection}.${hint}`
        }
        return `No events found in ${selection} (the session has no message events).`
      }
      if (window.filteredCount === 0) {
        return `No events matched the selected range in ${selection} (${window.availableCount} event(s) in scope).`
      }
      return `No renderable events in ${selection} (${window.filteredCount} event(s) skipped by render rules).${hint}`
    }

    const checkpointIndex = compactStart && checkpoint === undefined && search === undefined
      ? replay.compactions.slice().reverse().map(item =>
        checkpointEntry(item, summaryPreview(snapshot.events[item.summarySeq]?.data?.summary)))
      : []
    const selectedCheckpoint = checkpoint === undefined ? undefined
      : checkpointEntry(checkpoint, window.events.find(item => item.seq === checkpoint.summarySeq)?.preview)
    this.evictIfNeeded(documents)
    let id
    do {
      this.counter += 1
      id = `s${this.counter}`
    } while (documents.has(id))
    const doc = {
      id,
      url,
      scope: resolvedScope,
      request: {
        ...source,
        scope: resolvedScope,
        seqFrom,
        seqTo,
        checkpointSeq: checkpoint?.summarySeq,
        eventOffset,
        search,
      },
      targetSessionId: targetId,
      header: snapshot.header,
      title: titleOfSession(this.ctx, snapshot.header, snapshot.session),
      checkpoint: selectedCheckpoint,
      checkpointIndex,
      ...window,
      lastUsedAt: Date.now(),
    }
    documents.set(id, doc)
    return formatOpen(doc, args, budgets, issue, fallback)
  }

  async list(agent, args, signal, issue) {
    const caller = agent.session
    const callerId = caller.header?.id ?? caller.id
    const budgets = budgetsFor(args.response_length, this.config)
    const requestedParent = args.parent_session_id
    const parentSessionId = requestedParent === 'current' ? callerId : requestedParent
    if (requestedParent !== undefined && !isValidParentId(parentSessionId)) {
      throw new Error(`parent_session_id must be "current" or a non-blank, single-line id without control characters (max ${MAX_PARENT_ID_LENGTH} UTF-16 units)`)
    }
    const page = await listSessions(this.ctx, caller, signal, {
      pattern: optionalPattern(args.pattern),
      after: args.after,
      parentSessionId,
      limit: Math.min(args.limit ?? budgets.maxListSessions, budgets.maxListSessions),
    })
    return formatList(page, args, budgets, issue, callerId, parentSessionId)
  }
}
