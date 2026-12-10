import http from "node:http"
import { requestShape } from '../../../../../scripts/test-support/request-shape.mjs'

/**
 * A local OpenAI-compatible provider for failover e2e tests. No credentials,
 * no network beyond loopback: the host talks to this instead of a paid API.
 *
 * `fail` decides per request whether to answer HTTP 500 (a provider failure
 * the router must route around) or stream a normal completion. Every request
 * is recorded so a test can assert which provider and model actually received
 * the primary request — not merely what the plugin queued.
 *
 * `preflight` answers the oMLX memory-guard dry run
 * (`/v1/prefill/preflight`). The default says "no guard here" (checked:
 * false), which leaves the router's heuristic in charge — the unpatched
 * server case. Return `{ fits, checked: true }` to simulate a server whose
 * guard answers before dispatch.
 */
export async function startMockProvider({ models, fail = () => false, preflight = () => null }) {
  const requests = []
  let failFn = fail
  let preflightFn = preflight

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8")
      let body = {}
      try {
        body = bodyText ? JSON.parse(bodyText) : {}
      } catch {
        body = {}
      }
      const model = String(body.model ?? "")
      const entry = { path: req.url ?? "", model, at: Date.now(), shape: requestShape(body) }
      requests.push(entry)

      if (req.url === "/v1/models" || req.url === "/models") {
        entry.status = 200
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }))
        return
      }

      if (req.url === "/v1/prefill/preflight" || req.url === "/prefill/preflight") {
        const answer = preflightFn({ model, body, request: entry })
        entry.status = 200
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify(answer ?? { fits: true, checked: false, reason: "guard-unavailable" }),
        )
        return
      }

      const failure = failFn({ model, body, request: entry })
      if (failure?.stream) {
        // The structured stream error form: HTTP 200 with an error event.
        entry.status = 200
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(
          `data: ${JSON.stringify({
            error: {
              message: failure.message ?? "mock provider error",
              type: failure.type ?? "server_error",
              ...(failure.code ? { code: failure.code } : {}),
            },
          })}\n\n`,
        )
        res.end()
        return
      }
      if (failure && !failure.tool) {
        entry.status = failure.status ?? 500
        res.writeHead(entry.status, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: {
              message: failure.message ?? "mock provider error",
              type: failure.type ?? "server_error",
              ...(failure.code ? { code: failure.code } : {}),
            },
          }),
        )
        return
      }

      // A normal streamed completion: one content chunk, then a stop chunk.
      entry.status = 200
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      const id = `chatcmpl-mock-${requests.length}`
      const created = Math.floor(Date.now() / 1000)
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`
      if (failure?.tool) {
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `fixture-${requests.length}`,
          type: 'function', function: { name: failure.tool, arguments: JSON.stringify(failure.args) } }] }, null))
        res.write(chunk({}, 'tool_calls'))
      } else {
        res.write(chunk({ role: "assistant", content: "ok" }, null))
        res.write(chunk({}, "stop"))
      }
      res.write("data: [DONE]\n\n")
      res.end()
    })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setFail(fn) {
      failFn = fn
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
