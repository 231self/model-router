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
      return { content: [{ type: "text", text: "counted" }], details: {} }
    },
  })
}
