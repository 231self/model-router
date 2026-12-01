/**
 * Turn telemetry for Pi: one record per agent run in the shared turn log
 * (host `pi`, `~/.local/state/omlx-router/pi/turns.jsonl`).
 *
 * The record shape matches the OpenCode plugin's `Telemetry` output, so the
 * shared readers work unchanged: `/router timing` summarises it, the
 * dashboard's consumption chart buckets it, and `unitPrice` measures the
 * user's real token mix from it (without this file every unit price is a
 * published stand-in).
 *
 * One record = one agent run (prompt → final answer), which is the OpenCode
 * "turn" granularity. Timing is tracked live from the message events;
 * `finish()` writes the record when Pi's `agent_end` fires and forgets it —
 * a run Pi kills hard simply leaves no record, never a partial one.
 *
 * Signals only: model labels, counts, and durations. Never prompt text,
 * message text, or tool output.
 */
import { appendTurn } from "@231self/opencode-shared/state.js"

/** Bound on sessions tracked at once; the oldest is dropped first. */
const MAX_SESSIONS = 128

function emptyTokens() {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

function label(message) {
  if (!message) return null
  const provider = message.provider ?? "?"
  const id = message.model ?? "?"
  return `${provider}/${id}`
}

export class TurnRecorder {
  constructor({ host = "pi", env = process.env, enabled = true } = {}) {
    this.host = host
    this.env = env
    this.enabled = enabled
    this.pending = new Map()
  }

  /** The per-session record, created on first use. Null when disabled. */
  state(session) {
    if (!session || !this.enabled) return null
    let record = this.pending.get(session)
    if (!record) {
      if (this.pending.size >= MAX_SESSIONS) {
        this.pending.delete(this.pending.keys().next().value)
      }
      record = {
        startedAt: null,
        route: null,
        stepAt: null,
        ttftMs: 0,
        modelMs: 0,
        steps: 0,
        tokens: emptyTokens(),
        cost: 0,
        model: null,
        finish: null,
      }
      this.pending.set(session, record)
    }
    // A new agent run supersedes anything left open for this session.
    return record
  }

  /** The router's own timing for this run, recorded when it decides. */
  noteRoute(session, { routeMs = 0, judgeMs = 0, coreMs = 0, chosen = null } = {}) {
    const record = this.state(session)
    if (!record) return
    if (record.startedAt == null) record.startedAt = Date.now()
    record.route = { routeMs, judgeMs, coreMs, chosen }
  }

  /** The agent run begins (or, defensively, the first signal of one). */
  begin(session) {
    const record = this.state(session)
    if (!record) return
    // A stale open record means the previous run's agent_end never fired;
    // drop it rather than merge two runs into one turn.
    if (record.startedAt != null) this.pending.delete(session)
    const fresh = this.state(session)
    if (fresh) fresh.startedAt = Date.now()
  }

  /** An assistant message starts streaming: the model step begins. */
  stepStart(session) {
    const record = this.state(session)
    if (!record) return
    if (record.startedAt == null) record.startedAt = Date.now()
    record.stepAt = Date.now()
  }

  /** First streamed token of the run: time to first token. */
  firstToken(session) {
    const record = this.state(session)
    if (!record || record.ttftMs > 0 || record.stepAt == null) return
    record.ttftMs = Math.max(0, Date.now() - record.stepAt)
  }

  /** The assistant message finished: close the step, take its usage. */
  stepEnd(session, message) {
    const record = this.state(session)
    if (!record) return
    const now = Date.now()
    if (record.stepAt != null) {
      record.modelMs += Math.max(0, now - record.stepAt)
      record.stepAt = null
    }
    record.steps += 1
    record.model = label(message) ?? record.model
    if (message?.stopReason) record.finish = message.stopReason
    const usage = message?.usage
    if (!usage) return
    if (message.stopReason === "error" || message.stopReason === "aborted") return
    record.tokens.input += Number(usage.input) || 0
    record.tokens.output += Number(usage.output) || 0
    record.tokens.reasoning += Number(usage.reasoning) || 0
    record.tokens.cache.read += Number(usage.cacheRead) || 0
    record.tokens.cache.write += Number(usage.cacheWrite) || 0
    record.cost += Number(usage.cost?.total) || 0
  }

  /**
   * The agent run ended: write the turn record and forget the session.
   * `outcome` is Pi's run outcome when the event carries one; the last
   * assistant stopReason is the fallback.
   */
  finish(session, outcome = null) {
    const record = this.pending.get(session)
    if (!record) return
    this.pending.delete(session)
    if (!this.enabled || record.startedAt == null) return
    const turnMs = Math.max(0, Date.now() - record.startedAt)
    const turn = {
      ts: Date.now(),
      host: this.host,
      session,
      role: "root",
      agent: "",
      model: record.route?.chosen ?? record.model,
      usedModel: record.model ?? record.route?.chosen ?? null,
      finish: outcome ?? record.finish,
      turnMs,
      routeMs: record.route?.routeMs ?? 0,
      judgeMs: record.route?.judgeMs ?? 0,
      coreMs: record.route?.coreMs ?? 0,
      switchMs: 0,
      executionMs: turnMs,
      modelMs: record.modelMs,
      toolMs: Math.max(0, turnMs - record.modelMs),
      ttftMs: record.ttftMs,
      steps: record.steps,
      tokens: record.tokens,
      cost: Math.round(record.cost * 1_000_000) / 1_000_000,
    }
    try {
      appendTurn(this.host, turn, this.env)
    } catch {
      // Telemetry never breaks a turn.
    }
  }
}
