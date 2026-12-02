/**
 * Repair the host's model catalog after a start-up race.
 *
 * The TUI loads the model list once, when it starts, and keeps it in memory.
 * Start the TUI while the service is still reading its catalog — a few
 * seconds after `opencode serve` comes up, which is exactly what a service
 * restart invites — and the list stays empty: `/models` shows only the free
 * models and no provider model can be picked, even though the service serves
 * the full list. `model.sync` refetches that same store, so this retries with
 * backoff until every provider the host knows has models, and refreshes once
 * more when the client reconnects.
 *
 * Returns a disposer, or null where the host has no location data API.
 */

/** How long to keep trying, in order. About 30 s in total. */
export const CATALOG_DELAYS_MS = [1000, 2000, 4000, 8000, 15000]

export function repairModelCatalog(context, { delaysMs = CATALOG_DELAYS_MS } = {}) {
  const data = context?.data
  const model = data?.location?.model
  if (typeof model?.sync !== "function" || typeof model?.list !== "function") return null
  const provider = data?.location?.provider
  const location = context?.location ?? data?.location?.default?.() ?? undefined

  const list = () => {
    try {
      return model.list(location) ?? []
    } catch {
      return []
    }
  }
  const providers = () => {
    try {
      return typeof provider?.list === "function" ? (provider.list(location) ?? []) : []
    } catch {
      return []
    }
  }

  // Incomplete means the store has nothing at all, or a provider the host
  // knows has none of its models. The empty store is the case a service
  // restart leaves behind; an install with only the free `opencode` provider
  // and its free models settles after the first check.
  const incomplete = () => {
    const models = list()
    if (models.length === 0) return true
    return providers().some((entry) => {
      const id = entry?.id
      return typeof id === "string" && id !== "opencode" && !models.some((item) => item?.providerID === id)
    })
  }

  let timer = null
  let attempt = 0
  let stopped = false

  const sync = async () => {
    try {
      await Promise.all([
        model.sync(location),
        typeof provider?.sync === "function" ? provider.sync(location) : undefined,
      ])
    } catch {
      // The next attempt retries. Anything reading the store still has what
      // it had; a failed sync never blanks a list.
    }
  }

  const step = async () => {
    if (stopped) return
    await sync()
    if (stopped || !incomplete()) return
    if (attempt >= delaysMs.length) return
    const wait = Math.max(0, Number(delaysMs[attempt++]) || 0)
    timer = setTimeout(() => {
      timer = null
      void step()
    }, wait)
    timer.unref?.()
  }

  void step()

  // A reconnect means the service came back with a warm catalog: one more
  // check is cheaper than waiting out the backoff.
  const stops = []
  if (typeof data.on === "function") {
    try {
      const stop = data.on("server.connected", () => void step())
      if (typeof stop === "function") stops.push(stop)
      else if (stop && typeof stop.dispose === "function") stops.push(() => stop.dispose())
    } catch {
      // A host without this event simply never refreshes through it.
    }
  }

  return () => {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    for (const stop of stops) {
      try {
        stop()
      } catch {
        // Cleanup must not mask unload.
      }
    }
  }
}
