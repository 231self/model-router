/**
 * Measurement fixture: registers the local oMLX server as a Pi provider.
 * Loopback only, no credentials, no cost — the route measurements run on the
 * machine's own models.
 */

const MODELS = [
  {
    id: process.env.PI_OMLX_SMALL || "Qwen3-4B-Instruct-2507-4bit",
    name: "Qwen 3 4B (local)",
  },
  {
    id: process.env.PI_OMLX_BIG || "Qwen3.8-27B-MLX-4bit",
    name: "Qwen 3.8 27B (local)",
  },
]

export default function (pi) {
  const url = process.env.PI_OMLX_URL || "http://127.0.0.1:1234"
  pi.registerProvider("omlx", {
    baseUrl: `${url}/v1`,
    apiKey: "local",
    api: "openai-completions",
    models: MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      // Keep measurement runs short on local hardware.
      maxTokens: 512,
    })),
  })
}
