#!/usr/bin/env bun
/**
 * Route measurements on the local oMLX models. Not a pass/fail suite: it runs
 * a real Pi session with prompts chosen to exercise each routing path and
 * prints what happened — chosen model, whether the judge was consulted, wall
 * time, our estimated input, and the prompt tokens oMLX actually billed.
 *
 * Two phases:
 *   routing  judge off — clean billed numbers for the estimate comparison
 *   judge    judge on  — which turns ask for a verdict and where they land
 *
 * Loopback only: the provider and judge URLs point at 127.0.0.1:1234, and the
 * child env is an allowlist, so no paid provider can be reached.
 *
 * Usage: bun packages/pi-router/tests/e2e/measure.mjs [--prompts 4]
 */

import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, "../..")
const FIXTURE = path.join(HERE, "fixtures/local-mlx.js")
const ROUTER_EXT = path.join(PKG, "src/index.js")
const PI = process.env.PI_BIN || "pi"
const OMLX = process.env.PI_OMLX_URL || "http://127.0.0.1:1234"

const SMALL = process.env.PI_OMLX_SMALL || "Qwen3-4B-Instruct-2507-4bit"
const BIG = process.env.PI_OMLX_BIG || "Qwen3.8-27B-MLX-4bit"

// Synthetic filler for the long-context probe — deterministic, no user data.
const FILLER = Array.from({ length: 120 }, (_, index) =>
  `Section ${index + 1}: the scheduler admits a request only when its estimated peak fits the ceiling; ` +
  `the estimate adds resident KV to the chunk transient and compares against the watermark.`,
).join("\n")

const PROMPTS = [
  { id: "trivial", text: "Say hi." },
  { id: "edit", text: "Rename the variable `x` to `count` in: `let x = 0; x += 1;`" },
  {
    id: "refactor",
    text: "Refactor this function into smaller helpers and explain the trade-offs: function run(a){if(!a)return null;const b=a.map(v=>v*2);return b.filter(v=>v>4)}",
  },
  {
    id: "analysis",
    text:
      "A request is rejected by a memory guard that estimates 29.06 GB peak against 24.52 GB allowed. " +
      "Walk through what that estimate contains, why a 235-token prompt could still fail, and what you would change first. " +
      "Be concrete about the terms: resident KV, chunk transient, watermark.",
  },
  { id: "followup", text: "Now summarize your previous answer in one sentence." },
  { id: "long-context", text: `${FILLER}\n\nSummarize the document above in two sentences.` },
]

function parseArgs(argv) {
  const index = argv.indexOf("--prompts")
  const count = index >= 0 ? Number(argv[index + 1]) : PROMPTS.length
  return { prompts: PROMPTS.slice(0, Number.isFinite(count) ? count : PROMPTS.length) }
}

async function omlxStatus() {
  try {
    const response = await fetch(`${OMLX}/api/status`)
    return (await response.json()) ?? {}
  } catch {
    return {}
  }
}

function runPi({ prompt, agentDir, sessionDir, traceFile }) {
  const args = [
    "-p",
    prompt,
    "--model",
    "router/auto",
    "--no-extensions",
    "-e",
    FIXTURE,
    "-e",
    ROUTER_EXT,
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-tools",
    "--session-id",
    "measure",
    "--session-dir",
    sessionDir,
  ]
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: os.tmpdir(),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    PI_ROUTER_TRACE: traceFile,
    PI_OMLX_URL: OMLX,
  }
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(PI, args, { cwd: agentDir, env, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    child.stdout.on("data", (d) => (output += d))
    child.stderr.on("data", (d) => (output += d))
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, ms: Date.now() - started, output })
    })
  })
}

function readTrace(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

async function phase({ name, judge, prompts, root }) {
  const work = path.join(root, name)
  const agentDir = path.join(work, "agent")
  const sessionDir = path.join(work, "sessions")
  fs.mkdirSync(agentDir, { recursive: true })
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: true, maxRetries: 0, provider: { maxRetries: 0 } } }),
  )
  fs.writeFileSync(
    path.join(agentDir, "pi-router.json"),
    JSON.stringify(
      {
        models: [`omlx/${SMALL}`, `omlx/${BIG}`],
        default: `omlx/${SMALL}`,
        settings: { policy: "quality" },
        overrides: {
          [`omlx/${SMALL}`]: { quality: 0.35 },
          [`omlx/${BIG}`]: { quality: 0.8 },
        },
        judge: { enabled: judge, model: "auto", baseURL: `${OMLX}/v1`, timeoutMs: 4000 },
      },
      null,
      2,
    ),
  )

  const rows = []
  for (const prompt of prompts) {
    const traceFile = path.join(work, `trace-${prompt.id}.jsonl`)
    const before = await omlxStatus()
    const run = await runPi({ prompt: prompt.text, agentDir, sessionDir, traceFile })
    const after = await omlxStatus()
    const trace = readTrace(traceFile)
    const decision = trace.find((entry) => entry.chosen)
    const estimate = trace.find((entry) => entry.phase === "estimate")
    const judgeEntry = trace.find((entry) => entry.phase === "judge")
    const billed = Number(after.total_prompt_tokens ?? 0) - Number(before.total_prompt_tokens ?? 0)
    const completion = Number(after.total_completion_tokens ?? 0) - Number(before.total_completion_tokens ?? 0)
    rows.push({
      prompt: prompt.id,
      exit: run.code,
      ms: run.ms,
      chosen: decision?.chosen ?? null,
      reason: decision?.kind ?? null,
      judge: judgeEntry?.used ? "yes" : "no",
      estimatedInput: estimate?.input ?? null,
      billedPrompt: billed > 0 ? billed : null,
      completion,
      output: run.output.trim().split("\n").slice(-1)[0]?.slice(0, 60) ?? "",
    })
  }
  return rows
}

function print(rows) {
  const widths = { prompt: 12, chosen: 40, reason: 6, judge: 5, estimatedInput: 9, billedPrompt: 12, completion: 10, ms: 7 }
  const cell = (value, width) => String(value ?? "-").padEnd(width)
  console.log(
    [
      cell("prompt", widths.prompt),
      cell("chosen", widths.chosen),
      cell("kind", widths.reason),
      cell("judge", widths.judge),
      cell("est.in", widths.estimatedInput),
      cell("billed", widths.billedPrompt),
      cell("out", widths.completion),
      cell("ms", widths.ms),
    ].join(" "),
  )
  for (const row of rows) {
    console.log(
      [
        cell(row.prompt, widths.prompt),
        cell(row.chosen, widths.chosen),
        cell(row.reason, widths.reason),
        cell(row.judge, widths.judge),
        cell(row.estimatedInput, widths.estimatedInput),
        cell(row.billedPrompt, widths.billedPrompt),
        cell(row.completion, widths.completion),
        cell(row.ms, widths.ms),
      ].join(" "),
    )
  }
}

const { prompts } = parseArgs(process.argv.slice(2))
const status = await omlxStatus()
if (!status.status) {
  console.error(`oMLX is not answering at ${OMLX} — start the server and retry.`)
  process.exit(2)
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "omlx-pi-measure-"))
console.log(`oMLX ${status.version ?? ""} · ${status.models_loaded ?? "?"} model(s) loaded · work dir ${root}`)

console.log("\n== phase: routing (judge off) — billed numbers are the routed turns only")
print(await phase({ name: "routing", judge: false, prompts, root }))

console.log("\n== phase: judge on — verdicts are visible in the judge column")
print(await phase({ name: "judge", judge: true, prompts, root }))
