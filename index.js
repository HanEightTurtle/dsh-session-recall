/** dsh-session-recall host half: registers the read-only `session_recall` tool. */

import { resolveConfig } from './lib/config.js'
import { SessionRecallRuntime } from './lib/runtime.js'
import { createSessionRecallTool } from './lib/tool.js'

export const name = 'session-recall'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  const runtime = new SessionRecallRuntime(ctx, resolved)
  ctx.tools.register(createSessionRecallTool(runtime))
  if (typeof ctx.effect === 'function') {
    ctx.effect(function* () {
      yield () => runtime.clear()
    }, 'session-recall cache')
  }
}
