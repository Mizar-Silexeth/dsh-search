import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SearchIndex } from '../src/host/index-db.js'
import { SearchQueryRunner } from '../src/host/query-runner.js'

const temp = mkdtempSync(join(tmpdir(), 'dsh-search-query-runner-'))
const dbPath = join(temp, 'index.sqlite')
const workerPath = process.env.DSH_SEARCH_QUERY_WORKER
  ?? fileURLToPath(new URL('../src/host/query-worker.js', import.meta.url))

try {
  const index = new SearchIndex(dbPath)
  index.open()
  index.writeBatch([
    {
      sessionId: 'session-a',
      projectKey: 'project-a',
      kind: 'user',
      label: '用户消息',
      seq: 1,
      time: Date.now(),
      text: 'hello worker isolated search',
    },
  ])
  index.close()

  const runner = new SearchQueryRunner(dbPath, { workerPath, timeoutMs: 2_000 })
  const result = await runner.search({ query: 'isolated', limit: 20, mode: 'all' })
  assert.equal(result.error, undefined)
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].sessionId, 'session-a')

  const slowWorker = join(temp, 'slow-worker.mjs')
  writeFileSync(slowWorker, `
    import { parentPort } from 'node:worker_threads'
    parentPort.once('message', message => {
      const wait = Math.max(0, Number(message.options?.delay ?? 0))
      const end = Date.now() + wait
      while (Date.now() < end) {}
      parentPort.postMessage({ type: 'result', id: message.id, result: { ok: true } })
      parentPort.close()
    })
  `)

  const slowRunner = new SearchQueryRunner(dbPath, { workerPath: slowWorker, timeoutMs: 100 })
  await assert.rejects(
    slowRunner.search({ query: 'slow', delay: 5_000 }),
    error => error?.code === 'timeout',
  )
  const responsive = await Promise.race([
    new Promise(resolve => setImmediate(resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('event loop stayed blocked')), 1_000)),
  ])
  assert.equal(responsive, undefined)

  const supersedeRunner = new SearchQueryRunner(dbPath, { workerPath: slowWorker, timeoutMs: 5_000 })
  const first = supersedeRunner.search({ query: 'first', delay: 5_000 })
  const firstRejected = assert.rejects(first, error => error?.code === 'superseded')
  await new Promise(resolve => setImmediate(resolve))
  const second = await supersedeRunner.search({ query: 'second', delay: 0 })
  assert.deepEqual(second, { ok: true })
  await firstRejected

  const abortRunner = new SearchQueryRunner(dbPath, { workerPath: slowWorker, timeoutMs: 5_000 })
  const controller = new AbortController()
  const aborted = abortRunner.search({ query: 'abort', delay: 5_000 }, { signal: controller.signal })
  const abortedRejected = assert.rejects(aborted, error => error?.code === 'cancelled' || error?.name === 'AbortError')
  controller.abort()
  await abortedRejected

  runner.dispose()
  slowRunner.dispose()
  supersedeRunner.dispose()
  abortRunner.dispose()
  console.log('query-runner tests passed')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
