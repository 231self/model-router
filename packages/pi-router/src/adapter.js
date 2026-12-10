/**
 * Pi → core adapter. Pure: no I/O beyond what callers pass in.
 *
 * The routing core (`packages/router/core`) is host-agnostic — it takes
 * signals, a pool, and state as data. This module turns Pi's virtual-model
 * `route(request, ctx)` inputs into that contract and back, and holds the
 * Pi retry policy from the port plan:
 *
 *   user          → run the core; return its decision with branch state.
 *   continuation  → stick to `request.previous` (tool follow-ups keep the
 *                   model and its prompt cache; no rescore, no judge).
 *   retry         → a known oMLX prefill-guard rejection before any output
 *                   or tool execution may move ONCE to the permitted backup.
 *                   Everything else keeps Pi's normal behaviour (same model).
 *                   No backup → stop with a clear error, never a replay.
 *   direct        → configured default; no routing state changes.
 */

import { quotaRejection } from "@231self/routing-core/quota-retry.js"
import { attachQuotaEvidence } from "@231self/routing-core/quota-evidence.js"
import { estimateTokens } from "@231self/opencode-shared/tokens.js"
import { sessionHash } from "@231self/opencode-shared/state.js"

/** What a prefill-guard rejection looks like in `request.failed.message`. */
export function classifyFailure(failed) {
  const message = failed?.message ?? {}
  const text = `${message.errorMessage ?? ""} ${message.stopReason ?? ""}`
  if (
    /prefill_memory_exceeded/i.test(text) ||
    /prefill memory guard/i.test(text) ||
    /prefill would require/i.test(text)
  ) {
    return "prefill-guard"
  }
  return "other"
}

/** True when the failed response had already produced output or tool calls. */
export function producedOutput(failed) {
  const message = failed?.message ?? {}
  return Boolean(
    (Array.isArray(message.content) && message.content.length > 0) ||
      (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) ||
      (typeof message.content === "string" && message.content.length > 0),
  )
}

const GUARD_TEXT =
  /prefill_memory_exceeded|prefill memory guard|prefill would require|PrefillMemoryExceeded/i

/**
 * The oMLX prefill-guard rejection inside a parsed provider stream event.
 * Pi hands stream events as `{ provider, api, model, data }`; the error frame
 * can be an object, a nested `error`, or a JSON string. Returns the error
 * text when this event is the guard, else null. Signal only — the prompt is
 * never part of the match or of what callers store.
 */
export function guardErrorFromStream(data) {
  if (data == null) return null
  if (typeof data === "string") return GUARD_TEXT.test(data) ? data : null
  const error = data.error ?? data
  let text = ""
  try {
    text = typeof error === "string" ? error : JSON.stringify(error)
  } catch {
    return null
  }
  return text && GUARD_TEXT.test(text) ? text : null
}

/**
 * How much of the rejected peak could have fit: `allowed / estimated` from
 * the guard's own numbers. Both oMLX wordings are recognised; null when the
 * message carries no numbers.
 */
export function guardRatioFrom(text) {
  const body = String(text ?? "")
  const match =
    body.match(/([\d.]+)\s*GB estimated peak against ([\d.]+)\s*GB allowed/i) ??
    body.match(/would require ~?([\d.]+)\s*GB peak.*?limit is ([\d.]+)\s*GB/is)
  const peak = Number(match?.[1])
  const allowed = Number(match?.[2])
  return peak > 0 && allowed > 0 ? Math.min(1, allowed / peak) : null
}

/**
 * The learned ceiling for a rejected turn: the size that failed, scaled by
 * the guard's own ratio so it approximates what physically fits. Without
 * numbers in the message, the failed size itself is the ceiling — the
 * conservative reading.
 */
export function learnedCeiling(observedTokens, errorText) {
  const observed = Number(observedTokens) || 0
  if (observed <= 0) return 0
  return Math.round(observed * (guardRatioFrom(errorText) ?? 1))
}

/**
 * Keep turns of this size away from models with a learned ceiling below
 * them. A model whose ceiling is unknown stays. The full pool returns when
 * everything is excluded — a turn never dead-ends on a learned guess.
 */
export function fitLearned(pool, learned, estimatedInput, margin = 0.9) {
  const input = Number(estimatedInput) || 0
  if (input <= 0) return pool
  const kept = pool.filter((model) => {
    const ceiling = Number(learned?.[`${model.providerID}/${model.modelID}`]?.maxInputTokens) || 0
    return ceiling <= 0 || input <= Math.floor(ceiling * margin)
  })
  return kept.length > 0 ? kept : pool
}

/** True when a base URL points at this machine. The judge never leaves it. */
export function isLoopbackURL(url) {
  try {
    const host = new URL(String(url)).hostname
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"
  } catch {
    return false
  }
}

/**
 * Turn signals from the transcript Pi sends. Signals only — the prompt text
 * goes to the core (it derives triage signals from it) and is never stored
 * or logged by this adapter.
 */
export function extractTurnSignals(messages = []) {
  const lastUser = [...messages].reverse().find((m) => m?.role === "user")
  const promptText = textOf(lastUser?.content)
  let images = 0
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === "image") images += 1
    }
  }
  return {
    promptText,
    promptTokens: estimateTokens(promptText),
    lastContextTokens: estimateTokens(
      messages.map((m) => textOf(m?.content)).join("\n"),
    ),
    images,
    toolFailures: 0,
    turnClassHint: null,
  }
}

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
}

/**
 * Map a resolved registry model onto the core's PoolModel. Overrides from
 * the router config win; registry metadata fills the rest. Models whose
 * tools support is not explicitly false are treated as tool-capable — Pi's
 * catalogue does not always carry the flag and the core's pool filter
 * (`require_tools`) would otherwise drop everything.
 */
export function poolModel({ ref, model, override = {} }) {
  const cost = override.cost ?? model?.cost ?? {}
  return {
    providerID: ref.providerID,
    modelID: ref.id,
    name: model?.name ?? ref.id,
    variant: ref.variant ?? "default",
    local: Boolean(override.local ?? model?.local),
    cost: [
      {
        input: Number(cost.input) || 0,
        output: Number(cost.output) || 0,
        cache: {
          read: Number(cost.cacheRead ?? cost.cache?.read) || 0,
          write: Number(cost.cacheWrite ?? cost.cache?.write) || 0,
        },
      },
    ],
    limit: {
      context: Number(override.contextWindow ?? model?.contextWindow ?? model?.limit?.context) || 0,
      output: Number(override.maxTokens ?? model?.maxTokens ?? model?.limit?.output) || 0,
    },
    capabilities: {
      tools: override.tools ?? model?.tools ?? model?.capabilities?.tools ?? true,
      input: model?.input ?? ["text"],
      output: ["text"],
    },
    reasoning: Boolean(override.reasoning ?? model?.reasoning),
    status: "active",
    qualityOverride: override.quality ?? null,
    latencyOverrideMs: override.latencyMs ?? null,
  }
}

/**
 * The core request for a `user` turn. `pool` is the resolved allowlist
 * (already mapped through `poolModel`), `state` is Pi's branch-local router
 * state (pin/stats from earlier turns).
 */
export function buildCoreRequest({ sessionId, signals, pool, state = {}, config = {}, nowMs, judgeAvailable = false }) {
  return attachQuotaEvidence({
    abi: 1,
    nowMs: nowMs ?? Date.now(),
    host: "pi",
    kind: "primary",
    role: "root",
    session: {
      hash: sessionHash(sessionId ?? ""),
      parentHash: null,
      agentID: "",
      agentMode: "",
      agentModel: null,
      currentModel: state.current ?? null,
      parentModel: null,
    },
    turn: signals,
    pool,
    settings: {
      enabled: true,
      // Judge wiring is a later milestone; disabling it keeps the core on
      // its heuristic path and never returns `need_judge`.
      judge: { enabled: false },
      ...(config.settings ?? {}),
    },
    pin: state.pin ?? null,
    // `unavailable` tells the core whether a verdict could be fetched; with
    // the judge enabled the core may answer `need_judge` instead of deciding.
    judge: { verdict: null, cached: false, unavailable: !judgeAvailable },
    stats: state.stats ?? { decisions: 0, switches: 0 },
  })
}

/**
 * The routing decision for one Pi request. Pure: returns what the extension
 * should do (`kind`) plus the state to hand back to Pi. Model resolution and
 * the core call live in the extension.
 *
 * Kinds:
 *   "core"       run the core and return its decision (user turn)
 *   "sticky"     keep `previous` (tool follow-up)
 *   "backup"     the one permitted move after a prefill-guard rejection
 *   "keep"       keep the failed model — Pi's normal retry
 *   "default"    the configured default (direct requests)
 *   "stop"       throw: no safe backup for a rejected prompt
 */
export function planRoute({ request, state = {}, config = {} }) {
  const reason = request?.reason
  const backupUsed = Boolean(state.backupUsed)
  const toolsDone = Boolean(state.toolsDone)

  if (reason === "continuation") {
    return { kind: "sticky", state: { ...state, toolsDone: true } }
  }

  if (reason === "retry") {
    const failure = classifyFailure(request.failed)
    if (config.quotaMode === 'active' && quotaRejection(request.failed?.error ?? request.failed?.message?.error)) {
      if (!config.quotaBackupEligible || !config.backup || backupUsed || toolsDone || !Array.isArray(request.failed?.message?.content) ||
          producedOutput(request.failed)) return {kind:'keep',state}
      return { kind:'backup',state:{...state,backupUsed:true} }
    }
    if (failure === "prefill-guard") {
      if (backupUsed || toolsDone || producedOutput(request.failed)) {
        return {
          kind: "stop",
          state,
          error:
            "the prefill memory guard rejected this prompt and no permitted backup remains" +
            (toolsDone ? " (tool execution already started this turn)" : ""),
        }
      }
      if (!config.backup) {
        return {
          kind: "stop",
          state,
          error: "the prefill memory guard rejected this prompt and no backup model is configured",
        }
      }
      return { kind: "backup", state: { ...state, backupUsed: true } }
    }
    // Unrelated failure: Pi's own retry semantics — same model.
    return { kind: "keep", state }
  }

  if (reason === "direct") {
    return { kind: "default", state }
  }

  // `user` and anything unknown: fresh routing turn. Only the retry
  // allowance and the tool marker reset; pin and stats carry over.
  return {
    kind: "core",
    state: { ...state, backupUsed: false, toolsDone: false },
  }
}

/** Translate a core decision into Pi's `{ model, thinkingLevel, state }`. */
export function toPiResult({ result, state, thinkingLevel, fallback }) {
  const chosen = result?.decision
    ? { providerID: result.decision.providerID, id: result.decision.id, variant: result.decision.variant }
    : fallback
  return {
    ref: chosen,
    thinkingLevel: thinkingLevel ?? "medium",
    state: {
      ...state,
      pin: result?.pin ?? state.pin ?? null,
      current: chosen ?? state.current ?? null,
      stats: bumpStats(state.stats, Boolean(result?.decision)),
    },
  }
}

function bumpStats(stats = { decisions: 0, switches: 0 }, decided) {
  return {
    decisions: stats.decisions + (decided ? 1 : 0),
    switches: stats.switches,
  }
}
