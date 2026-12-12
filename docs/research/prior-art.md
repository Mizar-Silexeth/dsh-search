# Prior art: isolating synchronous SQLite FTS queries

Date: 2026-12-05

## Requirement

Keep the Host event loop responsive while `node:sqlite` executes potentially long FTS5 `MATCH` queries. Preserve the existing `SearchIndex` schema and query semantics; add cancellation and a bounded wait.

## Candidates

| Candidate | License | Maintenance / size | Reusable point | Risk | Decision |
| --- | --- | --- | --- | --- | --- |
| Node built-in `worker_threads` + `node:sqlite` | Node MIT; SQLite public domain | Active Node core; no added dependency | Official worker isolation; each worker owns its own `DatabaseSync` connection | Worker startup cost; synchronous SQLite cannot be interrupted inside the worker, so the worker must be terminated | **adapt** |
| `better-sqlite3` worker guide | MIT | Mature native package | Same pattern: one connection per worker, terminate/restart for unresponsive queries | Native addon and supply-chain/build surface; current plugin deliberately has zero runtime dependencies | reject |
| `wa-sqlite` | Apache-2.0 | Active WASM SQLite | Async worker-oriented SQLite with FTS5 support | Requires replacing `DatabaseSync`, schema/query code, and storage/VFS assumptions for a local bug fix | reject |

## Decision

Adapt the official Node worker pattern. Keep `node:sqlite` and the existing SQL unchanged; run `SearchIndex.search()` in a one-shot worker, terminate it on timeout or supersession, and return a explicit search error to the caller. No third-party code is copied.

## References

- Node `node:sqlite` API: <https://nodejs.org/api/sqlite.html>
- Node `worker_threads` API: <https://nodejs.org/api/worker_threads.html>
- better-sqlite3 repository and worker guidance: <https://github.com/WiseLibs/better-sqlite3>
- wa-sqlite repository: <https://github.com/rhashimoto/wa-sqlite>
