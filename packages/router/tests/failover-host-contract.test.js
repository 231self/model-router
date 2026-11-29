import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { appendDecision, readDecisions, readPin, writePin } from "@231self/opencode-shared/state.js"

import { Router } from "../src/router.js"

/**
 * Failover tested against the host's documented contract, not just against
 * what the plugin queued. From
 * https://opencode.ai/docs/build/plugins/server (Model resolve):
 *
 *   "change it to serve this request with another model from the same
 *   provider... A model from another provider fails as unavailable."
 *
 * So a `experimental.model.resolve` hook that moves the request to another
 * provider does not redirect it — the host fails the resolution with
 * `provider.no-route` and the turn ends before any request is dispatched.
 * The loop below enforces exactly that, and the regression asserts the
 * fallback model actually RECEIVES a request.
 */

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omlx-router-failover-"))
  return { OMLX_ROUTER_CONFIG: path.join(dir, "config.json"), OMLX_ROUTER_STATE: path.join(dir, "state") }
}

const MIMO = { providerID: "xiaomi-token-plan-sgp", id: "mimo-v2.6-pro", variant: "default" }
const FLASH = { providerID: "deepseek", id: "deepseek-flash", variant: "default" }

function host({ env, router, session, providers, fail }) {
  const requests = []
  const switches = []
  let noRoute = null
  let turnError = null

  router.ctx = {
    session: {
      get: async () => ({ id: "ses_1", agent: "build", model: { ...session.model } }),
      switchModel: async ({ model }) => {
        session.model = { ...model }
        switches.push(model)
      },
      context: async () => ({ data: [] }),
    },
    agent: { get: async () => ({ id: "build", mode: "primary" }) },
    model: { list: async () => [] },
    provider: { list: async () => [] },
  }

  async function runTurn() {
    let attempt = 1
    for (;;) {
      // The host's built-in maximum attempt count is a hard limit.
      if (attempt > 4) {
        turnError = { type: "attempt-cap", message: "host attempt limit" }
        return
      }
      // The host resolves the session model for the request, then runs the
      // model-resolve hooks.
      const selected = { ...session.model }
      const resolve = { sessionID: "ses_1", agent: "build", kind: "primary", model: { ...selected } }
      router.resolveModel(resolve)
      if (resolve.model.providerID !== selected.providerID) {
        // The documented rule: a model from another provider fails as
        // unavailable. No request is dispatched; the turn ends.
        noRoute = { from: selected, to: resolve.model }
        return
      }
      if (!providers[resolve.model.providerID]?.includes(resolve.model.id)) {
        noRoute = { from: selected, to: resolve.model }
        return
      }
      // The request goes out — this is what "the fallback received a
      // request" means, and what telemetry would show.
      requests.push({ ...resolve.model, attempt })
      const error = fail({ ...resolve.model, attempt })
      if (!error) return
      const event = {
        sessionID: "ses_1",
        agent: "build",
        model: { ...resolve.model },
        error,
        attempt,
        decision: error?.hostRetry ? { retry: true, delay: 1 } : { retry: false },
      }
      await router.retry(event)
      if (event.decision?.retry !== true) {
        turnError = error
        return
      }
      attempt += 1
    }
  }

  return { runTurn, requests, switches, noRoute: () => noRoute, turnError: () => turnError }
}

function seedDecision(env) {
  // The last decision offers the fallback candidate `nextCandidate` reads.
  appendDecision(
    "opencode",
    {
      ts: 1,
      session: "hash",
      chosen: "xiaomi-token-plan-sgp/mimo-v2.6-pro",
      top: [
        { providerID: "xiaomi-token-plan-sgp", id: "mimo-v2.6-pro", variant: "default", score: 0.9 },
        { providerID: "deepseek", id: "deepseek-flash", variant: "default", score: 0.8 },
      ],
    },
    env,
  )
}

test("a cross-provider redirect delivers a request to the fallback model", async () => {
  const env = tempEnv()
  seedDecision(env)
  const session = { model: { ...MIMO } }
  const providers = {
    "xiaomi-token-plan-sgp": ["mimo-v2.6-pro"],
    deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    // MiMo answers 500 on the first attempt; everything else succeeds.
    fail: (m) => (m.providerID === MIMO.providerID && m.attempt === 1
      ? { type: "provider.server-error", message: "HTTP 500", status: 500 }
      : null),
  })

  await hostLoop.runTurn()

  // The turn must not die at resolution.
  expect(hostLoop.noRoute()).toBeNull()
  // The fallback actually received a request — not merely a queued redirect.
  expect(hostLoop.requests.map((r) => `${r.providerID}/${r.id}`)).toContain("deepseek/deepseek-flash")
  // The failed model is blocked for its cooldown, and the switch is recorded.
  const pin = readPin("opencode", "ses_1", env)
  expect(pin.blocked.some((b) => b.id === MIMO.id)).toBe(true)
  expect(hostLoop.switches.map((s) => `${s.providerID}/${s.id}`)).toContain("deepseek/deepseek-flash")
})

test("a same-provider redirect still swaps at resolve time", async () => {
  const env = tempEnv()
  appendDecision(
    "opencode",
    {
      ts: 1,
      session: "hash",
      chosen: "deepseek/deepseek-flash",
      top: [
        { providerID: "deepseek", id: "deepseek-flash", variant: "default", score: 0.9 },
        { providerID: "deepseek", id: "deepseek-v4-pro", variant: "default", score: 0.8 },
      ],
    },
    env,
  )
  const session = { model: { ...FLASH } }
  const providers = { deepseek: ["deepseek-flash", "deepseek-v4-pro"] }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    fail: (m) => (m.id === "deepseek-flash" ? { type: "provider.server-error", message: "HTTP 500", status: 500 } : null),
  })

  await hostLoop.runTurn()

  expect(hostLoop.noRoute()).toBeNull()
  expect(hostLoop.requests.map((r) => r.id)).toContain("deepseek-v4-pro")
})

test("a failed session switch stays bounded and keeps the block", async () => {
  const env = tempEnv()
  seedDecision(env)
  const session = { model: { ...MIMO } }
  const providers = {
    "xiaomi-token-plan-sgp": ["mimo-v2.6-pro"],
    deepseek: ["deepseek-flash"],
  }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    fail: () => ({ type: "provider.server-error", message: "HTTP 500", status: 500 }),
  })
  // The switch is unavailable: failover must not loop, must not crash the
  // resolve hook, and must keep the failed model blocked.
  router.ctx.session.switchModel = async () => {
    throw new Error("switch unavailable")
  }

  await hostLoop.runTurn()

  expect(hostLoop.noRoute()).toBeNull()
  expect(hostLoop.requests.length).toBeLessThanOrEqual(4)
  expect(hostLoop.requests.every((r) => r.providerID === MIMO.providerID)).toBe(true)
  const pin = readPin("opencode", "ses_1", env)
  expect(pin.blocked.some((b) => b.id === MIMO.id)).toBe(true)
})

test("a prefill memory guard is a model failure and delivers the fallback", async () => {
  const env = tempEnv()
  seedDecision(env)
  const session = { model: { ...MIMO } }
  const providers = {
    "xiaomi-token-plan-sgp": ["mimo-v2.6-pro"],
    deepseek: ["deepseek-flash"],
  }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    fail: (m) =>
      m.providerID === MIMO.providerID
        ? {
            type: "provider.unknown",
            status: 200,
            hostRetry: true,
            message: "oMLX prefill memory guard rejected this prompt: 29.06 GB estimated peak against 24.52 GB allowed",
            response: { body: '{"error":{"code":"prefill_memory_exceeded"}}' },
          }
        : null,
  })

  await hostLoop.runTurn()

  expect(hostLoop.noRoute()).toBeNull()
  expect(hostLoop.requests.filter((r) => r.providerID === MIMO.providerID)).toHaveLength(1)
  expect(hostLoop.requests.map((r) => `${r.providerID}/${r.id}`)).toContain("deepseek/deepseek-flash")
})

test("a prefill memory guard with no fallback vetoes the unchanged retry", async () => {
  const env = tempEnv()
  seedDecision(env)
  const session = { model: { ...MIMO } }
  const providers = { "xiaomi-token-plan-sgp": ["mimo-v2.6-pro"], deepseek: ["deepseek-flash"] }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    fail: () => ({
      type: "provider.unknown",
      status: 200,
      hostRetry: true,
      message: "oMLX prefill memory guard rejected this prompt: 29.06 GB estimated peak against 24.52 GB allowed",
      response: { body: '{"error":{"code":"prefill_memory_exceeded"}}' },
    }),
  })
  // No usable fallback: the only other model is blocked beforehand.
  writePin("opencode", "ses_1", {
    blocked: [{ providerID: "deepseek", id: "deepseek-flash", until: Date.now() + 600_000, reason: "500" }],
  }, env)

  await hostLoop.runTurn()

  // Exactly one send: the host's proposed retry must be vetoed.
  expect(hostLoop.requests).toHaveLength(1)
  const decisions = readDecisions("opencode", 5, env)
  expect(decisions.some((d) => d.stage === "failover/blocked")).toBe(true)
})

test("an ordinary 400 is not a model failure", async () => {
  const env = tempEnv()
  seedDecision(env)
  const session = { model: { ...MIMO } }
  const providers = {
    "xiaomi-token-plan-sgp": ["mimo-v2.6-pro"],
    deepseek: ["deepseek-flash"],
  }
  const router = new Router({ ctx: {}, env, host: "opencode", configOptions: {} })
  const hostLoop = host({
    env,
    router,
    session,
    providers,
    fail: () => ({ type: "provider.invalid-request", status: 400, message: "invalid request" }),
  })

  await hostLoop.runTurn()

  expect(hostLoop.requests.filter((r) => r.providerID !== MIMO.providerID)).toHaveLength(0)
  expect(hostLoop.switches).toHaveLength(0)
  expect(readPin("opencode", "ses_1", env)?.blocked ?? []).toHaveLength(0)
})
