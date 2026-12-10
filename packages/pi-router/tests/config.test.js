import { expect, test, afterAll } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  agentDir,
  configPath,
  editExplicitList,
  explicitRefs,
  normalisePiConfig,
  parseRef,
  readConfig,
  readRaw,
  resetConfigCache,
  saveRaw,
  validateConfig,
} from "../src/config.js"

const AGENT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-cfg-"))
process.env.PI_CODING_AGENT_DIR = AGENT
afterAll(() => fs.rmSync(AGENT, { recursive: true, force: true }))

function write(raw) {
  fs.writeFileSync(configPath(), typeof raw === "string" ? raw : JSON.stringify(raw, null, 2))
  resetConfigCache()
}

test("parseRef splits provider/model and keeps an optional variant", () => {
  expect(parseRef("a/b")).toEqual({ providerID: "a", id: "b", variant: "default" })
  expect(parseRef("a/b#fast")).toEqual({ providerID: "a", id: "b", variant: "fast" })
  expect(parseRef("a/b#")).toEqual({ providerID: "a", id: "b", variant: "default" })
  expect(parseRef("no-slash")).toBeNull()
  expect(parseRef("/leading")).toBeNull()
  expect(parseRef("trailing/")).toBeNull()
  expect(parseRef("")).toBeNull()
  expect(parseRef(null)).toBeNull()
})

test("the effective config lifts legacy keys over the shared defaults", () => {
  const config = normalisePiConfig({
    settings: { policy: "quality" },
    models: ["a/b"],
    backup: "c/d",
    judge: { timeoutMs: 900 },
  })
  // settings.* lands at the top level; top-level keys would win if both.
  expect(config.policy).toBe("quality")
  // The legacy list becomes the pool, and Pi has no host favorites.
  expect(config.pool.source).toBe("list")
  expect(explicitRefs(config)).toEqual(["a/b"])
  expect(config.backup).toBe("c/d")
  // Judge defaults merge, not replace.
  expect(config.judge.timeoutMs).toBe(900)
  expect(config.judge.model).toBe("auto")
  // A top-level key beats the same key under settings.
  const both = normalisePiConfig({ settings: { policy: "quality" }, policy: "cost" })
  expect(both.policy).toBe("cost")
  // An explicit pool list wins over the legacy key.
  const explicit = normalisePiConfig({ models: ["old/ref"], pool: { models: ["new/ref"] } })
  expect(explicitRefs(explicit)).toEqual(["new/ref"])
  // favorites cannot survive: Pi has no favorites file to read.
  expect(normalisePiConfig({ pool: { source: "favorites" } }).pool.source).toBe("list")
})

test("validateConfig reports the problems a reader can see alone", () => {
  expect(validateConfig(normalisePiConfig({}))).toContain(
    "pool is empty — add models, e.g. /router pool add provider/model",
  )
  expect(validateConfig(normalisePiConfig({ models: ["bad ref"] }))).toContain(
    'unparseable model ref "bad ref" — expected provider/model',
  )
  expect(validateConfig(normalisePiConfig({ backup: "nope" }))).toContain(
    'backup "nope" is unparseable — expected provider/model',
  )
  expect(validateConfig(normalisePiConfig({ pool: { source: "everything" } }))).toContain(
    'unknown pool.source "everything" — using list',
  )
  expect(validateConfig(normalisePiConfig({ models: ["a/b"] }))).toEqual([])
})

test("readConfig re-reads when the file changes — no restart, no force", () => {
  write({ models: ["a/b"] })
  expect(explicitRefs(readConfig().config)).toEqual(["a/b"])
  // Same file, same cache.
  expect(explicitRefs(readConfig().config)).toEqual(["a/b"])
  write({ models: ["a/b", "c/d"] })
  expect(explicitRefs(readConfig().config)).toEqual(["a/b", "c/d"])
})

test("invalid feature mode retains the Pi pool only for the same file", () => {
  write({ settings: { economics: { calibration: "observe" } }, models: ["a/b"] })
  const good = readConfig().config
  expect(good.economics.calibration).toBe("observe")
  fs.writeFileSync(configPath(), JSON.stringify({ planningDelegate: { mode: "broken" } }))
  expect(readConfig({ force: true }).config).toEqual(good)
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-other-"))
  try {
    const env = { PI_CODING_AGENT_DIR: other }
    fs.writeFileSync(configPath(env), "{")
    expect(explicitRefs(readConfig({ env }).config)).toEqual([])
  } finally { fs.rmSync(other, { recursive: true, force: true }) }
})

test("an invalid file keeps the last good config and reports the error", () => {
  write({ models: ["a/b"] })
  expect(explicitRefs(readConfig().config)).toEqual(["a/b"]) // prime the cache with the good parse
  // An external edit (no reset — that is what hot reload looks like):
  fs.writeFileSync(configPath(), "{ not json")
  const state = readConfig()
  expect(state.error).toContain("invalid config")
  // Routing continues on the previous config instead of an empty pool.
  expect(explicitRefs(state.config)).toEqual(["a/b"])
  // A missing file is not an error: the defaults are the config.
  fs.unlinkSync(configPath())
  resetConfigCache()
  const fresh = readConfig()
  expect(fresh.error).toBeNull()
  expect(fresh.existed).toBe(false)
})

test("saveRaw writes what the mutator returned and invalidates the cache", () => {
  write({ models: ["a/b"] })
  saveRaw((raw) => ({ ...raw, policy: "latency" }))
  expect(readRaw().policy).toBe("latency")
  expect(readConfig().config.policy).toBe("latency")
  // The write preserves what the mutator did not touch.
  expect(readRaw().models).toEqual(["a/b"])
})

test("editExplicitList follows the list wherever the file keeps it", () => {
  // Current shape: pool.models.
  const current = editExplicitList({ pool: { models: ["a/b"] } }, (list) => [...list, "c/d"])
  expect(current.pool.models).toEqual(["a/b", "c/d"])
  // Legacy shape: top-level models, untouched elsewhere.
  const legacy = editExplicitList({ models: ["a/b"], debug: true }, (list) => list.filter((r) => r !== "a/b"))
  expect(legacy.models).toEqual([])
  expect(legacy.debug).toBe(true)
  // Neither shape yet: the list is created under pool.
  const fresh = editExplicitList({}, (list) => [...list, "a/b"])
  expect(fresh.pool.models).toEqual(["a/b"])
})

test("agentDir honours PI_CODING_AGENT_DIR over the default", () => {
  expect(agentDir()).toBe(AGENT)
  expect(agentDir({ HOME: "/home/x" })).toBe(path.join("/home/x", ".pi", "agent"))
  expect(agentDir({ PI_CODING_AGENT_DIR: "/custom" })).toBe("/custom")
})
