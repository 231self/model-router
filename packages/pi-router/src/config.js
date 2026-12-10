/**
 * Pi router configuration: one JSON file, re-read whenever it changes.
 *
 * The file is `pi-router.json` in the Pi agent directory. It is read fresh
 * on every route and every command (an `mtime:size` cache makes that a stat,
 * not a parse), so an edit takes effect on the next turn — no restart.
 *
 * The raw file is the user's; the effective config is it merged over the
 * shared router defaults, so `policy`, `pin`, `limits`, `quality`, `pricing`,
 * and `billing` mean the same thing here as in the OpenCode plugin. Two
 * legacy keys are lifted into that shape: `settings.*` to the top level, and
 * `models` to `pool.models` (Pi has no host favorites, so the pool source
 * defaults to `list`, not `favorites`).
 *
 * Nothing here touches the network or the model registry; validation that
 * needs the catalog lives in index.js where the registry is in reach.
 */
import fs from "node:fs"
import path from "node:path"

import { DEFAULT_CONFIG, mergeConfig, policyModeError } from "@231self/opencode-shared/config.js"
import { writeJsonAtomic } from "@231self/opencode-shared/state.js"

/** Pi's own defaults on top of the shared ones. */
export const PI_DEFAULTS = {
  ...DEFAULT_CONFIG,
  judge: { ...DEFAULT_CONFIG.judge, timeoutMs: 1500 },
  pool: { ...DEFAULT_CONFIG.pool, source: "list" },
}

export function agentDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR || path.join(env.HOME ?? "", ".pi", "agent")
}

export function configPath(env = process.env) {
  return path.join(agentDir(env), "pi-router.json")
}

/** `provider/model` → `{providerID, id, variant}`; null when malformed. */
export function parseRef(ref) {
  if (!ref || typeof ref !== "string") return null
  const at = ref.indexOf("/")
  if (at <= 0 || at === ref.length - 1) return null
  const [providerID, rest] = [ref.slice(0, at), ref.slice(at + 1)]
  const hash = rest.indexOf("#")
  const id = hash === -1 ? rest : rest.slice(0, hash)
  const variant = hash === -1 ? "default" : rest.slice(hash + 1) || "default"
  if (!id) return null
  return { providerID, id, variant }
}

/** The explicit list the pool resolves from (`pool.models`, legacy `models`). */
export function explicitRefs(config = {}) {
  const list = config.pool?.models ?? config.models ?? []
  return Array.isArray(list) ? list : []
}

/**
 * Fold the raw file into the effective config: lift `settings.*` to the top
 * level (top-level keys win), map the legacy `models` list onto the pool,
 * and default the pool source to `list` — Pi has no favorites file.
 */
export function normalisePiConfig(raw = {}) {
  const { settings, ...rest } = raw && typeof raw === "object" ? raw : {}
  const lifted = { ...(settings && typeof settings === "object" ? settings : {}), ...rest }
  const config = mergeConfig(PI_DEFAULTS, lifted)
  if (!raw?.pool?.models && Array.isArray(raw?.models)) {
    config.pool = { ...config.pool, models: [...raw.models] }
  }
  if (config.pool.source === "favorites") config.pool.source = "list"
  return config
}

/** Config-level problems a reader can see without the model catalog. */
export function validateConfig(config = {}) {
  const warnings = []
  const source = config.pool?.source ?? "list"
  if (!["list", "available"].includes(source)) {
    warnings.push(`unknown pool.source "${source}" — using list`)
  }
  const refs = explicitRefs(config)
  if (source === "list" && refs.length === 0) {
    warnings.push("pool is empty — add models, e.g. /router pool add provider/model")
  }
  for (const ref of refs) {
    if (!parseRef(ref)) warnings.push(`unparseable model ref "${ref}" — expected provider/model`)
  }
  for (const [label, ref] of [["backup", config.backup], ["default", config.default]]) {
    if (ref != null && !parseRef(ref)) {
      warnings.push(`${label} "${ref}" is unparseable — expected provider/model`)
    }
  }
  return warnings
}

let cache = { key: null, value: null }

/**
 * The current config: `{config, raw, path, existed, error, warnings}`.
 * Re-reads when the file changes; keeps the last good parse when the file
 * becomes invalid, so a typo never empties the pool mid-session — it is
 * reported instead.
 */
export function readConfig({ env = process.env, force = false } = {}) {
  const file = configPath(env)
  let stat = null
  try {
    stat = fs.statSync(file)
  } catch {
    // No file yet: the defaults are the config.
  }
  // The path is part of the key: tests (and rare multi-dir processes) read
  // more than one file, and mtime:size alone could collide across them.
  const key = `${file}:${stat ? `${stat.mtimeMs}:${stat.size}` : "missing"}`
  if (!force && cache.key === key && cache.value) return cache.value

  let raw = {}
  let error = null
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) error = "invalid config: expected an object"
    else error = policyModeError({ ...raw.settings, ...raw })
  } catch (cause) {
    if (cause.code !== "ENOENT") error = "invalid config: cannot read JSON"
  }

  if (error && cache.value?.path === file) {
    // Keep routing on the last good config; the error rides along.
    const value = { ...cache.value, error }
    return value
  }
  if (error) raw = {}
  const config = normalisePiConfig(raw)
  const value = {
    config,
    raw: raw && typeof raw === "object" ? raw : {},
    path: file,
    existed: Boolean(stat),
    error,
    warnings: validateConfig(config),
  }
  cache = { key, value }
  return value
}

/** Drop the cache — after a write through this module, or in tests. */
export function resetConfigCache() {
  cache = { key: null, value: null }
}

/**
 * Read the file as the user wrote it — the shape `pool add/remove` edits.
 * Never the merged config: writing merged defaults back would freeze every
 * default into the user's file.
 */
export function readRaw(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(env), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

/** Apply `mutator` to the raw file and write it atomically. Returns the new raw. */
export function saveRaw(mutator, { env = process.env } = {}) {
  const current = readRaw(env)
  const next = mutator(structuredClone(current)) ?? current
  writeJsonAtomic(configPath(env), next)
  resetConfigCache()
  return next
}

/**
 * Apply `mutate` to the explicit model list, wherever the file keeps it:
 * `pool.models` in current files, the legacy top-level `models` key in old
 * ones, and a fresh `pool.models` when neither exists yet.
 */
export function editExplicitList(raw, mutate) {
  if (Array.isArray(raw?.pool?.models)) {
    raw.pool.models = mutate([...raw.pool.models])
  } else if (Array.isArray(raw?.models)) {
    raw.models = mutate([...raw.models])
  } else {
    raw.pool = { ...(raw.pool ?? {}), models: mutate([]) }
  }
  return raw
}
