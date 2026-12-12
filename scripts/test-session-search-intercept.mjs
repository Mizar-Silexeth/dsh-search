import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { forwardConnectionRequest } from '../src/index.js'
import { tryServeSessionSearch } from '../src/host/session-search-intercept.js'

function response() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    end(body = '') { this.body = body },
  }
}

function request(query, rpcId = 'rpc-1') {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId,
    method: 'session/search',
    payload: { args: { request: { query } } },
  })
  const req = Readable.from([Buffer.from(body)])
  req.method = 'POST'
  req.url = '/api/session/search'
  return req
}

const fakeIndex = {
  async search(options) {
    assert.equal(options.query, '人设卡')
    assert.equal(options.limit, 20)
    assert.deepEqual(options.kinds, ['title', 'user', 'assistant', 'summary', 'goal'])
    return {
      total: 2,
      hits: [
        { sessionId: 'session-a', text: '这里是“人设卡”的正文片段。' },
        { sessionId: 'session-b', text: '另一条“人设卡”记录。' },
      ],
    }
  },
}

const res = response()
assert.equal(await tryServeSessionSearch(request('人设卡'), res, fakeIndex), true)
assert.equal(res.statusCode, 200)
const payload = JSON.parse(res.body)
assert.equal(payload.type, 'server-response')
assert.equal(payload.rpcId, 'rpc-1')
assert.equal(payload.result.ok, true)
assert.equal(payload.result.value.items.length, 2)
assert.equal(payload.result.value.items[0].sessionId, 'session-a')
assert.match(payload.result.value.items[0].snippet, /人设卡/)
assert.equal(payload.result.value.hasMore, false)

const failed = response()
await tryServeSessionSearch(request('慢查询', 'rpc-2'), failed, {
  async search() { throw new Error('检索超时') },
})
assert.equal(failed.statusCode, 503)
const failedPayload = JSON.parse(failed.body)
assert.equal(failedPayload.rpcId, 'rpc-2')
assert.equal(failedPayload.result.ok, false)
assert.equal(failedPayload.result.error.code, 'search-unavailable')

const unrelated = response()
const unrelatedReq = Readable.from(['{}'])
unrelatedReq.method = 'GET'
unrelatedReq.url = '/api/session/list'
assert.equal(await tryServeSessionSearch(unrelatedReq, unrelated, fakeIndex), false)
assert.equal(unrelated.statusCode, 0)

const delegated = response()
const delegatedReq = Readable.from(['{}'])
delegatedReq.method = 'GET'
delegatedReq.url = '/api/session/list'
const downstream = Promise.withResolvers()
let delegatedSettled = false
const delegatedRun = forwardConnectionRequest(
  delegatedReq,
  delegated,
  () => downstream.promise,
  fakeIndex,
).then(() => { delegatedSettled = true })
await new Promise(resolve => setImmediate(resolve))
assert.equal(delegatedSettled, false, 'middleware must await the official request chain')
downstream.resolve()
await delegatedRun
assert.equal(delegatedSettled, true)

const rejected = response()
const rejectedReq = Readable.from(['{}'])
rejectedReq.method = 'GET'
rejectedReq.url = '/api/session/list'
const abortError = new DOMException('This operation was aborted', 'AbortError')
await assert.rejects(
  forwardConnectionRequest(
    rejectedReq,
    rejected,
    () => Promise.reject(abortError),
    fakeIndex,
  ),
  error => error === abortError,
  'a disconnected downstream request must reach the Web server error boundary',
)

console.log('session-search-intercept tests passed')
