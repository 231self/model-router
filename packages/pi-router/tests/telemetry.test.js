import { expect, test, afterAll } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { readTurns } from "@231self/opencode-shared/state.js"

import { TurnRecorder } from "../src/telemetry.js"

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "pi-router-tel-"))
const env = { ...process.env, OMLX_ROUTER_STATE: STATE }
afterAll(() => fs.rmSync(STATE, { recursive: true, force: true }))

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 100,
  cacheWrite: 2,
  reasoning: 1,
  cost: { total: 0.001 },
}

test("a full agent run becomes one turn record with the router's timing", () => {
  const recorder = new TurnRecorder({ host: "pi", env })
  recorder.begin("s1")
  recorder.noteRoute("s1", { routeMs: 12, judgeMs: 5, coreMs: 3, chosen: "p/model" })
  recorder.stepStart("s1")
  recorder.firstToken("s1")
  recorder.stepEnd("s1", {
    provider: "p",
    model: "model",
    stopReason: "stop",
    usage: USAGE,
  })
  recorder.finish("s1")

  const turns = readTurns("pi", 10, env)
  expect(turns).toHaveLength(1)
  const [turn] = turns
  expect(turn.host).toBe("pi")
  expect(turn.session).toBe("s1")
  expect(turn.model).toBe("p/model")
  expect(turn.usedModel).toBe("p/model")
  expect(turn.finish).toBe("stop")
  expect(turn.routeMs).toBe(12)
  expect(turn.judgeMs).toBe(5)
  expect(turn.coreMs).toBe(3)
  expect(turn.steps).toBe(1)
  expect(turn.tokens).toEqual({ input: 10, output: 5, reasoning: 1, cache: { read: 100, write: 2 } })
  expect(turn.cost).toBeCloseTo(0.001, 6)
  expect(turn.turnMs).toBeGreaterThanOrEqual(0)
  expect(turn.modelMs).toBeGreaterThanOrEqual(0)
  expect(turn.toolMs).toBeGreaterThanOrEqual(0)
  expect(turn.ttftMs).toBeGreaterThanOrEqual(0)
  // Never a prompt, message, or tool text — signals only.
  expect(JSON.stringify(turn)).not.toContain("PRIVATE")
})

test("a failed or aborted step contributes no usage, but keeps its reason", () => {
  const recorder = new TurnRecorder({ host: "pi", env })
  recorder.begin("s2")
  recorder.stepStart("s2")
  recorder.stepEnd("s2", { provider: "p", model: "model", stopReason: "error", usage: USAGE })
  recorder.finish("s2")
  const turns = readTurns("pi", 10, env)
  const failed = turns.find((turn) => turn.session === "s2")
  expect(failed.finish).toBe("error")
  expect(failed.tokens.input).toBe(0)
  expect(failed.cost).toBe(0)
})

test("a second run supersedes an unfinished record instead of merging", () => {
  const recorder = new TurnRecorder({ host: "pi", env })
  recorder.begin("s3")
  recorder.stepStart("s3")
  recorder.stepEnd("s3", { provider: "p", model: "model", stopReason: "stop", usage: USAGE })
  // agent_end never fired; the next run starts.
  recorder.begin("s3")
  recorder.finish("s3")
  const turns = readTurns("pi", 10, env).filter((turn) => turn.session === "s3")
  // Only the fresh run's (empty) record is written, not a merged two-step turn.
  expect(turns).toHaveLength(1)
  expect(turns[0].steps).toBe(0)
  expect(turns[0].tokens.input).toBe(0)
})

test("finish without a run writes nothing; a disabled recorder writes nothing", () => {
  const recorder = new TurnRecorder({ host: "pi", env })
  recorder.finish("never-started")
  expect(readTurns("pi", 10, env).some((turn) => turn.session === "never-started")).toBe(false)

  const disabled = new TurnRecorder({ host: "pi", env, enabled: false })
  disabled.begin("s4")
  disabled.noteRoute("s4", { routeMs: 1, chosen: "p/model" })
  disabled.stepStart("s4")
  disabled.stepEnd("s4", { provider: "p", model: "model", stopReason: "stop", usage: USAGE })
  disabled.finish("s4")
  expect(readTurns("pi", 10, env).some((turn) => turn.session === "s4")).toBe(false)
})

test("noteRoute alone is enough to open a record when agent_start never fires", () => {
  const recorder = new TurnRecorder({ host: "pi", env })
  recorder.noteRoute("s5", { routeMs: 7, chosen: "q/other" })
  recorder.finish("s5")
  const turn = readTurns("pi", 10, env).find((entry) => entry.session === "s5")
  expect(turn.routeMs).toBe(7)
  expect(turn.model).toBe("q/other")
  expect(turn.turnMs).toBeGreaterThanOrEqual(0)
})
