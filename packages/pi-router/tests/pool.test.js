import { expect, test, afterAll } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { resolvePool, catalogCost } from "../src/pool.js"

// Every disk-backed input is injected or pointed at a temp state root, so
// this file never reads a developer's real price table or turn log.
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-pool-"))
process.env.OMLX_ROUTER_STATE = STATE
afterAll(() => fs.rmSync(STATE, { recursive: true, force: true }))

/** A loopback model — local, catalog-priced. */
const LOCAL = {
  provider: "mock-a",
  id: "mimo",
  name: "MiMo Pro",
  baseUrl: "http://127.0.0.1:1234/v1",
  input: ["text"],
  cost: { input: 0.2, output: 0.8, cacheRead: 0.05, cacheWrite: 0.2 },
  contextWindow: 131072,
  maxTokens: 8192,
  reasoning: false,
}

/** A cloud model. */
const CLOUD = {
  provider: "cloud",
  id: "flash",
  name: "Flash",
  baseUrl: "https://api.example.com/v1",
  input: ["text"],
  cost: { input: 0.1, output: 0.4, cacheRead: 0.02, cacheWrite: 0.1 },
  contextWindow: 200000,
  maxTokens: 16384,
  reasoning: true,
}

/** A tiny-context model, below the default 32k floor. */
const TINY = { ...CLOUD, provider: "cloud", id: "tiny", name: "Tiny", contextWindow: 8000 }

const CATALOG = [LOCAL, CLOUD, TINY]

function config(overrides = {}) {
  return {
    pool: { source: "list", models: ["mock-a/mimo"], include: [], exclude: [], maxModels: 8,
      requireTools: true, minContext: 32000, localCostZero: true },
    quality: { source: "manual", overrides: {} },
    latency: { overrides: {}, localProviders: [] },
    pricing: { source: "modelsdev" },
    billing: null,
    overrides: {},
    ...overrides,
  }
}

const find = (parsed) =>
  CATALOG.find((m) => m.provider === parsed.providerID && m.id === parsed.id)
const available = () => CATALOG
const providerBaseURL = () => undefined

/** Injected inputs: an empty price table, no scores, no turns. */
const blank = { prices: { prices: {}, byId: {} }, qualityScores: null, turns: [] }

function resolve(cfg, extra = {}) {
  return resolvePool({
    config: cfg,
    available: available(),
    find,
    providerBaseURL,
    ...blank,
    ...extra,
  })
}

test("the list source resolves explicit refs and warns about the missing ones", () => {
  const { pool, source, warnings } = resolve(
    config({ pool: { ...config().pool, models: ["mock-a/mimo", "ghost/model"] } }),
  )
  expect(source).toBe("list")
  expect(pool.map((m) => `${m.providerID}/${m.modelID}`)).toEqual(["mock-a/mimo"])
  expect(warnings).toEqual(["missing: ghost/model"])
})

test("the available source takes every dispatchable model, then globs filter", () => {
  // TINY is dispatchable but below the 32k context floor, so the OpenCode
  // filter drops it from every source.
  const all = resolve(config({ pool: { ...config().pool, source: "available" } }))
  expect(all.pool.map((m) => m.modelID).sort()).toEqual(["flash", "mimo"])

  // include force-adds under the list source…
  const included = resolve(
    config({ pool: { ...config().pool, include: ["cloud/fl*"] } }),
  )
  expect(included.pool.map((m) => m.modelID).sort()).toEqual(["flash", "mimo"])

  // …and exclude drops from either.
  const excluded = resolve(
    config({ pool: { ...config().pool, source: "available", exclude: ["cloud/*"] } }),
  )
  expect(excluded.pool.map((m) => m.modelID)).toEqual(["mimo"])
})

test("the OpenCode filters apply: context floor and tools", () => {
  // TINY clears the explicit list but not the 32k minContext floor.
  const { pool } = resolve(config({ pool: { ...config().pool, models: ["cloud/tiny", "cloud/flash"] } }))
  expect(pool.map((m) => m.modelID)).toEqual(["flash"])

  // A per-model override can turn tools off, which requireTools then drops.
  const noTools = resolve(
    config({
      pool: { ...config().pool, models: ["cloud/flash"] },
      overrides: { "cloud/flash": { tools: false } },
    }),
  )
  expect(noTools.pool).toEqual([])

  // Lowering the floor lets the small model back in.
  const relaxed = resolve(
    config({ pool: { ...config().pool, models: ["cloud/tiny"], minContext: 4000 } }),
  )
  expect(relaxed.pool.map((m) => m.modelID)).toEqual(["tiny"])
})

test("loopback base URLs mark a model local; localProviders covers the rest", () => {
  const { pool } = resolve(config())
  const local = pool.find((m) => m.modelID === "mimo")
  expect(local.local).toBe(true)

  const both = { ...config().pool, source: "available" }
  const viaProvider = resolve(config({ pool: both }), {
    providerBaseURL: (id) => (id === "cloud" ? "http://localhost:9999/v1" : undefined),
  })
  expect(viaProvider.pool.find((m) => m.modelID === "flash").local).toBe(true)
  expect(viaProvider.pool.find((m) => m.modelID === "mimo").local).toBe(true)

  const viaList = resolve(
    config({ pool: both, latency: { overrides: {}, localProviders: ["cloud"] } }),
    { providerBaseURL: () => undefined },
  )
  expect(viaList.pool.find((m) => m.modelID === "flash").local).toBe(true)
  expect(viaList.pool.find((m) => m.modelID === "mimo").local).toBe(true)
})

test("prices follow plan → public table → catalog, and the unit price says which", () => {
  // Catalog only: the Pi cost shape maps cacheRead/cacheWrite into tiers.
  // (The local model's unit price is zero by definition — assert on cloud.)
  const catalog = resolve(config({ pool: { ...config().pool, models: ["cloud/flash"] } })).pool[0]
  expect(catalog.cost[0]).toMatchObject({ input: 0.1, output: 0.4, cache: { read: 0.02, write: 0.1 } })
  expect(catalog.costSource).toBe("catalog")
  expect(catalog.unitPrice.measured).toBe(false)
  expect(catalog.unitPrice.basis).toContain("stand-in")

  // A public table entry outranks the catalog.
  const tabled = resolve(
    config({ pool: { ...config().pool, models: ["cloud/flash"] } }),
    { prices: { prices: { "cloud/flash": [{ input: 1, output: 2 }] }, byId: {} } },
  ).pool[0]
  expect(tabled.cost[0]).toMatchObject({ input: 1, output: 2 })
  expect(tabled.costSource).toBe("modelsdev")

  // A configured plan outranks the table: Copilot Max is a dollar budget
  // ($100 buys $200 of list), so the tiers are the table at half price.
  const planned = resolve(
    config({
      pool: { ...config().pool, models: ["cloud/flash"] },
      billing: { vendor: "github-copilot", plan: "max" },
    }),
    { prices: { prices: { "cloud/flash": [{ input: 1, output: 2 }] }, byId: {} } },
  ).pool[0]
  expect(planned.costSource).toBe("plan")
  expect(planned.cost[0].input).toBeCloseTo(0.5, 6)
})

test("measured turns move the unit price from stand-in to measured", () => {
  const turns = [
    { usedModel: "cloud/flash", tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 700, write: 150 } } },
    { usedModel: "cloud/flash", tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 700, write: 150 } } },
  ]
  const list = { ...config().pool, models: ["cloud/flash"] }
  const { pool } = resolve(config({ pool: list }), { turns })
  const unit = pool[0].unitPrice
  expect(unit.measured).toBe(true)
  expect(unit.basis).toContain("2 turns")
  // shares: read 1400, in 200, write 300, out 100 (of 2000) →
  // 0.7×0.02 + 0.1×0.1 + 0.15×0.1 + 0.05×0.4 = 0.059 $/Mtok
  expect(unit.usdPerMTok).toBeCloseTo(0.059, 6)

  // A local model burns no allowance whatever the mix says.
  const local = resolve(config(), { turns: [
    { usedModel: "mock-a/mimo", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
  ] }).pool[0]
  expect(local.unitPrice.usdPerMTok).toBe(0)
  expect(local.unitPrice.basis).toContain("local")
})

test("quality: a manual override wins, the measured score table fills in", () => {
  const scored = resolve(config(), {
    qualityScores: { "mimo": { quality: 0.9, source: "lmarena" } },
  }).pool[0]
  expect(scored.qualityOverride).toBe(0.9)
  expect(scored.qualitySource).toBe("lmarena")

  const overridden = resolve(
    config({ overrides: { "mock-a/mimo": { quality: 0.42 } } }),
    { qualityScores: { mimo: { quality: 0.9, source: "lmarena" } } },
  ).pool[0]
  expect(overridden.qualityOverride).toBe(0.42)
  expect(overridden.qualitySource).toBe("override")
})

test("per-model overrides reach cost, limits, and latency", () => {
  const { pool } = resolve(
    config({
      pool: { ...config().pool, models: ["cloud/flash"] },
      overrides: {
        "cloud/flash": {
          cost: { input: 9, output: 9 },
          contextWindow: 50000,
          latencyMs: 1234,
        },
      },
    }),
  )
  const entry = pool[0]
  expect(entry.cost[0].input).toBe(9)
  expect(entry.limit.context).toBe(50000)
  expect(entry.latencyOverrideMs).toBe(1234)
})

test("catalogCost maps Pi's cost shape onto tier entries the core understands", () => {
  expect(catalogCost({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 })).toEqual([
    { input: 1, output: 2, cache: { read: 0.5, write: 1 } },
  ])
  expect(catalogCost({ input: 1, output: 2, tiers: [
    { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 200000 },
  ] })).toEqual([
    { input: 1, output: 2, cache: { read: undefined, write: undefined } },
    { input: 3, output: 4, cache: { read: 0, write: 0 }, tier: { type: "context", size: 200000 } },
  ])
  expect(catalogCost(null)).toBeNull()
})
