import http from "node:http"
import { requestShape } from '../../../../../scripts/test-support/request-shape.mjs'

/**
 * A loopback OpenAI-completions mock for Pi e2e tests. No credentials, no
 * network beyond 127.0.0.1, no paid providers — the extension under test
 * registers only these URLs.
 *
 * Each mock consumes a script of responses in order (the last entry
 * repeats):
 *
 *   { type: "text", content }               streamed completion
 *   { type: "toolCall", name, args }        assistant tool call, then [DONE]
 *   { type: "httpError", status, message }  plain HTTP failure (400, 500…)
 *   { type: "streamError", message, code }  HTTP 200 + an SSE error frame —
 *                                           the oMLX prefill-rejection shape
 *   { type: "hang" }                        never respond (cancellation)
 *
 * Every request is recorded so tests can assert exactly which model received
 * what, and how many times.
 */
export async function startPiMock({ script = [], onChat, gate } = {}) {
  const requests = []
  let queue = [...script]

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", async () => {
      const bodyText = Buffer.concat(chunks).toString("utf8")
      let body = {}
      try {
        body = bodyText ? JSON.parse(bodyText) : {}
      } catch {
        body = {}
      }
      const entry = {
        path: req.url ?? "",
        model: String(body.model ?? ""),
        at: Date.now(),
        messages: Array.isArray(body.messages) ? body.messages.length : 0,
        shape: requestShape(body),
      }
      requests.push(entry)

      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ object: "list", data: [] }))
        return
      }

      onChat?.()
      if (gate) await gate
      const spec = queue.length > 1 ? queue.shift() : queue[0]
      if (!spec || spec.type === "hang") {
        // Never respond: the test cancels the run and asserts nothing else
        // was dispatched.
        return
      }

      if (spec.type === "httpError") {
        entry.status = spec.status ?? 500
        res.writeHead(entry.status, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: {
              message: spec.message ?? "mock provider error",
              type: spec.status === 400 ? "invalid_request_error" : "server_error",
              ...(spec.code ? { code: spec.code } : {}),
            },
          }),
        )
        return
      }

      if (spec.type === "streamError") {
        // The oMLX prefill-guard shape: HTTP 200, then an error frame on the
        // stream before any content. What Pi makes of this is exactly what
        // the e2e suite is here to observe.
        entry.status = 200
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(
          `data: ${JSON.stringify({
            error: {
              message:
                spec.message ??
                "oMLX prefill memory guard rejected this prompt: 29.06 GB estimated peak against 24.52 GB allowed",
              type: "server_error",
              ...(spec.code ? { code: spec.code } : { code: "prefill_memory_exceeded" }),
            },
          })}\n\n`,
        )
        res.end()
        return
      }

      // Normal streamed completion: text or one tool call.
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
          model: entry.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish && spec.usage ? {usage:spec.usage} : {}),
        })}\n\n`
      if (spec.type === "toolCall") {
        res.write(
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${requests.length}`,
                  type: "function",
                  function: {
                    name: spec.name,
                    arguments: JSON.stringify(spec.args ?? {}),
                  },
                },
              ],
            },
            null,
          ),
        )
        res.write(chunk({}, "tool_calls"))
      } else {
        res.write(chunk({ role: "assistant", content: spec.content ?? "ok" }, null))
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
    chatRequests: () => requests.filter((r) => r.path.endsWith("/chat/completions")),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
