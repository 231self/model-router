import { cacheReport, normalizeCacheUsage } from "@231self/routing-core/cache-evidence.js"
import { quotaLines } from "@231self/routing-core/quota-evidence.js"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const VERSION = 1
const MAX_BYTES = 512 * 1024
const names = (value) => typeof value === "string" ? value.slice(0, 200) : null
const number = (value) => Number.isFinite(value) ? value : null
const flag = (value) => typeof value === "boolean" ? value : null

function classification(value) {
  if (!value) return null
  return {
    task: names(value.task), complexity: number(value.complexity),
    needsTools: flag(value.needsTools), needsVision: flag(value.needsVision),
    contextNeed: names(value.contextNeed), reasoningNeed: names(value.reasoningNeed),
    confidence: number(value.confidence),
  }
}

function usageCounters(usage) {
  return usage ? {
    input: number(usage.input), output: number(usage.output),
    cacheRead: number(usage.cacheRead), cacheWrite: number(usage.cacheWrite),
    reasoning: number(usage.reasoning),
  } : null
}

function candidateRows(value) {
  return Array.isArray(value) ? value.slice(0, 10).map((item) => ({
    model: names(item?.model) ?? modelLabel(item),
    variant: names(item?.variant), score: number(item?.score),
  })) : []
}

export function sessionKey(ctx) {
  const id = ctx?.sessionManager?.getSessionId?.()
  return typeof id === "string" && id
    ? createHash("sha256").update(id).digest("hex").slice(0, 24)
    : null
}

export function modelLabel(value) {
  const provider = names(value?.providerID ?? value?.provider)
  const model = names(value?.id ?? value?.model)
  return provider && model ? `${provider}/${model}` : null
}

/**
 * A stored decision as the shared dashboard's decision row (the shape
 * `web-data.js`'s `pickDecision` reads). Mapping lives here so the shared
 * projection stays a pure allow-list over one canonical shape.
 */
export function toWebDecision(row) {
  const classification = row?.classification ?? null
  return {
    ts: number(row?.at) ?? 0,
    session: names(row?.session) ?? "",
    chosen: names(row?.chosen) ?? "",
    source: names(row?.source) ?? "",
    reason: names(row?.reason) ?? "",
    stage: names(row?.path) ?? "",
    ...(row.cacheProjection ? { cacheProjection: cacheReport(row.cacheProjection) } : {}),
    turnClass: names(classification?.task) ?? "",
    policy: names(row?.policy) ?? "",
    complexity: number(classification?.complexity) ?? 0,
    applied: names(row?.completion?.actual) ?? "",
    error: "",
    judge: names(row?.judge) ?? "",
    judgeMs: number(row?.judgeMs) ?? 0,
    routeMs: number(row?.routeMs) ?? 0,
    estimatedInput: number(row?.estimatedInput),
    candidates: (Array.isArray(row?.candidates) ? row.candidates : [])
      .map((item) => ({ model: names(item?.model) ?? "", score: number(item?.score) }))
      .filter((item) => item.model),
  }
}

export function createDecision({ session, chosen, path, log, policy, estimatedInput, judge, routeMs }) {
  return {
    version: VERSION, type: "decision", id: randomUUID(), at: Date.now(), session, chosen, path,
    policy: names(log?.policy ?? policy), reason: names(log?.reason ?? path), source: names(log?.source),
    ...(log?.cacheProjection ? { cacheProjection: cacheReport(log.cacheProjection) } : {}),
    ...(log?.quotaPressure ? { quota: quotaLines(log.quotaPressure), quotaProposed: names(log.quotaPressure.proposed) } : {}),
    ...(log?.planning ? {planning:{recommend:names(log.planning.recommend),reason:names(log.planning.reason)}} : {}),
    classification: classification(log?.verdict),
    candidates: candidateRows(log?.top),
    estimatedInput: number(estimatedInput), judge: judge.outcome, judgeMs: number(judge.ms), routeMs,
  }
}

export function decisionStore(dir, maxBytes = MAX_BYTES) {
  const file = path.join(dir, "pi-router-decisions.jsonl")
  const previous = `${file}.previous`
  const lock = `${file}.lock`
  return {
    append(event) {
      let fd
      try {
        const line = `${JSON.stringify(event)}\n`
        const bytes = Buffer.byteLength(line)
        if (bytes > maxBytes) return
        // Serialize rotation and appends across Pi processes. On contention
        // skip diagnostics instead of blocking dispatch.
        fd = fs.openSync(lock, "wx", 0o600)
        if (fs.existsSync(file) && fs.statSync(file).size + bytes > maxBytes) {
          fs.renameSync(file, previous)
        }
        fs.appendFileSync(file, line, { mode: 0o600 })
      } catch {
        // Analytics is best effort.
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd)
            fs.unlinkSync(lock)
          } catch { /* dispatch must not depend on storage */ }
        }
      }
    },
    recent(limit = 50) {
      const decisions = new Map()
      for (const segment of [previous, file]) {
        try {
          if (fs.statSync(segment).size > maxBytes) continue
          for (const line of fs.readFileSync(segment, "utf8").split("\n")) {
            let row
            try { row = JSON.parse(line) } catch { continue }
            if (row?.version !== VERSION || typeof row.id !== "string") continue
            if (row.type === "decision") decisions.set(row.id, {
              at: number(row.at), session: names(row.session), chosen: names(row.chosen), path: names(row.path),
              policy: names(row.policy), reason: names(row.reason), source: names(row.source),
              ...(row.cacheProjection ? { cacheProjection: cacheReport(row.cacheProjection) } : {}),
              ...(row.planning ? {planning:{recommend:names(row.planning.recommend),reason:names(row.planning.reason)}} : {}),
              ...(Array.isArray(row.quota) ? { quota: row.quota.slice(0, 8).map(names), quotaProposed: names(row.quotaProposed) } : {}),
              classification: classification(row.classification), candidates: candidateRows(row.candidates),
              estimatedInput: number(row.estimatedInput), judge: names(row.judge),
              judgeMs: number(row.judgeMs), routeMs: number(row.routeMs),
            })
            const entry=decisions.get(row.id)
            if (entry?.planning && row.type==='delegate-outcome') entry.planning.outcome=names(row.code)
            if (entry?.planning && row.type==='delegate-usage') {
              entry.planning.target=names(row.model)
              entry.planning.usage=usageCounters(row.usage)
              entry.planning.estimatedUsd=number(row.estimatedUsd)
            }
            if (row.type === "completion" && decisions.has(row.id)) {
              const entry = decisions.get(row.id)
              if (!entry.completion) entry.completion = {
                actual: names(row.actual), status: names(row.status), usage: usageCounters(row.usage),
              }
            }
          }
        } catch { /* missing, rotated, or unreadable segment */ }
      }
      return [...decisions.values()].slice(-limit).reverse()
    },
  }
}

// One live dispatch per session. A completion needs the same session and
// model plus a matching message_start timestamp. Never guess after overlap,
// a boundary, or a missing message_start.
export function completionTracker(append) {
  const pending = new Map()
  return {
    dispatch(record, accounting) {
      if (!record.session) return
      pending.set(record.session, pending.has(record.session) ? null : { record, accounting })
    },
    start(session, message) {
      const entry = pending.get(session)
      if (!entry || message?.role !== "assistant") return
      if (entry.timestamp !== undefined || modelLabel(message) !== entry.record.chosen ||
          !Number.isFinite(message.timestamp)) {
        pending.set(session, null)
        return
      }
      entry.timestamp = message.timestamp
    },
    end(session, message) {
      if (message?.role !== "assistant") return
      const entry = pending.get(session)
      if (!entry || entry.timestamp === undefined || message.timestamp !== entry.timestamp ||
          modelLabel(message) !== entry.record.chosen) return
      pending.delete(session)
      const status = ["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(message.stopReason)
        ? message.stopReason : null
      const usage = status === "error" || status === "aborted" ? null : message.usage
      append({
        version: VERSION, type: "completion", id: entry.record.id,
        actual: modelLabel(message), status, usage: usageCounters(usage),
        ...(entry.accounting && entry.record.path === 'core' && status === 'stop' ? {
          cacheUsage: normalizeCacheUsage({ kind: 'physical-request', semantics: entry.accounting, provenance: 'host',
            input: usage?.input, read: usage?.cacheRead, write: usage?.cacheWrite }),
        } : {}),
      })
      if (status==='stop' && entry.record.path==='core' && usage?.cacheRead>0) {
        return {model:modelLabel(message),timestamp:message.timestamp}
      }
    },
    reset(session) { pending.delete(session) },
  }
}
