import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { appendDecision, sessionHash, writePin } from "@231self/opencode-shared/state.js"
import { ago, decisionLine, modelFromRef, registerRouterSidebar, routerSidebarBlock } from "../src/tui-sidebar.js"

test("the router block leads with the decision, then the evidence", () => {
  const block = routerSidebarBlock({
    enabled: true,
    policy: "cost",
    model: { providerID: "xiaomi-token-plan-sgp", id: "mimo-v2.6-pro" },
    decision: { reason: "pin-kept", model: { providerID: "xiaomi-token-plan-sgp", id: "mimo-v2.6-pro" } },
    pin: { model: { providerID: "xiaomi-token-plan-sgp", id: "mimo-v2.6-pro" }, source: "auto" },
    quality: { value: 0.83, checkedAt: Date.now() - 30 * 60000 },
    judge: { model: "auto" },
  })
  expect(block.title).toBe("Router")
  for (const item of block.items) expect(item.length).toBeLessThanOrEqual(72)
  // The conclusion comes first: what the router chose and why.
  expect(block.items[0]).toBe("running xiaomi-token-plan-sgp/mimo-v2.6-pro · kept for cache")
  // Then the policy that decided it, and the evidence behind it.
  expect(block.items[1]).toBe("policy cost")
  expect(block.items[2]).toBe("pin auto")
  expect(block.items[3]).toContain("quality 0.83")
  expect(block.items[4]).toBe("judge auto")
})

test("a forced pin says forced, and a disabled router says off", () => {
  const block = routerSidebarBlock({
    enabled: false,
    policy: "quality",
    model: null,
    pin: { model: { providerID: "a", id: "b" }, forced: true },
  })
  expect(block.items[0]).toBe("router off")
  expect(block.items[1]).toBe("no model selected")
  expect(block.items[2]).toBe("pin forced")
})

test("ages read as minutes, hours, days", () => {
  const now = Date.now()
  expect(ago(now - 5 * 60000, now)).toBe("5m")
  expect(ago(now - 3 * 3600000, now)).toBe("3h")
  expect(ago(now - 2 * 86400000, now)).toBe("2d")
})

test("each decision reason reads as an action, not a code", () => {
  const model = { providerID: "deepseek", id: "deepseek-flash" }
  const line = (reason) => routerSidebarBlock({ model, decision: { reason } }).items[0]
  expect(line("pin-kept")).toBe("running deepseek/deepseek-flash · kept for cache")
  expect(line("best-model")).toBe("running deepseek/deepseek-flash · first pick")
  expect(line("cheaper-model")).toBe("running deepseek/deepseek-flash · switched · cheaper")
  expect(line("quality-gate")).toBe("running deepseek/deepseek-flash · switched · quality gate")
  expect(line("forced")).toBe("running deepseek/deepseek-flash · pinned by you")
  // An unknown reason is shown rather than dropped, so a new one stays visible.
  expect(line("something-new")).toContain("something-new")
})

test("no decision yet shows the model without inventing a reason", () => {
  const block = routerSidebarBlock({ model: { providerID: "deepseek", id: "deepseek-flash" } })
  expect(block.items[0]).toBe("running deepseek/deepseek-flash")
})

test("a disabled router reports state, not a decision it is not making", () => {
  const block = routerSidebarBlock({
    enabled: false,
    model: { providerID: "deepseek", id: "deepseek-flash" },
    decision: { reason: "pin-kept" },
    pin: { model: { providerID: "a", id: "b" }, forced: true },
  })
  expect(block.items[0]).toBe("router off")
  expect(block.items[1]).toBe("running deepseek/deepseek-flash")
  // No "kept for cache": nothing is deciding while the router is off.
  expect(block.items.some((item) => item.includes("kept for cache"))).toBe(false)
})

test("the block shows the running model after failover clears the pin", () => {
  // Failover writes `model: null` (routing is free again) and the decision
  // log stores `chosen`, not `model`. The panel must still name what runs.
  expect(modelFromRef("deepseek/deepseek-flash")).toEqual({ providerID: "deepseek", id: "deepseek-flash" })
  expect(decisionLine(null, modelFromRef("deepseek/deepseek-flash"))).toBe("running deepseek/deepseek-flash")
  // And with a reason from the decision, it stays one line.
  expect(decisionLine({ reason: "pin-kept" }, modelFromRef("deepseek/deepseek-flash"))).toContain("running deepseek/deepseek-flash ·")
  expect(modelFromRef("nope")).toBe(null)
})

/** Isolated config and state, so no test can touch the user's files. */
function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omlx-router-sidebar-"))
  return {
    OMLX_ROUTER_CONFIG: path.join(dir, "config.json"),
    OMLX_ROUTER_STATE: path.join(dir, "state"),
  }
}

/** The two renderables the host would show: [title, bullets]. */
function fakeCore() {
  class TextRenderable {
    constructor(_ctx, options) {
      this.content = options?.content ?? ""
    }
  }
  class BoxRenderable {
    constructor() {
      this.children = []
    }
    add(child) {
      this.children.push(child)
      return this.children.length
    }
  }
  return { TextRenderable, BoxRenderable }
}

/** A host context that records the slot claim and its event subscriptions. */
function hostContext() {
  const slots = []
  const listeners = new Map()
  return {
    slots,
    listeners,
    renderer: {},
    ui: {
      slot: (input) => (slots.push(input), () => slots.splice(slots.indexOf(input), 1)),
      router: { current: () => null },
      toast: { show: async () => {} },
    },
    data: {
      on: (type, handler) => {
        listeners.set(type, handler)
        return () => listeners.delete(type)
      },
    },
    fire(type) {
      for (const handler of listeners.get(type) ?? []) handler({ type, data: {} })
    },
  }
}

test("a decision from another session does not overwrite this one", async () => {
  const env = tempEnv()
  const saved = { ...process.env }
  Object.assign(process.env, env)
  try {
    // One log, two sessions, newest record from the other one.
    appendDecision("opencode", { session: sessionHash("ses_mine"), chosen: "mine/model", reason: "cheaper-model" })
    appendDecision("opencode", { session: sessionHash("ses_other"), chosen: "other/model", reason: "forced" })
    const context = hostContext()
    const dispose = await registerRouterSidebar(context, { core: fakeCore(), minRefreshMs: 0 })
    const box = context.slots[0].render({ sessionID: "ses_mine" })
    expect(box.children[1].content).toContain("running mine/model · switched · cheaper")
    expect(box.children[1].content).not.toContain("other/model")
    // Mounting the other session names that session's decision instead.
    context.slots[0].render({ sessionID: "ses_other" })
    expect(box.children[1].content).toContain("running other/model · pinned by you")
    dispose()
  } finally {
    process.env.OMLX_ROUTER_CONFIG = saved.OMLX_ROUTER_CONFIG
    process.env.OMLX_ROUTER_STATE = saved.OMLX_ROUTER_STATE
    if (saved.OMLX_ROUTER_CONFIG === undefined) delete process.env.OMLX_ROUTER_CONFIG
    if (saved.OMLX_ROUTER_STATE === undefined) delete process.env.OMLX_ROUTER_STATE
  }
})

test("a pin written in this process repaints the block", async () => {
  const env = tempEnv()
  const saved = { ...process.env }
  Object.assign(process.env, env)
  try {
    const context = hostContext()
    const dispose = await registerRouterSidebar(context, { core: fakeCore(), minRefreshMs: 0 })
    const box = context.slots[0].render({ sessionID: "ses_pin" })
    expect(box.children[1].content).toContain("no model selected")
    // `/router pin` writes the pin file and fires no host event; the block
    // still has to notice.
    writePin("opencode", "ses_pin", { model: { providerID: "mine", id: "pinned" }, forced: true })
    // No decision record for this session, so no reason is invented: the pin
    // line says what happened.
    expect(box.children[1].content).toContain("running mine/pinned")
    expect(box.children[1].content).toContain("pin forced")
    dispose()
  } finally {
    process.env.OMLX_ROUTER_CONFIG = saved.OMLX_ROUTER_CONFIG
    process.env.OMLX_ROUTER_STATE = saved.OMLX_ROUTER_STATE
    if (saved.OMLX_ROUTER_CONFIG === undefined) delete process.env.OMLX_ROUTER_CONFIG
    if (saved.OMLX_ROUTER_STATE === undefined) delete process.env.OMLX_ROUTER_STATE
  }
})
