import { watchStateWrites } from "./state.js"

/**
 * Sidebar block registration for TUI hosts.
 *
 * The renderable layer needs OpenTUI core, which the host provides at
 * runtime. It is imported lazily — never at module load — so tests, the CLI,
 * and non-TUI hosts run this package with zero external dependencies, and
 * the sidebar is skipped entirely where OpenTUI is absent.
 *
 * The block's shape is the plain markdown-ish structure a reader expects:
 * a bold title, then `* item` lines. `compute` returns that shape; the
 * conversion to styled text is the only part that touches OpenTUI.
 *
 * A block is only worth its space if it shows what is true now, so every
 * repaint source the host offers is wired here: the slot's own render call
 * (which is how a session switch announces itself), host events, and state
 * writes made in this process by a command. `compute` runs again on every
 * repaint and must be cheap.
 */

/**
 * The block's text, pure: a bold title line and `• item` bullets. Exported
 * so the layout is testable without OpenTUI.
 */
export function blockContent({ title, items } = {}) {
  return {
    title: String(title ?? ""),
    body: (Array.isArray(items) ? items : []).map((item) => `• ${item}`).join("\n"),
  }
}

/**
 * The bold attribute bit in OpenTUI text options — the same value core's
 * `bold()` chunk helper sets.
 */
export const BOLD = 1

/**
 * Host events that mean "what a block shows may have changed".
 *
 * Two would have been enough if a turn's end were the only change worth
 * showing, and it is not: the router may pick a model mid-turn, the server
 * may write a step's measurements or a compaction verdict, and a config edit
 * lands whenever it likes. A name the host does not have is dropped by the
 * subscription guard below, so a wide list costs nothing.
 */
export const STATE_EVENTS = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.model.selected",
  "session.step.ended",
  "session.compaction.ended",
  "session.updated",
  "config.updated",
]

/**
 * Load the host's OpenTUI core, or null where there is none. Inject `core`
 * to test with fakes or to build against a known instance.
 */
export async function loadCore(injected = undefined) {
  if (injected !== undefined) return injected
  try {
    return await import("@opentui/core")
  } catch {
    return null
  }
}

/** One short line of an error, for a stale marker the reader can act on. */
function reason(error) {
  const text = String(error?.message ?? error ?? "unknown error").split("\n")[0]
  return text.length > 60 ? `${text.slice(0, 59)}…` : text
}

/**
 * An `onSkip` that says why the block is not there. A block that quietly
 * vanishes is indistinguishable from a host with no sidebar, so the reason
 * goes to the one channel the TUI has for a message the reader can act on.
 * No console write: in a TUI process that lands on the reader's screen.
 */
export function sidebarSkipNotice(context, title) {
  return (why) => {
    try {
      context?.ui?.toast?.show?.({
        title,
        message: `sidebar unavailable: ${why}`,
        duration: 6000,
      })
    } catch {
      // A missing toast surface leaves the skip unannounced; the block still
      // does not break the TUI.
    }
  }
}

/**
 * Register one sidebar block — a bold title renderable and a bullets
 * renderable, repainted from `compute()` when the host remounts the slot, on
 * `refreshOn` events, and on state writes in this process. `compute` is called
 * with `{ sessionID }`: the session the slot is mounted for, or the session
 * the host is showing when no slot props came with the mount. Returns a
 * disposer with a `refresh` method, or null when the host has no slot API or
 * OpenTUI is unavailable. Every early exit reports why through `onSkip`, so a
 * missing block is always explainable.
 *
 * Two plain text renderables, not one styled text: every primitive here is
 * one the host demonstrably renders, and a title without bold still reads
 * as a title. A `compute` failure keeps the previous content and marks it
 * `stale` — silence is what made a frozen block look like a working one.
 */
export async function registerSidebarBlock(
  context,
  {
    slot = "sidebar.content",
    compute,
    refreshOn = STATE_EVENTS,
    minRefreshMs = 200,
    onSkip = () => {},
    core: injectedCore = undefined,
  } = {},
) {
  if (typeof context?.ui?.slot !== "function" || typeof compute !== "function") {
    onSkip("host has no slot API")
    return null
  }
  const core = await loadCore(injectedCore)
  if (!core?.TextRenderable || !core?.BoxRenderable) {
    onSkip("OpenTUI core unavailable")
    return null
  }
  const renderer = context.renderer
  if (!renderer) {
    onSkip("host gave no renderer")
    return null
  }

  // Which session the block shows. The slot hands its props over on every
  // mount, and that is the only signal a session switch gives: no host event
  // says "the reader moved to another session". The route is the fallback for
  // a host or a slot that passes no props.
  let mountedSessionID = null
  const currentSessionID = () =>
    mountedSessionID ?? context.ui?.router?.current?.()?.sessionID ?? null

  let good = null
  let failure = null
  const read = () => {
    try {
      good = blockContent(compute({ sessionID: currentSessionID() }))
      failure = null
    } catch (error) {
      failure = reason(error)
    }
  }

  // The text to show: what compute last returned, plus one line about why it
  // is not current. An empty block would look exactly like a missing one.
  const text = () => {
    if (!good) {
      return { title: "", body: failure ? `• state unavailable · ${failure}` : "• state unavailable" }
    }
    if (!failure) return good
    const stale = `• stale · ${failure}`
    return { title: good.title, body: good.body ? `${good.body}\n${stale}` : stale }
  }

  // Construction failures return null instead of rejecting: the caller's
  // `void ... .then(...)` would swallow a rejection and the block would
  // silently vanish. One guard around the whole renderable build.
  let title
  let body
  let box
  try {
    read()
    const first = text()
    title = new core.TextRenderable(renderer, {
      content: first.title,
      attributes: BOLD,
      wrapMode: "none",
      truncate: true,
    })
    body = new core.TextRenderable(renderer, {
      content: first.body,
      wrapMode: "none",
      truncate: true,
    })
    box = new core.BoxRenderable(renderer, { flexDirection: "column", width: "100%" })
    box.add(title)
    box.add(body)
  } catch (error) {
    onSkip(`renderable build failed: ${error?.message ?? error}`)
    return null
  }

  let timer = null
  let lastPaint = 0
  const paint = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    lastPaint = Date.now()
    read()
    const next = text()
    try {
      title.content = next.title
      body.content = next.body
    } catch {
      // The host unmounted this renderable. Its next render call repaints it.
    }
  }

  // Reads touch the decision and turn logs, so a burst of events becomes one
  // repaint: paint now if the last one is old, otherwise once at the end of
  // the window. `minRefreshMs: 0` repaints every time, for tests that need it.
  const request = () => {
    const wait = minRefreshMs - (Date.now() - lastPaint)
    if (wait <= 0) {
      paint()
      return
    }
    if (timer) return
    timer = setTimeout(paint, wait)
    timer.unref?.()
  }

  const registration = context.ui.slot({
    append: slot,
    render: (props) => {
      mountedSessionID = props?.sessionID ?? props?.session_id ?? null
      // A mount is a reader asking what is true now: answer now, not on the
      // next event.
      paint()
      return box
    },
  })

  const stops = [watchStateWrites(request)]
  if (typeof context.data?.on === "function") {
    for (const type of refreshOn) {
      try {
        const stop = context.data.on(type, request)
        if (typeof stop === "function") stops.push(stop)
        else if (stop && typeof stop.dispose === "function") stops.push(() => stop.dispose())
      } catch {
        // A host without this event simply never refreshes through it.
      }
    }
  }

  const dispose = () => {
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
    try {
      if (typeof registration === "function") registration()
      else registration?.dispose?.()
    } catch {
      // Cleanup must not mask unload.
    }
  }
  // Commands that want the block current before their next event. Their writes
  // already reach this block through `watchStateWrites`; this is the direct
  // route for a repaint that changes no file.
  dispose.refresh = paint
  return dispose
}
