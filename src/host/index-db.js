/**
 * dsh-search · 索引库（SQLite + FTS5）
 *
 * 为什么用 FTS5 而不是自己写倒排：node:sqlite 是 Node 内置的（无原生依赖、无编译、
 * 无供应链风险），FTS5 自带 BM25 排序、前缀查询与事务一致性。全量语料约 1.2GB 文本、
 * 数百万文档，自建倒排在内存与查询延迟上都不划算。
 *
 * 关键设计：
 *   - `docs` 存全文（检索要能出片段、要能整段读回）；`docs_fts` 是 contentless 索引
 *     （`content=''` + `contentless_delete=1`），只存 token 流，省一半以上空间，
 *     且支持按 rowid 删除 —— 增量重建时不必整库重来。
 *   - 写入按批事务提交：一批 2000 行，兼顾速度与"中途失败只回滚一批"。
 *   - `files` 表记住每个会话文件消费到的字节偏移，实现真正的增量索引。
 *   - 排序 = BM25 相关度 × 时间新鲜度 × 命中种类权重：
 *       用户消息/标题 权重最高（你要找的多半是自己说过的话或某个会话），
 *       工具结果次之，思考过程最低。
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { tokenize } from '../core/tokenize.js'
import { buildMatch, parseQuery } from '../core/query.js'
import { deriveReadableTitle } from './derive-title.js'

/** 索引 schema 版本；结构变化时整库重建。 */
export const SCHEMA_VERSION = 2

/**
 * 字段位置 boost：**数量级**差异，不是 0.85 vs 1.45 那种 1.7 倍的微调。
 *
 * 为什么必须用数量级（2026-11-06 实测）：bm25 在长短文档间能差 10 倍以上，
 * 而 `tool_result` 有 44683 条、`title` 只有 402 条（111 倍）。
 * 用户最容易搜的恰恰是路径/项目名/文件名，它们在工具输出里出现几千次，
 * 任何"线性权重"都会被淹没 —— 实测搜 `AkaneCompanionLab` 命中 14536 条，
 * 前 5 条全是 tool_result，真正的会话标题被挤到几千名外。
 *
 * 这里的档位是"位置质量"的语义排序，数值只用来压住 bm25 的量差：
 *   标题命中 (+100)            会话叫什么就是它
 *   用户消息 (+30)             用户自己的话
 *   助手正文/目标/摘要 (+12)    对话内容
 *   思考/任务/命令 (+4)         过程记录
 *   工具调用 (+1)              过程痕迹
 *   工具结果 (-40)             **明确降到底档**：日志/diff/文件列表都在这里
 *   注入/防御 (-20)            系统提示词粘贴，噪音
 */
const FIELD_BOOST = {
  title: 100,
  user: 30,
  goal: 12,
  summary: 12,
  assistant: 12,
  memory: 18,   // 记忆摘要：比正文重要，但绝不能压过标题（title=100）
  todo: 4,
  command: 4,
  command_result: 2,
  approval: 4,
  reasoning: 4,
  file: 8,
  tool_call: 1,
  tool_result: -40,   // 日志/diff/文件列表：即使出现一万次也压不过标题一次
  inject: -20,
  defend: -20,
}

/** 旧名保留：其它模块若引用 KIND_WEIGHT，仍拿到与 FIELD_BOOST 一致的量级。 */
const KIND_WEIGHT = FIELD_BOOST

/** 支持的排序方式。默认 relevance，与旧行为一致。 */
const SORTS = ['relevance', 'time-desc', 'time-asc']

const INSERT_BATCH = 2000

export class SearchIndex {
  /**
   * @param dbPath 索引库绝对路径
   */
  constructor(dbPath) {
    this.dbPath = dbPath
    this.db = null
    this.txDepth = 0
  }

  /** 打开（必要时创建）索引库并确保 schema 就绪。 */
  open() {
    if (this.db !== null) return this.db
    mkdirSync(dirname(this.dbPath), { recursive: true })
    const db = new DatabaseSync(this.dbPath)
    db.exec('pragma journal_mode = wal')
    db.exec('pragma synchronous = normal')
    db.exec('pragma temp_store = memory')
    this.db = db
    this.#ensureSchema()
    return db
  }

  /** 关闭索引库（幂等）。 */
  close() {
    if (this.db === null) return
    try {
      this.db.close()
    } catch {
      // 已经关闭或进程退出中：无需处理。
    }
    this.db = null
  }

  #ensureSchema() {
    const db = this.db
    const versionRow = (() => {
      try {
        const row = db.prepare('select value from meta where key = ?').get('schema_version')
        return row === undefined ? 0 : Number(row.value)
      } catch {
        return -1
      }
    })()
    if (versionRow === SCHEMA_VERSION) return

    // 结构不匹配（含首次建库、旧版本）→ 重建。索引是可再生数据，重建是唯一安全路径。
    db.exec('drop table if exists docs_fts')
    db.exec('drop table if exists docs')
    db.exec('drop table if exists files')
    db.exec('drop table if exists sessions')
    db.exec('drop table if exists meta')
    db.exec(`
      create table meta (key text primary key, value text)
    `)
    db.exec(`
      create table docs (
        id integer primary key,
        session_id text,
        project_key text,
        kind text not null,
        label text,
        seq integer,
        time integer,
        turn integer,
        step integer,
        tool text,
        memory_id text,
        scope text,
        status text,
        path text,
        truncated integer default 0,
        text text not null
      )
    `)
    db.exec(`
      create virtual table docs_fts using fts5(
        tok,
        content='',
        contentless_delete=1,
        tokenize="unicode61 remove_diacritics 2"
      )
    `)
    db.exec(`
      create table files (
        session_id text primary key,
        project_key text,
        dir text,
        size integer,
        byte_offset integer,
        docs integer,
        scanned_at integer
      )
    `)
    db.exec(`
      create table sessions (
        session_id text primary key,
        project_key text,
        title text,
        cwd text,
        created_at integer,
        parent_session text,
        origin text,
        agent_preset text,
        delegation_depth integer,
        docs integer,
        last_time integer,
        updated_at integer
      )
    `)
    db.exec('create index docs_session on docs(session_id)')
    db.exec('create index docs_kind on docs(kind)')
    db.exec('create index docs_time on docs(time)')
    db.exec('create index docs_memory on docs(memory_id)')
    // ★ 2026-11-10 加固：文档唯一性必须由**数据库**保证，不能只靠调用方自觉。
    //
    // 事故背景（本机 2026-11-10 的扫描事故复盘）：游标 bug 导致每次扫描都判定"需要全量重扫"，
    // 而 writeBatch 是纯 insert、docs 表又没有唯一约束 ⇒ 同一批文档被反复插入，
    // 39 万条涨到 2667 万条，index.sqlite 撑到 68GB，磁盘 100%，微信被系统杀掉。
    //
    // 只修游标是不够的：任何一个未来 bug 让"重扫"发生，都会再次无限膨胀。
    // 所以把不变式写进 schema —— 重复插入变成 **幂等 upsert**，最坏情况是浪费 CPU，
    // 不再可能撑爆磁盘。
    //
    // 键选 (session_id, kind, seq)：seq 是会话内事件序号，同一 seq 的同种文档天然唯一。
    // memory 类没有 seq（seq 为 null），用 memory_id 兜底——见下面的部分索引。
    // ★ 2026-11-10 关键性能修复：idempotent 写入需要按 (session_id, kind, seq) 精确查旧行。
    // 没有这个复合索引时，SQLite 只能走 docs_kind（kind=?），而一个 kind 有 6 万多行
    // （tool_result 62752 条）⇒ 每条文档都要扫 6 万行 ⇒ 40 万条文档 = 天文数字 ⇒
    // 构建**永久卡死**（实测 phase 停在 starting，docs 零增长，CPU 100% 干烧）。
    // 这个索引既是唯一性约束，也是 findOld 的查询路径。
    db.exec(`create unique index docs_unique_seq on docs(session_id, kind, seq)
             where seq is not null and session_id is not null`)
    db.exec(`create unique index docs_unique_memory on docs(memory_id) where memory_id is not null`)
    db.prepare('insert into meta(key, value) values(?, ?)').run('schema_version', String(SCHEMA_VERSION))
    db.prepare('insert into meta(key, value) values(?, ?)').run('built_at', String(Date.now()))
  }

  /** 某个会话当前真实存在的文档条数（重扫后即为新值，天然自洽）。 */
  countDocs(sessionId) {
    const row = this.open().prepare('select count(*) as n from docs where session_id = ?').get(sessionId)
    return Number(row?.n ?? 0)
  }

  /** 已索引会话文件的游标状态：Map<sessionId, {byteOffset, size, docs}>。 */
  fileStates() {
    const map = new Map()
    const rows = this.open().prepare('select session_id, byte_offset, size, docs from files').all()
    for (const row of rows) {
      map.set(String(row.session_id), {
        byteOffset: Number(row.byte_offset ?? 0),
        size: Number(row.size ?? 0),
        docs: Number(row.docs ?? 0),
      })
    }
    return map
  }

  /** 会话元数据（标题/工作目录等）由扫描器在索引时写入。 */
  upsertSession(meta) {
    const db = this.open()
    const existing = db.prepare('select session_id, title, cwd, created_at, parent_session, origin, agent_preset, delegation_depth, docs, last_time from sessions where session_id = ?').get(meta.sessionId)
    const merged = {
      sessionId: meta.sessionId,
      projectKey: meta.projectKey ?? existing?.project_key ?? null,
      title: meta.title ?? existing?.title ?? null,
      cwd: meta.cwd ?? existing?.cwd ?? null,
      createdAt: meta.createdAt ?? existing?.created_at ?? null,
      parentSession: meta.parentSession ?? existing?.parent_session ?? null,
      origin: meta.origin ?? existing?.origin ?? null,
      agentPreset: meta.agentPreset ?? existing?.agent_preset ?? null,
      delegationDepth: meta.delegationDepth ?? existing?.delegation_depth ?? null,
      docs: meta.docs ?? existing?.docs ?? 0,
      lastTime: meta.lastTime ?? existing?.last_time ?? null,
      updatedAt: Date.now(),
    }
    db.prepare(`
      insert into sessions(session_id, project_key, title, cwd, created_at, parent_session, origin, agent_preset, delegation_depth, docs, last_time, updated_at)
      values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(session_id) do update set
        project_key = excluded.project_key,
        title = coalesce(excluded.title, sessions.title),
        cwd = coalesce(excluded.cwd, sessions.cwd),
        created_at = coalesce(excluded.created_at, sessions.created_at),
        parent_session = coalesce(excluded.parent_session, sessions.parent_session),
        origin = coalesce(excluded.origin, sessions.origin),
        agent_preset = coalesce(excluded.agent_preset, sessions.agent_preset),
        delegation_depth = coalesce(excluded.delegation_depth, sessions.delegation_depth),
        docs = excluded.docs,
        last_time = coalesce(excluded.last_time, sessions.last_time),
        updated_at = excluded.updated_at
    `).run(
      merged.sessionId, merged.projectKey, merged.title, merged.cwd, merged.createdAt,
      merged.parentSession, merged.origin, merged.agentPreset, merged.delegationDepth,
      merged.docs, merged.lastTime, merged.updatedAt,
    )
  }

  /** 记录某个会话文件消费到的偏移。 */
  saveFileState(state) {
    this.open().prepare(`
      insert into files(session_id, project_key, dir, size, byte_offset, docs, scanned_at)
      values(?, ?, ?, ?, ?, ?, ?)
      on conflict(session_id) do update set
        project_key = excluded.project_key,
        dir = excluded.dir,
        size = excluded.size,
        byte_offset = excluded.byte_offset,
        docs = excluded.docs,
        scanned_at = excluded.scanned_at
    `).run(
      // 主键用 cursorKey（= 会话 id + 实际文件名），不是裸 sessionId：
      // 同一会话目录里的 session.jsonl.zstd 与 session.v4.jsonl.zstd 是两个不同文件，
      // 游标必须分开存（实测 21 个会话同时有两种，共用主键会互相覆盖偏移）。
      state.cursorKey ?? state.sessionId,
      state.projectKey, state.dir, state.size, state.byteOffset, state.docs, Date.now(),
    )
  }

  /** 删除某个会话的全部文档（重扫前清理）。 */
  deleteSession(sessionId) {
    const db = this.open()
    const ids = db.prepare('select id from docs where session_id = ?').all(sessionId)
    const delFts = db.prepare('delete from docs_fts where rowid = ?')
    for (const row of ids) delFts.run(row.id)
    db.prepare('delete from docs where session_id = ?').run(sessionId)
  }

  /** 删除某个记忆的全部文档。 */
  deleteMemory(memoryId) {
    const db = this.open()
    const ids = db.prepare('select id from docs where memory_id = ?').all(memoryId)
    const delFts = db.prepare('delete from docs_fts where rowid = ?')
    for (const row of ids) delFts.run(row.id)
    db.prepare('delete from docs where memory_id = ?').run(memoryId)
  }

  /** 清空会话/记忆语料（不动 schema）；工作区文件语料单独清。 */
  clearCorpus(kinds) {
    const db = this.open()
    const list = Array.isArray(kinds) ? kinds : ['session', 'memory']
    for (const kind of list) {
      const ids = kind === 'memory'
        ? db.prepare('select id from docs where memory_id is not null').all()
        : db.prepare('select id from docs where kind != ? and memory_id is null').all('memory')
      const delFts = db.prepare('delete from docs_fts where rowid = ?')
      for (const row of ids) delFts.run(row.id)
      if (kind === 'memory') db.exec('delete from docs where memory_id is not null')
      else db.prepare('delete from docs where kind != ? and memory_id is null').run('memory')
    }
  }

  /** 全库清空（保留 schema 与 meta）。 */
  reset() {
    const db = this.open()
    db.exec('delete from docs_fts')
    db.exec('delete from docs')
    db.exec('delete from files')
    db.exec('delete from sessions')
    db.prepare('update meta set value = ? where key = ?').run(String(Date.now()), 'built_at')
  }

  /** 提交一批文档（自动分批事务）。 */
  writeBatch(docs) {
    if (!Array.isArray(docs) || docs.length === 0) return 0
    const db = this.open()
    // 幂等写入：先按唯一键查旧行，有则删（连同它的 FTS 行）再插新行。
    //
    // 为什么不用 `insert or replace`：它会分配**新 rowid**，而 FTS 是 contentless 表、
    // 按 rowid 关联；replace 留下的旧 FTS 行没有对应 docs 行，查询时 join 不到、
    // 却永久占空间并拖慢 MATCH。所以必须显式删旧 FTS。
    // 拆成两条独立查询：OR 会让 SQLite 选 docs_kind 走全档扫描（见上），
    // 分开写各自都能精确命中唯一索引。这是"能跑完"与"永久卡死"的分界。
    const findOldBySeq = db.prepare(
      `select id from docs where session_id = ? and kind = ? and seq = ? limit 1`,
    )
    const findOldByMemory = db.prepare(
      `select id from docs where memory_id = ? limit 1`,
    )
    const delOldDocs = db.prepare('delete from docs where id = ?')
    const delOldFts = db.prepare('delete from docs_fts where rowid = ?')
    const insDoc = db.prepare(`
      insert into docs(session_id, project_key, kind, label, seq, time, turn, step, tool, memory_id, scope, status, path, truncated, text)
      values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insFts = db.prepare('insert into docs_fts(rowid, tok) values(?, ?)')
    let written = 0
    let i = 0
    while (i < docs.length) {
      const slice = docs.slice(i, i + INSERT_BATCH)
      i += INSERT_BATCH
      db.exec('begin')
      try {
        for (const doc of slice) {
          // 幂等：同一 (session, kind, seq) 或同一 memory_id 的旧行先删掉（含它的 FTS 行）。
          let old
          if (doc.memoryId) old = findOldByMemory.get(doc.memoryId)
          else if (doc.sessionId && doc.seq !== null && doc.seq !== undefined) {
            old = findOldBySeq.get(doc.sessionId, doc.kind, doc.seq)
          }
          if (old !== undefined) {
            delOldFts.run(Number(old.id))
            delOldDocs.run(Number(old.id))
          }
          const info = insDoc.run(
            doc.sessionId ?? null, doc.projectKey ?? null, doc.kind, doc.label ?? null,
            doc.seq ?? null, doc.time ?? null, doc.turn ?? null, doc.step ?? null,
            doc.tool ?? null, doc.memoryId ?? null, doc.scope ?? null, doc.status ?? null,
            doc.path ?? null, doc.truncated ? 1 : 0, doc.text ?? '',
          )
          const id = Number(info.lastInsertRowid)
          const tok = tokenize(`${doc.label ?? ''} ${doc.text ?? ''}`)
          if (tok !== '') insFts.run(id, tok)
          written += 1
        }
        db.exec('commit')
      } catch (error) {
        try {
          db.exec('rollback')
        } catch {
          // 回滚失败：连接可能已损坏，交给上层重建。
        }
        throw error
      }
    }
    this.touch()
    return written
  }

  /** 记下"索引内容最后更新于"。写入是唯一会改变内容的事件，所以由写入方调用。 */
  touch() {
    this.open().prepare(`
      insert into meta(key, value) values('refreshed_at', ?)
      on conflict(key) do update set value = excluded.value
    `).run(String(Date.now()))
  }

  /** 运行一次 checkpoint，把 WAL 落到主库（空闲时调用，避免 WAL 无限增长）。 */
  checkpoint() {
    try {
      this.open().exec('pragma wal_checkpoint(truncate)')
    } catch {
      // 有并发读时 checkpoint 可能失败，下次再试。
    }
  }

  /** 索引统计：文档数、会话数、种类分布、库体积。 */
  stats() {
    const db = this.open()
    const docs = Number(db.prepare('select count(*) as n from docs').get().n ?? 0)
    const sessions = Number(db.prepare('select count(*) as n from sessions').get().n ?? 0)
    const memories = Number(db.prepare('select count(*) as n from docs where memory_id is not null').get().n ?? 0)
    const byKind = db.prepare('select kind, count(*) as n from docs group by kind order by n desc').all()
    const last = db.prepare('select max(time) as t from docs').get()
    const builtAt = db.prepare('select value from meta where key = ?').get('built_at')
    const refreshedAt = db.prepare('select value from meta where key = ?').get('refreshed_at')
    return {
      docs,
      sessions,
      memories,
      byKind: byKind.map(row => ({ kind: String(row.kind), count: Number(row.n) })),
      latestDocTime: last?.t === null || last?.t === undefined ? null : Number(last.t),
      // builtAt 是"建库"时间（schema 创建那一刻），只在重建时变；
      // 界面要的是"索引内容最后更新于"，所以另记一个每次写入都刷新的时间。
      builtAt: builtAt === undefined ? null : Number(builtAt.value),
      refreshedAt: refreshedAt === undefined ? null : Number(refreshedAt.value),
    }
  }

  /** 会话下拉列表（供 UI 过滤）。 */
  listSessions(limit = 300) {
    return this.open().prepare(`
      select s.session_id, s.title, s.cwd, s.project_key, s.docs, s.last_time, s.origin
      from sessions s
      where s.docs > 0
      order by coalesce(s.last_time, s.created_at, 0) desc
      limit ?
    `).all(limit).map(row => ({
      sessionId: String(row.session_id),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      cwd: row.cwd === null || row.cwd === undefined ? null : String(row.cwd),
      projectKey: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
      docs: Number(row.docs ?? 0),
      lastTime: row.last_time === null || row.last_time === undefined ? null : Number(row.last_time),
      origin: row.origin === null || row.origin === undefined ? null : String(row.origin),
    }))
  }

  /** 会话详情（含标题、文档数、时间范围）。 */
  sessionInfo(sessionId) {
    const row = this.open().prepare('select * from sessions where session_id = ?').get(sessionId)
    if (row === undefined) return undefined
    return {
      sessionId: String(row.session_id),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      cwd: row.cwd === null || row.cwd === undefined ? null : String(row.cwd),
      projectKey: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
      createdAt: row.created_at === null || row.created_at === undefined ? null : Number(row.created_at),
      parentSession: row.parent_session === null || row.parent_session === undefined ? null : String(row.parent_session),
      origin: row.origin === null || row.origin === undefined ? null : String(row.origin),
      agentPreset: row.agent_preset === null || row.agent_preset === undefined ? null : String(row.agent_preset),
      delegationDepth: row.delegation_depth === null || row.delegation_depth === undefined ? null : Number(row.delegation_depth),
      docs: Number(row.docs ?? 0),
      lastTime: row.last_time === null || row.last_time === undefined ? null : Number(row.last_time),
    }
  }

  /**
   * 检索。
   * @param options { query, mode, kinds, sessionId, projectKey, since, until, limit, offset, context }
   * @returns { hits, total, terms, mode, relaxed }
   */
  search(options) {
    const db = this.open()
    const query = typeof options.query === 'string' ? options.query : ''
    const parsed = parseQuery(query)
    if (parsed.error !== undefined) return { hits: [], total: 0, terms: [], mode: options.mode ?? 'all', relaxed: false }

    const limit = Math.min(Math.max(Number(options.limit ?? 30) || 30, 1), 200)
    const offset = Math.max(Number(options.offset ?? 0) || 0, 0)
    const mode = typeof options.mode === 'string' ? options.mode : 'auto'
    const attempts = mode === 'auto' ? ['all', 'any'] : [mode]

    let lastResult = null
    for (let i = 0; i < attempts.length; i += 1) {
      const matchMode = attempts[i]
      const match = buildMatch(parsed.groups, matchMode === 'auto' ? 'all' : matchMode)
      if (match === '') break
      const result = this.#runSearch({ match, parsed, options, limit, offset, matchMode })
      lastResult = result
      if (result.total > 0) return { ...result, relaxed: i > 0 }
    }
    return lastResult ?? { hits: [], total: 0, terms: parsed.terms, mode, relaxed: false }
  }

  #runSearch({ match, parsed, options, limit, offset, matchMode }) {
    const db = this.open()
    const where = []
    const params = []
    if (Array.isArray(options.kinds) && options.kinds.length > 0) {
      where.push(`d.kind in (${options.kinds.map(() => '?').join(', ')})`)
      params.push(...options.kinds)
    }
    if (typeof options.sessionId === 'string' && options.sessionId !== '') {
      where.push('d.session_id = ?')
      params.push(options.sessionId)
    }
    if (typeof options.projectKey === 'string' && options.projectKey !== '') {
      where.push('d.project_key = ?')
      params.push(options.projectKey)
    }
    // 按工作目录过滤：文档表本身不存 cwd（同一会话的 cwd 固定），所以过滤的是 join 上来的会话行。
    if (typeof options.cwd === 'string' && options.cwd !== '') {
      where.push('s.cwd = ?')
      params.push(options.cwd)
    }
    if (Number.isFinite(options.since)) {
      where.push('coalesce(d.time, 0) >= ?')
      params.push(options.since)
    }
    if (Number.isFinite(options.until)) {
      where.push('coalesce(d.time, 0) <= ?')
      params.push(options.until)
    }
    if (options.memoryOnly === true) where.push('d.memory_id is not null')
    if (options.memoryOnly === false) where.push('d.memory_id is null')
    // 工作区文件也是 memory_id is null，所以"只要会话"必须显式排掉 kind='file'，
    // 否则打开 includeFiles 之后 scope=sessions 会混进文件命中。
    if (options.excludeFiles === true) where.push("d.kind != 'file'")
    const filter = where.length > 0 ? `and ${where.join(' and ')}` : ''

    const sortMode = SORTS.includes(options?.sort) ? options.sort : 'relevance'

    // 时间排序：不走重排池、不套 fieldBoost —— 用户要的就是一条时间线。
    // docs.time 字段与 docs_time 索引都已存在，这里只是把查询路径补上。
    if (sortMode !== 'relevance') {
      const timeSql = `
        select d.id, d.session_id, d.project_key, d.kind, d.label, d.seq, d.time, d.turn, d.step,
               d.tool, d.memory_id, d.scope, d.status, d.path, d.truncated, d.text,
               bm25(docs_fts) as score,
               s.title as session_title, s.cwd as session_cwd, s.origin as session_origin
        from docs_fts f
        join docs d on d.id = f.rowid
        left join sessions s on s.session_id = d.session_id
        where docs_fts match ? ${filter}
        order by d.time ${sortMode === 'time-asc' ? 'asc' : 'desc'}, d.seq asc
        limit ? offset ?
      `
      let timeRows
      try {
        timeRows = db.prepare(timeSql).all(match, ...params, limit, offset)
      } catch (error) {
        return { hits: [], total: 0, terms: parsed.terms, mode: matchMode, error: error instanceof Error ? error.message : String(error) }
      }
      const countSqlT = `
        select count(*) as n from docs_fts f join docs d on d.id = f.rowid where docs_fts match ? ${filter}
      `
      let totalT = timeRows.length
      try { totalT = Number(db.prepare(countSqlT).get(match, ...params).n ?? timeRows.length) } catch { /* 计数失败用页数兜底 */ }
      const mapped = timeRows.map(row => this.#shapeRow(row, 0))
      // 时间序下不做 #collapse：同文本在不同时间点出现正是时间线的信息，折叠会丢时刻。
      return { hits: mapped, total: totalT, shown: mapped.length, terms: parsed.terms, mode: matchMode, sort: sortMode }
    }

    // 相关度排序：**分桶取候选**，而不是单一 bm25 池取 limit*4。
    // 单一池的致命问题：若前 4N 条全是 tool_result，再好标题也进不了重排池
    // （实测 AkaneCompanionLab 命中 14536 条、前 5 全是 tool_result）。
    // 分桶保证每个"位置质量档"都有代表进入重排，标题不再被淹没。
    const BUCKETS = [
      { kinds: ['title'], take: Math.max(limit, 20) },
      { kinds: ['user', 'memory'], take: Math.max(limit, 20) },
      { kinds: ['assistant', 'goal', 'summary'], take: Math.max(limit, 20) },
      { kinds: null, take: Math.max(limit * 2, 40) },   // 其余（含 tool），参与但不占主导
    ]
    const rows = []
    const seenIds = new Set()
    try {
      for (const bucket of BUCKETS) {
        const kindFilter = bucket.kinds === null
          ? ''
          : ` and d.kind in (${bucket.kinds.map(k => `'${k}'`).join(',')})`
        const bucketSql = `
          select d.id, d.session_id, d.project_key, d.kind, d.label, d.seq, d.time, d.turn, d.step,
                 d.tool, d.memory_id, d.scope, d.status, d.path, d.truncated, d.text,
                 bm25(docs_fts) as score,
                 s.title as session_title, s.cwd as session_cwd, s.origin as session_origin
          from docs_fts f
          join docs d on d.id = f.rowid
          left join sessions s on s.session_id = d.session_id
          where docs_fts match ? ${filter}${kindFilter}
          order by score
          limit ?
        `
        for (const row of db.prepare(bucketSql).all(match, ...params, bucket.take)) {
          const id = Number(row.id)
          if (seenIds.has(id)) continue
          seenIds.add(id)
          rows.push(row)
        }
      }
    } catch (error) {
      return { hits: [], total: 0, terms: parsed.terms, mode: matchMode, error: error instanceof Error ? error.message : String(error) }
    }

    const countSql = `
      select count(*) as n
      from docs_fts f
      join docs d on d.id = f.rowid
      left join sessions s on s.session_id = d.session_id
      where docs_fts match ? ${filter}
    `
    let total = rows.length
    try {
      total = Number(db.prepare(countSql).get(match, ...params).n ?? rows.length)
    } catch {
      // 计数失败时用当前页数量兜底，不影响结果可用性。
    }

    const now = Date.now()
    const ranked = []
    for (const row of rows) {
      const shaped = this.#shapeRow(row, now)
      // 加权求和而非单一乘法：位置档位（数量级）+ 归一化 bm25 + 时间衰减。
      // bm25 原始值是负的（越小越相关），归一化到 0..1 后作为「同档内」的细排依据，
      // 不再让它跨越档位 —— 这正是旧实现被 tool_result 淹没的根因。
      const boost = FIELD_BOOST[String(row.kind)] ?? 0
      const rawScore = Number(row.score ?? 0)
      const normBm25 = 1 / (1 + Math.abs(rawScore))          // 0..1，越大越相关
      const timeDecay = shaped.time === null ? 0 : 1 / (1 + Math.max(0, now - shaped.time) / 2_592_000_000)
      shaped.score = boost + normBm25 * 5 + timeDecay * 3
      ranked.push(shaped)
    }
    ranked.sort((a, b) => b.score - a.score)
    const deduped = this.#collapse(ranked)
    return {
      hits: deduped.slice(0, limit),
      // total 是"命中条数"，与去重后的列表长度不同：用户要的是"到底有多少条相关记录"，
      // 而不是"去掉重复后还剩几条"，所以这里报原始命中数，另给 shown 说明实际列出多少。
      total,
      shown: deduped.length,
      terms: parsed.terms,
      mode: matchMode,
      // 三条 return 路径（relevance / time-desc / time-asc）都必须显式带上实际
      // 生效的 sort（2026-11-06 实测：relevance 分支漏了这个字段，
      // 调用方拿到 sort=undefined，无法区分"默认相关度"与"参数没被识别"）。
      sort: sortMode,
    }
  }

  /**
   * 同一段文本在日志里出现多次是常态：`agent/inbox/spliced` 会把同一条用户消息
   * 再记一遍（同一会话内 inject 与 user 文本相同），子 agent 会话还会继承父会话前缀。
   * 这些重复命中会把"前 20 条"整个占满，用户看到一堆一模一样的行。
   *
   * 去重键是「同会话 + 同文本前 200 字」：保留得分最高的一条，并在其
   * `alsoAt` 上记下被折叠的其它位置（用户仍能看到"在别处也出现过"）。
   * 不同会话的相同文本**不合并**——那通常正是用户想对比的两处上下文。
   */
  /**
   * 把一行 SQL 结果映射成统一的 hit 形状。
   * 两条路径（相关度/时间序）共用，避免字段漏映射（R73：加字段先数清几条 return）。
   * @param {object} row - SQL 行
   * @param {number} now - 打分基准时刻（时间序路径传 0，不用打分）
   */
  /**
   * 一条命中该显示什么会话名。
   * 优先用库里的 session_title；为空或是纯路径时派生一个可读标签。
   * @param {object} row - SQL 行
   * @returns {string|null}
   */
  #displayTitle(row) {
    const raw = row.session_title === null || row.session_title === undefined ? null : String(row.session_title)
    if (raw !== null && raw.trim() !== '') {
      const derived = deriveReadableTitle({ title: raw, firstUserText: null, cwd: row.session_cwd, createdAt: row.time })
      // 库里标题够用就用库里的（避免把好好的标题改掉）
      if (derived.source === 'title') return derived.label
    }
    const derived = deriveReadableTitle({
      title: null,
      // title 文档的 text 就是会话的标题原文 —— 比 cwd/时间更能说明"这是哪个会话"
      titleDocText: row.kind === 'title' ? row.text : null,
      firstUserText: row.kind === 'user' ? row.text : null,   // 用户消息行可直接当标题源
      cwd: row.session_cwd,
      createdAt: row.time,
    })
    // cwd 也空时，只靠时间戳无法辨认 ⇒ 补会话短码，保证"每条都能区分"
    if (derived.source === 'cwd-time' && (row.session_cwd === null || row.session_cwd === undefined)) {
      const shortId = String(row.session_id ?? '').replace(/^session-/, '').slice(0, 6)
      // memory 行没有 session_id：不要拼空的短码，否则会出现「10-08 07:26 · 」这种尾巴
      return shortId === '' ? derived.label : `${derived.label} · ${shortId}`
    }
    return derived.label
  }

  #shapeRow(row, now) {
    return {
      id: Number(row.id),
      sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
      // 标题兜底：45.7% 的会话没有 title（234/512），空标题在结果里无法辨认。
      // 这里只派生**展示名**，绝不写回数据库、绝不改会话日志。
      sessionTitle: this.#displayTitle(row),
      cwd: row.session_cwd === null || row.session_cwd === undefined ? null : String(row.session_cwd),
      origin: row.session_origin === null || row.session_origin === undefined ? null : String(row.session_origin),
      projectKey: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
      kind: String(row.kind),
      label: row.label === null || row.label === undefined ? null : String(row.label),
      seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
      time: row.time === null || row.time === undefined ? null : Number(row.time),
      turn: row.turn === null || row.turn === undefined ? null : Number(row.turn),
      step: row.step === null || row.step === undefined ? null : Number(row.step),
      tool: row.tool === null || row.tool === undefined ? null : String(row.tool),
      memoryId: row.memory_id === null || row.memory_id === undefined ? null : String(row.memory_id),
      scope: row.scope === null || row.scope === undefined ? null : String(row.scope),
      status: row.status === null || row.status === undefined ? null : String(row.status),
      path: row.path === null || row.path === undefined ? null : String(row.path),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? ''),
      score: 0,
      alsoAt: [],
    }
  }

  #collapse(rows) {
    const kept = []
    const byKey = new Map()
    for (const row of rows) {
      const key = `${row.sessionId ?? ''}\u0000${row.text.slice(0, 200)}`
      const previous = byKey.get(key)
      if (previous === undefined) {
        byKey.set(key, row)
        kept.push(row)
        continue
      }
      // 同一处内容：优先保留"更权威"的种类（用户消息 > 注入回显 > 工具结果）。
      const better = (KIND_WEIGHT[row.kind] ?? 0.9) > (KIND_WEIGHT[previous.kind] ?? 0.9)
      if (better) {
        previous.alsoAt.push({ id: previous.id, kind: previous.kind, seq: previous.seq })
        byKey.set(key, row)
        const at = kept.indexOf(previous)
        if (at >= 0) kept[at] = row
        row.alsoAt.push(...previous.alsoAt)
      } else {
        previous.alsoAt.push({ id: row.id, kind: row.kind, seq: row.seq })
      }
    }
    return kept
  }

  /** 按会话 + seq 邻域取文档（结果详情里的上下文）。 */
  context(sessionId, seq, radius = 3) {
    const db = this.open()
    const rows = db.prepare(`
      select id, kind, label, seq, time, turn, step, tool, truncated, text
      from docs
      where session_id = ? and seq is not null and seq between ? and ?
      order by seq
    `).all(sessionId, Number(seq) - radius, Number(seq) + radius)
    return rows.map(row => ({
      id: Number(row.id),
      kind: String(row.kind),
      label: row.label === null || row.label === undefined ? null : String(row.label),
      seq: Number(row.seq),
      time: row.time === null || row.time === undefined ? null : Number(row.time),
      turn: row.turn === null || row.turn === undefined ? null : Number(row.turn),
      step: row.step === null || row.step === undefined ? null : Number(row.step),
      tool: row.tool === null || row.tool === undefined ? null : String(row.tool),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? ''),
    }))
  }

  /** 取一条文档全文（结果展开用）。 */
  doc(id) {
    const row = this.open().prepare('select * from docs where id = ?').get(id)
    if (row === undefined) return undefined
    return {
      id: Number(row.id),
      sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
      kind: String(row.kind),
      label: row.label === null || row.label === undefined ? null : String(row.label),
      seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
      time: row.time === null || row.time === undefined ? null : Number(row.time),
      turn: row.turn === null || row.turn === undefined ? null : Number(row.turn),
      step: row.step === null || row.step === undefined ? null : Number(row.step),
      tool: row.tool === null || row.tool === undefined ? null : String(row.tool),
      memoryId: row.memory_id === null || row.memory_id === undefined ? null : String(row.memory_id),
      path: row.path === null || row.path === undefined ? null : String(row.path),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? ''),
    }
  }
}
