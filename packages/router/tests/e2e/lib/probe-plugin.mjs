import fs from "node:fs"
import path from "node:path"

/**
 * A recording-only plugin for the failover e2e. It observes the hooks the
 * router uses and appends every envelope to a JSONL file — the ground truth
 * for what this OpenCode version hands the plugin, with no side effects on
 * decisions. Judge traffic never appears here: the judge is called through
 * the plugin's own HTTP client, not the host's request pipeline.
 */
export function writeProbePlugin(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `import fs from "node:fs"

export default {
  id: "e2e.probe",
  async setup(ctx) {
    const out = process.env.OMLX_E2E_PROBE_OUT
    const log = (entry) => {
      try {
        fs.appendFileSync(out, JSON.stringify(entry) + "\\n")
      } catch {}
    }
    await ctx.session.hook("retry", (event) => {
      log({
        hook: "retry",
        at: Date.now(),
        model: event.model,
        error: event.error,
        attempt: event.attempt,
        decision: event.decision,
      })
    })
    await ctx.session.hook("model.request", (event) => {
      log({ hook: "model.request", at: Date.now(), kind: event.kind, model: event.model })
    })
  },
}
`,
  )
  return dir
}

export function readProbeLog(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}
