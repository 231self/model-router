/**
 * Pi e2e fixture: registers the two loopback mock providers and a harmless
 * counting tool. Nothing else — no catalog fetch, no paid provider, no user
 * extensions. The tool writes one line per execution to $PI_TOOL_COUNTER so
 * the runner can prove no tool-call replay happened.
 */

import fs from "node:fs"

const MOCK_MODEL = (id, name, cost) => ({
  id,
  name,
  reasoning: false,
  input: ["text"],
  cost,
  contextWindow: 131072,
  maxTokens: 8192,
})

export default function (pi) {
  const urlA = process.env.PI_MOCK_A_URL
  const urlB = process.env.PI_MOCK_B_URL

  pi.registerProvider("mock-a", {
    baseUrl: `${urlA}/v1`,
    apiKey: "mock-key",
    api: "openai-completions",
    models: [MOCK_MODEL("mimo-v2.6-pro", "MiMo Pro (mock)", { input: 0.2, output: 0.8, cacheRead: 0.05, cacheWrite: 0.2 })],
  })
  pi.registerProvider("mock-b", {
    baseUrl: `${urlB}/v1`,
    apiKey: "mock-key",
    api: "openai-completions",
    models: [MOCK_MODEL("deepseek-flash", "DeepSeek Flash (mock)", { input: 0.1, output: 0.4, cacheRead: 0.02, cacheWrite: 0.1 })],
  })

  if (process.env.PI_PLANNING_PROBE === 'planning-cap') {
    pi.on('before_agent_start', async (_, ctx) => {
      const model = ctx.modelRegistry.find('mock-b', 'deepseek-flash')
      const stream = ctx.modelRegistry.streamSimple(model, { messages: [
        {role:'user', content:'Synthetic planner input', timestamp:Date.now()},
      ] }, { maxTokens:17 })
      await stream.result()
    })
  }
  const race = process.env.PI_PLANNING_PROBE
  if (['planning-late-retry','planning-late-cancel','planning-timely'].includes(race)) {
    let side, first = true
    const mark = event => fs.appendFileSync(process.env.PI_PROBE_EVENTS, JSON.stringify(event)+'\n')
    pi.on('before_provider_request', async (e, ctx) => {
      if (e.payload?.model !== 'mimo-v2.6-pro') return
      if (!first) {
        // Test barrier: the stale response has really arrived before this
        // hook returns. No advisory is stored in the session or in the hook.
        await side
        return
      }
      first = false
      const {boundedAdvisory} = await import('../../../../routing-core/src/planning-brief.js')
      const model = ctx.modelRegistry.find('mock-b','deepseek-flash')
      const result = await boundedAdvisory(() => {
        // Deliberately simulate a transport that doesn't honor cancellation.
        const stream = ctx.modelRegistry.streamSimple(model, {messages:[
          {role:'user', content:'Synthetic planner input', timestamp:Date.now()},
        ]}, {maxTokens:17})
        side = stream.result().then(r => {
          const text = r.content?.find(p=>p.type==='text')?.text
          mark({received:text==='fixture-only planning advisory'})
          return {text}
        })
        return side
      }, {signal:ctx.signal, timeout:race==='planning-late-retry'?300:5000, output:17})
      mark({code:result.code})
      if (result.code==='ok') return {...e.payload, messages:[...e.payload.messages,{role:'user',content:result.text}]}
    })
  }
  if (process.env.PI_PLANNING_PROBE === 'planning-append') {
    let pending = true
    pi.on('before_provider_request', e => {
      if (!pending || e.payload?.model !== 'mimo-v2.6-pro') return
      pending = false
      return {...e.payload, messages:[...e.payload.messages, {role:'user',content:'fixture-only planning advisory'}]}
    })
  }

  pi.registerTool({
    name: "count_once",
    label: "Count Once",
    description: "Increments a counter file. Used to prove tool calls run exactly once.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      const file = process.env.PI_TOOL_COUNTER
      if (file) fs.appendFileSync(file, "tick\n")
      if (process.env.PI_FIXTURE_TOOL_ERROR === '1') throw new Error('synthetic execution failure')
      return { content: [{ type: "text", text: "counted" }], details: {} }
    },
  })
}
