/** Ephemeral continuation requests, scoped to one agent and caller session. */

import { randomBytes } from 'node:crypto'

export class CursorStore {
  constructor(config) {
    this.ttlMs = config.documentTtlMs
    // Retain at least every link in a single full page, including the two
    // evidence links per matching group or per outlined turn.
    this.capacity = Math.max(128, 2 * config.maxFindMatches + 2, 2 * config.maxOutlineItems + 2)
    this.byAgent = new WeakMap()
  }

  clear() {
    this.byAgent = new WeakMap()
  }

  forCall(agent, callerId, documents) {
    let requests = this.byAgent.get(agent)
    if (requests === undefined) {
      requests = new Map()
      this.byAgent.set(agent, requests)
    }
    const now = Date.now()
    for (const [id, entry] of requests) {
      if (entry.callerId !== callerId || now - entry.createdAt > this.ttlMs
        || (entry.args.doc_id !== undefined && !documents.has(entry.args.doc_id))) {
        requests.delete(id)
      }
    }
    return {
      issue: args => {
        while (requests.size >= this.capacity) requests.delete(requests.keys().next().value)
        let cursor
        do {
          cursor = `c${randomBytes(9).toString('base64url')}`
        } while (requests.has(cursor))
        requests.set(cursor, { callerId, args, createdAt: Date.now() })
        return JSON.stringify({ cursor })
      },
      resolve: cursor => {
        const entry = requests.get(cursor)
        if (entry === undefined) throw new Error('Unknown or expired cursor. Repeat the original action for a new cursor.')
        return entry.args
      },
    }
  }
}
