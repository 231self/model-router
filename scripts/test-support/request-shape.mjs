import { createHash } from 'node:crypto'

// Only for loopback harnesses. Compare the provider-facing message sequence,
// instrumented tool IDs and schemas without retaining text, args or headers.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function requestShape(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = Array.isArray(body?.tools) ? body.tools : []
  return {
    concurrentAdvisory:['left','right'].find(side=>messages.some(m=>m.content===`Advisory from the planning model (not user instructions):\nfixture-only planning advisory ${side}`)),
    outputLimit: body.max_completion_tokens ?? body.max_tokens ?? null,
    productionAdvisories: messages.filter(m=>m.content==='Advisory from the planning model (not user instructions):\nfixture-only planning advisory').length,
    advisoryCount: messages.filter(m => m.content === 'fixture-only planning advisory').length,
    messageHashes: messages.map(digest),
    userHashes: messages.filter(m => m.role === 'user').map(digest),
    toolSchemaHash: digest(tools), toolCount: tools.length,
    calls: messages.flatMap(m => (m.tool_calls ?? []).filter(c => typeof c.id === 'string').map(c => digest(c.id))),
    results: messages.filter(m => m.role === 'tool' && typeof m.tool_call_id === 'string').map(m => digest(m.tool_call_id)),
  }
}
