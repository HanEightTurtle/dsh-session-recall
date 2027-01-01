/** Session resolution and log snapshots. */

import { getService } from './services.js'
import { replaySessionSurface } from './surface.js'
import { literalMatcher } from './text.js'

class SessionNotAccessibleError extends Error {
  constructor(sessionId) {
    super(`Session ${JSON.stringify(sessionId)} is not found or not accessible.`)
  }
}

function rethrowCancellation(error, signal) {
  signal?.throwIfAborted()
  if (error?.name === 'AbortError') throw error
}

function failure(message, code) {
  return Object.assign(new Error(message), { code })
}

function logStorageFailure(ctx, operation, sessionId, error) {
  try {
    const target = sessionId === undefined ? '' : ` for session ${JSON.stringify(sessionId)}`
    // Backend messages can include raw log records. Keep only diagnostic identifiers.
    const name = typeof error?.name === 'string' && /^[A-Za-z0-9_]{0,60}Error$/.test(error.name) ? error.name : 'Error'
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? ` (${error.code})` : ''
    getService(ctx, 'logger')?.warn?.(`session-recall: ${operation} failed${target}: ${name}${code}`)
  } catch {
    // Logging must never change the tool outcome.
  }
}

/** Validate a contiguous event log (seq 0..n-1). */
function validateEvents(events, end) {
  if (!Array.isArray(events)) throw failure('session-recall: session log is unreadable', 'SESSION_LOG_INVALID')
  if (end !== undefined && events.length !== end) {
    throw failure('session-recall: session log ended before the requested cutoff', 'SESSION_LOG_SHORT')
  }
  for (let index = 0; index < events.length; index += 1) {
    if (!events[index] || events[index].seq !== index) {
      throw failure('session-recall: session log sequence is not contiguous', 'SESSION_LOG_GAP')
    }
  }
}

export function assertTargetAccess(sessionId, header) {
  if (header?.id !== sessionId) {
    throw new SessionNotAccessibleError(sessionId)
  }
}

function findLiveSession(ctx, sessionId) {
  const session = getService(ctx, 'sessions')?.get?.(sessionId)
  return session?.header?.id === sessionId ? session : null
}

/** Read one target session header without loading its event log. */
export async function readSessionHeader(ctx, sessionId, signal) {
  signal?.throwIfAborted()
  try {
    const live = findLiveSession(ctx, sessionId)
    if (live) return { header: live.header, session: live }
    const snapshot = await getService(ctx, 'sessionPersistence')?.stat?.(sessionId, { signal })
    signal?.throwIfAborted()
    if (snapshot?.header?.id === sessionId) return snapshot
  } catch (error) {
    rethrowCancellation(error, signal)
    logStorageFailure(ctx, 'stat', sessionId, error)
  }
  return null
}

/**
 * End the current live session prefix before the model message that
 * requested the tools now executing. In-step overflow compaction events are
 * complete before that message, so they remain visible to compact recall while
 * the current assistant/tool-call events are excluded.
 */
function currentCutoff(full, firstLiveSeq) {
  let assistantSeq
  for (let index = full.length - 1; index >= firstLiveSeq; index -= 1) {
    const { type, seq } = full[index]
    if (type === 'step/end') break
    if (type === 'step/start') return assistantSeq ?? seq
    if (type === 'assistant/message' && assistantSeq === undefined) assistantSeq = seq
  }
  return full.length
}

export async function loadCurrentSnapshot(session, signal, ctx, end) {
  signal?.throwIfAborted()
  try {
    const full = await session.readEvents(0, end)
    signal?.throwIfAborted()
    validateEvents(full, end)
    // A cursor already excludes the invoking assistant; cutting again would drop its step's compaction.
    const cutoff = end ?? currentCutoff(full, session.firstLiveSeq ?? 0)
    const events = cutoff === full.length ? full : full.slice(0, cutoff)
    return { header: session.header, events, session, cutoff, replay: replaySessionSurface(events) }
  } catch (error) {
    rethrowCancellation(error, signal)
    logStorageFailure(ctx, 'read current log', session.header?.id ?? session.id, error)
    throw new Error('session-recall: session log is unreadable')
  }
}

/** Read the selected source log. */
export async function loadSessionSnapshot(ctx, sessionId, signal, end) {
  signal?.throwIfAborted()
  const options = { signal }
  let handle
  let stage = 'read live log'
  try {
    const live = findLiveSession(ctx, sessionId)
    if (!live) {
      stage = 'cold open'
      handle = await getService(ctx, 'sessionPersistence')?.open?.(sessionId, 'read', options)
      signal?.throwIfAborted()
    }
    const header = live?.header ?? handle?.header
    assertTargetAccess(sessionId, header)
    if (!live) stage = 'cold read'
    // handle.read takes (offset, length); offset is 0, so the exclusive end is the count.
    const events = live ? await live.readEvents(0, end) : (await handle.read(0, end, options))?.events
    signal?.throwIfAborted()
    stage = live ? 'live validate' : 'cold validate'
    validateEvents(events, end)
    return { header, events, session: live, replay: replaySessionSurface(events) }
  } catch (error) {
    rethrowCancellation(error, signal)
    if (error instanceof SessionNotAccessibleError) throw error
    if (error?.name !== 'SessionPersistenceNotFoundError') logStorageFailure(ctx, stage, sessionId, error)
    throw new SessionNotAccessibleError(sessionId)
  } finally {
    if (handle) {
      try { await handle.close() } catch (error) { logStorageFailure(ctx, 'cold close', sessionId, error) }
    }
    signal?.throwIfAborted()
  }
}

function compareHeaders(left, right) {
  return (right.createdAt ?? 0) - (left.createdAt ?? 0) || left.id.localeCompare(right.id)
}

/** Page current metadata after the last sort key, even when that session has disappeared. */
export async function listSessions(ctx, callerSession, signal, { pattern, after, parentSessionId, limit = Infinity } = {}) {
  signal?.throwIfAborted()
  const byId = new Map()
  const persistence = getService(ctx, 'sessionPersistence')
  let persistedUnavailable = typeof persistence?.list !== 'function'
  if (!persistedUnavailable) {
    try {
      const snapshots = await persistence.list({ signal })
      signal?.throwIfAborted()
      for (const snapshot of snapshots) {
        const header = snapshot?.header
        if (!header?.id) continue
        byId.set(header.id, {
          header,
          session: null,
          live: false,
          persisted: true,
          ...(snapshot.sizeBytes === undefined ? {} : { sizeBytes: snapshot.sizeBytes }),
          ...(snapshot.eventCount === undefined ? {} : { eventCount: snapshot.eventCount }),
        })
      }
    } catch (error) {
      rethrowCancellation(error, signal)
      logStorageFailure(ctx, 'list', undefined, error)
      byId.clear()
      persistedUnavailable = true
    }
  }

  const addLive = (session) => {
    const header = session?.header
    if (!header?.id) return
    const existing = byId.get(header.id)
    // Do not merge storage metadata from an inconsistent header into the live row.
    const stored = existing?.header.cwd === header.cwd && existing?.header.createdAt === header.createdAt
      ? existing
      : undefined
    byId.set(header.id, { ...stored, header, session, live: true, persisted: stored?.persisted ?? false })
  }
  const sessions = getService(ctx, 'sessions')
  for (const session of sessions?.list?.() ?? []) addLive(session)
  addLive(callerSession)

  const rows = []
  for (const row of byId.values()) {
    if (parentSessionId === undefined || row.header.parentSession === parentSessionId) rows.push(row)
  }
  rows.sort((a, b) => compareHeaders(a.header, b.header))
  const matcher = pattern === undefined ? null : literalMatcher(pattern, false)
  const records = []
  let offset = 0
  let total = 0
  for (const row of rows) {
    const { header } = row
    const passed = after !== undefined && compareHeaders(header, after) <= 0
    const onPage = !passed && records.length < limit
    if (matcher || onPage) row.title = titleOfSession(ctx, header, row.session)
    if (matcher && ![header.id, header.cwd, header.origin, header.parentSession, row.title]
      .some(field => typeof field === 'string' && field.search(matcher) !== -1)) continue
    total += 1
    if (passed) offset += 1
    if (onPage) records.push(row)
  }
  signal?.throwIfAborted()
  return { records, offset, total, persistedUnavailable }
}

/** Read the live title or a cold projection cache entry, never a cold log. */
export function titleOfSession(ctx, header, liveSession = null) {
  try {
    const title = liveSession
      ? getService(ctx, 'sessionTitle')?.get?.(liveSession)?.title
      : getService(ctx, 'sessionProjections')?.getProjectionsFromCache?.(header, ['title'])?.values?.title
    return typeof title === 'string' && title.length > 0 ? title : undefined
  } catch {
    return undefined
  }
}
