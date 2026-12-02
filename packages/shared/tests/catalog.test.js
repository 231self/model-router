import { expect, test } from "bun:test"

import { repairModelCatalog } from "../src/catalog.js"

/** A fake host with the location data API the repair uses. */
function fakeHost({ providers = [], models = [], sync } = {}) {
  const state = { providers, models, syncs: 0, listeners: new Map() }
  const context = {
    data: {
      location: {
        default: () => ({ directory: "/p" }),
        model: {
          list: () => state.models,
          sync: async () => {
            state.syncs += 1
            await sync?.(state)
          },
        },
        provider: {
          list: () => state.providers,
          sync: async () => {},
        },
      },
      on: (type, handler) => {
        state.listeners.set(type, handler)
        return () => state.listeners.delete(type)
      },
    },
  }
  return { context, state }
}

test("a host without the location data API is left alone", () => {
  expect(repairModelCatalog({})).toBeNull()
  expect(repairModelCatalog({ data: {} })).toBeNull()
  expect(repairModelCatalog({ data: { location: { model: { list: () => [] } } } })).toBeNull()
})

test("a free-only install settles after one check", async () => {
  const { context, state } = fakeHost({
    providers: [{ id: "opencode" }],
    models: [{ providerID: "opencode", id: "seaglass-alpha-free" }],
  })
  const stop = repairModelCatalog(context, { delaysMs: [1, 1, 1] })
  await Bun.sleep(20)
  expect(state.syncs).toBe(1)
  stop()
})

test("an empty store is retried even before any provider is listed", async () => {
  const { context, state } = fakeHost({ providers: [], models: [] })
  const stop = repairModelCatalog(context, { delaysMs: [1, 1, 1] })
  await Bun.sleep(20)
  // Empty is the state a service restart leaves: keep asking, then stop.
  expect(state.syncs).toBe(4)
  stop()
})

test("an empty catalog is retried until the providers have models", async () => {
  const { context, state } = fakeHost({
    providers: [{ id: "openai" }, { id: "deepseek" }],
    // The service finishes reading its catalog after the first check.
    sync: (self) => {
      if (self.syncs >= 2) self.models = [{ providerID: "openai", id: "a" }, { providerID: "deepseek", id: "b" }]
    },
  })
  const stop = repairModelCatalog(context, { delaysMs: [1, 1, 1, 1] })
  await Bun.sleep(20)
  expect(state.syncs).toBe(2)
  stop()
})

test("one provider without models keeps the repair going, then it gives up", async () => {
  const { context, state } = fakeHost({ providers: [{ id: "openai" }], models: [] })
  const stop = repairModelCatalog(context, { delaysMs: [1, 1] })
  await Bun.sleep(30)
  // Initial check plus two retries, then it stops instead of spinning.
  expect(state.syncs).toBe(3)
  stop()
})

test("a failing sync never throws and never stops the retries", async () => {
  const { context, state } = fakeHost({
    providers: [{ id: "openai" }],
    sync: () => {
      throw new Error("service down")
    },
  })
  const stop = repairModelCatalog(context, { delaysMs: [1, 1] })
  await Bun.sleep(30)
  expect(state.syncs).toBe(3)
  stop()
})

test("a reconnect asks for one more check", async () => {
  const { context, state } = fakeHost({
    providers: [{ id: "opencode" }],
    models: [{ providerID: "opencode", id: "seaglass-alpha-free" }],
  })
  const stop = repairModelCatalog(context, { delaysMs: [1] })
  await Bun.sleep(5)
  expect(state.syncs).toBe(1)
  state.listeners.get("server.connected")?.()
  await Bun.sleep(5)
  expect(state.syncs).toBe(2)
  stop()
})

test("disposing stops the retries and the event", async () => {
  const { context, state } = fakeHost({ providers: [{ id: "openai" }] })
  const stop = repairModelCatalog(context, { delaysMs: [5, 5, 5] })
  await Bun.sleep(2)
  stop()
  const afterDispose = state.syncs
  await Bun.sleep(30)
  expect(state.syncs).toBe(afterDispose)
  expect(state.listeners.size).toBe(0)
})
