import { expect, test } from "bun:test"

import {
  buildCoreRequest,
  classifyFailure,
  extractTurnSignals,
  fitLearned,
  guardErrorFromStream,
  guardRatioFrom,
  isLoopbackURL,
  learnedCeiling,
  planRoute,
  poolModel,
  producedOutput,
  toPiResult,
} from "../src/adapter.js"

const BACKUP = { providerID: "mock-b", id: "deepseek-flash", variant: "default" }

function guardFailure(message = {}) {
  return {
    model: { providerID: "mock-a", id: "mimo-v2.6-pro" },
    thinkingLevel: "medium",
    message: {
      stopReason: "error",
      errorMessage: "oMLX prefill memory guard rejected this prompt: 29.06 GB estimated peak",
      ...message,
    },
  }
}

test("classifyFailure recognises the prefill guard and nothing else", () => {
  expect(classifyFailure(guardFailure())).toBe("prefill-guard")
  expect(
    classifyFailure({ message: { errorMessage: "Prefill would require 103 GB; limit is 95 GB" } }),
  ).toBe("prefill-guard")
  expect(classifyFailure({ message: { errorMessage: "HTTP 400: bad request" } })).toBe("other")
  expect(classifyFailure({ message: { errorMessage: "rate limited", stopReason: "429" } })).toBe("other")
  expect(classifyFailure(undefined)).toBe("other")
})

test("producedOutput is false for a rejection before any output", () => {
  expect(producedOutput(guardFailure())).toBe(false)
  expect(producedOutput(guardFailure({ content: [{ type: "text", text: "partial" }] }))).toBe(true)
  expect(producedOutput(guardFailure({ toolCalls: [{ id: "t1" }] }))).toBe(true)
})

test("user turns route through the core with a fresh retry allowance", () => {
  const plan = planRoute({
    request: { reason: "user" },
    state: { backupUsed: true, toolsDone: true, pin: { model: null } },
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("core")
  expect(plan.state.backupUsed).toBe(false)
  expect(plan.state.toolsDone).toBe(false)
  expect(plan.state.pin).toEqual({ model: null })
})

test("tool follow-ups stick to the previous model", () => {
  const plan = planRoute({
    request: { reason: "continuation", previous: { model: { id: "m" } } },
    state: {},
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("sticky")
  expect(plan.state.toolsDone).toBe(true)
})

test("a prefill-guard rejection gets exactly one permitted backup", () => {
  const plan = planRoute({
    request: { reason: "retry", failed: guardFailure() },
    state: {},
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("backup")
  expect(plan.state.backupUsed).toBe(true)

  // Second rejection in the same user turn: no second backup.
  const again = planRoute({
    request: { reason: "retry", failed: guardFailure() },
    state: plan.state,
    config: { backup: BACKUP },
  })
  expect(again.kind).toBe("stop")
  expect(again.error).toContain("no permitted backup remains")
})

test("no backup configured stops instead of replaying", () => {
  const plan = planRoute({
    request: { reason: "retry", failed: guardFailure() },
    state: {},
    config: {},
  })
  expect(plan.kind).toBe("stop")
  expect(plan.error).toContain("no backup model is configured")
})

test("a rejection after tool execution does not switch providers", () => {
  const plan = planRoute({
    request: { reason: "retry", failed: guardFailure() },
    state: { toolsDone: true },
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("stop")
  expect(plan.error).toContain("tool execution already started")
})

test("a rejection after partial output does not switch providers", () => {
  const plan = planRoute({
    request: {
      reason: "retry",
      failed: guardFailure({ content: [{ type: "text", text: "half an answer" }] }),
    },
    state: {},
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("stop")
})

test("an ordinary failure keeps the failed model — Pi's own retry", () => {
  const plan = planRoute({
    request: {
      reason: "retry",
      failed: { model: { id: "m" }, message: { errorMessage: "HTTP 400: bad request" } },
    },
    state: {},
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("keep")
})

test("direct requests use the default without touching state", () => {
  const plan = planRoute({
    request: { reason: "direct" },
    state: { pin: { model: null } },
    config: { backup: BACKUP },
  })
  expect(plan.kind).toBe("default")
  expect(plan.state).toEqual({ pin: { model: null } })
})

test("turn signals carry sizes, not prompt content, onward", () => {
  const signals = extractTurnSignals([
    { role: "system", content: "you are terse" },
    { role: "user", content: [{ type: "text", text: "hello world" }, { type: "image" }] },
  ])
  expect(signals.images).toBe(1)
  expect(signals.promptText).toBe("hello world")
  expect(signals.promptTokens).toBeGreaterThan(0)
  expect(signals.lastContextTokens).toBeGreaterThan(0)
})

test("the core request matches the routing contract", () => {
  const request = buildCoreRequest({
    sessionId: "ses_1",
    signals: extractTurnSignals([{ role: "user", content: "hi" }]),
    pool: [poolModel({ ref: BACKUP, model: { name: "DeepSeek", cost: { input: 0.2, output: 0.8 } } })],
    state: { pin: { model: BACKUP }, stats: { decisions: 3, switches: 1 } },
    config: {},
    nowMs: 1000,
  })
  expect(request.abi).toBe(1)
  expect(request.host).toBe("pi")
  expect(request.settings.judge.enabled).toBe(false)
  expect(request.pool[0]).toMatchObject({
    providerID: "mock-b",
    modelID: "deepseek-flash",
    local: false,
  })
  expect(request.pool[0].cost[0]).toMatchObject({ input: 0.2, output: 0.8 })
  expect(request.pin).toEqual({ model: BACKUP })
  expect(request.stats.decisions).toBe(3)
})

test("toPiResult keeps the core decision and advances state", () => {
  const out = toPiResult({
    result: {
      decision: { providerID: "mock-b", id: "deepseek-flash", variant: "default" },
      pin: { model: BACKUP },
    },
    state: { stats: { decisions: 1, switches: 0 } },
    thinkingLevel: "high",
    fallback: BACKUP,
  })
  expect(out.ref).toEqual(BACKUP)
  expect(out.thinkingLevel).toBe("high")
  expect(out.state.current).toEqual(BACKUP)
  expect(out.state.pin).toEqual({ model: BACKUP })
  expect(out.state.stats.decisions).toBe(2)
})

test("toPiResult falls back when the core declines to decide", () => {
  const out = toPiResult({
    result: { action: "skip", reason: "no_pool" },
    state: {},
    thinkingLevel: "low",
    fallback: BACKUP,
  })
  expect(out.ref).toEqual(BACKUP)
  expect(out.state.stats.decisions).toBe(0)
})

test("poolModel maps registry cost and limits into the core shape", () => {
  const model = poolModel({
    ref: BACKUP,
    model: {
      name: "DeepSeek Flash",
      cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 1 },
      contextWindow: 131072,
      maxTokens: 8192,
      input: ["text", "image"],
      reasoning: true,
    },
    override: { quality: 0.7 },
  })
  expect(model.limit).toEqual({ context: 131072, output: 8192 })
  expect(model.cost[0].cache).toEqual({ read: 0.25, write: 1 })
  expect(model.capabilities.tools).toBe(true)
  expect(model.reasoning).toBe(true)
  expect(model.qualityOverride).toBe(0.7)
})

test("guardErrorFromStream finds the guard in every frame shape", () => {
  expect(guardErrorFromStream({ error: { code: "prefill_memory_exceeded", message: "x" } })).toBeTruthy()
  expect(guardErrorFromStream({ type: "error", message: "oMLX prefill memory guard rejected this prompt" })).toBeTruthy()
  expect(guardErrorFromStream('{"error":{"message":"Prefill would require ~43 GB peak; limit is 40 GB"}}')).toBeTruthy()
  expect(guardErrorFromStream({ type: "response.output_text.delta", delta: "hello" })).toBe(null)
  expect(guardErrorFromStream({ error: { message: "HTTP 400: bad request" } })).toBe(null)
  expect(guardErrorFromStream(null)).toBe(null)
})

test("guardRatioFrom reads both oMLX wordings and ignores prose", () => {
  expect(guardRatioFrom("29.06 GB estimated peak against 24.52 GB allowed")).toBeCloseTo(24.52 / 29.06, 5)
  expect(
    guardRatioFrom("Prefill would require ~103.64 GB peak (current 91.71 + KV+SDPA 11.93) but the prefill limit is 95.78 GB"),
  ).toBeCloseTo(95.78 / 103.64, 5)
  expect(guardRatioFrom("no numbers here")).toBe(null)
})

test("learnedCeiling scales the failed size by the guard's own ratio", () => {
  expect(learnedCeiling(50_000, "29.06 GB estimated peak against 24.52 GB allowed")).toBe(
    Math.round((50_000 * 24.52) / 29.06),
  )
  // No numbers in the message: the failed size is the conservative ceiling.
  expect(learnedCeiling(50_000, "prefill memory guard rejected this prompt")).toBe(50_000)
  expect(learnedCeiling(0, "x")).toBe(0)
})

test("fitLearned keeps turns away from models with a smaller ceiling", () => {
  const pool = [
    { providerID: "a", modelID: "big" },
    { providerID: "b", modelID: "small" },
  ]
  const learned = { "b/small": { maxInputTokens: 1000 } }
  expect(fitLearned(pool, learned, 5000)).toEqual([pool[0]])
  expect(fitLearned(pool, learned, 500)).toEqual(pool)
  // Never dead-end a turn on a learned guess.
  expect(fitLearned([pool[1]], learned, 5000)).toEqual([pool[1]])
  expect(fitLearned(pool, {}, 999999)).toEqual(pool)
})

test("isLoopbackURL only accepts this machine", () => {
  expect(isLoopbackURL("http://127.0.0.1:1234/v1")).toBe(true)
  expect(isLoopbackURL("http://localhost:1234/v1")).toBe(true)
  expect(isLoopbackURL("https://api.deepseek.com/v1")).toBe(false)
  expect(isLoopbackURL("not a url")).toBe(false)
})
