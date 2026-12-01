import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { writeJsonAtomic } from "../src/state.js"
import { BOLD, blockContent, loadCore, registerSidebarBlock, sidebarSkipNotice } from "../src/sidebar.js"

/** A fake OpenTUI core: enough shape to test construction and refresh. */
function fakeCore() {
  class TextRenderable {
    constructor(ctx, options) {
      this.ctx = ctx
      this.options = options
      this.content = options?.content ?? ""
    }
  }
  class BoxRenderable {
    constructor(ctx, options) {
      this.ctx = ctx
      this.options = options
      this.children = []
    }
    add(child) {
      this.children.push(child)
      return this.children.length
    }
  }
  return { TextRenderable, BoxRenderable }
}

function fakeContext() {
  const slots = []
  const listeners = new Map()
  return {
    slots,
    listeners,
    renderer: { name: "fake-renderer" },
    ui: {
      slot: (input) => (slots.push(input), () => slots.splice(slots.indexOf(input), 1)),
      router: { current: () => ({ type: "session", sessionID: "ses_route" }) },
    },
    data: {
      on: (type, handler) => {
        listeners.set(type, handler)
        return () => listeners.delete(type)
      },
    },
    fire(type) {
      listeners.get(type)?.({ type, data: {} })
    },
  }
}

test("a block is a title and star bullets", () => {
  const { title, body } = blockContent({
    title: "Router",
    items: ["router on · policy cost", "pin auto"],
  })
  expect(title).toBe("Router")
  expect(body).toBe("• router on · policy cost\n• pin auto")
  // No items: body empty, no dangling blank bullet list.
  expect(blockContent({ title: "Context", items: [] }).body).toBe("")
})

test("the block is a bold title renderable and a bullets renderable", async () => {
  const context = fakeContext()
  const dispose = await registerSidebarBlock(context, {
    compute: () => ({ title: "Context", items: ["ctx 500K/1.0M · 52% free"] }),
    core: fakeCore(),
  })
  const box = context.slots[0].render()
  expect(box.children).toHaveLength(2)
  const [title, body] = box.children
  expect(title.content).toBe("Context")
  expect(title.options.attributes).toBe(BOLD)
  expect(body.content).toBe("• ctx 500K/1.0M · 52% free")
  dispose()
})

test("without OpenTUI or a slot API the sidebar is skipped, not broken", async () => {
  expect(await registerSidebarBlock({}, { compute: () => ({ title: "x", items: [] }) })).toBeNull()
  const noSlot = { renderer: {}, ui: {} }
  expect(await registerSidebarBlock(noSlot, { compute: () => ({ title: "x", items: [] }) })).toBeNull()
  // A missing core (import fails, injected null) skips cleanly.
  const context = fakeContext()
  expect(await registerSidebarBlock(context, { compute: () => ({ title: "x", items: [] }), core: null })).toBeNull()
  expect(context.slots).toHaveLength(0)
})

test("a skipped block says why where the reader can see it", async () => {
  const shown = []
  const notice = sidebarSkipNotice({ ui: { toast: { show: (input) => shown.push(input) } } }, "OpenCode Router")
  notice("OpenTUI core unavailable")
  expect(shown[0].message).toContain("OpenTUI core unavailable")
  // A host with no toast surface must not throw on the way to the skip.
  expect(() => sidebarSkipNotice({}, "OpenCode Router")("no toast either")).not.toThrow()
})

test("the block refreshes on events and cleans up on dispose", async () => {
  const context = fakeContext()
  let value = { title: "Router", items: ["first"] }
  const dispose = await registerSidebarBlock(context, {
    compute: () => value,
    minRefreshMs: 0,
    core: fakeCore(),
  })
  expect(typeof dispose).toBe("function")
  expect(context.slots).toHaveLength(1)
  expect(context.slots[0].append).toBe("sidebar.content")

  const box = context.slots[0].render()
  expect(box.children[0].content).toBe("Router")
  expect(box.children[1].content).toBe("• first")

  value = { title: "Router", items: ["updated"] }
  context.fire("session.execution.succeeded")
  expect(box.children[1].content).toBe("• updated")

  dispose()
  expect(context.slots).toHaveLength(0)
})

test("a burst of events is one repaint", async () => {
  const context = fakeContext()
  let reads = 0
  const dispose = await registerSidebarBlock(context, {
    compute: () => ({ title: "Router", items: [`read ${++reads}`] }),
    core: fakeCore(),
  })
  const box = context.slots[0].render()
  expect(reads).toBe(2) // build plus mount

  // Steps of one turn arrive close together: they must not each read the logs.
  context.fire("session.step.ended")
  context.fire("session.updated")
  context.fire("config.updated")
  expect(reads).toBe(2)
  await Bun.sleep(240)
  expect(reads).toBe(3)
  expect(box.children[1].content).toBe("• read 3")
  dispose()
})

test("a failing refresh keeps the content and says it is stale", async () => {
  const context = fakeContext()
  let fail = false
  const dispose = await registerSidebarBlock(context, {
    compute: () => {
      if (fail) throw new Error("boom")
      return { title: "Context", items: ["good"] }
    },
    minRefreshMs: 0,
    core: fakeCore(),
  })
  const box = context.slots[0].render()
  fail = true
  context.fire("session.execution.succeeded")
  // The last good numbers stay, with one line about why they are not current.
  expect(box.children[1].content).toBe("• good\n• stale · boom")
  // And a later good read clears the marker.
  fail = false
  context.fire("session.execution.succeeded")
  expect(box.children[1].content).toBe("• good")
  dispose()
})

test("the session the slot mounts for is the session compute reads", async () => {
  const context = fakeContext()
  const seen = []
  const dispose = await registerSidebarBlock(context, {
    compute: ({ sessionID } = {}) => {
      seen.push(sessionID)
      return { title: "Router", items: [`pin ${sessionID ?? "none"}`] }
    },
    minRefreshMs: 0,
    core: fakeCore(),
  })
  const box = context.slots[0].render({ sessionID: "ses_props" })
  expect(box.children[1].content).toBe("• pin ses_props")
  // A host that passes no props falls back to the session on screen.
  context.slots[0].render()
  expect(seen.at(-1)).toBe("ses_route")
  dispose()
})

test("a state write in this process repaints without any event", async () => {
  const context = fakeContext()
  let value = { title: "Router", items: ["cost"] }
  const dispose = await registerSidebarBlock(context, {
    compute: () => value,
    minRefreshMs: 0,
    core: fakeCore(),
  })
  const box = context.slots[0].render()
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-watch-")), "config.json")
  value = { title: "Router", items: ["quality"] }
  // A command writes state and fires no host event: the writer's notice is
  // what makes the block current.
  writeJsonAtomic(file, { policy: "quality" })
  expect(box.children[1].content).toBe("• quality")
  dispose()
  // Disposed blocks stop listening.
  value = { title: "Router", items: ["after"] }
  writeJsonAtomic(file, { policy: "after" })
  expect(box.children[1].content).toBe("• quality")
})

test("a host whose event bus lacks an event still gets a block", async () => {
  const context = fakeContext()
  context.data.on = (type) => {
    if (type === "config.updated") throw new Error("unknown event")
    return () => {}
  }
  const dispose = await registerSidebarBlock(context, {
    compute: () => ({ title: "Router", items: ["fine"] }),
    minRefreshMs: 0,
    core: fakeCore(),
  })
  expect(typeof dispose).toBe("function")
  const box = context.slots[0].render()
  expect(box.children[1].content).toBe("• fine")
  dispose()
})

test("dispose.refresh repaints inside the throttle window", async () => {
  const context = fakeContext()
  let value = { title: "Router", items: ["first"] }
  const dispose = await registerSidebarBlock(context, {
    compute: () => value,
    core: fakeCore(),
  })
  const box = context.slots[0].render()
  value = { title: "Router", items: ["now"] }
  dispose.refresh()
  expect(box.children[1].content).toBe("• now")
  dispose()
})

test("loadCore returns the injected core unchanged", async () => {
  const core = fakeCore()
  expect(await loadCore(core)).toBe(core)
})
