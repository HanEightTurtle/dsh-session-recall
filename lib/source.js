/** Session resolution, workspace authorization and log snapshots. */

import { getService } from './services.js'

class SessionNotAccessibleError extends Error {
  constructor(sessionId) {
    super(`Session ${JSON.stringify(sessionId)} is not found or not accessible in this project.`)
  }
}

function rethrowCancellation(error, signal) {
  signal?.throwIfAborted()
  if (error?.name === 'AbortError') throw error
}

/** Validate a contiguous event log (seq 0..n-1) and optional exact length. */
export function validateEvents(events, expectedLength) {
  if (!Array.isArray(events)) throw new Error('session-recall: session log is unreadable')
  if (expectedLength !== undefined && events.length !== expectedLength) {
    throw new Error('session-recall: session log snapshot is incomplete')
  }
  for (let index = 0; index < events.length; index += 1) {
    if (!events[index] || events[index].seq !== index) {
      throw new Error('session-recall: session log sequence is not contiguous')
    }
  }
  return events
}

/** @returns {string | null} The original workspace in the session header. */
export function sessionWorkspace(session) {
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null
}

/** Only an exact, known header workspace match permits cross-session recall. */
export function canReadOtherSession(callerSession, targetHeader) {
  const cwd = sessionWorkspace(callerSession)
  return cwd !== null && cwd === targetHeader?.cwd
}

export function assertTargetAccess(callerSession, sessionId, header) {
  if (header?.id !== sessionId || !canReadOtherSession(callerSession, header)) {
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
  const live = findLiveSession(ctx, sessionId)
  if (live) return { header: live.header, live: true, session: live }

  const persistence = getService(ctx, 'sessionPersistence')
  if (typeof persistence?.stat !== 'function') return null
  try {
    const snapshot = await persistence.stat(sessionId, { signal })
    signal?.throwIfAborted()
    if (snapshot?.header?.id === sessionId) {
      return {
        header: snapshot.header,
        live: false,
        session: null,
        sizeBytes: snapshot.sizeBytes,
        eventCount: snapshot.eventCount,
      }
    }
  } catch (error) {
    rethrowCancellation(error, signal)
  }
  return null
}

async function readLiveEvents(session, signal) {
  signal?.throwIfAborted()
  const events = await session.readEvents()
  signal?.throwIfAborted()
  return validateEvents(events)
}

/**
 * Read the current live session prefix ending before the model message that
 * requested the tools now executing. In-step overflow compaction events are
 * complete before that message, so they remain visible to compact recall while
 * the current assistant/tool-call events are excluded.
 */
export async function loadCurrentSnapshot(session, signal) {
  const full = await readLiveEvents(session, signal)
  let cutoff = full.length
  let assistantSeq
  // A step from the restored or inherited prefix cannot be executing now.
  const firstLiveSeq = session.firstLiveSeq ?? 0
  for (let index = full.length - 1; index >= firstLiveSeq; index -= 1) {
    const { type, seq } = full[index]
    if (type === 'step/end') break
    if (type === 'step/start') {
      cutoff = assistantSeq ?? seq
      break
    }
    if (type === 'assistant/message' && assistantSeq === undefined) assistantSeq = seq
  }
  signal?.throwIfAborted()
  return {
    header: session.header,
    events: cutoff === full.length ? full : full.slice(0, cutoff),
    session,
    source: 'live',
    live: true,
    cutoff,
  }
}

/** Authorize the selected source before reading its complete log. */
export async function loadSessionSnapshot(ctx, callerSession, sessionId, signal) {
  signal?.throwIfAborted()
  const live = findLiveSession(ctx, sessionId)
  if (live) {
    const header = live.header
    assertTargetAccess(callerSession, sessionId, header)
    const events = await readLiveEvents(live, signal)
    signal?.throwIfAborted()
    return { header, events, session: live, source: 'live', live: true }
  }

  const persistence = getService(ctx, 'sessionPersistence')
  if (typeof persistence?.open !== 'function') {
    throw new SessionNotAccessibleError(sessionId)
  }
  const options = { signal }
  let handle
  try {
    handle = await persistence.open(sessionId, 'read', options)
    signal?.throwIfAborted()
    const header = handle?.header
    assertTargetAccess(callerSession, sessionId, header)
    const read = await handle.read(0, undefined, options)
    signal?.throwIfAborted()
    const events = validateEvents(read?.events)
    return { header, events, session: null, source: 'persistence', live: false }
  } catch (error) {
    rethrowCancellation(error, signal)
    if (error instanceof SessionNotAccessibleError) throw error
    if (error?.name === 'SessionPersistenceNotFoundError') throw new SessionNotAccessibleError(sessionId)
    throw new Error('session-recall: session log is unreadable')
  } finally {
    if (handle) {
      try { await handle.close() } catch { /* ignore close failures */ }
    }
    signal?.throwIfAborted()
  }
}

/** List the caller and same-workspace sessions, marking a missing durable listing. */
export async function listAuthorizedSessions(ctx, callerSession, signal) {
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

  const callerId = callerSession?.header?.id
  const rows = [...byId.values()].filter(({ header }) => (
    header.id === callerId || canReadOtherSession(callerSession, header)
  ))
  rows.sort((left, right) => {
    const created = (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0)
    if (created !== 0) return created
    return String(left.header.id).localeCompare(String(right.header.id))
  })
  const records = rows.map((record) => ({
    ...record,
    title: titleOfSession(ctx, record.header, record.session),
  }))
  signal?.throwIfAborted()
  return { records, persistedUnavailable }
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
