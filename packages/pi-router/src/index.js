/**
 * Pi virtual model `router/auto`: per-request model routing through the
 * router WASM core. Port of the OpenCode router's decision path; the
 * OpenCode plugin itself is not imported.
 *
 * Load with `pi -e <this file>` or add it to settings `extensions`.
 * Configuration lives in `pi-router.json` under the Pi agent directory
 * (`$PI_CODING_AGENT_DIR`, default `~/.pi/agent`) and is re-read whenever
 * the file changes — edit it and the next turn picks it up, no restart.
 *
 * The file is the user's; the effective config is it merged over the shared
 * router defaults, so `policy`, `pin`, `limits`, `quality`, `pricing`, and
 * `billing` mean the same here as in the OpenCode plugin:
 *
 *   {
 *     "pool":   { "source": "list", "models": ["mock-a/mimo-v2.6-pro"] },
 *     "backup": "mock-b/deepseek-flash",
 *     "default": "mock-a/mimo-v2.6-pro",
 *     "policy": "cost",
 *     "judge":  { "enabled": true, "baseURL": "http://127.0.0.1:1234/v1" }
 *   }
 *
 * Legacy keys still work: `models` (→ `pool.models`), `settings.policy`
 * (→ `policy`), and per-model `overrides`. The pool is resolved per turn
 * through `pool.js` — explicit list or every dispatchable Pi model, with
 * include/exclude globs, the public price table, measured unit prices, and
 * quality scores. The judge is the local oMLX classifier; it is only ever
 * called on a loopback URL.
 *
 * Learned ceilings: a prefill-guard rejection is observable in the parsed
 * stream even though Pi does not retry it. The extension records the failed
 * turn size per model (`pi-router-learned.json` in the agent directory) and
 * keeps later turns of that size away from the model. Compaction is out of
 * scope here — Pi's native compaction is untouched.
 */
import fs from "node:fs"
import path from "node:path"

import { readTurns } from "@231self/opencode-shared/state.js"
import { loadPricing } from "@231self/opencode-shared/price-table.js"

import {
  buildCoreRequest,
  extractTurnSignals,
  fitLearned,
  guardErrorFromStream,
  isLoopbackURL,
  learnedCeiling,
  planRoute,
  toPiResult,
} from "./adapter.js"
import { Judge } from "@231self/routing-core/judge.js"
import { loadCore, supportedConfig } from "@231self/routing-core/wasm.js"
import { refreshPricingIfStale } from "@231self/routing-core/pricing.js"
import { loadQualityScores, refreshQualityIfStale } from "@231self/routing-core/quality.js"
import {
  completionTracker,
  createDecision,
  decisionStore,
  modelLabel,
  sessionKey,
} from "./decisions.js"
import { registerInspection } from "./inspection.js"
import { agentDir, explicitRefs, parseRef, readConfig } from "./config.js"
import { resolvePool } from "./pool.js"
import { TurnRecorder } from "./telemetry.js"

const PROVIDER = "router"
const ID = "auto"

function learnedPath() {
  return path.join(agentDir(), "pi-router-learned.json")
}

function readLearned() {
  try {
    return JSON.parse(fs.readFileSync(learnedPath(), "utf8"))
  } catch {
    return {}
  }
}

function writeLearned(value) {
  const file = learnedPath()
  const tmp = `${file}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
    fs.renameSync(tmp, file)
  } catch {
    // A missing ceiling is a missed optimisation, never a broken turn.
  }
}

/** The first parseable explicit ref — the default fallback's fallback. */
function firstRef(config) {
  for (const entry of explicitRefs(config)) {
    const parsed = parseRef(entry)
    if (parsed) return parsed
  }
  return null
}

/** Whatever Pi can actually dispatch to — last resort for `direct` requests. */
function firstAvailable(ctx) {
  const model = ctx.modelRegistry.getAvailable()[0]
  return model
    ? { ref: { providerID: model.provider, id: model.id, variant: "default" }, model }
    : null
}

import { ExhaustedScopes, quotaRejection, scopedBackup } from "@231self/routing-core/quota-retry.js"
import { planningDispatch, preparePlanning, verifiedPlanningHost } from './planning.js'
import { ToolStreak } from "@231self/routing-core/tool-streak.js"

export default async function (pi) {
  const env = process.env
  let current = readConfig({ env })
  let judgeEnabled = false
  let judge = null
  let judgeKey = null
  let lastNotified = null
  let planningHost
  let catalogRefs = []
  let poolRefs = []

  const core = await loadCore()
  const diagnostics = decisionStore(agentDir())
  const measuredWarm = new Map()
  const planner = planningDispatch(event => observe(() => diagnostics.append({...event,at:Date.now()})))
  pi.on('before_provider_request', (event,ctx) => planner.outgoing(event,ctx,sessionKey(ctx), ticket => {
    const config=sync().config
    return config===ticket.config && config.enabled!==false && config.planningDelegate?.mode==='active'
  }))
  const completions = completionTracker(diagnostics.append)
  const exhausted = new ExhaustedScopes()
  let streak = new ToolStreak()
  const tracking = new Set()
  const resetRun = key => { tracking.delete(key); streak.reset(key) }
  for (const boundary of ['session_start', 'session_tree', 'session_before_fork', 'session_before_switch', 'session_compact', 'session_shutdown']) {
    pi.on(boundary, (_event,ctx) => { tracking.clear(); streak = new ToolStreak(); planner.clear(sessionKey(ctx)); measuredWarm.delete(sessionKey(ctx)); completions.reset(sessionKey(ctx)) })
  }
  pi.on('tool_execution_start', (e, ctx) => {
    const key = sessionKey(ctx)
    if (tracking.has(key) && !e.parentToolCallId) streak.start(key, e.toolCallId, e.toolName, e.args, Date.now())
  })
  pi.on('tool_execution_end', (e, ctx) => {
    const key = sessionKey(ctx)
    if (tracking.has(key) && !e.parentToolCallId) streak.finish(key, e.toolCallId,
      { executed: Number.isFinite(e.durationMs) && e.durationMs >= 0, failed: e.isError }, Date.now())
  })
  const telemetry = new TurnRecorder({
    host: "pi",
    env,
    enabled: current.config.telemetry?.enabled !== false,
  })

  // Disk-backed inputs of pool resolution, refreshed at most once a minute —
  // the price table alone is megabytes of JSON nobody wants parsed per turn.
  let inputs = { at: 0, prices: null, scores: null, turns: null }

  /**
   * Re-read the config if it changed, re-sync the judge, and drop the
   * caches that were built from the old config. Every route and every
   * command starts here, which is what makes edits live.
   */
  function sync() {
    const next = readConfig({ env })
    if (next.config !== current.config) {
      inputs = { at: 0, prices: null, scores: null, turns: null }
      telemetry.enabled = next.config.telemetry?.enabled !== false
      if (next.config.loopEscalation?.mode !== current.config.loopEscalation?.mode) { tracking.clear(); streak = new ToolStreak() }
    }
    current = next
    const config = next.config
    const judgeConfig = config.judge ?? {}
    const enabled = judgeConfig.enabled !== false && isLoopbackURL(judgeConfig.baseURL)
    const key = JSON.stringify(judgeConfig)
    if (enabled && key !== judgeKey) {
      judge ??= new Judge({ config: judgeConfig, env })
      judge.configure(judgeConfig)
      judgeKey = key
    }
    judgeEnabled = enabled
    return next
  }

  function poolInputs(config) {
    const now = Date.now()
    if (now - inputs.at > 60_000) {
      inputs = {
        at: now,
        prices: loadPricing({ config, env }),
        scores:
          config.quality?.source === "manual" ? null : loadQualityScores({ config, env }),
        turns: readTurns("pi", 1000, env),
      }
    }
    return inputs
  }

  /** The pool as routing will see it — shared by the route and /router pool. */
  function buildPool(ctx, config) {
    const result = resolvePool({
      config,
      env,
      available: ctx.modelRegistry.getAvailable(),
      find: (parsed) => ctx.modelRegistry.find(parsed.providerID, parsed.id),
      providerBaseURL: (id) => ctx.modelRegistry.getProvider(id)?.baseUrl,
      ...poolInputs(config),
    })
    poolRefs = result.pool.map((entry) => `${entry.providerID}/${entry.modelID}`)
    return result
  }

  function observe(action) {
    try { action() } catch { /* never interfere with Pi's turn */ }
  }

  /** Signals-only trace for e2e assertions. Never prompt or message text. */
  function trace(record) {
    const file = process.env.PI_ROUTER_TRACE
    if (!file) return
    try {
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`)
    } catch {
      // Tracing is diagnostic; its failure never breaks a turn.
    }
  }

  function resolve(ctx, ref) {
    if (!ref) return null
    const model = ctx.modelRegistry.find(ref.providerID, ref.id)
    return model ? { ref, model } : null
  }

  function noteCatalog(ctx) {
    catalogRefs = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`)
  }

  // Fail fast: a config the router cannot use is reported when the session
  // opens, not swallowed until the first dispatch fails. Shown once per
  // distinct problem set — a resumed session should not re-notify.
  pi.on("session_start", (_event, ctx) => {
    observe(() => {
      const { config, error, warnings } = sync()
      noteCatalog(ctx)
      const issues = [...(error ? [error] : []), ...warnings]
      if (config.pool?.source !== "available") {
        for (const entry of explicitRefs(config)) {
          const parsed = parseRef(entry)
          if (parsed && !ctx.modelRegistry.find(parsed.providerID, parsed.id)) {
            issues.push(`not in Pi's catalog: ${entry}`)
          }
        }
      }
      for (const [name, ref] of [["backup", config.backup], ["default", config.default]]) {
        if (ref == null) continue
        const parsed = parseRef(ref)
        if (parsed && !ctx.modelRegistry.find(parsed.providerID, parsed.id)) {
          issues.push(`${name} not in Pi's catalog: ${ref}`)
        }
      }
      const text = issues.length
        ? `router/auto:\n${issues.map((issue) => `· ${issue}`).join("\n")}`
        : null
      if (text && text !== lastNotified) {
        lastNotified = text
        ctx.ui.notify(text, "warning")
      }
    })
  })

  // Pricing and quality tables refresh in the background on load, exactly as
  // the OpenCode plugin does. Pi's offline flag means no fetch at all.
  if (env.PI_OFFLINE !== "1") {
    void refreshPricingIfStale({ config: current.config, env }).catch(() => {
      // A stale price table degrades to catalog prices, never to a failure.
    })
    void refreshQualityIfStale({ config: current.config, env }).catch(() => {
      // Same: no scores means size/price heuristics, not a broken turn.
    })
  }

  pi.on("message_start", (event, ctx) => {
    const session = sessionKey(ctx)
    observe(() => completions.start(session, event.message))
    if (event.message?.role === "assistant") observe(() => telemetry.stepStart(session))
  })
  pi.on("message_update", (_event, ctx) => {
    observe(() => telemetry.firstToken(sessionKey(ctx)))
  })
  pi.on("agent_start", (_event, ctx) => {
    observe(() => telemetry.begin(sessionKey(ctx)))
  })
  pi.on("agent_end", (_event, ctx) => {
    const session = sessionKey(ctx)
    tracking.delete(session)
    planner.clear(session)
    observe(() => completions.reset(session))
    observe(() => telemetry.finish(session))
  })

  // The guard rejection is observable even though Pi will not retry it: the
  // failed assistant message reaches `message_end` with `stopReason: "error"`
  // and the guard text in `errorMessage`. The stream hook never sees the
  // error frame, so this is the one signal that carries it.
  const lastTurn = new Map()
  pi.on("message_end", (event, ctx) => {
    const session = sessionKey(ctx)
    const message = event?.message
    if (message?.role === 'assistant' && ['aborted', 'error'].includes(message.stopReason)) resetRun(session)
    observe(() => {
      const matched=completions.end(session,message)
      if (matched && ['observe','active'].includes(current.config.planningDelegate?.mode)) {
        if (measuredWarm.size>=64) measuredWarm.delete(measuredWarm.keys().next().value)
        measuredWarm.set(session,matched)
      }
    })
    if (message?.role === "assistant") observe(() => telemetry.stepEnd(session, message))
    if (message?.role !== "assistant" || message.stopReason !== "error") return
    const text = guardErrorFromStream(message.errorMessage ?? "")
    if (!text) return
    const key = label(message)
    const turn = lastTurn.get(key)
    if (!turn) {
      trace({ learn: key, skipped: "no-turn" })
      return
    }
    const ceiling = learnedCeiling(turn.input, text)
    if (!(ceiling > 0)) return
    const learned = readLearned()
    const previous = Number(learned[key]?.maxInputTokens) || 0
    learned[key] = { maxInputTokens: Math.max(previous, ceiling), at: Date.now() }
    writeLearned(learned)
    trace({ learn: key, maxInputTokens: learned[key].maxInputTokens })
  })

  registerInspection(pi, {
    store: diagnostics,
    catalogRefs: () => catalogRefs,
    poolRefs: () => poolRefs,
    pool: (ctx) => buildPool(ctx, sync().config),
    judgeStatus: () =>
      judgeEnabled
        ? `enabled (loopback) · ${current.config.judge?.baseURL ?? ""}`
        : "disabled",
    sessionKey,
    coreAbi: () => core?.abi ?? null,
  })

  pi.registerVirtualModel({
    provider: PROVIDER,
    id: ID,
    name: "Auto",
    thinkingLevels: current.config.thinkingLevels ?? ["low", "medium", "high"],
    async route(request, ctx) {
      const start = performance.now()
      const measured=measuredWarm.get(sessionKey(ctx))
      measuredWarm.delete(sessionKey(ctx))
      planner.clear(sessionKey(ctx))
      const sourceConfig = sync().config
      const config = supportedConfig(sourceConfig, core)
      noteCatalog(ctx)
      const backup = parseRef(config.backup)
      const fallback = parseRef(config.default) ?? firstRef(config)
      const quotaMode = config.economics?.quotaPressure
      let armed=null
      const admitted = config.planningDelegate?.mode==='active' && request.reason==='user' && sessionKey(ctx)
        ? planner.admit(sessionKey(ctx)) : null
      let quotaBackupEligible = false
      if (quotaMode === 'active' && request.reason === 'retry' && quotaRejection(request.failed?.error ?? request.failed?.message?.error)) {
        const failed = request.failed?.model
        const from = { providerID: failed?.providerID ?? failed?.provider, id: failed?.id }
        if (modelLabel(from) === modelLabel(request.state?.current)) {
          exhausted.block(config,from,Date.now())
          const eligible = buildPool(ctx,config).pool.map(m => ({ providerID:m.providerID,id:m.modelID,variant:m.variant }))
          quotaBackupEligible = scopedBackup(config,from,backup,eligible) && !exhausted.blocked(config,backup,Date.now())
        }
      }
      const plan = planRoute({ request, state: request.state ?? {}, config: { backup, quotaMode, quotaBackupEligible } })
      const done = (out, ref, detail = {}) => {
        trace({
          reason: request.reason,
          kind: plan.kind,
          backupUsed: Boolean(plan.state?.backupUsed),
          chosen: label(ref ?? out?.model),
        })
        observe(() => {
          const record = createDecision({
            session: sessionKey(ctx), path: plan.kind, chosen: modelLabel(out.model),
            policy: config.policy ?? "cost", judge: { outcome: "skipped" },
            routeMs: Math.round(performance.now() - start), ...detail,
          })
          diagnostics.append(record)
          if (armed && admitted?.() && !request.signal?.aborted) planner.arm({...armed,id:record.id,version:record.version})
          completions.dispatch(record, ['observe','active'].includes(config.economics?.cacheProjection)
            ? config.economics?.cacheAccounting?.[record.chosen] ?? 'unknown' : null)
        })
        return out
      }

      // Routing off: router/auto answers with the configured default and
      // nothing else. /router on turns it back on.
      if (config.enabled === false) {
        trace({ reason: request.reason, kind: "disabled" })
        const target = resolve(ctx, fallback) ?? firstAvailable(ctx)
        if (!target) throw new Error("router/auto is disabled and no default model is available")
        return done(
          { model: target.model, thinkingLevel: request.thinkingLevel ?? "medium" },
          target.ref,
        )
      }

      if (plan.error) {
        trace({ reason: request.reason, kind: plan.kind, error: "stop" })
        throw new Error(plan.error)
      }

      if (plan.kind === "sticky" && request.previous) {
        // Tool follow-ups keep the model that handled the turn: prompt
        // caches and thinking signatures stay valid. No rescore.
        return done({
          model: request.previous.model,
          thinkingLevel: request.previous.thinkingLevel ?? "medium",
          ...(changed(plan.state, request.state) ? { state: plan.state } : {}),
        })
      }

      if (plan.kind === "keep") {
        if (!request.failed?.model) {
          // `failed` is absent when routing itself failed — there is no
          // model to keep and nothing safe to pick.
          throw new Error("router/auto: the previous attempt failed before a model was chosen")
        }
        return done({
          model: request.failed.model,
          thinkingLevel: request.failed.thinkingLevel ?? "medium",
          ...(changed(plan.state, request.state) ? { state: plan.state } : {}),
        })
      }

      if (plan.kind === "backup") {
        const target = resolve(ctx, backup)
        if (!target) throw new Error(`backup model ${config.backup} is not in the Pi catalogue`)
        return done({
          model: target.model,
          thinkingLevel: request.thinkingLevel ?? "medium",
          state: plan.state,
        })
      }

      if (plan.kind === "default") {
        const target = resolve(ctx, fallback) ?? firstAvailable(ctx)
        if (!target) throw new Error("router/auto has no usable default model")
        return done(
          { model: target.model, thinkingLevel: request.thinkingLevel ?? "medium" },
          target.ref,
        )
      }

      // plan.kind === "core": ask the routing core on a user turn.
      let { pool, warnings } = buildPool(ctx, config)
      if (pool.length === 0) {
        const detail = warnings.length ? `: ${warnings.join("; ")}` : ""
        throw new Error(`router/auto pool matches no available model${detail}`)
      }

      if (quotaMode === 'active' && !plan.state?.pin?.forced) {
        pool = pool.filter(m => !exhausted.blocked(config,{providerID:m.providerID,id:m.modelID},Date.now()))
        if (!pool.length) throw new Error('router/auto: all eligible billing scopes are exhausted')
      }
      const signals = extractTurnSignals(request.messages ?? [])
      const scope = sessionKey(ctx)
      if (scope && ['observe', 'active'].includes(config.loopEscalation?.mode)) {
        const failures = streak.consume(scope, Date.now())
        // A new task must not inherit the last run's failures. Only an explicit
        // continuation gets the one-shot signal. Pi tool continuations stay sticky.
        if (/^(continue|try again|retry)[.!]?$/i.test(signals.promptText.trim())) signals.recoveryFailures = failures
        if (tracking.size >= 128) resetRun(tracking.values().next().value)
        tracking.add(scope)
      }
      const input = signals.promptTokens + signals.lastContextTokens
      trace({ phase: "estimate", input, promptTokens: signals.promptTokens, contextTokens: signals.lastContextTokens })
      const learned = readLearned()
      const fitted = fitLearned(pool, learned, input)
      if (fitted.length !== pool.length) {
        trace({
          excluded: pool
            .filter((model) => !fitted.includes(model))
            .map((model) => `${model.providerID}/${model.modelID}`),
        })
        pool = fitted
      }

      const settings = {
        ...config,
        judge: { ...(config.judge ?? {}), enabled: judgeEnabled },
      }
      const coreRequest = buildCoreRequest({
        sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
        signals,
        pool,
        state: plan.state,
        config: { settings },
        nowMs: Date.now(),
        judgeAvailable: judgeEnabled,
      })
      if (['active','observe'].includes(config.planningDelegate?.mode)) planningHost ??= verifiedPlanningHost()
      const ticket = planningHost
        ? preparePlanning({request,config,pool,coreRequest,ctx,scope,measured}) : null
      if (ticket) coreRequest.planningEvidence = ticket.evidence
      let coreMs = 0
      let coreStarted = performance.now()
      let result = core.route(coreRequest)
      coreMs += performance.now() - coreStarted
      let judgeOutcome = "skipped"
      let judgeMs = null
      if (judgeEnabled && judge && result.action === "need_judge" && result.judgeRequest) {
        // The classifier prompt comes from the core; it goes to the local
        // judge and nowhere else, and is never traced or logged.
        const judgeStart = performance.now()
        try {
          const verdict = await judge.verdict({
            prompt: result.judgeRequest.prompt,
            cacheKey: result.judgeRequest.cacheKey,
          })
          judgeOutcome = verdict.cached ? "cached" : "fresh"
          coreRequest.judge = {
            verdict: verdict.verdict,
            cached: Boolean(verdict.cached),
            unavailable: false,
          }
        } catch {
          judgeOutcome = "failed"
          coreRequest.judge = { verdict: null, cached: false, unavailable: true }
        }
        judgeMs = Math.round(performance.now() - judgeStart)
        coreStarted = performance.now()
        result = core.route(coreRequest)
        coreMs += performance.now() - coreStarted
      }

      if (result.planning) trace({phase:'planning',reason:result.planning.reason,recommend:result.planning.recommend})
      const out = toPiResult({
        result,
        state: plan.state,
        thinkingLevel: request.thinkingLevel ?? "medium",
        fallback,
      })
      const target = resolve(ctx, out.ref) ?? resolve(ctx, fallback) ?? firstAvailable(ctx)
      if (!target) throw new Error("router/auto core decision matched no available model")
      // The outgoing hook cannot switch the primary on failure. Only arm
      // when the ordinary fallback is already the eligible pinned model.
      if (ticket && result.planning?.mode==='active' && result.planning.recommend==='delegate' &&
          result.planning.primary===label(target.model) && result.planning.target===label(ticket.tm)) {
        armed={...ticket,config:sourceConfig}
      }
      lastTurn.set(label(out.ref), { input, at: Date.now() })
      trace({ phase: "judge", used: judgeOutcome === "fresh" })
      observe(() =>
        telemetry.noteRoute(sessionKey(ctx), {
          routeMs: Math.round(performance.now() - start),
          judgeMs: judgeMs ?? 0,
          coreMs: Math.round(coreMs),
          chosen: label(out.ref) ?? label(target.model),
        }),
      )
      return done(
        {
          model: target.model,
          thinkingLevel: out.thinkingLevel,
          ...(changed(out.state, request.state) ? { state: out.state } : {}),
        },
        out.ref,
        { log: result.log, estimatedInput: result.log?.tokens?.estimatedInput, judge: { outcome: judgeOutcome, ms: judgeMs } },
      )
    },
  })
}

/**
 * `provider/id` label from a registry model, a plain ref, or an assistant
 * message — the three shapes carry the pair under different key names.
 */
function label(model) {
  if (!model) return null
  const provider = model.providerID ?? model.provider ?? "?"
  const id = model.id ?? model.modelID ?? model.model ?? "?"
  return `${provider}/${id}`
}

/** Pi stores returned state before dispatch — return one only when it moved. */
function changed(next, current) {
  return JSON.stringify(next) !== JSON.stringify(current ?? null)
}
