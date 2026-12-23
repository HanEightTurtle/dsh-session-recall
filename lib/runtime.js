/** Per-agent document store and session_recall action dispatch. */

import { budgetsFor } from './config.js'
import {
  formatFind,
  formatList,
  formatOpen,
  formatOutline,
  formatReadRange,
  optionalBoolean,
  optionalNonNegative,
  optionalPattern,
  searchAllHistoryHint,
} from './actions.js'
import { CursorStore } from './cursors.js'
import { buildDocumentWindow } from './document.js'
import { replaySessionSurface } from './surface.js'
import {
  assertTargetAccess,
  listAuthorizedSessions,
  loadCurrentSnapshot,
  loadSessionSnapshot,
  readSessionHeader,
  sessionWorkspace,
  titleOfSession,
} from './source.js'
import { oneLine, truncate } from './text.js'
import { SESSION_RECALL_PARAMETERS } from './tool.js'

const ACTIONS = new Set(SESSION_RECALL_PARAMETERS.properties.action.enum)
const ACTION_PARAMETERS = {
  open: new Set(['action', 'session_id', 'scope', 'checkpoint_seq', 'pattern', 'case_sensitive', 'limit', 'response_length']),
  outline: new Set(['action', 'doc_id', 'group_by', 'limit', 'response_length']),
  find: new Set(['action', 'doc_id', 'pattern', 'case_sensitive', 'group_by', 'limit', 'response_length']),
  read_range: new Set(['action', 'doc_id', 'start', 'end', 'response_length']),
  list: new Set(['action', 'pattern', 'limit', 'response_length']),
}

function validateRequest(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Provide an action or a cursor')
  }
  const keys = Object.keys(args)
  if (Object.hasOwn(args, 'cursor')) {
    if (keys.length !== 1 || typeof args.cursor !== 'string' || args.cursor.length === 0) {
      throw new Error('Pass only the cursor string returned by session_recall, without an action or other fields')
    }
    return
  }
  if (!ACTIONS.has(args.action)) throw new Error(`action must be one of ${[...ACTIONS].join(', ')}, or pass a cursor alone`)
  for (const key of keys) {
    if (!Object.hasOwn(SESSION_RECALL_PARAMETERS.properties, key)) {
      throw new Error(`unknown argument ${JSON.stringify(key)}; use limit for page size and cursor for continuation`)
    }
  }
  const allowed = ACTION_PARAMETERS[args.action]
  for (const key of keys) {
    if (allowed.has(key)) continue
    if (key === 'start' || key === 'end') {
      throw new Error('start and end are only for read_range; follow a cursor to page other actions')
    }
    if (key === 'limit') throw new Error('Use start and end instead of limit for read_range')
    throw new Error(`argument ${JSON.stringify(key)} is not used by action ${JSON.stringify(args.action)}`)
  }
  if (Object.hasOwn(args, 'limit') && (!Number.isSafeInteger(args.limit) || args.limit < 1)) {
    throw new Error('limit must be a positive safe integer')
  }
}

function checkpointEntry(checkpoint, preview = '') {
  const { summarySeq, replacementSeq, startSeq, endSeq, shadowedSeqs } = checkpoint
  return { summarySeq, replacementSeq, startSeq, endSeq, sourceCount: shadowedSeqs.length, preview }
}

function summaryPreview(summary) {
  const firstText = Array.isArray(summary) ? summary.find(block => block?.type === 'text')?.text : summary
  return typeof firstText === 'string' ? truncate(oneLine(firstText.slice(0, 240)), 80) : ''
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
    validateRequest(rawArgs)
    const documents = this.documentsFor(agent)
    this.sweep(documents)
    const caller = agent.session
    const { issue, resolve } = this.cursors.forCall(agent, caller.header?.id ?? caller.id, documents)
    const args = Object.hasOwn(rawArgs, 'cursor') ? resolve(rawArgs.cursor) : rawArgs
    const action = args.action
    if (action === 'open') return await this.open(agent, documents, args, signal, issue)
    if (action === 'list') return await this.list(agent, args, signal, issue)
    const docId = args.doc_id
    if (typeof docId !== 'string' || docId.trim().length === 0) {
      throw new Error('doc_id is required for this action')
    }
    const doc = documents.get(docId)
    if (doc === undefined) {
      throw new Error(`unknown doc_id ${JSON.stringify(docId)} (expired or evicted); call open again to get a new document`)
    }
    const budgets = budgetsFor(args.response_length, this.config)
    if (doc.targetSessionId !== caller.header?.id) {
      const target = await readSessionHeader(this.ctx, doc.targetSessionId, signal)
      signal?.throwIfAborted()
      try {
        assertTargetAccess(caller, doc.targetSessionId, target?.header)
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
      throw new Error('scope must be "compact"')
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
    const search = pattern !== undefined ? {
      pattern,
      caseSensitive: optionalBoolean(args.case_sensitive, 'case_sensitive') === true,
      limit: args.limit,
    } : undefined

    const caller = agent.session
    const callerId = caller.header?.id ?? caller.id
    const isCurrent = !hasSessionId || sessionArg === 'current' || sessionArg === callerId
    const targetId = isCurrent ? callerId : sessionArg
    if (!isCurrent) {
      const target = await readSessionHeader(this.ctx, targetId, signal)
      assertTargetAccess(caller, targetId, target?.header)
    }

    const snapshot = isCurrent
      ? await loadCurrentSnapshot(caller, signal)
      : await loadSessionSnapshot(this.ctx, caller, targetId, signal)
    signal?.throwIfAborted()
    if (!isCurrent) assertTargetAccess(caller, targetId, snapshot.header)
    const replay = replaySessionSurface(snapshot.events)
    const checkpoint = checkpointSeq === undefined ? undefined : replay.compactions.find(item =>
      item.summarySeq === checkpointSeq || item.replacementSeq === checkpointSeq)
    if (checkpointSeq !== undefined && checkpoint === undefined) {
      throw new Error(`No native checkpoint at seq ${checkpointSeq}. Call open with {"action":"open","session_id":${JSON.stringify(isCurrent ? 'current' : targetId)},"scope":"compact"} to discover summary seqs.`)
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
    const searchFallback = search !== undefined && window.search?.found === false && !hasSessionId && scope == null
      && checkpointSeq === undefined && seqFrom === undefined && seqTo === undefined
      ? searchAllHistoryHint(search, budgets, issue)
      : undefined

    if (window.renderedCount === 0) {
      if (window.availableCount === 0) {
        if (resolvedScope === 'compact') {
          const hint = searchFallback ?? `Call open with {"action":"open","session_id":${JSON.stringify(isCurrent ? 'current' : targetId)}} to read session history.`
          return `No native checkpoints or pruned events in ${url}. ${hint}`
        }
        return `No events found for ${url} (session ${targetId} has no message events).`
      }
      if (window.filteredCount === 0) {
        return `No events matched the selected range in ${url} (${window.availableCount} event(s) in scope).`
      }
      const hint = searchFallback === undefined ? '' : ` ${searchFallback}`
      return `No renderable events in ${url} (${window.filteredCount} event(s) skipped by render rules).${hint}`
    }

    const checkpointIndex = resolvedScope === 'compact' && checkpoint === undefined && search === undefined
      && seqFrom === undefined && seqTo === undefined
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
        sessionId: isCurrent ? 'current' : targetId,
        scope: resolvedScope,
        seqFrom,
        seqTo,
        checkpointSeq: checkpoint?.summarySeq,
        eventOffset,
        search,
      },
      targetSessionId: targetId,
      header: snapshot.header,
      title: titleOfSession(this.ctx, snapshot.header, isCurrent ? caller : snapshot.session),
      checkpoint: selectedCheckpoint,
      checkpointIndex,
      ...window,
      lastUsedAt: Date.now(),
    }
    documents.set(id, doc)
    return formatOpen(doc, args, budgets, issue, searchFallback)
  }

  async list(agent, args, signal, issue) {
    const caller = agent.session
    const budgets = budgetsFor(args.response_length, this.config)
    const pattern = optionalPattern(args.pattern)
    const { records, persistedUnavailable } = await listAuthorizedSessions(this.ctx, caller, signal)
    const callerId = caller.header?.id ?? caller.id
    return formatList(records, {
      args,
      pattern,
      budgets,
      issue,
      callerId,
      callerCwd: sessionWorkspace(caller),
      persistedUnavailable,
    })
  }
}
