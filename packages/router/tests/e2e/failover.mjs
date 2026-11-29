#!/usr/bin/env bun
/**
 * Failover end-to-end regression through the REAL OpenCode host.
 *
 * Two local mock providers stand in for paid APIs (loopback only, dummy
 * keys). The host runs `--standalone` with isolated XDG + router state, so
 * nothing touches the installed client's config, sessions, or credentials.
 *
 * What each scenario proves:
 *   cross-provider   the failed provider gets the first request and answers
 *                    500; the fallback provider actually receives the primary
 *                    request in the SAME turn; the turn finishes without
 *                    `provider.no-route`.
 *   same-provider    an ordinary within-provider fallback still swaps at
 *                    resolve time and is served.
 *   continue-intent  a second prompt in the same session neither loops nor
 *                    corrupts the selected model while the failed provider
 *                    is in cooldown.
 *
 * Usage:
 *   bun tests/e2e/failover.mjs
 *   bun tests/e2e/failover.mjs --only cross-provider
 *   bun tests/e2e/failover.mjs --package <dir>   # e.g. a pre-fix checkout
 *   bun tests/e2e/failover.mjs --keep
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { buildArgs, exportSession, hostBinary, hostVersion, makeEnv, parseSessionIDs, runProcess } from "./lib/hosts.mjs"
import { startMockProvider } from "./lib/mock-providers.mjs"
import { startStubJudge } from "./lib/stub-judge.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "../..")

const A = "mock-a"
const B = "mock-b"
const MIMO = `${A}/mimo-v2.6-pro`
const MIMO_FLASH = `${A}/mimo-v2.6-flash`
const FLASH = `${B}/deepseek-flash`

function parseArgs(argv) {
  const options = { only: null, keep: false, packageRoot: null, list: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--keep") options.keep = true
    else if (arg === "--list") options.list = true
    else if (arg === "--package" || arg.startsWith("--package=")) {
      options.packageRoot = arg.includes("=") ? arg.split("=")[1] : argv[++index]
    } else if (arg === "--only" || arg.startsWith("--only=")) {
      options.only = new Set(String(arg.includes("=") ? arg.split("=")[1] : argv[++index]).split(","))
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function modelDef(name, cost) {
  return {
    name,
    cost,
    limit: { context: 262144, output: 8192 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
  }
}

function providerConfig(id, url, models) {
  return {
    name: id,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: `${url}/v1`, apiKey: "mock" },
    models,
  }
}

function routerConfig({ pool, stubUrl, quality, opts }) {
  return {
    enabled: true,
    policy: "quality",
    pool: { source: "list", models: pool, minContext: 32000, requireTools: true },
    judge: { enabled: true, model: "stub-judge-4B", baseURL: `${stubUrl}/v1`, timeoutMs: 1500 },
    quality: { source: "manual", overrides: quality },
    failover: { retryDelayMs: 200, serverCooldownMs: opts?.serverCooldownMs ?? 60000 },
    pin: { switchThreshold: 0.12, cacheHitRatio: 0.8 },
    telemetry: { enabled: true },
  }
}

const SCENARIOS = [
  {
    id: "cross-provider",
    pool: [MIMO, FLASH],
    quality: { [MIMO]: 0.8, [FLASH]: 0.55 },
    providers: {
      [A]: { models: ["mimo-v2.6-pro"], fail: () => ({ status: 500, message: "mock 500" }) },
      [B]: { models: ["deepseek-flash"], fail: () => null },
    },
    steps: [{ prompt: "say ok" }],
    check(ctx) {
      const a = ctx.mocks[A].requests.filter((r) => r.path.includes("chat/completions"))
      const b = ctx.mocks[B].requests.filter((r) => r.path.includes("chat/completions"))
      if (a.length < 1) return ["the failed provider never received the first request"]
      if (!a.some((r) => r.status === 500)) return ["the first provider request did not return 500"]
      if (b.length < 1) return ["the fallback provider never received a request (queued, not delivered)"]
      if (!b.some((r) => r.status === 200)) return ["the fallback request did not finish normally"]
      if (!ctx.assistant.includes(FLASH)) return [`assistant models ${JSON.stringify(ctx.assistant)} lack ${FLASH}`]
      if (!ctx.decisions.some((d) => d.stage === "failover/redirect")) return ["no failover/redirect decision"]
      return []
    },
  },
  {
    id: "same-provider",
    pool: [MIMO, MIMO_FLASH],
    quality: { [MIMO]: 0.8, [MIMO_FLASH]: 0.55 },
    providers: {
      [A]: {
        models: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
        fail: ({ model }) => (model === "mimo-v2.6-pro" ? { status: 500, message: "mock 500" } : null),
      },
    },
    steps: [{ prompt: "say ok" }],
    check(ctx) {
      const a = ctx.mocks[A].requests.filter((r) => r.path.includes("chat/completions"))
      if (!a.some((r) => r.model === "mimo-v2.6-pro" && r.status === 500)) return ["first model did not fail with 500"]
      if (!a.some((r) => r.model === "mimo-v2.6-flash" && r.status === 200)) {
        return ["the same-provider fallback never received a request"]
      }
      if (!ctx.assistant.includes(MIMO_FLASH)) return [`assistant models lack ${MIMO_FLASH}`]
      return []
    },
  },
  {
    id: "continue-intent",
    pool: [MIMO, FLASH],
    quality: { [MIMO]: 0.8, [FLASH]: 0.55 },
    // A long cooldown removes any timing race: within it, the failed
    // provider must not be contacted again, block or no block.
    routerOpts: { serverCooldownMs: 600000 },
    providers: {
      [A]: { models: ["mimo-v2.6-pro"], fail: () => ({ status: 500, message: "mock 500" }) },
      [B]: { models: ["deepseek-flash"], fail: () => null },
    },
    steps: [{ prompt: "say ok" }, { prompt: "continue", sameSession: true }],
    check(ctx) {
      const a = ctx.mocks[A].requests.filter((r) => r.path.includes("chat/completions"))
      // Exactly one failed attempt, then the cooldown holds: the Continue
      // turn must not route back to the blocked provider at all.
      if (a.length !== 1) return [`the blocked provider was contacted ${a.length} times, expected exactly 1`]
      if (ctx.sessionModel !== FLASH) {
        return [`selected model after failover is ${ctx.sessionModel}, expected ${FLASH}`]
      }
      if (ctx.assistant.filter((m) => m === FLASH).length < 2) {
        return ["the Continue turn did not run on the fallback model"]
      }
      return []
    },
  },
]

async function runScenario(scenario, { root, keep, packageRoot }) {
  const work = path.join(root, scenario.id)
  const workspace = path.join(work, "workspace")
  const state = path.join(work, "state")
  const xdg = path.join(work, "xdg")
  for (const dir of [workspace, state, path.join(xdg, "data"), path.join(xdg, "config"), path.join(xdg, "cache"), path.join(xdg, "state")]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const stub = await startStubJudge()
  const mocks = {}
  for (const [id, spec] of Object.entries(scenario.providers)) {
    mocks[id] = await startMockProvider({ models: spec.models, fail: spec.fail })
  }

  const failures = []
  let sessionID = null
  const assistant = []
  let sessionModel = null
  const decisions = []
  try {
    const providers = {}
    for (const [id, spec] of Object.entries(scenario.providers)) {
      providers[id] = providerConfig(id, mocks[id].url, Object.fromEntries(spec.models.map((m) => [m, modelDef(m, { input: 0.2, output: 0.8 })])))
    }
    fs.writeFileSync(
      path.join(workspace, "opencode.jsonc"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          plugins: [packageRoot ?? REPO],
          model: scenario.pool[0],
          agent: { title: { disable: true } },
          providers,
        },
        null,
        2,
      ),
    )
    const configPath = path.join(work, "router-config.json")
    fs.writeFileSync(configPath, JSON.stringify(routerConfig({ pool: scenario.pool, stubUrl: stub.url, quality: scenario.quality, opts: scenario.routerOpts }), null, 2))

    const env = makeEnv({ configPath, statePath: state })
    env.XDG_DATA_HOME = path.join(xdg, "data")
    env.XDG_CONFIG_HOME = path.join(xdg, "config")
    env.XDG_CACHE_HOME = path.join(xdg, "cache")
    env.XDG_STATE_HOME = path.join(xdg, "state")

    for (const step of scenario.steps) {
      const args = buildArgs("opencode", {
        prompt: step.prompt,
        sessionID: step.sameSession ? sessionID : null,
        title: step.sameSession ? undefined : `failover-${scenario.id}`,
      })
      const result = await runProcess({ cmd: [hostBinary("opencode"), ...args], cwd: workspace, env, timeoutMs: 120000 })
      const out = `${result.stdout}\n${result.stderr}`
      if (result.spawnError) failures.push(`could not spawn opencode: ${result.stderr}`)
      if (result.timedOut) failures.push("timed out")
      if (!result.spawnError && !result.timedOut && result.code !== 0) {
        failures.push(`opencode exited ${result.code}: ${String(result.stderr ?? "").trim().split("\n").slice(-6).join(" | ").slice(0, 600)}`)
      }
      if (/no-route/i.test(out)) failures.push("host reported provider.no-route")
      if (!sessionID) sessionID = parseSessionIDs(out)[0] ?? null
    }

    if (sessionID) {
      const summary = await exportSession({ host: "opencode", cwd: workspace, env, sessionID })
      assistant.push(...(summary.assistantModels ?? []).map((m) => `${m.providerID}/${m.id}`))
      sessionModel = summary.sessionModel ? `${summary.sessionModel.providerID}/${summary.sessionModel.id}` : null
    } else {
      failures.push("no session id in host output")
    }

    const decisionsFile = path.join(state, "opencode", "decisions.jsonl")
    if (fs.existsSync(decisionsFile)) {
      for (const line of fs.readFileSync(decisionsFile, "utf8").split("\n").filter(Boolean)) {
        try {
          decisions.push(JSON.parse(line))
        } catch {
          // ignore corrupt lines
        }
      }
    }

    failures.push(...scenario.check({ mocks, assistant, sessionModel, decisions }))
  } catch (error) {
    failures.push(String(error?.message ?? error))
  } finally {
    await Promise.all(Object.values(mocks).map((m) => m.close()))
    await stub.close?.()
    if (!keep) fs.rmSync(work, { recursive: true, force: true })
  }
  return { id: scenario.id, failures, work }
}

const options = parseArgs(process.argv.slice(2))
if (options.list) {
  console.log(SCENARIOS.map((s) => s.id).join("\n"))
  process.exit(0)
}
const bin = hostBinary("opencode")
if (!/v?2\./.test(hostVersion(bin))) {
  console.error("a V2 opencode client is required (set OMLX_E2E_OPENCODE to its path)")
  process.exit(2)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "omlx-failover-e2e-"))
const selected = SCENARIOS.filter((s) => !options.only || options.only.has(s.id))
let bad = 0
for (const scenario of selected) {
  const result = await runScenario(scenario, { root, keep: options.keep, packageRoot: options.packageRoot })
  if (result.failures.length) {
    bad += 1
    console.log(`FAIL ${result.id}`)
    for (const failure of result.failures) console.log(`  - ${failure}`)
  } else {
    console.log(`ok   ${result.id}`)
  }
}
if (!options.keep) fs.rmSync(root, { recursive: true, force: true })
console.log(bad ? `${bad} scenario(s) failed` : `${selected.length} scenario(s) passed`)
process.exit(bad ? 1 : 0)
