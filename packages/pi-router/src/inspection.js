/**
 * `/router` — the inspection surface: read-only views, pool editing, and
 * the local dashboard.
 *
 * Every command reads the config fresh (hot reload: what you edited is what
 * you see) and never touches the model registry except to validate a pool
 * edit or list catalog refs for autocompletion. Nothing here can dispatch a
 * model or call the judge.
 *
 * The dashboard is the shared one — the same server, page, and JSON
 * builders the OpenCode plugin serves — fed with Pi records only: turns
 * from the `pi` turn log, decisions from this agent dir, the resolved pool
 * snapshot from the moment `/router web` ran.
 */
import { cacheLine } from "@231self/routing-core/cache-evidence.js"
import { spawn } from "node:child_process"

import { POLICY_PRESETS } from "@231self/opencode-shared/config.js"
import { facts, join, note, plural, prose, section } from "@231self/opencode-shared/format.js"
import { readTurns, stateRoot, summariseTurns } from "@231self/opencode-shared/state.js"

import { loadPricing, refreshPricing } from "@231self/routing-core/pricing.js"
import {
  qualityCacheAgeMs,
  qualityCachePath,
  qualitySource,
  readQualityCache,
  refreshQuality,
} from "@231self/routing-core/quality.js"
import { formatMilliseconds, formatTiming, shortPath } from "@231self/routing-core/format.js"
import { dashboardServer, startDashboard, stopDashboard } from "@231self/routing-core/web.js"

import { configPath, editExplicitList, explicitRefs, parseRef, readConfig, saveRaw } from "./config.js"
import { toWebDecision } from "./decisions.js"

const HELP = [
  "/router status — policy, judge, pool, last decision",
  "/router policy <cost|quality|latency> — set the routing policy",
  "/router on | off — route, or answer with the default model",
  "/router pool — the resolved pool with prices",
  "/router pool add <model> — add a model to the pool",
  "/router pool remove <model> — drop a model from the pool",
  "/router pricing [refresh] — per-million prices and their source",
  "/router quality [refresh] — the quality score table",
  "/router timing [n] — judge vs model vs tool time",
  "/router recent [n] — recent routing decisions",
  "/router explain — why this session's last turn chose its model",
  "/router debug — config, paths, judge, last decision",
  "/router web [stop] — the local dashboard",
].join("\n")

const SUBCOMMANDS = [
  "help", "status", "policy", "on", "off",
  "pool", "pool add ", "pool remove ",
  "pricing", "pricing refresh", "quality", "quality refresh",
  "timing", "recent", "explain", "debug", "web", "web stop",
]

export function summarizeDecision(row) {
  const model = row.completion?.actual ?? row.chosen
  const detail = row.candidates.map(({ model, score }) => `${model}: ${score ?? "unknown"}`)
  return `${model ?? "unknown"} · ${row.reason ?? "unknown"} · judge ${row.judge}` +
    (detail.length ? `\n  Scores: ${detail.join(", ")}` : "\n  Scores unavailable") +
    (row.cacheProjection ? `\n  ${cacheLine(row.cacheProjection)}` : "")
}

function refOf(entry) {
  return `${entry.providerID}/${entry.modelID}`
}

function formatAge(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return "unknown"
  const minutes = Math.floor(value / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** A single price: `$0.15`, or `?` when the source has no value for it. */
function money(value) {
  return value === undefined || value === null ? "?" : `$${value}`
}

/**
 * Token prices for one pool model. Missing prices read as `unknown` rather
 * than `$0`, and the source is named when it is not Pi's own catalog.
 */
function priceText(cost, source) {
  const tier = Array.isArray(cost) ? cost[0] : null
  const parts = []
  if (tier?.input !== undefined) parts.push(`in $${tier.input}`)
  if (tier?.output !== undefined) parts.push(`out $${tier.output}`)
  if (tier?.cache?.read !== undefined) parts.push(`cache read $${tier.cache.read}`)
  if (parts.length === 0) return "unknown (no pricing data)"
  const origin =
    source && source !== "catalog"
      ? ` (${source === "modelsdev" ? "models.dev" : source === "plan" ? "plan rate" : source})`
      : ""
  return `${parts.join(" · ")} /M${origin}`
}

function poolRef(entry) {
  const variant = entry.variant && entry.variant !== "default" ? `#${entry.variant}` : ""
  return `${refOf(entry)}${variant}`
}

function isRouted(pool, parsed) {
  return pool.some((entry) => refOf(entry) === `${parsed.providerID}/${parsed.id}`)
}

/** Add `ref` to the explicit list, honouring the legacy top-level `models` key. */
function addToList(raw, ref) {
  const next = editExplicitList(raw, (list) => [...new Set([...list, ref])])
  next.pool = {
    ...(next.pool ?? {}),
    exclude: (next.pool?.exclude ?? []).filter((entry) => entry !== ref),
  }
  return next
}

/** Drop `ref` everywhere it can enter the pool; the exclude glob is the
 * universal lever — it beats both the list and any include glob. */
function dropFromList(raw, ref) {
  const next = editExplicitList(raw, (list) => list.filter((entry) => entry !== ref))
  const pool = { ...(next.pool ?? {}) }
  pool.include = (pool.include ?? []).filter((entry) => entry !== ref)
  pool.exclude = [...new Set([...(pool.exclude ?? []), ref])]
  next.pool = pool
  return next
}

export function registerInspection(pi, runtime) {
  const web = {
    /** Snapshot the pool and the session, then serve Pi records only. */
    async start(ctx) {
      const configState = readConfig()
      const { pool } = runtime.pool(ctx)
      const byRef = new Map(pool.map((entry) => [refOf(entry), entry.cost]))
      const session = runtime.sessionKey(ctx)
      const server = await startDashboard({
        config: configState.config,
        session,
        data: () => {
          const live = readConfig().config
          return {
            turns: readTurns("pi", 1000),
            decisions: runtime.store.recent(200).map(toWebDecision),
            pin: null,
            billing: live.billing ?? null,
            pool,
            ratesOf: (ref) => byRef.get(String(ref ?? "")) ?? null,
          }
        },
      })
      return server.url
    },
    stop: () => stopDashboard(),
    url: () => dashboardServer()?.url ?? null,
  }

  pi.on("session_shutdown", () => {
    try { web.stop() } catch { /* shutting down anyway */ }
  })

  pi.registerCommand("router", {
    description: "Inspect router/auto: help, status, pool, pricing, web",
    getArgumentCompletions(prefix) {
      if (prefix.startsWith("pool add ")) return completions(prefix, "pool add ", runtime.catalogRefs())
      if (prefix.startsWith("pool remove ")) {
        return completions(prefix, "pool remove ", runtime.poolRefs())
      }
      const items = SUBCOMMANDS.filter((value) => value.startsWith(prefix)).map((value) => ({
        value,
        label: value,
      }))
      return items.length > 0 ? items : null
    },
    async handler(args, ctx) {
      // section()/note()/facts() hand back arrays of lines; notify wants one
      // string — join() normalises both shapes.
      const show = (text, level = "info") => ctx.ui.notify(join(text), level)
      const [command, action, ...rest] = String(args ?? "").trim().split(/\s+/).filter(Boolean)

      switch (command) {
        case undefined:
        case "help":
          return show(HELP)

        case "status": {
          const state = readConfig()
          const config = state.config
          const { pool } = runtime.pool(ctx)
          const last = runtime.store.recent(1)[0] ?? null
          const summary = summariseTurns(readTurns("pi", 20), 20)
          const blocks = [
            `router/auto · policy ${config.policy ?? "cost"} · pool ${config.pool?.source ?? "list"}`,
            section("state", [
              ["routing", config.enabled === false ? "off — default model only" : "on"],
              ["judge", runtime.judgeStatus()],
              ["pool", `${plural(pool.length, "model")} resolved`],
              ["catalog", `${plural(runtime.catalogRefs().length, "dispatchable model")}`],
              ["config", `${shortPath(state.path)}${state.existed ? "" : " (not created yet)"}`],
            ]),
            last
              ? section("last", [
                  ["model", last.completion?.actual ?? last.chosen ?? "unknown"],
                  ["stage", [last.path, last.judge ? `judge ${last.judge}` : null].filter(Boolean).join(" · ")],
                  ["reason", last.reason ?? "unknown"],
                ])
              : section("last", [["decision", "none"]]),
          ]
          if (summary.count) blocks.push(formatTiming(summary))
          if (state.error) blocks.push(facts([["warning", state.error]]))
          for (const warning of state.warnings) blocks.push(note(`warning: ${warning}`))
          return show(join(...blocks))
        }

        case "policy": {
          if (!action) {
            const config = readConfig().config
            return show(
              `policy: ${config.policy ?? "cost"} · presets: ${Object.keys(POLICY_PRESETS).join(", ")}`,
            )
          }
          if (!POLICY_PRESETS[action]) {
            return show(
              note(`unknown policy "${action}" — use ${Object.keys(POLICY_PRESETS).join(", ")}`),
              "warning",
            )
          }
          saveRaw((raw) => ({ ...raw, policy: action }))
          return show(`policy ${action} · applies on the next turn`)
        }

        case "on":
        case "off": {
          const enabled = command === "on"
          saveRaw((raw) => ({ ...raw, enabled }))
          return show(
            enabled
              ? "router/auto routes from the next turn."
              : "router/auto off — answers with the configured default model.",
          )
        }

        case "pool": {
          if (action === "add") return poolAdd(rest[0], ctx, show, runtime)
          if (action === "remove") return poolRemove(rest[0], ctx, show, runtime)
          const state = readConfig()
          const config = state.config
          const { pool, source, warnings } = runtime.pool(ctx)
          const shown = pool.slice(0, 12)
          const entries = shown.map((entry) => {
            const free = entry.local && config.pool?.localCostZero !== false
            const price = free ? "free (local)" : priceText(entry.cost, entry.costSource)
            const unit =
              !free && entry.unitPrice
                ? ` · unit ${money(entry.unitPrice.usdPerMTok)}/M · ${entry.unitPrice.basis}`
                : ""
            const quality =
              entry.qualityOverride != null
                ? ` · quality ${Number(entry.qualityOverride).toFixed(2)}${
                    entry.qualitySource ? ` (${entry.qualitySource})` : ""
                  }`
                : ""
            return [poolRef(entry), `${price}${unit}${quality}`]
          })
          const blocks = [
            `Router pool — independent of Pi's model selector · ${source} · ${plural(pool.length, "model")}`,
            section(
              "pool",
              entries.length
                ? entries
                : [["none", source === "list" ? "no models configured" : "no dispatchable models"]],
            ),
          ]
          if (pool.length > shown.length) {
            blocks.push(note(plural(pool.length - shown.length, "more model")))
          }
          for (const warning of warnings) blocks.push(note(`warning: ${warning}`))
          blocks.push(note(`Edit ${shortPath(state.path)} — changes apply on the next turn.`))
          return show(join(...blocks))
        }

        case "pricing": {
          if (action === "refresh") {
            try {
              const cache = await refreshPricing({ config: readConfig().config })
              return show(`pricing refreshed · ${plural(cache.count, "model")} (${cache.source})`)
            } catch (error) {
              return show(prose(`pricing refresh failed: ${error?.message ?? error}`))
            }
          }
          const config = readConfig().config
          const { pool } = runtime.pool(ctx)
          const entries = pool.slice(0, 12).map((entry) => {
            const free = entry.local && config.pool?.localCostZero !== false
            return [poolRef(entry), free ? "free (local)" : priceText(entry.cost, entry.costSource)]
          })
          const cache = loadPricing({ config })
          return show(
            join(
              section(
                "prices · per million tokens",
                entries.length ? entries : [["none", "no models selected"]],
              ),
              facts([
                [
                  "prices",
                  cache
                    ? `${plural(cache.count, "model")} · ${cache.source} · ${formatAge(Date.now() - Number(cache.fetchedAt ?? 0))} old`
                    : `${config.pricing?.source === "off" ? "off" : "no cache"}`,
                ],
                ["source", config.pricing?.source ?? "modelsdev"],
              ]),
            ),
          )
        }

        case "quality": {
          if (action === "refresh") {
            try {
              const cache = await refreshQuality({ config: readConfig().config })
              const names = Object.keys(cache.sources ?? {}).join(" + ")
              return show(`quality refreshed · ${plural(cache.count, "model")} (${names || "none"})`)
            } catch (error) {
              return show(prose(`quality refresh failed: ${error?.message ?? error}`))
            }
          }
          const config = readConfig().config
          const source = qualitySource(config)
          const cache = readQualityCache()
          const rows = [["source", cache ? cache.source : source]]
          if (cache) {
            for (const [name, entry] of Object.entries(cache.sources ?? {})) {
              rows.push([name, `${plural(entry.count, "model")} · ${formatAge(qualityCacheAgeMs(entry))} old`])
            }
            rows.push(["models", String(cache.count)])
            rows.push(["cache", shortPath(qualityCachePath())])
          } else {
            rows.push(["cache", "none"])
          }
          return show(join(facts(rows)))
        }

        case "timing": {
          const limit = Number(action) > 0 ? Number(action) : 20
          const turns = readTurns("pi", limit)
          if (turns.length === 0) return show("No turn timings recorded yet.")
          const summary = summariseTurns(turns, limit)
          const recent = turns.slice(-10).map((turn) => {
            const when = new Date(turn.ts ?? Date.now()).toLocaleTimeString()
            return [
              when,
              [
                turn.usedModel ?? turn.model ?? "?",
                `judge ${formatMilliseconds(turn.judgeMs)}`,
                `model ${formatMilliseconds(turn.modelMs)}`,
                `tools ${formatMilliseconds(turn.toolMs)}`,
                `turn ${formatMilliseconds(turn.turnMs)}`,
              ].join(" · "),
            ]
          })
          return show(
            join(formatTiming(summary) ?? note("no turn timings"), section("recent turns", recent)),
          )
        }

        case "recent": {
          const limit = Number(action) > 0 ? Number(action) : 5
          const rows = runtime.store.recent(limit)
          return show(
            rows.length
              ? rows.map(summarizeDecision).join("\n")
              : "No Pi routing decisions recorded yet.",
          )
        }

        case "explain": {
          const session = runtime.sessionKey(ctx)
          const row = runtime.store.recent(50).find((entry) => entry.session === session)
          if (!row) return show("No routing decision recorded for this session yet.")
          const verdict = row.classification
          const lines = [
            `${row.reason ?? row.path} · ${row.completion?.actual ?? row.chosen ?? "unknown"}`,
            `policy ${row.policy ?? "?"} · path ${row.path} · judge ${row.judge ?? "skipped"}${
              row.judgeMs != null ? ` (${row.judgeMs} ms)` : ""
            }`,
          ]
          if (verdict) {
            lines.push(
              `class ${verdict.task} · complexity ${verdict.complexity} · context ${verdict.contextNeed} · reasoning ${verdict.reasoningNeed}`,
            )
          }
          if (row.cacheProjection) lines.push(cacheLine(row.cacheProjection), `proposed: ${row.cacheProjection.proposed}`)
          if (row.planning) lines.push(`planning: ${row.planning.outcome ?? row.planning.recommend} · ${row.planning.reason}`,
            ...(row.planning.target ? [`delegate: ${row.planning.target} · output ${row.planning.usage?.output ?? '?'} tokens`] : []))
          if (row.quota?.length) lines.push(...row.quota, `proposed: ${row.quotaProposed}`)
          if (row.estimatedInput != null) lines.push(`estimated input ${row.estimatedInput} tokens`)
          lines.push(
            row.candidates.length
              ? `scores: ${row.candidates.map((c) => `${c.model} ${c.score ?? "?"}`).join(", ")}`
              : "scores unavailable",
          )
          if (row.routeMs != null) lines.push(`route ${row.routeMs} ms`)
          return show(lines.join("\n"))
        }

        case "debug": {
          const state = readConfig()
          const config = state.config
          const { pool, warnings } = runtime.pool(ctx)
          const count = (list) => (Array.isArray(list) ? list.length : 0)
          const last = runtime.store.recent(1)[0] ?? null
          const blocks = [
            `Pi Router · ABI ${runtime.coreAbi() ?? "not loaded"}`,
            section("paths", [
              ["config", `${shortPath(state.path)}${state.existed ? "" : " (not created yet)"}`],
              ["state", shortPath(stateRoot())],
            ]),
            section("routing", [
              ["enabled", config.enabled === false ? "no" : "yes"],
              ["policy", config.policy ?? "?"],
              [
                "pool",
                `${config.pool?.source ?? "list"} · ${count(explicitRefs(config))} listed · ${pool.length} resolved · ${count(config.pool?.include)} include · ${count(config.pool?.exclude)} exclude`,
              ],
              ["judge", runtime.judgeStatus()],
              ["catalog", `${plural(runtime.catalogRefs().length, "dispatchable model")}`],
              ["pricing", `${config.pricing?.source ?? "modelsdev"} · ${config.pricing?.refreshHours ?? 24}h`],
              [
                "quality",
                `${config.quality?.source ?? "auto"} · ${count(config.quality?.overrides)} overrides`,
              ],
              ["billing", config.billing ? "configured" : "none"],
              ["telemetry", config.telemetry?.enabled !== false ? "on" : "off"],
              ["debug", config.debug ? "on" : "off"],
            ]),
          ]
          if (state.error) blocks.push(facts([["warning", state.error]]))
          for (const warning of state.warnings) blocks.push(note(`warning: ${warning}`))
          for (const warning of warnings) blocks.push(note(`pool: ${warning}`))
          if (last) {
            blocks.push(
              section("last", [
                ["model", last.completion?.actual ?? last.chosen ?? "unknown"],
                ["stage", last.path],
                [
                  "judge",
                  `${last.judge ?? "-"}${last.judgeMs != null ? ` · ${last.judgeMs} ms` : ""}`,
                ],
              ]),
            )
          }
          return show(join(...blocks))
        }

        case "web": {
          if (action === "stop") {
            const stopped = await web.stop()
            return show(stopped ? "Pi router dashboard stopped." : "No dashboard running.")
          }
          const running = web.url()
          if (running) return show(`Dashboard already running: ${running}`)
          try {
            const url = await web.start(ctx)
            show(`Pi router dashboard: ${url}`)
            const program =
              process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null
            if (program && ctx.hasUI) {
              const child = spawn(program, [url], { stdio: "ignore" })
              child.on("error", () => {}) // The URL remains usable.
              child.unref()
            }
          } catch {
            show("Could not start the local Pi dashboard.", "error")
          }
          return
        }

        default:
          return show(`Unknown router command.\n${HELP}`, "warning")
      }
    },
  })
}

function completions(prefix, head, refs) {
  const items = refs
    .map((ref) => ({ value: `${head}${ref}`, label: ref }))
    .filter((item) => item.value.startsWith(prefix))
  return items.length > 0 ? items : null
}

async function poolAdd(ref, ctx, show, runtime) {
  if (!ref) return show(note("usage: /router pool add provider/model"), "warning")
  const parsed = parseRef(ref)
  if (!parsed) return show(note(`"${ref}" is not a provider/model reference`), "warning")
  const { config } = readConfig()
  const source = config.pool?.source ?? "list"
  const model = ctx.modelRegistry.find(parsed.providerID, parsed.id)
  if (!model) return show(note(`${ref} is not in Pi's catalog`), "warning")
  if (source === "available" && !ctx.modelRegistry.getAvailable().includes(model)) {
    return show(note(`${ref} has no configured credentials — it cannot be dispatched`), "warning")
  }
  const { pool } = runtime.pool(ctx)
  if (isRouted(pool, parsed)) return show(`${ref} is already in the pool.`)

  saveRaw((raw) =>
    source === "available"
      ? // Under `available` the list is ignored; the exclude glob is where a
        // removal lives, so an add there just clears it.
        (() => {
          const next = { ...(raw.pool ?? {}) }
          next.exclude = (next.exclude ?? []).filter((entry) => entry !== ref)
          return { ...raw, pool: next }
        })()
      : addToList(raw, ref),
  )
  const after = runtime.pool(ctx)
  if (!isRouted(after.pool, parsed)) {
    return show(
      note(`${ref} was saved, but the current pool filters drop it (minContext/requireTools)`),
      "warning",
    )
  }
  return show(
    source === "available"
      ? `${ref} is no longer excluded · effective on the next turn`
      : `${ref} is in the pool · effective on the next turn`,
  )
}

async function poolRemove(ref, ctx, show, runtime) {
  if (!ref) return show(note("usage: /router pool remove provider/model"), "warning")
  const parsed = parseRef(ref)
  if (!parsed) return show(note(`"${ref}" is not a provider/model reference`), "warning")
  const { pool } = runtime.pool(ctx)
  if (!isRouted(pool, parsed)) return show(`${ref} is not in the pool.`)

  saveRaw((raw) => dropFromList(raw, ref))
  const after = runtime.pool(ctx)
  if (isRouted(after.pool, parsed)) {
    return show(note(`${ref} is still in the pool — an include glob may be re-adding it`), "warning")
  }
  return show(`${ref} removed from the pool · effective on the next turn`)
}
