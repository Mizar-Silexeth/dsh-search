import { parentPort, workerData } from 'node:worker_threads'
import { SearchIndex } from './index-db.js'

let index
try {
  index = new SearchIndex(workerData.dbPath)
  index.open()
} catch (error) {
  parentPort.postMessage({
    type: 'error',
    id: workerData.id,
    error: error instanceof Error ? error.message : String(error),
  })
  parentPort.close()
}

if (index !== undefined) {
  parentPort.once('message', message => {
    try {
      const result = index.search(message.options)
      parentPort.postMessage({ type: 'result', id: message.id, result })
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      index.close()
      parentPort.close()
    }
  })
}
