import fs from "node:fs"
import path from "node:path"

/**
 * A recording-only plugin for the failover e2e. It observes the hooks the
 * router uses and appends bounded metadata to a JSONL file — the ground truth
 * for what this OpenCode version hands the plugin, with no side effects on
 * decisions. Judge traffic never appears here: the judge is called through
 * the plugin's own HTTP client, not the host's request pipeline.
 */
export function writeProbePlugin(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `import fs from "node:fs"
import { createHash } from "node:crypto"
const ident = v => typeof v === 'string' ? createHash('sha256').update(v).digest('hex').slice(0,24) : undefined
const ids = data => Object.fromEntries(['sessionID','messageID','assistantMessageID','userMessageID','executionID','stepID','requestID','callID'].flatMap(k => typeof data?.[k] === 'string' ? [[k,ident(data[k])]] : []))
const modelRef = m => m ? { providerID: m.providerID, id: m.id } : null

export default {
  id: "e2e.probe",
  async setup(ctx) {
    const out = process.env.OMLX_E2E_PROBE_OUT
    const log = (entry) => {
      try {
        fs.appendFileSync(out, JSON.stringify(entry) + "\\n")
      } catch {}
    }
    const planning = process.env.OMLX_PLANNING_PROBE
    let pending = true
    if (planning === 'planning-cap' || planning === 'planning-append') {
      await ctx.session.hook('http.request', async e => {
        if (e.model?.providerID === 'mock-b') log({hook:'delegate-http',kind:e.kind})
        const cap = planning === 'planning-cap' && e.kind === 'generate' && e.model?.providerID === 'mock-b'
        const append = planning === 'planning-append' && pending && e.kind === 'primary' && e.model?.providerID === 'mock-a'
        if (!cap && !append) return
        const body = await e.request.clone().json()
        if (cap) body.max_tokens = 17
        if (append) { pending = false; body.messages.push({role:'user',content:'fixture-only planning advisory'}) }
        e.request = new Request(e.request, { body:JSON.stringify(body) })
      })

    }
    log({hook:'capabilities',transientText:typeof ctx.experimental?.generate?.text === 'function'})
    await ctx.session.hook('prompt', event => log({ hook: 'prompt', ...ids(event), promptIds: ids(event.prompt) }))
    await ctx.session.hook('context', async e => {
      log({hook:'context', ...ids(e), kind:e.kind, model:modelRef(e.model), fields:Object.keys(e).slice(0,32)})
      if (planning !== 'planning-cap' || !pending) return
      pending = false
      try {
        await ctx.experimental.generate.text({model:{providerID:'mock-b',id:'deepseek-flash'},prompt:'Synthetic planner input'})
        log({hook:'side-complete'})
      } catch (err) { log({hook:'side-error',name:err?.name, tag:err?._tag}) }
    })
    for (const hook of ['execute.before','execute.after']) {
      await ctx.tool.hook(hook, e => log({hook,...ids(e),id:ident(e.id), status:e.status, tool:e.tool, hasInput:typeof e.input === 'object', structuredError:typeof e.error, errorTag:/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(e.error?._tag ?? '') ? e.error._tag : null}))
    }
    const controller = new AbortController()
    const types = ['session.execution.started','session.execution.succeeded','session.execution.failed','session.step.started','session.step.ended']
    if (ctx.event?.subscribe) void (async () => {
      for await (const e of ctx.event.subscribe({types,signal:controller.signal})) {
        const d = e.data ?? {}
        log({hook:e.type,...ids(d),model:modelRef(d.model),hasTokens: !!d.tokens})
      }
    })().catch(() => {})
    await ctx.session.hook("retry", (event) => {
      log({
        hook: "retry",
        at: Date.now(),
        ...ids(event), model: modelRef(event.model),
        status: Number(event.error?.status) || null,
        attempt: event.attempt,
        retry: event.decision?.retry === true,
      })
    })
    await ctx.session.hook("model.request", (event) => {
      log({ hook: "model.request", ...ids(event), at: Date.now(), kind: event.kind, model: modelRef(event.model) })
    })
    return { dispose() { controller.abort() } }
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
