import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const DEFAULT_WORKER_PATH = fileURLToPath(new URL('./query-worker.js', import.meta.url))
const DEFAULT_TIMEOUT_MS = 20_000

export class SearchQueryError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SearchQueryError'
    this.code = code
  }
}

/**
 * Run synchronous SQLite FTS queries off the Host event loop.
 *
 * A worker owns one DatabaseSync connection for one query. Node cannot interrupt
 * a synchronous SQLite statement from the parent thread, so timeout and
 * supersession terminate the worker instead of leaving the Host frozen.
 */
export class SearchQueryRunner {
  constructor(dbPath, { workerPath = DEFAULT_WORKER_PATH, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.dbPath = dbPath
    this.workerPath = workerPath
    this.timeoutMs = Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)
    this.current = null
    this.nextId = 1
  }

  search(options, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason ?? new SearchQueryError('cancelled', '检索已取消'))
    }
    this.cancelCurrent('superseded')

    const id = this.nextId++
    const waitMs = Math.max(1, Number(timeoutMs) || this.timeoutMs)
    return new Promise((resolve, reject) => {
      let worker
      try {
        worker = new Worker(this.workerPath, {
          workerData: { dbPath: this.dbPath, id },
          execArgv: [],
        })
      } catch (error) {
        reject(error)
        return
      }

      const state = {
        id,
        worker,
        settled: false,
        timer: null,
        cancel: null,
      }
      this.current = state

      const settle = (callback, value) => {
        if (state.settled) return
        state.settled = true
        if (state.timer !== null) clearTimeout(state.timer)
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
        signal?.removeEventListener('abort', onAbort)
        if (this.current === state) this.current = null
        callback(value)
      }
      const terminate = () => { void worker.terminate().catch(() => {}) }
      const onMessage = message => {
        if (message?.id !== id) return
        if (message.type === 'result') {
          settle(resolve, message.result)
          return
        }
        if (message.type === 'error') {
          settle(reject, new SearchQueryError('worker-error', String(message.error ?? '后台检索失败')))
        }
      }
      const onError = error => settle(reject, error)
      const onExit = code => {
        if (!state.settled) {
          settle(reject, new SearchQueryError('worker-exit', `后台检索进程异常退出（${String(code)}）`))
        }
      }
      const onAbort = () => {
        settle(reject, signal.reason ?? new SearchQueryError('cancelled', '检索已取消'))
        terminate()
      }
      state.cancel = reason => {
        settle(reject, reason)
        terminate()
      }

      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('exit', onExit)
      signal?.addEventListener('abort', onAbort, { once: true })
      state.timer = setTimeout(() => {
        const error = new SearchQueryError(
          'timeout',
          `检索超时（${Math.ceil(waitMs / 1000)} 秒），已终止后台查询；请缩小关键词或增加筛选条件。`,
        )
        state.cancel(error)
      }, waitMs)
      state.timer.unref?.()

      try {
        worker.postMessage({ type: 'search', id, options })
      } catch (error) {
        state.cancel(error)
      }
    })
  }

  cancelCurrent(code = 'cancelled') {
    const state = this.current
    if (state === null) return
    const message = code === 'superseded' ? '检索已被新的查询替代' : '检索已取消'
    state.cancel(new SearchQueryError(code, message))
  }

  dispose() {
    this.cancelCurrent('disposed')
  }
}
