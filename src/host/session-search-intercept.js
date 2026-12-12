/**
 * Sidebar search bridge.
 *
 * The official session/search endpoint spends its time reconciling every stale
 * session log before it can run the FTS query.  On this machine that reconcile
 * regularly exceeds the client deadline, so the sidebar looks empty even though
 * the SQLite index itself is healthy.  dsh-search already maintains a complete,
 * incrementally refreshed index; serve the same wire contract from it instead.
 *
 * Scope is deliberately narrow: only POST /api/session/search is handled.
 * Everything else stays with the official gateway.
 */

const ENDPOINT = '/api/session/search'
const RESULT_LIMIT = 20
const SNIPPET_MAX = 240
const BODY_LIMIT = 1 << 20
const SEARCH_KINDS = ['title', 'user', 'assistant', 'summary', 'goal']

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req, limit = BODY_LIMIT) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    if (size > limit) return undefined
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function snippetOf(text, query, max = SNIPPET_MAX) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const q = String(query ?? '').trim()
  const at = q === '' ? 0 : flat.toLowerCase().indexOf(q.toLowerCase())
  const start = Math.max(0, at < 0 ? 0 : at - Math.floor(max / 3))
  const end = Math.min(flat.length, start + max)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/**
 * @returns {Promise<boolean>} true when the request was consumed.
 */
export async function tryServeSessionSearch(req, res, index, logger) {
  if (req.method !== 'POST' || !String(req.url ?? '').startsWith(ENDPOINT)) return false

  const body = await readBody(req)
  if (body === undefined) {
    sendJson(res, 413, { type: 'server-response', rpcId: 'unknown', result: { ok: false, error: { code: 'bad-request', message: 'request body too large' } } })
    return true
  }

  let message
  try {
    message = JSON.parse(body)
  } catch {
    sendJson(res, 400, { type: 'server-response', rpcId: 'unknown', result: { ok: false, error: { code: 'bad-request', message: 'invalid JSON body' } } })
    return true
  }

  if (message?.method !== 'session/search') return false
  const rpcId = typeof message.rpcId === 'string' ? message.rpcId : 'unknown'
  const query = message?.payload?.args?.request?.query
  if (typeof query !== 'string' || query.trim() === '') {
    sendJson(res, 400, { type: 'server-response', rpcId, result: { ok: false, error: { code: 'bad-request', message: 'query must be a non-empty string' } } })
    return true
  }

  try {
    const result = await index.search({
      query,
      limit: RESULT_LIMIT,
      mode: 'auto',
      kinds: SEARCH_KINDS,
      memoryOnly: false,
      excludeFiles: true,
    })
    if (result.error !== undefined) throw new Error(result.error)
    const items = result.hits
      .filter(hit => typeof hit.sessionId === 'string' && hit.sessionId !== '')
      .map(hit => ({ sessionId: hit.sessionId, snippet: snippetOf(hit.text, query) }))
    const value = { items, hasMore: result.total > items.length }
    sendJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } })
    logger?.info?.(`[dsh-search] sidebar search "${query.trim()}" -> ${items.length}/${result.total}`)
    return true
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error)
    logger?.warn?.(`[dsh-search] sidebar search failed: ${messageText}`)
    sendJson(res, 503, { type: 'server-response', rpcId, result: { ok: false, error: { code: 'search-unavailable', message: messageText } } })
    return true
  }
}
