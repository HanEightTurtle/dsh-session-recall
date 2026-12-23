/** Resolve optional Cordis services without importing host packages. */
export function getService(ctx, name) {
  if (ctx && typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    } catch {
      // Fall through to direct property lookup.
    }
  }
  return ctx?.[name]
}
