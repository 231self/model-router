import { expect, test, afterAll } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  completionTracker,
  createDecision,
  decisionStore,
  toWebDecision,
} from "../src/decisions.js"
import { registerInspection } from "../src/inspection.js"
import { explicitRefs, readConfig, resetConfigCache } from "../src/config.js"

// Commands read the config and the turn log through the environment; point
// both at temp dirs so a developer's real Pi state is never touched.
const AGENT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-agent-"))
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-state-"))
process.env.PI_CODING_AGENT_DIR = AGENT
process.env.OMLX_ROUTER_STATE = STATE
afterAll(() => {
  fs.rmSync(AGENT, { recursive: true, force: true })
  fs.rmSync(STATE, { recursive: true, force: true })
})

test("two processes can rotate the same log without mixed or partial records", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-writers-"))
  const module = new URL("../src/decisions.js", import.meta.url).href
  const script = `
    import { decisionStore } from ${JSON.stringify(module)}
    const [dir, writer] = process.argv.slice(1)
    const store = decisionStore(dir, 1024)
    for (let i = 0; i < 180; i++) {
      store.append({version:1,type:"decision",id:writer+"-"+i,chosen:writer})
      if (i % 8 === 0) await Bun.sleep(2)
    }`
  try {
    const writers = ["A", "B"].map((name) =>
      Bun.spawn([process.execPath, "-e", script, dir, name], { stderr: "inherit" }))
    expect(await Promise.all(writers.map((p) => p.exited))).toEqual([0, 0])
    const files = fs.readdirSync(dir)
    expect(files.sort()).toEqual(["pi-router-decisions.jsonl", "pi-router-decisions.jsonl.previous"])
    const ids = new Set()
    for (const file of files) {
      const p = path.join(dir, file)
      expect(fs.statSync(p).size).toBeLessThanOrEqual(1024)
      for (const line of fs.readFileSync(p, "utf8").trimEnd().split("\n")) {
        const record = JSON.parse(line)
        expect(record.id).toStartWith(`${record.chosen}-`)
        expect(ids.has(record.id)).toBe(false)
        ids.add(record.id)
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
})

function decision(session = "local", chosen = "p/model") {
  return createDecision({
    session, chosen, path: "core", judge: { outcome: "fresh", ms: 1 }, routeMs: 3,
    log: { policy: "cost", reason: "first-turn", prompt: "PRIVATE", top: [
      { providerID: "p", id: "model", score: 0.75, secret: "PRIVATE" },
    ], verdict: { task: "edit", complexity: 2, prompt: "PRIVATE" } },
  })
}

test("records only decision signals and handles rotation, partial lines and unknown versions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-log-"))
  try {
    const store = decisionStore(dir, 800)
    const file = path.join(dir, "pi-router-decisions.jsonl")
    store.append(decision())
    store.append(decision())
    store.append(decision())
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    fs.appendFileSync(file, '{"version":999,"type":"decision","id":"ignore"}\n{"broken"')
    expect(store.recent()).toHaveLength(2)
    expect(JSON.stringify(store.recent())).not.toContain("PRIVATE")
    expect(fs.readFileSync(file, "utf8")).not.toContain("PRIVATE")
    expect(() => decisionStore(path.join(dir, "missing")).append(decision())).not.toThrow()
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
})

test("completion matching separates sessions, continuations and duplicate events", () => {
  const events = []
  const tracker = completionTracker((event) => events.push(event))
  const message = {
    role: "assistant", provider: "p", model: "model", timestamp: 1, stopReason: "toolUse",
    usage: { input: 42, cacheRead: 0 }, content: "PRIVATE",
  }
  const first = decision()
  const other = decision("other")
  tracker.dispatch(first)
  tracker.dispatch(other)
  tracker.start("local", message)
  tracker.start("other", message)
  tracker.end("local", message)
  tracker.end("local", message)
  tracker.end("other", { ...message, stopReason: "aborted" })
  const second = decision()
  tracker.dispatch(second)
  tracker.start("local", { ...message, timestamp: 2 })
  tracker.end("local", message)
  tracker.end("local", { ...message, timestamp: 2, stopReason: "error", errorMessage: "PRIVATE" })
  expect(events.map(({ id }) => id)).toEqual([first.id, other.id, second.id])
  expect(events[0].usage).toMatchObject({ input: 42, cacheRead: 0, cacheWrite: null })
  expect(events[1].usage).toBeNull()
  expect(events[2].usage).toBeNull()
  expect(JSON.stringify(events)).not.toContain("PRIVATE")
})

test('only the matched successful user dispatch contributes physical cache evidence', () => {
  const events = [], tracker = completionTracker(e => events.push(e))
  for (const [path,status] of [['core','stop'],['sticky','stop'],['core','aborted'],['backup','stop']]) {
    tracker.dispatch({ ...decision(), path }, 'disjoint')
    const message = { role:'assistant', provider:'p', model:'model', timestamp:7, stopReason:status,
      usage:{input:20000,cacheRead:75000,cacheWrite:5000} }
    tracker.start('local',message); tracker.end('local',message)
  }
  expect(events.map(e => e.cacheUsage?.readShare)).toEqual([0.75,undefined,undefined,undefined])
})

test("ambiguous completions are not attributed", () => {
  const events = []
  const tracker = completionTracker((event) => events.push(event))
  tracker.dispatch(decision())
  tracker.dispatch(decision())
  const message = { role: "assistant", provider: "p", model: "model", timestamp: 1 }
  tracker.start("local", message)
  tracker.end("local", message)
  tracker.reset("local")
  tracker.dispatch(decision())
  tracker.end("local", message)
  expect(events).toEqual([])
})

function poolEntry(providerID = "p", modelID = "model") {
  return {
    providerID,
    modelID,
    name: modelID,
    variant: "default",
    local: false,
    cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 1 } }],
    costSource: "catalog",
    unitPrice: null,
    limit: { context: 128000, output: 8192 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    reasoning: false,
    status: "active",
    qualityOverride: null,
    qualitySource: null,
    latencyOverrideMs: null,
  }
}

const notices = []

/** The runtime the command handler sees: the pool resolves from the real
 * (temp-dir) config file, so `pool add` can be asserted end to end. */
function runtime(overrides = {}) {
  return {
    store: { recent: () => [] },
    catalogRefs: () => ["p/model", "q/other"],
    poolRefs: () => explicitRefs(readConfig().config),
    pool: () => {
      const { config } = readConfig()
      return {
        pool: explicitRefs(config).map(() => poolEntry()),
        source: config.pool?.source ?? "list",
        warnings: [],
      }
    },
    judgeStatus: () => "enabled (loopback)",
    sessionKey: () => "ses_test",
    coreAbi: () => 1,
    ...overrides,
  }
}

function commandFor(rt) {
  let command
  registerInspection(
    { on() {}, registerCommand(name, options) { command = options } },
    rt,
  )
  return command
}

function ctxWith() {
  return {
    ui: { notify: (text) => notices.push(text) },
    modelRegistry: {
      find: (provider, id) =>
        provider === "p" && id === "model" ? { provider, id } : undefined,
      getAvailable: () => [{ provider: "p", id: "model" }],
    },
  }
}

test("Pi commands explain the pool, the config, and handle empty history", async () => {
  resetConfigCache()
  notices.length = 0
  const command = commandFor(runtime())
  const ctx = ctxWith()
  for (const args of ["help", "pool", "recent", "status", "explain", "timing", "unknown"]) {
    await command.handler(args, ctx)
  }
  expect(notices[0]).toContain("/router web")
  expect(notices[1]).toContain("independent of Pi's model selector")
  expect(notices[2]).toContain("No Pi routing decisions")
  expect(notices[3]).toContain("policy cost")
  expect(notices[3]).toContain("config")
  expect(notices[4]).toContain("No routing decision recorded for this session")
  expect(notices[5]).toContain("No turn timings recorded yet")
  expect(notices[6]).toContain("Unknown router command")
})

test("pool add writes the config and pool remove excludes the model", async () => {
  resetConfigCache()
  notices.length = 0
  const command = commandFor(runtime())
  const ctx = ctxWith()

  await command.handler("pool add not-a-ref", ctx)
  expect(notices.at(-1)).toContain("not a provider/model reference")

  await command.handler("pool add missing/model", ctx)
  expect(notices.at(-1)).toContain("not in Pi's catalog")

  await command.handler("pool add p/model", ctx)
  expect(notices.at(-1)).toContain("is in the pool")
  expect(explicitRefs(readConfig().config)).toContain("p/model")

  await command.handler("pool add p/model", ctx)
  expect(notices.at(-1)).toContain("already in the pool")

  await command.handler("pool remove p/model", ctx)
  expect(notices.at(-1)).toContain("removed from the pool")
  expect(explicitRefs(readConfig().config)).not.toContain("p/model")
  expect(readConfig().config.pool.exclude).toContain("p/model")
})

test("policy and on/off persist to the config file", async () => {
  resetConfigCache()
  notices.length = 0
  const command = commandFor(runtime())
  const ctx = ctxWith()

  await command.handler("policy quality", ctx)
  expect(readConfig().config.policy).toBe("quality")
  expect(notices.at(-1)).toContain("applies on the next turn")

  await command.handler("policy nonsense", ctx)
  expect(notices.at(-1)).toContain("unknown policy")

  await command.handler("off", ctx)
  expect(readConfig().config.enabled).toBe(false)
  await command.handler("on", ctx)
  expect(readConfig().config.enabled).toBe(true)
})

test("argument autocompletion offers subcommands and catalog model names", () => {
  // Seed the file so `pool remove` has a configured ref to offer.
  fs.writeFileSync(path.join(AGENT, "pi-router.json"), JSON.stringify({ models: ["p/model"] }))
  resetConfigCache()
  const command = commandFor(runtime())
  const plain = command.getArgumentCompletions("sta")
  expect(plain.map((item) => item.value)).toContain("status")
  const add = command.getArgumentCompletions("pool add q/")
  expect(add).toEqual([{ value: "pool add q/other", label: "q/other" }])
  const remove = command.getArgumentCompletions("pool remove p/model")
  expect(remove).toEqual([{ value: "pool remove p/model", label: "p/model" }])
  expect(command.getArgumentCompletions("zzz")).toBeNull()
})

test("dashboard rows project decisions without leaking raw fields", () => {
  const row = decision("local", "p/<script>")
  const web = toWebDecision({ ...row, completion: { actual: "p/actual", status: "stop" } })
  expect(web.ts).toBe(row.at)
  expect(web.stage).toBe("core")
  expect(web.turnClass).toBe("edit")
  expect(web.complexity).toBe(2)
  expect(web.judge).toBe("fresh")
  expect(web.applied).toBe("p/actual")
  expect(web.candidates).toEqual([{ model: "p/model", score: 0.75 }])
  expect(web.session).toBe("local")
  expect(JSON.stringify(web)).not.toContain("PRIVATE")
})
