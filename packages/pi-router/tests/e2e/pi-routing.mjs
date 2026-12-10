#!/usr/bin/env bun
/**
 * Pi routing end-to-end: the virtual model `router/auto` in REAL Pi against
 * two loopback mock providers. No credentials, no paid providers, no user
 * extensions — the child env is an explicit allowlist, so nothing outside
 * 127.0.0.1 can be reached.
 *
 * What the suite proves (port plan §Local mock acceptance test):
 *   dispatch-a/b        router/auto dispatches through both mocks.
 *   guard-fallback      the HTTP 200 oMLX prefill rejection: exactly one
 *                       permitted backup request IF Pi surfaces the failure
 *                       as retryable, and never a resend to the rejected
 *                       model. If Pi does not retry, zero backup requests
 *                       and the limitation is reported, not papered over.
 *   guard-backup-fails  one backup, ever: no second backup, no return.
 *   ordinary-400        a plain 400 never authorizes a switch.
 *   guard-no-backup     no backup configured → clear stop, no dispatch.
 *   tool-no-replay      a rejection after the counting tool ran: the tool
 *                       runs exactly once and the backup is not used.
 *   cancel-midflight    cancellation dispatches nothing further.
 *
 * Usage: bun packages/pi-router/tests/e2e/pi-routing.mjs [--only name,...]
 */

import { spawn } from "node:child_process"
import fs from "node:fs"
import { request } from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { quotaFixture } from '../../../../scripts/test-support/quota-fixture.mjs'
import { startPiMock } from "./lib/pi-mock.mjs"
import { startStubJudge } from "../../../router/tests/e2e/lib/stub-judge.mjs"
import { startDashboard, stopDashboard } from "@231self/routing-core/web.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, "../..")
const FIXTURE = path.join(HERE, "fixtures/mock-providers.js")
const ROUTER_EXT = path.join(PKG, "src/index.js")
const PI = process.env.PI_BIN || "pi"

const A = "mock-a"
const B = "mock-b"
const MODEL_A = "mock-a/mimo-v2.6-pro"
const MODEL_B = "mock-b/deepseek-flash"

const OK = { type: "text", content: "ok" }
const GUARD = { type: "streamError" }
const BAD = { type: "httpError", status: 400, message: "HTTP 400: bad request" }
const TICK = { type: "toolCall", name: "count_once", args: {} }
const JUDGE_PROMPT = "Refactor the parser module to stream tokens and run the test suite"
const JUDGE_POOL = {
  pool: [MODEL_A, MODEL_B],
  overrides: { [MODEL_A]: { quality: 0.95 }, [MODEL_B]: { quality: 0.60 } },
}

/** Pool A only, B as the permitted backup — the guard scenarios' shape. */
function config({ pool, backup = null, tools = false, policy = "cost", overrides = null } = {}) {
  return {
    models: pool,
    backup,
    default: pool[0],
    settings: { policy },
    // No network in tests: the public price tables and the score tables
    // stay off. Catalog prices and per-model quality overrides carry the
    // scoring these scenarios assert on.
    pricing: { source: "off" },
    quality: { source: "manual" },
    // The mocks are loopback, hence "local" — but these scenarios price
    // real money to prove cost-sensitive routing, and free-local pricing
    // would erase the cost signal they test. The local-complexity gate
    // ("no local model above complexity N unless its quality clears the
    // bar") is likewise a real-user rule these fixtures would trip on
    // every judge-high verdict, so the scenarios raise it to test judge
    // routing instead.
    pool: { localCostZero: false },
    limits: { allowLocalForComplexity: 5 },
    ...(overrides ? { overrides } : {}),
    tools,
  }
}

const SCENARIOS = [
  ...['active','observe','timeout','off'].map(probe=>({name:`planning-production-${probe}`,judge:true,verdict:{task:'plan',complexity:3,reasoningNeed:'high'},
    cfg:{...config({pool:[MODEL_A,MODEL_B],overrides:{[MODEL_A]:{quality:0.92,cost:{input:0.2,output:0.8,cacheRead:0.05}},[MODEL_B]:{quality:0.99,cost:{input:8,output:16}}}}),
      planningDelegate:{mode:probe==='timeout'?'active':probe,model:MODEL_B,maxExtraUsd:0.02,maxOutputTokens:64,cacheTtlMs:60000,timeoutMs:probe==='timeout'?300:8000}},
    script:{[A]:[{...OK,usage:{prompt_tokens:16000,completion_tokens:1,total_tokens:16001,prompt_tokens_details:{cached_tokens:15000}}},OK],[B]:[probe==='timeout'?{type:'hang'}:{type:'text',content:'fixture-only planning advisory'}]},
    prompts:['say ok','Design the database migration plan and review the rollout strategy'], check(o) {
      const active=probe==='active', called=active || probe==='timeout'
      if (probe==='timeout' && !o.analytics.some(r=>r.type==='delegate-outcome' && r.code==='timeout')) return ['timeout not recorded']
      return o.shapes(A).map(s=>s.productionAdvisories).join(',')===(active?'0,1':'0,0') && o.chat(B)===Number(called) &&
        (!called || (o.shapes(B)[0].outputLimit===64 && o.shapes(B)[0].toolCount===0 && o.shapes(B)[0].messageHashes.length===1)) &&
        o.analytics.some(r=>r.planning?.recommend==='delegate')===(probe!=='off') && (!active || o.analytics.filter(r=>r.type==='delegate-usage').length===1) && o.cleanTranscript() ? [] : ['production planning contract mismatch']
    },
  })),
  ...['timely','late-retry','late-cancel'].map(kind=>({
    name:`planning-${kind}`, cfg:config({pool:[MODEL_A]}),
    script:{[A]:kind==='late-retry'?[{type:'httpError',status:503,message:'temporarily unavailable'},OK]:[OK],
      [B]:[{type:'text',content:'fixture-only planning advisory'}]},
    ...(kind==='late-retry'?{prompt:'say ok'}:{prompts:['say ok','say ok again']}), check(o) {
      const expected=kind==='timely'?'ok':kind==='late-retry'?'timeout':'cancelled'
      const codes=o.probeEvents.map(e=>e.code ?? e.received)
      const counts=o.shapes(A).map(r=>r.advisoryCount).join(',')
      const expectedCounts=kind==='timely'?'1,0':kind==='late-retry'?'0,0':'0'
      return codes.join(',')===(kind==='timely'?'true,ok':`${expected},true`) && counts===expectedCounts &&
        o.chat(B)===1 && o.shapes(B)[0].outputLimit===17 && o.retried===(kind==='late-retry') && o.cleanTranscript() ? [] :
        [`unexpected planner lifecycle: ${codes}; primary marker counts [${counts}]; retry ${o.retried}`]
    },
  })),
  { name:'planning-cap', cfg:config({pool:[MODEL_A]}), script:{[A]:[OK],[B]:[OK]}, prompt:'say ok', check(o) {
    const a=o.shapes(A), b=o.shapes(B)
    return a.length===1 && b.length===1 && b[0].outputLimit===17 && b[0].toolCount===0 && a[0].outputLimit!==17 ? [] : ['delegate-only output cap not observed']
  }},
  { name:'planning-append', cfg:config({pool:[MODEL_A],tools:true}), script:{[A]:[TICK,OK,OK]}, prompts:['use count_once','continue'], check(o) {
    return o.shapes(A).map(r=>r.advisoryCount).join(',')==='1,0,0' && o.toolTicks()===1 && o.chat(B)===0 && o.cleanTranscript() ? [] : ['advisory was not isolated to initial primary request']
  }},
  { name:'quota-retry-boundary', cfg:{ ...config({pool:[MODEL_A,MODEL_B],backup:MODEL_B,policy:'quality',
      overrides:{[MODEL_A]:{quality:1},[MODEL_B]:{quality:0.7}}}),economics:{quotaPressure:'active',quota:{modelScopes:{[MODEL_A]:'a',[MODEL_B]:'b'}}} },
    script:{[A]:[{type:'httpError',status:429,code:'insufficient_quota',message:'fixture rejection'}],[B]:[OK]},prompt:'say ok',check(o){
      if (o.chat(B)>0) return o.chat(A)===1 && o.chat(B)===1 && o.trace.some(t=>t.reason==='retry' && t.kind==='backup') ? [] : ['unqualified quota backup']
      o.note('No typed pre-output backup was dispatched on this Pi retry path; the ordinary host outcome was retained.')
      return o.chat(A)>=1 && o.chat(A)<=2 && !o.trace.some(t=>t.kind==='backup')?[]:['unexpected quota retry count']
    },
  },
  ...['observe','active'].map(mode => ({
    name: `loop-${mode}`, prompts: ['say ok','continue'], toolError: true,
    cfg: { ...config({pool:[MODEL_A,MODEL_B],tools:true,overrides:{
      [MODEL_A]:{quality:0.91,cost:{input:0.01,output:0.02}},[MODEL_B]:{quality:0.99,cost:{input:5,output:10}} }}),
      pin:{mode:'cache'}, loopEscalation:{mode} },
    script:{[A]:[TICK,TICK,TICK,OK,OK],[B]:[OK]}, check(o) {
      const expected = mode==='active'?MODEL_B:MODEL_A
      const primary = o.analytics.filter(r=>r.type==='decision' && r.path==='core')
      return [...(primary.length===2 && primary[0].chosen===MODEL_A && primary[1].chosen===expected?[]:['unexpected two-turn recovery decision']),
        ...(o.toolTicks()===3 && o.chat(B)===Number(mode==='active') && o.chat(A)===4+Number(mode==='observe') ? [] : ['incorrect execution or dispatch count'])]
    },
  })),
  ...['observe', 'active'].map(mode => ({
    name: `quota-${mode}`,
    cfg: { ...config({ pool: [MODEL_A, MODEL_B], policy: 'quality', overrides: { [MODEL_A]: { quality: 0.99 }, [MODEL_B]: { quality: 0.95 } } }), ...quotaFixture(mode, MODEL_A) },
    script: { [A]: [OK], [B]: [OK] }, prompt: 'say ok', check(o) {
      const record = o.analytics.find(r => r.type === 'decision')
      return [...o.exitOk(), ...(record?.quotaProposed === MODEL_B && record.quota?.length ? [] : ['missing quota comparison']),
        ...(o.chat(A) === Number(mode === 'observe') && o.chat(B) === Number(mode === 'active') ? [] : ['unexpected physical dispatch'])]
    },
  })),
  {
    name: "dispatch-a",
    cfg: config({ pool: [MODEL_A] }),
    script: { [A]: [OK] },
    prompt: "say ok",
    check: (o) => [
      ...(o.chat(A) !== 1 ? [`mock-a received ${o.chat(A)} requests, expected 1`] : []),
      ...(o.chat(B) !== 0 ? [`mock-b received ${o.chat(B)} requests, expected 0`] : []),
      ...o.exitOk(),
    ],
  },
  {
    name: "dispatch-b",
    cfg: config({ pool: [MODEL_B] }),
    script: { [B]: [OK] },
    prompt: "say ok",
    check: (o) => [
      ...(o.chat(B) !== 1 ? [`mock-b received ${o.chat(B)} requests, expected 1`] : []),
      ...(o.chat(A) !== 0 ? [`mock-a received ${o.chat(A)} requests, expected 0`] : []),
      ...o.exitOk(),
    ],
  },
  {
    name: "guard-fallback",
    cfg: config({ pool: [MODEL_A], backup: MODEL_B }),
    script: { [A]: [GUARD], [B]: [OK] },
    prompt: "say ok",
    check: (o) => {
      const failures = []
      if (o.chat(A) !== 1) {
        failures.push(`the rejected model received ${o.chat(A)} requests, expected exactly 1`)
      }
      if (o.retried) {
        if (o.chat(B) !== 1) {
          failures.push(`the permitted backup received ${o.chat(B)} requests, expected exactly 1`)
        }
        if (!o.trace.some((t) => t.kind === "backup")) {
          failures.push("Pi retried but the router trace shows no backup route")
        }
        failures.push(...o.exitOk())
      } else {
        if (o.chat(B) !== 0) {
          failures.push(`backup dispatched ${o.chat(B)} times although Pi never surfaced a retry`)
        }
        o.note(
          "Pi does not surface the HTTP 200 stream error as retryable in this version — no automatic failover is possible; zero backup requests confirmed",
        )
      }
      if (o.toolTicks() !== 0) failures.push(`tool ran ${o.toolTicks()} times, expected 0`)
      return failures
    },
  },
  {
    name: "guard-backup-fails",
    cfg: config({ pool: [MODEL_A], backup: MODEL_B }),
    script: { [A]: [GUARD], [B]: [GUARD] },
    prompt: "say ok",
    check: (o) => {
      const failures = []
      if (o.chat(A) !== 1) failures.push(`mock-a received ${o.chat(A)} requests, expected exactly 1`)
      if (o.chat(B) > 1) failures.push(`the backup was tried ${o.chat(B)} times, at most 1 permitted`)
      if (!o.retried && o.chat(B) !== 0) {
        failures.push("backup dispatched without a Pi retry")
      }
      return failures
    },
  },
  {
    name: "ordinary-400",
    cfg: config({ pool: [MODEL_A], backup: MODEL_B }),
    script: { [A]: [BAD], [B]: [OK] },
    prompt: "say ok",
    check: (o) => [
      ...(o.chat(B) !== 0
        ? [`a plain 400 switched providers: mock-b received ${o.chat(B)} requests`]
        : []),
      ...(o.chat(A) > 2 ? [`mock-a received ${o.chat(A)} requests, at most 2 (retry cap)`] : []),
      ...(o.trace.some((t) => t.kind === "backup")
        ? ["the trace shows a backup route for an ordinary 400"]
        : []),
    ],
  },
  {
    name: "guard-no-backup",
    cfg: config({ pool: [MODEL_A] }),
    script: { [A]: [GUARD] },
    prompt: "say ok",
    check: (o) => {
      const failures = []
      if (o.chat(A) !== 1) failures.push(`the rejected model received ${o.chat(A)} requests, expected 1`)
      if (o.chat(B) !== 0) failures.push(`mock-b received ${o.chat(B)} requests without being configured`)
      if (o.retried && !o.output.includes("no backup model is configured")) {
        failures.push("the stop after a guard rejection is not reported clearly")
      }
      return failures
    },
  },
  {
    name: "tool-no-replay",
    cfg: config({ pool: [MODEL_A], backup: MODEL_B, tools: true }),
    script: { [A]: [TICK, GUARD] },
    prompt: "use the count_once tool once",
    check: (o) => {
      const failures = []
      if (o.toolTicks() !== 1) {
        failures.push(`the counting tool ran ${o.toolTicks()} times, expected exactly 1 (no replay)`)
      }
      if (o.chat(B) !== 0) {
        failures.push(`providers switched after tool execution: mock-b received ${o.chat(B)} requests`)
      }
      const [first, next] = o.shapes(A)
      if (o.chat(A) !== 2 || !next) {
        failures.push(`mock-a received ${o.chat(A)} requests, expected 2 (turn + tool follow-up)`)
      } else {
        if (next.calls.length !== 1 || next.results.length !== 1 || next.calls[0] !== next.results[0]) {
          failures.push('tool continuation did not carry exactly one matched call and result')
        }
        if (first.toolCount < 1 || first.toolSchemaHash !== next.toolSchemaHash ||
          first.messageHashes.some((hash, index) => next.messageHashes[index] !== hash)) {
          failures.push('tool continuation changed the earlier context or tool schemas')
        }
      }
      return failures
    },
  },
  {
    name: "extension-discovery",
    discoverFixture: true,
    cfg: config({ pool: [MODEL_A], tools: true }),
    script: { [A]: [TICK, OK] },
    prompt: "use the count_once tool once",
    check: (o) => {
      const decisions = o.analytics.filter((row) => row.type === "decision")
      const completions = o.analytics.filter((row) => row.type === "completion")
      const turns = o.turns()
      return [
        ...(o.toolTicks() === 1 && o.chat(A) === 2 ? [] : ["discovered extension tool did not run exactly once"]),
        ...(decisions[0]?.path === "core" && decisions[1]?.path === "sticky" &&
          decisions.every((row) => completions.some((entry) => entry.id === row.id && entry.actual === MODEL_A))
          ? [] : ["expected separate usage records for the turn and its tool continuation"]),
        // The turn log is what unit prices and the dashboard trends read.
        ...(turns.length >= 1 && turns.every((row) => row.host === "pi" && row.session)
          ? [] : ["expected at least one host=pi turn record with a session"]),
        ...o.exitOk(),
      ]
    },
  },
  {
    // Judge wiring: a user turn the core flags as `need_judge` reaches the
    // local classifier and the turn still completes on the routed model.
    name: "judge",
    cfg: config({ pool: [MODEL_A] }),
    judge: true,
    script: { [A]: [OK] },
    // "say ok" is trivial to the core's triage, which skips the judge by
    // design; a real task prompt takes the heuristic path that asks for one.
    prompt: JUDGE_PROMPT,
    check: (o) => [
      ...(o.judgeCalls() < 1 ? [`the judge received ${o.judgeCalls()} requests, expected at least 1`] : []),
      ...(o.chat(A) !== 1 ? [`mock-a received ${o.chat(A)} requests, expected 1`] : []),
      ...(!o.analytics.some((row) => row.type === "decision" && row.judge === "fresh" &&
        row.source === "judge" && row.classification && row.candidates.length)
        ? ["missing fresh judge classification and ranking in Pi analytics"] : []),
      ...(!o.analytics.some((row) => row.type === "completion" && row.actual === MODEL_A && row.usage)
        ? ["missing attributed Pi completion usage"] : []),
      ...o.exitOk(),
    ],
  },
  ...[
    { name: "judge-low", model: MODEL_B, complexity: 2, reasoningNeed: "medium" },
    { name: "judge-high", model: MODEL_A, complexity: 5, reasoningNeed: "high" },
    { name: "judge-failed", model: MODEL_B, verdict: "malformed" },
  ].map(({ name, model, complexity, reasoningNeed, verdict }) => ({
    name,
    cfg: config(JUDGE_POOL),
    judge: true,
    verdict: verdict ?? { task: "edit", complexity, reasoningNeed },
    script: { [A]: [OK], [B]: [OK] },
    prompt: JUDGE_PROMPT,
    check: (o) => {
      const row = o.analytics.find((entry) => entry.type === "decision")
      const expected = verdict === "malformed" ? "failed" : "fresh"
      return [
        ...(row?.judge === expected && row.chosen === model && row.reason && row.candidates[0]?.model === model
          ? [] : [`expected ${expected} verdict and ${model} at top: ${JSON.stringify(row)}`]),
        ...(o.analytics.some((entry) => entry.type === "completion" && entry.actual === model)
          ? [] : [`Pi did not report dispatch to ${model}`]),
        ...o.exitOk(),
      ]
    },
  })),
  {
    // Option A: the guard rejection is not retryable in Pi, but its error
    // frame is observable. The extension learns the failed size and keeps
    // the NEXT process's turn away from that model — proven across two
    // separate pi runs sharing one agent dir.
    name: "learned-ceiling",
    repeat: 2,
    cfg: config({
      pool: [MODEL_A, MODEL_B],
      policy: "quality",
      overrides: { [MODEL_A]: { quality: 0.9 }, [MODEL_B]: { quality: 0.1 } },
    }),
    script: { [A]: [GUARD, GUARD], [B]: [OK] },
    prompt: "say ok",
    check: (o) => {
      const failures = []
      const [first, second] = o.runs
      if (first.a !== 1) failures.push(`run 1: mock-a received ${first.a} requests, expected 1`)
      if (first.b !== 0) failures.push(`run 1: mock-b received ${first.b} requests, expected 0`)
      const learned = o.learned()["mock-a/mimo-v2.6-pro"]
      if (!learned?.maxInputTokens) {
        failures.push(`no learned ceiling recorded (learned=${JSON.stringify(o.learned())})`)
      }
      if (second.a !== 0) failures.push(`run 2: the rejected model received ${second.a} requests, expected 0`)
      if (second.b !== 1) failures.push(`run 2: mock-b received ${second.b} requests, expected 1`)
      if (second.exit.code !== 0) failures.push(`run 2: pi exited ${second.exit.code ?? second.exit.signal}`)
      if (!o.trace.some((entry) => Array.isArray(entry.excluded))) {
        failures.push("the trace shows no exclusion on the second turn")
      }
      return failures
    },
  },
  {
    name: "cancel-midflight",
    cfg: config({ pool: [MODEL_A], backup: MODEL_B }),
    script: { [A]: [{ type: "hang" }] },
    prompt: "say ok",
    killAfterMs: 3000,
    check: (o) => [
      ...(o.chat(B) !== 0 ? [`cancellation dispatched to mock-b ${o.chat(B)} times`] : []),
      ...(o.toolTicks() !== 0 ? [`tool ran ${o.toolTicks()} times`] : []),
    ],
  },
]

function parseArgs(argv) {
  const only = argv.includes("--only")
    ? new Set(argv[argv.indexOf("--only") + 1].split(","))
    : null
  return { only }
}

async function runScenario(scenario, root) {
  const work = path.join(root, scenario.name)
  const agentDir = path.join(work, "agent")
  fs.mkdirSync(agentDir, { recursive: true })
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      // The mock test contract: no provider-level retries, one agent-level
      // retry — enough for exactly one permitted backup request.
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 100, provider: { maxRetries: 0 } },
    }),
  )
  const cfg = { ...scenario.cfg }
  let judge = null
  if (scenario.judge) {
    judge = startStubJudge()
    if (scenario.verdict) judge.set(scenario.verdict)
    cfg.judge = { enabled: true, model: "auto", baseURL: `${judge.url}/v1`, timeoutMs: 1500 }
  }
  fs.writeFileSync(path.join(agentDir, "pi-router.json"), JSON.stringify(cfg, null, 2))

  const cancelProbe = scenario.name === 'planning-late-cancel'
  const retryProbe = scenario.name === 'planning-late-retry'
  let releaseSide, abortRun
  const gate = new Promise(resolve => { releaseSide = resolve })
  const mocks = {}
  for (const id of [A, B]) {
    mocks[id] = await startPiMock({ script: scenario.script[id] ?? [],
      gate:id===B ? scenario.delegateGate ?? ((cancelProbe || retryProbe) ? gate : undefined) : undefined,
      onChat:()=>{ if (id===B) scenario.onDelegate?.(); if(id===B && cancelProbe) abortRun?.(); if(id===A && retryProbe) releaseSide() },
    })
  }
  const traceFile = path.join(work, "trace.jsonl")
  const toolFile = path.join(work, "tool-ticks")
  if (scenario.discoverFixture) {
    const extensions = path.join(agentDir, "extensions")
    fs.mkdirSync(extensions)
    fs.copyFileSync(FIXTURE, path.join(extensions, "mock-providers.js"))
  }

  const args = [
    ...(scenario.prompts ? ['--mode','rpc'] : ['-p',scenario.prompt]),
    "--model",
    "router/auto",
    ...(scenario.discoverFixture ? [] : ["--no-extensions", "-e", FIXTURE]),
    "-e",
    ROUTER_EXT,
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    ...(scenario.name.startsWith('planning-') ? ['--session', path.join(work,'probe-session.jsonl')] : ['--no-session']),
    ...(cfg.tools ? ["--tools", "count_once"] : ["--no-tools"]),
  ]
  // Explicit env allowlist: no inherited API keys, no way to reach a paid
  // provider even if the routing went wrong.
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: os.tmpdir(),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    // All shared state (turn log, price and quality caches) lands in the
    // work dir: the extension writes the turn log for host "pi".
    OMLX_ROUTER_STATE: path.join(work, "state"),
    PI_ROUTER_TRACE: traceFile,
    PI_TOOL_COUNTER: toolFile,
    PI_PLANNING_PROBE: scenario.name,
    PI_PROBE_EVENTS:path.join(work,'planning-events.jsonl'),
    PI_FIXTURE_TOOL_ERROR: scenario.toolError ? '1' : '0',
    PI_MOCK_A_URL: mocks[A].url,
    PI_MOCK_B_URL: mocks[B].url,
  }

  // Repeat > 1 runs pi several times with the SAME agent dir and mocks, so
  // file-based learning carries across processes (as it does in real use).
  const runs = []
  let lastExit = { code: 0, signal: null }
  let output = ""
  for (let index = 0; index < (scenario.repeat ?? 1); index += 1) {
    const before = { [A]: mocks[A].chatRequests().length, [B]: mocks[B].chatRequests().length }
    const child = spawn(PI, args, {
      cwd: work,
      env,
      // pi blocks reading stdin when it is an open pipe — give it none.
      stdio: [scenario.prompts ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let runOutput = ""
    if (scenario.prompts) {
      let at=0, buffer=''
      const send = () => child.stdin.write(JSON.stringify({type:'prompt',message:scenario.prompts[at++]})+'\n')
      abortRun = () => child.stdin.write(JSON.stringify({type:'abort'})+'\n')
      child.stdin.on('error',()=>{})
      child.stdout.on('data', d => {
        buffer+=d.toString(); let newline
        while ((newline=buffer.indexOf('\n'))>=0) {
          const line=buffer.slice(0,newline); buffer=buffer.slice(newline+1)
          let event; try {event=JSON.parse(line)} catch {continue}
          if (event.type==='agent_end') {
            if (at<scenario.prompts.length) { send(); if(cancelProbe) releaseSide() } else child.stdin.end()
          }
        }
      }); send()
    } else child.stdout.on("data", (d) => (runOutput += d))
    child.stderr.on("data", (d) => (runOutput += d))
    if (scenario.killAfterMs) {
      setTimeout(() => child.kill("SIGINT"), scenario.killAfterMs).unref()
    }
    const exit = await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000)
      child.on("close", (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    })
    releaseSide()
    output += runOutput
    lastExit = exit
    runs.push({
      a: mocks[A].chatRequests().length - before[A],
      b: mocks[B].chatRequests().length - before[B],
      output: runOutput,
      exit,
    })
  }
  const exit = lastExit

  const readLines = (file) => {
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
  const notes = []
  const learnedFile = path.join(agentDir, "pi-router-learned.json")
  const observations = {
    runs,
    judgeCalls: () => judge?.calls ?? 0,
    learned: () => {
      try {
        return JSON.parse(fs.readFileSync(learnedFile, "utf8"))
      } catch {
        return {}
      }
    },
    chat: (id) => (id === A ? runs.at(-1).a : runs.at(-1).b),
    cleanTranscript: () => {
      const rows = readLines(path.join(work, 'probe-session.jsonl'))
      return rows.some(r=>r.message?.role==='assistant') && !rows.some(r=>JSON.stringify(r).includes('fixture-only planning advisory'))
    },
    shapes: id => mocks[id].chatRequests().map(request => request.shape),
    trace: readLines(traceFile),
    probeEvents:readLines(env.PI_PROBE_EVENTS),
    analytics: readLines(path.join(agentDir, "pi-router-decisions.jsonl")),
    turns: () => readLines(path.join(work, "state", "pi", "turns.jsonl")),
    retried: readLines(traceFile).some((t) => t.reason === "retry"),
    toolTicks: () => {
      try {
        return fs.readFileSync(toolFile, "utf8").split("\n").filter(Boolean).length
      } catch {
        return 0
      }
    },
    output,
    exit,
    exitOk: () => (exit.code === 0 ? [] : [`pi exited ${exit.code ?? exit.signal}, expected 0`]),
    note: (text) => notes.push(text),
  }

  const failures = scenario.check(observations) ?? []
  await Promise.all(Object.values(mocks).map((m) => m.close()))
  judge?.stop()
  return { failures, notes, observations, output }
}

const { only } = parseArgs(process.argv.slice(2))
const root = fs.mkdtempSync(path.join(os.tmpdir(), "omlx-pi-e2e-"))
const results = []
for (const scenario of SCENARIOS) {
  if (only && !only.has(scenario.name)) continue
  const { failures, notes, observations, output } = await runScenario(scenario, root)
  results.push({ scenario, failures, notes, observations })
  const status = failures.length === 0 ? "ok  " : "FAIL"
  console.log(`${status} ${scenario.name}`)
  for (const failure of failures) console.log(`  - ${failure}`)
  for (const note of notes) console.log(`  · note: ${note}`)
  if (failures.length > 0) {
    const trace = observations.trace.map((t) => JSON.stringify(t)).join("\n")
    if (trace) console.log(`  trace:\n${trace.split("\n").map((l) => `    ${l}`).join("\n")}`)
    const tail = output.trim().split("\n").slice(-12).map((l) => `    ${l}`).join("\n")
    if (tail) console.log(`  pi output:\n${tail}`)
  }
}

if (!only || only.has('planning-concurrent')) {
  const base=SCENARIOS.find(s=>s.name==='planning-production-active')
  let waiting=0, release, overlapped=false, expired=false
  const gate=new Promise(r=>{release=r})
  const timer=setTimeout(()=>{expired=true;release()},5000)
  const runs=await Promise.all(['left','right'].map(side=>runScenario({...base,name:`planning-concurrent-${side}`,
    delegateGate:gate,onDelegate(){if (++waiting===2 && !expired) {overlapped=true;release()}},
    script:{...base.script,[B]:[{type:'text',content:`fixture-only planning advisory ${side}`}]},
    check(o){return o.shapes(A).map(r=>r.concurrentAdvisory).join(',')===`,${side}` && o.chat(B)===1 && o.cleanTranscript()?[]:['incorrect session handoff']},
  },root)))
  clearTimeout(timer)
  const failures=runs.flatMap(r=>r.failures)
  if (!overlapped) failures.push('planner requests did not overlap')
  results.push({failures});console.log(`${failures.length?'FAIL':'ok  '} planning-concurrent`,failures.join('; '))
}

const failed = results.filter((r) => r.failures.length > 0)
if (!only || only.has("dashboard")) {
  const failures = []
  try {
    // The shared dashboard server, fed with empty Pi records: same page,
    // same builders, same loopback-only contract as the OpenCode plugin.
    const data = () => ({
      turns: [],
      decisions: [],
      pin: null,
      billing: null,
      pool: [],
      ratesOf: () => null,
    })
    const server = await startDashboard({ config: {}, session: null, data })
    const url = server.url
    if (new URL(url).hostname !== "127.0.0.1") failures.push("listener not on loopback")
    if ((await startDashboard({})).url !== url) failures.push("listener not reused on loopback")
    const page = await (await fetch(url)).text()
    if (!page.includes("Router dashboard")) failures.push("missing dashboard page")
    if (!page.includes("model-router on GitHub")) failures.push("missing repository footer")
    const decisions = await (await fetch(new URL("api/decisions.json?scope=all", url))).json()
    if (!Array.isArray(decisions.items) || decisions.items.length !== 0) {
      failures.push("missing empty decisions view")
    }
    if ((await fetch(url, { method: "POST" })).status !== 405) failures.push("write request was not rejected")
    const hostStatus = await new Promise((resolve, reject) => {
      const req = request(url, { headers: { Host: "other.invalid" } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on("error", reject)
      req.end()
    })
    if (hostStatus !== 403) failures.push(`unexpected Host response: ${hostStatus}`)
    await stopDashboard()
    const stillOpen = await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)
    if (stillOpen) failures.push("listener still running after stop")
  } catch (error) {
    failures.push(String(error))
  } finally {
    await stopDashboard().catch(() => {})
  }
  results.push({ failures })
  if (failures.length) failed.push({ failures })
  console.log(`${failures.length ? "FAIL" : "ok  "} dashboard`)
  for (const failure of failures) console.log(`  - ${failure}`)
}
console.log(`\n${results.length - failed.length}/${results.length} scenario(s) passed`)
if (!process.argv.includes("--keep") && failed.length === 0) {
  fs.rmSync(root, { recursive: true, force: true })
} else {
  console.log(`work dir kept at ${root}`)
}
process.exit(failed.length === 0 ? 0 : 1)
