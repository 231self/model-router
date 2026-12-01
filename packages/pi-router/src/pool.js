/**
 * Pool resolution for Pi: the OpenCode router's pool rules over Pi's model
 * registry, priced and scored with the same shared pipeline.
 *
 * Sources:
 *   list      — the explicit refs in `pool.models` (legacy `models`), each
 *               resolved through `find()` so a configured-but-keyless model
 *               still routes (dispatch then fails with Pi's own error, as an
 *               OpenCode favorite without a key does).
 *   available — every model Pi reports as dispatchable (credentials ready).
 *
 * `include` globs force-add over the dispatchable catalog, `exclude` globs
 * drop from either source. After that the OpenCode filters apply: chat only,
 * not disabled, not deprecated, tools when `requireTools`, context window at
 * least `minContext` — checked on the mapped entry, exactly where the core
 * checks them again.
 *
 * Prices follow the shared precedence: a configured plan, then the public
 * price table (models.dev/LiteLLM cache), then Pi's own catalog entry. The
 * unit price blends the resolved rate card with the user's measured turn mix
 * from the turn log. Quality is a manual override first, then the measured
 * score table. A loopback base URL marks the model local — it burns no
 * allowance and competes on quality alone (`pool.localCostZero`).
 *
 * Pure over its inputs: the disk reads (price cache, quality cache, turn
 * log) happen only when the caller does not pass them, so tests inject.
 */
import { readTurns } from "@231self/opencode-shared/state.js"
import { resolveCost } from "@231self/opencode-shared/cost-resolution.js"
import { priceForModel, loadPricing } from "@231self/opencode-shared/price-table.js"
import { unitPrice } from "@231self/opencode-shared/unit-price.js"

import { loadQualityScores, qualityForModel } from "@231self/routing-core/quality.js"
import { matchesGlob } from "@231self/routing-core/pool.js"

import { explicitRefs, parseRef } from "./config.js"
import { isLoopbackURL, poolModel } from "./adapter.js"

function refOf(model) {
  return `${model.provider}/${model.id}`
}

/**
 * Pi's catalog cost (`{input, output, cacheRead, cacheWrite, tiers?}`) as
 * tier entries the shared normaliser understands. Long-context tiers carry
 * their `inputTokensAbove` threshold as the tier definition, the same shape
 * models.dev rows normalise to.
 */
export function catalogCost(cost) {
  if (!cost || typeof cost !== "object") return null
  const tier = (entry) => {
    if (!entry || typeof entry !== "object") return null
    const out = {
      input: entry.input,
      output: entry.output,
      cache: {
        read: entry.cacheRead ?? entry.cache?.read,
        write: entry.cacheWrite ?? entry.cache?.write,
      },
    }
    const above = Number(entry.inputTokensAbove)
    if (Number.isFinite(above) && above > 0) out.tier = { type: "context", size: above }
    return out
  }
  const tiers = [tier(cost)].filter(Boolean)
  for (const entry of Array.isArray(cost.tiers) ? cost.tiers : []) {
    const mapped = tier(entry)
    if (mapped) tiers.push(mapped)
  }
  return tiers
}

/**
 * Resolve the routing pool.
 *
 * `available` is Pi's dispatchable catalog (auth configured), `find` looks
 * one explicit ref up (`parseRef`d), `providerBaseURL` maps a provider id to
 * its base URL for the local check. Returns `{pool, source, warnings}` where
 * `pool` entries are core `PoolModel`s enriched with `costSource`,
 * `unitPrice`, and `qualitySource` for display.
 */
export function resolvePool({
  config = {},
  env = process.env,
  available = [],
  find = () => undefined,
  providerBaseURL = () => undefined,
  prices = undefined,
  qualityScores = undefined,
  turns = undefined,
} = {}) {
  const warnings = []
  const source = config.pool?.source === "available" ? "available" : "list"
  if (config.pool?.source != null && !["list", "available"].includes(config.pool.source)) {
    warnings.push(`unknown pool.source "${config.pool.source}" — using list`)
  }

  /** ref → {model, variant} — the selected set before filters. */
  const selected = new Map()
  const add = (model, variant = "default") => {
    const ref = refOf(model)
    if (!selected.has(ref)) selected.set(ref, { model, variant })
  }

  if (source === "available") {
    for (const model of available) add(model)
  } else {
    for (const entry of explicitRefs(config)) {
      const parsed = parseRef(entry)
      if (!parsed) continue // validateConfig already reported it
      const model = find(parsed)
      if (model) add(model, parsed.variant)
      else warnings.push(`missing: ${entry}`)
    }
  }

  // include globs force-add over the dispatchable catalog; a glob cannot
  // pull in a model Pi could not send to anyway.
  for (const pattern of config.pool?.include ?? []) {
    for (const model of available) {
      const ref = refOf(model)
      if (matchesGlob(pattern, ref) || matchesGlob(pattern, model.id)) add(model)
    }
  }

  for (const pattern of config.pool?.exclude ?? []) {
    for (const [ref, { model }] of [...selected]) {
      if (matchesGlob(pattern, ref) || matchesGlob(pattern, model.id)) selected.delete(ref)
    }
  }

  const priceTable = prices !== undefined ? prices : loadPricing({ config, env })
  const scores =
    qualityScores !== undefined
      ? qualityScores
      : config.quality?.source === "manual"
        ? null
        : loadQualityScores({ config, env })
  const turnLog = turns !== undefined ? turns : readTurns("pi", 1000, env)
  const minContext = Number(config.pool?.minContext ?? 0)
  const requireTools = config.pool?.requireTools !== false
  const localProviders = config.latency?.localProviders ?? []
  const overrides = config.overrides ?? {}

  const pool = []
  for (const [ref, { model, variant }] of selected) {
    if ((model.type ?? "chat") !== "chat") continue
    if (model.enabled === false) continue
    if (model.status === "deprecated") continue

    const override = overrides[ref] ?? {}
    const base = poolModel({
      ref: { providerID: model.provider, id: model.id, variant },
      model,
      override,
    })
    // The same two gates the core's `passes_gates` applies, so `/router pool`
    // shows what routing will actually consider.
    if (requireTools && !base.capabilities.tools) continue
    if (base.limit.context < minContext) continue

    const local =
      Boolean(override.local) ||
      isLoopbackURL(model.baseUrl) ||
      isLoopbackURL(providerBaseURL(model.provider)) ||
      localProviders.includes(model.provider)

    const resolved = resolveCost({
      model: {
        providerID: model.provider,
        id: model.id,
        cost: catalogCost(override.cost ?? model.cost),
      },
      billing: config.billing ?? null,
      listPrice: priceForModel(priceTable, {
        providerID: model.provider,
        id: model.id,
        name: model.name,
      }),
      local,
    })
    const manual = override.quality ?? config.quality?.overrides?.[ref] ?? null
    const scored = qualityForModel(scores, {
      providerID: model.provider,
      id: model.id,
      name: model.name,
    })

    pool.push({
      ...base,
      local,
      cost: resolved.tiers,
      costSource: resolved.source,
      unitPrice: unitPrice({ resolved, turns: turnLog, modelID: model.id, local }),
      qualityOverride: manual ?? scored?.quality ?? base.qualityOverride ?? null,
      qualitySource:
        manual != null ? "override" : scored ? (scored.source ?? "scores") : null,
      latencyOverrideMs:
        override.latencyMs ?? config.latency?.overrides?.[ref] ?? null,
    })
  }

  return { pool, source, warnings }
}
