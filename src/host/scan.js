/**
 * dsh-search · 语料扫描
 *
 * 三类语料，各自一个扫描器，都只负责\"把原文变成文档流\"，不碰索引：
 *   1. 会话日志  $DSH_HOME/sessions/<项目键>/<会话段>/session.jsonl[.zstd]
 *   2. 长期记忆  $DSH_HOME 下 memgas 的 project-… 目录里 memories 的 m_… .md
 *   3. 工作区文件（可选，配置里显式给出根目录才启用）
 *
 * 会话日志支持**增量**：帧是独立可解压的，因此记住\"已消费到哪个字节\"就能
 * 只解压新追加的帧；文件变小（被重写/压缩）才退回全量重扫。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { extract } from '../core/extract.js'
import { decodeFrame, decodeTornFrame, scanFrames } from './zstd.js'

/** 会话日志文件名（zstd 与明文两种）。 */
function logFileNames() {
  // ★ 2026-11-08 修复：DSH 0.2.x 起会话日志改名成 `session.v4.jsonl.zstd`。
  // 旧列表只列了 `session.jsonl.zstd` / `session.jsonl`，于是**新格式会话从来没被索引过**：
  // 实测磁盘上 session.jsonl.zstd 280 个（8-9 月的旧会话），
  // session.v4.jsonl.zstd 353 个（10-11 月的新会话，含当前在跑的会话）——后者一个都没进索引，
  // 导致"按时间排序看到的最新内容停在 2026-10-06"。
  //
  // 顺序即优先级：v4 在前（当前在用的格式），旧名在后（兼容历史）。
  return ['session.v4.jsonl.zstd', 'session.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']
}

/** 目录名 → 会话 id：段名可能带也可能不带 `session-` 前缀。 */
export function canonicalSessionId(segment) {
  return segment.startsWith('session-') ? segment : `session-${segment}`
}

/** 逐行解析 JSONL 文本；坏行计入 malformed 而不是抛错（日志可能含半行）。 */
export function parseLines(text, onRecord, stats) {
  let cursor = 0
  for (;;) {
    const at = text.indexOf('\n', cursor)
    if (at < 0) break
    const line = text.slice(cursor, at)
    cursor = at + 1
    if (line === '' || line === '\r') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      if (stats !== undefined) stats.malformed += 1
      continue
    }
    onRecord(record)
  }
  return cursor
}

/**
 * 扫描单个会话目录。
 * @param dir 会话目录绝对路径
 * @param projectKey 项目键目录名
 * @param state 已索引状态 { size, byteOffset, docs } 或 undefined（首次）
 * @param sink 回调 { onHeader(h), onTitle(t), onDoc(d) }
 * @returns 扫描统计与新的游标状态
 */
export function scanSessionDir(dir, projectKey, state, sink, limits = {}) {
  const stats = { docs: 0, malformed: 0, files: 0, reset: false, bytes: 0, nextOffset: 0, size: 0, lastTime: undefined }
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return { ...stats, missing: true }
  }
  const name = logFileNames().find(candidate => names.includes(candidate))
  if (name === undefined) return { ...stats, missing: true }
  // 把实际文件名带回上层：同一会话目录里可能同时存在
  // `session.jsonl.zstd`（旧，9347 行）与 `session.v4.jsonl.zstd`（新，1087 行，去重投影），
  // 两者游标语义不同，**必须分开记**，否则一个的 offset 会覆盖另一个（实测 21 个会话冲突）。
  stats.logName = name
  const path = join(dir, name)
  let stat
  try {
    stat = statSync(path)
  } catch {
    return { ...stats, missing: true }
  }
  stats.files = 1
  stats.size = stat.size

  const useFrames = name.endsWith('.zstd')

  // 文件没长过：zstd 看字节游标，明文看 size。直接返回"未变化"，
  // 既不重扫、也不让上层把"本次 0 条文档"误判成"该会话已无内容"而误删索引。
  const unchanged = state !== undefined
    && state.docs > 0
    && (useFrames ? stat.size === state.byteOffset : stat.size === state.size)
  if (unchanged) {
    return { ...stats, docs: 0, nextOffset: state.byteOffset, unchanged: true }
  }

  // 增量还是全量：只有"变大了"才可能续读；变小或没记录过游标就全量重来。
  const incremental = state !== undefined
    && Number.isFinite(state.byteOffset)
    && state.byteOffset > 0
    && stat.size >= state.byteOffset
    && useFrames

  if (!incremental && state !== undefined && state.docs > 0) stats.reset = true

  let buffer
  try {
    buffer = readFileSync(path)
  } catch {
    return { ...stats, missing: true }
  }

  const sessionId = canonicalSessionId(dir.split('/').pop() ?? '')
  const ctx = { sessionId, projectKey }
  /** 解码起点（绝对字节偏移）。0 = 全量重扫。 */
  let from = incremental ? state.byteOffset : 0

  let scan
  if (useFrames) {
    try {
      // scanFrames 收到的偏移相对传入的子缓冲，因此下面解码时要加回 from。
      scan = scanFrames(buffer.subarray(from))
    } catch {
      // 游标不再落在帧边界（文件被重写/人工改坏）→ 退回全量重扫一次；
      // 全量仍失败才放弃本文件，不影响其它会话。
      if (from === 0) return { ...stats, corrupt: true }
      from = 0
      stats.reset = true
      try {
        scan = scanFrames(buffer)
      } catch {
        return { ...stats, corrupt: true }
      }
    }
  }

  let consumed = from
  let pieces = ''
  if (useFrames) {
    for (const range of scan.frames) {
      const absolute = [from + range[0], from + range[1]]
      let text
      try {
        text = decodeFrame(buffer, absolute)
      } catch {
        stats.malformed += 1
        continue
      }
      stats.bytes += text.length
      pieces += text
      consumed = absolute[1]
    }
    if (scan.tornStart !== undefined) {
      // 半帧（活会话正在追加）：解出已有部分但不推进游标，下一轮从该帧重新读。
      const partial = decodeTornFrame(buffer, from + scan.tornStart)
      if (partial !== '') {
        stats.bytes += partial.length
        pieces += partial
      }
    }
  } else {
    // 明文 JSONL：整文件一次读完，游标只记 size 用于判断是否需要重扫。
    pieces = buffer.toString('utf8')
    stats.bytes += pieces.length
    consumed = buffer.length
  }

  stats.nextOffset = useFrames ? consumed : 0

  // 扫描器是"逐会话"顺序执行的，因此可以在回调上补会话上下文：
  // 索引器需要知道每条文档属于哪个会话，而 extract() 本身是纯函数、不该持有会话状态。
  parseLines(pieces, record => {
    const result = extract(record, ctx)
    if (result.header !== undefined) sink.onHeader({ ...result.header, sessionId, projectKey })
    if (result.title !== undefined) sink.onTitle({ sessionId, projectKey, title: result.title, seq: null, time: null })
    for (const doc of result.docs) {
      sink.onDoc({ ...doc, sessionId, projectKey })
      stats.docs += 1
      if (Number.isFinite(doc.time) && (stats.lastTime === undefined || doc.time > stats.lastTime)) {
        stats.lastTime = doc.time
      }
    }
  }, stats)

  // cursorKey：会话 id + 实际日志文件名。
  // 同一会话目录可能同时存在 `session.jsonl.zstd`（旧格式，9347 行）与
  // `session.v4.jsonl.zstd`（新格式，1087 行去重投影），二者游标语义不同，
  // 必须分开记，否则一个的 byteOffset 会覆盖另一个（实测 21 个会话出现双份）。
  stats.cursorKey = `${sessionId}\u0000${name ?? ''}`
  stats.logName = name ?? ''
  return stats
}

/**
 * 扫描全部会话目录。
 * @param root sessions 根目录
 * @param known 已知文件状态 Map<会话id, {byteOffset, size, docs}>
 * @param sink 文档回调集合
 */
export function scanSessions(root, known, sink) {
  const totals = { sessions: 0, docs: 0, malformed: 0, corrupt: 0, reset: 0, missing: 0, bytes: 0, unchanged: 0 }
  let projects
  try {
    projects = readdirSync(root)
  } catch {
    return totals
  }
  for (const projectKey of projects) {
    const projectDir = join(root, projectKey)
    let stat
    try {
      stat = statSync(projectDir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    let segments
    try {
      segments = readdirSync(projectDir)
    } catch {
      continue
    }
    for (const segment of segments) {
      const dir = join(projectDir, segment)
      let dirStat
      try {
        dirStat = statSync(dir)
      } catch {
        continue
      }
      if (!dirStat.isDirectory()) continue
      const sessionId = canonicalSessionId(segment)
      // 游标按「会话 id + 文件名」查：先看 v4，再看旧名（与 logFileNames 的顺序一致）。
      // 只要其中任一格式有游标，就用那份；两个都第一次扫时 state 为 undefined。
      let state
      for (const candidate of logFileNames()) {
        const hit = known.get(`${sessionId}\u0000${candidate}`)
        if (hit !== undefined) { state = hit; break }
      }
      totals.sessions += 1
      const result = scanSessionDir(dir, projectKey, state, sink)
      if (result.missing === true) {
        totals.missing += 1
        continue
      }
      if (result.corrupt === true) {
        totals.corrupt += 1
        continue
      }
      if (result.reset === true) totals.reset += 1
      if (result.unchanged === true) totals.unchanged += 1
      totals.docs += result.docs
      totals.malformed += result.malformed
      totals.bytes += result.bytes
      sink.onFile({
        sessionId,
        // ★ 2026-11-10 修复：cursorKey **必须**带下去。
        // 上一版在 saveFileState 里用了 `state.cursorKey ?? state.sessionId`，
        // 但这里从来没传 cursorKey ⇒ 全部回退成裸 sessionId；
        // 而下面 scanSessions 查 known 用的是 `${sessionId}\u0000${filename}` ⇒
        // **永远查不到游标** ⇒ unchanged 恒不成立 ⇒ 每次全量重扫 ⇒
        // writeBatch 是纯 insert（docs 表无唯一约束）⇒ 文档无限重复。
        // 实测后果：docs 从 39 万涨到 **2667 万**，index.sqlite 涨到 **68GB**，
        // 磁盘被写满（100%），微信被系统强制退出、工具返回 ENOSPC。
        cursorKey: result.cursorKey,
        projectKey,
        dir,
        size: result.size,
        byteOffset: result.nextOffset,
        docs: result.docs,
        reset: result.reset === true,
        unchanged: result.unchanged === true,
        lastTime: result.lastTime,
      })
    }
  }
  return totals
}

/**
 * 扫描长期记忆（memgas）。每个 m_*.md 是一个带 YAML 头的记忆文件，
 * 正文是 Markdown；索引\"正文 + 关键头部字段\"，并保留 id 便于溯源。
 */
export function scanMemories(root, sink) {
  const totals = { files: 0, docs: 0 }
  let projects
  try {
    projects = readdirSync(root)
  } catch {
    return totals
  }
  for (const project of projects) {
    const memoriesDir = join(root, project, 'memories')
    let entries
    try {
      entries = readdirSync(memoriesDir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue
      const path = join(memoriesDir, entry)
      let raw
      try {
        raw = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      totals.files += 1
      const id = entry.replace(/\.md$/, '')
      const { meta, body } = splitFrontMatter(raw)
      const text = body.trim()
      if (text === '') continue
      sink.onDoc({
        kind: 'memory',
        label: `长期记忆 · ${typeof meta.kind === 'string' ? meta.kind : 'note'}`,
        text,
        memoryId: id,
        scope: typeof meta.scope === 'string' ? meta.scope : project,
        status: typeof meta.status === 'string' ? meta.status : 'active',
        createdAt: Number.isFinite(meta.created_at) ? meta.created_at : null,
        path,
      })
      totals.docs += 1
    }
  }
  return totals
}

/** 拆分 Markdown 前置的 YAML 头（只做浅层 key: value 解析，够用且不引依赖）。 */
export function splitFrontMatter(raw) {
  const meta = {}
  if (typeof raw !== 'string' || !raw.startsWith('---')) return { meta, body: raw }
  const end = raw.indexOf('\n---', 3)
  if (end < 0) return { meta, body: raw }
  const head = raw.slice(3, end)
  const body = raw.slice(end + 4)
  for (const line of head.split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    if (value.startsWith('\"') && value.endsWith('\"') && value.length >= 2) value = value.slice(1, -1)
    if (value === 'null') value = null
    else if (/^-?\d+$/.test(value)) value = Number(value)
    else if (/^-?\d+\.\d+$/.test(value)) value = Number(value)
    meta[key] = value
  }
  return { meta, body }
}