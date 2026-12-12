// src/host/query-worker.js
import { parentPort, workerData } from "node:worker_threads";

// src/host/index-db.js
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// src/core/tokenize.js
var CJK_GLOBAL = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
var NON_TOKEN = /[^A-Za-z0-9_\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;
var MULTI_SPACE = / +/g;
function tokenize(text) {
  if (typeof text !== "string" || text === "") return "";
  const spaced = text.replace(CJK_GLOBAL, " $& ");
  const split = spaced.replace(NON_TOKEN, " ").replace(MULTI_SPACE, " ").trim();
  return split;
}

// src/core/query.js
var CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
var WORD_CHAR = /[A-Za-z0-9_]/;
function makeGroup(text, negated = false, prefix = false) {
  const cjk = [...text].some((ch) => CJK_CHAR.test(ch));
  return { text, cjk, negated, prefix };
}
function parseQuery(raw) {
  const text = typeof raw === "string" ? raw : "";
  const groups = [];
  let i = 0;
  let negated = false;
  let current = "";
  let currentCjk = false;
  let inQuotes = false;
  const flush = () => {
    if (current === "") return;
    groups.push(makeGroup(current, negated));
    current = "";
    negated = false;
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false;
        if (current !== "") groups.push(makeGroup(current, negated, false));
        current = "";
        negated = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      flush();
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === "-" && current === "" && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      negated = true;
      i += 1;
      continue;
    }
    const isCjk = CJK_CHAR.test(ch);
    const isWord = WORD_CHAR.test(ch);
    if (!isCjk && !isWord) {
      flush();
      i += 1;
      continue;
    }
    if (current === "") {
      currentCjk = isCjk;
      current = ch;
    } else if (isCjk === currentCjk) {
      current += ch;
    } else {
      flush();
      currentCjk = isCjk;
      current = ch;
    }
    i += 1;
  }
  if (inQuotes && current !== "") groups.push(makeGroup(current, negated, false));
  else flush();
  const terms = [];
  const seen = /* @__PURE__ */ new Set();
  for (const group of groups) {
    if (group.negated) continue;
    if (seen.has(group.text)) continue;
    seen.add(group.text);
    terms.push(group.text);
  }
  if (groups.length === 0) return { groups, terms, error: "empty-query" };
  if (groups.every((group) => group.negated)) return { groups, terms, error: "only-negative" };
  return { groups, terms, error: void 0 };
}
function literal(term) {
  return `"${term.replace(/"/g, '""')}"`;
}
function phraseLiteral(text) {
  const tokens = tokenize(text);
  return tokens === "" ? literal(text) : literal(tokens);
}
function groupExpr(group, mode) {
  const chars = [...group.text];
  if (chars.length === 0) return "";
  if (group.cjk) {
    const body2 = phraseLiteral(group.text);
    if (chars.length === 1 && mode === "prefix") return `${body2}*`;
    return body2;
  }
  const body = literal(group.text);
  if (mode === "prefix" || group.prefix) return `${body}*`;
  return body;
}
function buildMatch(groups, mode = "all") {
  if (!Array.isArray(groups) || groups.length === 0) return "";
  if (mode === "phrase") {
    const whole = groups.filter((g) => !g.negated).map((g) => g.text).join(" ").trim();
    if (whole === "") return "";
    return phraseLiteral(whole);
  }
  const positive = [];
  const negative = [];
  groups.forEach((group, index2) => {
    const last = index2 === groups.length - 1;
    const expr = groupExpr(group, mode === "prefix" && last ? "prefix" : "all");
    if (expr === "") return;
    if (group.negated) negative.push(expr);
    else positive.push(expr);
  });
  if (positive.length === 0 && negative.length === 0) return "";
  const joiner = mode === "any" ? " OR " : " AND ";
  const head = positive.length > 0 ? positive.join(joiner) : "";
  const tail = negative.map((expr) => `NOT ${expr}`).join(" ");
  if (head === "") return tail === "" ? "" : "";
  return tail === "" ? head : `(${head}) ${tail}`;
}

// src/host/derive-title.js
var PATH_ANY = /(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？（）]*/gu;
var PATH_LEAD = /^(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？]*/u;
var SENTENCE_END = /[。！？!?\n]/u;
function stripLeadingPath(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  let stripped = s.replace(/[`'"*]+/g, " ").replace(PATH_ANY, " ");
  stripped = stripped.replace(/^[。，、；：:!！?？\s]+/u, "").replace(/\s{2,}/g, " ").trim();
  if (/^(你在|您好?|项目在|见|看|读|于|at|in)$/u.test(stripped)) return "";
  stripped = stripped.replace(/^[（(【\[「『]\s*/u, "").replace(/^(?:你在|您好?|项目在|见|看|读|于)\s*[（(]/u, "").replace(/\s*[，、；]/gu, "\uFF0C").replace(/(\s*[）)】\]」』])\s*/gu, "$1").trim();
  if (stripped === "") return s;
  return stripped === "" ? s : stripped;
}
function clipByChars(text, maxChars) {
  const s = String(text ?? "").trim();
  if (s === "") return "";
  const firstSentence = s.split(SENTENCE_END)[0] ?? s;
  const base = (firstSentence.trim() === "" ? s : firstSentence).trim();
  if ([...base].length <= maxChars) return base;
  return [...base].slice(0, maxChars).join("").trimEnd() + "\u2026";
}
function isFragmentText(t) {
  const s = String(t ?? "").trim();
  const core = s.replace(/^[`'"*\-\s]+/, "").trim();
  if (core === "") return true;
  if (/^[*`]/u.test(s) && [...s].length <= 12) return true;
  const withoutPath = s.replace(/[`'"*]+/g, " ").replace(/(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？（）]*/gu, " ").replace(/[`'"*\-、，,：:\s]+/gu, " ").trim();
  if ([...withoutPath.replace(/\s+/g, "")].length <= 3) return true;
  if ([...s].length <= 3 && /^(你好|您好|在吗|收到|ok|hi|hello)$/iu.test(s)) return true;
  return false;
}
function deriveReadableTitle(input, maxChars = 28) {
  const title = typeof input?.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
  const isFragment = (t) => {
    const core = t.replace(/^[`'"*\-\s]+/, "").trim();
    if (core === "") return true;
    if (/^[*`]/u.test(t.trim()) && [...t].length <= 12) return true;
    const withoutPath = t.replace(/`?[~\/][^`\s]*`?/gu, " ").replace(/[`'"*\-、，,：:\s]+/gu, " ").trim();
    if ([...withoutPath].length <= 3) return true;
    if ([...t.trim()].length <= 3 && /^(你好|您好|在吗|收到|ok|hi|hello)$/iu.test(t.trim())) return true;
    return false;
  };
  const titleDocText = typeof input?.titleDocText === "string" ? input.titleDocText : "";
  if (titleDocText !== "" && !isFragmentText(titleDocText)) {
    const t = clipByChars(stripLeadingPath(titleDocText), maxChars);
    if (t !== "") return { label: t, source: "title-doc" };
  }
  if (title !== "") {
    const afterStrip = stripLeadingPath(title);
    const originalLen = [...title].length;
    if (afterStrip !== "" && !PATH_LEAD.test(afterStrip) && !isFragmentText(title) && !isFragmentText(afterStrip) && [...afterStrip].length >= Math.min(4, Math.floor(originalLen / 2))) {
      return { label: clipByChars(afterStrip, maxChars), source: "title" };
    }
  }
  let first = "";
  if (typeof input?.firstUserText === "string") {
    const strippedFirst = stripLeadingPath(input.firstUserText);
    if (strippedFirst !== "" && !PATH_LEAD.test(strippedFirst) && !isFragmentText(strippedFirst)) {
      first = clipByChars(strippedFirst, maxChars);
    }
  }
  if (first !== "") return { label: first, source: "first-user" };
  const cwd = typeof input?.cwd === "string" ? input.cwd.replace(/\/+$/, "") : "";
  const base = cwd === "" ? "" : cwd.split("/").filter(Boolean).pop() ?? "";
  const when = Number.isFinite(input?.createdAt) ? new Date(Number(input.createdAt)).toISOString().slice(5, 16).replace("T", " ") : "";
  const fallback = [base, when].filter(Boolean).join(" \xB7 ") || "\u672A\u547D\u540D\u4F1A\u8BDD";
  return { label: fallback, source: "cwd-time" };
}

// src/host/index-db.js
var SCHEMA_VERSION = 2;
var FIELD_BOOST = {
  title: 100,
  user: 30,
  goal: 12,
  summary: 12,
  assistant: 12,
  memory: 18,
  // 记忆摘要：比正文重要，但绝不能压过标题（title=100）
  todo: 4,
  command: 4,
  command_result: 2,
  approval: 4,
  reasoning: 4,
  file: 8,
  tool_call: 1,
  tool_result: -40,
  // 日志/diff/文件列表：即使出现一万次也压不过标题一次
  inject: -20,
  defend: -20
};
var KIND_WEIGHT = FIELD_BOOST;
var SORTS = ["relevance", "time-desc", "time-asc"];
var INSERT_BATCH = 2e3;
var SearchIndex = class {
  /**
   * @param dbPath 索引库绝对路径
   */
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
    this.txDepth = 0;
  }
  /** 打开（必要时创建）索引库并确保 schema 就绪。 */
  open() {
    if (this.db !== null) return this.db;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec("pragma journal_mode = wal");
    db.exec("pragma synchronous = normal");
    db.exec("pragma temp_store = memory");
    this.db = db;
    this.#ensureSchema();
    return db;
  }
  /** 关闭索引库（幂等）。 */
  close() {
    if (this.db === null) return;
    try {
      this.db.close();
    } catch {
    }
    this.db = null;
  }
  #ensureSchema() {
    const db = this.db;
    const versionRow = (() => {
      try {
        const row = db.prepare("select value from meta where key = ?").get("schema_version");
        return row === void 0 ? 0 : Number(row.value);
      } catch {
        return -1;
      }
    })();
    if (versionRow === SCHEMA_VERSION) return;
    db.exec("drop table if exists docs_fts");
    db.exec("drop table if exists docs");
    db.exec("drop table if exists files");
    db.exec("drop table if exists sessions");
    db.exec("drop table if exists meta");
    db.exec(`
      create table meta (key text primary key, value text)
    `);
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
    `);
    db.exec(`
      create virtual table docs_fts using fts5(
        tok,
        content='',
        contentless_delete=1,
        tokenize="unicode61 remove_diacritics 2"
      )
    `);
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
    `);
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
    `);
    db.exec("create index docs_session on docs(session_id)");
    db.exec("create index docs_kind on docs(kind)");
    db.exec("create index docs_time on docs(time)");
    db.exec("create index docs_memory on docs(memory_id)");
    db.exec(`create unique index docs_unique_seq on docs(session_id, kind, seq)
             where seq is not null and session_id is not null`);
    db.exec(`create unique index docs_unique_memory on docs(memory_id) where memory_id is not null`);
    db.prepare("insert into meta(key, value) values(?, ?)").run("schema_version", String(SCHEMA_VERSION));
    db.prepare("insert into meta(key, value) values(?, ?)").run("built_at", String(Date.now()));
  }
  /** 某个会话当前真实存在的文档条数（重扫后即为新值，天然自洽）。 */
  countDocs(sessionId) {
    const row = this.open().prepare("select count(*) as n from docs where session_id = ?").get(sessionId);
    return Number(row?.n ?? 0);
  }
  /** 已索引会话文件的游标状态：Map<sessionId, {byteOffset, size, docs}>。 */
  fileStates() {
    const map = /* @__PURE__ */ new Map();
    const rows = this.open().prepare("select session_id, byte_offset, size, docs from files").all();
    for (const row of rows) {
      map.set(String(row.session_id), {
        byteOffset: Number(row.byte_offset ?? 0),
        size: Number(row.size ?? 0),
        docs: Number(row.docs ?? 0)
      });
    }
    return map;
  }
  /** 会话元数据（标题/工作目录等）由扫描器在索引时写入。 */
  upsertSession(meta) {
    const db = this.open();
    const existing = db.prepare("select session_id, title, cwd, created_at, parent_session, origin, agent_preset, delegation_depth, docs, last_time from sessions where session_id = ?").get(meta.sessionId);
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
      updatedAt: Date.now()
    };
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
      merged.sessionId,
      merged.projectKey,
      merged.title,
      merged.cwd,
      merged.createdAt,
      merged.parentSession,
      merged.origin,
      merged.agentPreset,
      merged.delegationDepth,
      merged.docs,
      merged.lastTime,
      merged.updatedAt
    );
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
      state.projectKey,
      state.dir,
      state.size,
      state.byteOffset,
      state.docs,
      Date.now()
    );
  }
  /** 删除某个会话的全部文档（重扫前清理）。 */
  deleteSession(sessionId) {
    const db = this.open();
    const ids = db.prepare("select id from docs where session_id = ?").all(sessionId);
    const delFts = db.prepare("delete from docs_fts where rowid = ?");
    for (const row of ids) delFts.run(row.id);
    db.prepare("delete from docs where session_id = ?").run(sessionId);
  }
  /** 删除某个记忆的全部文档。 */
  deleteMemory(memoryId) {
    const db = this.open();
    const ids = db.prepare("select id from docs where memory_id = ?").all(memoryId);
    const delFts = db.prepare("delete from docs_fts where rowid = ?");
    for (const row of ids) delFts.run(row.id);
    db.prepare("delete from docs where memory_id = ?").run(memoryId);
  }
  /** 清空会话/记忆语料（不动 schema）；工作区文件语料单独清。 */
  clearCorpus(kinds) {
    const db = this.open();
    const list = Array.isArray(kinds) ? kinds : ["session", "memory"];
    for (const kind of list) {
      const ids = kind === "memory" ? db.prepare("select id from docs where memory_id is not null").all() : db.prepare("select id from docs where kind != ? and memory_id is null").all("memory");
      const delFts = db.prepare("delete from docs_fts where rowid = ?");
      for (const row of ids) delFts.run(row.id);
      if (kind === "memory") db.exec("delete from docs where memory_id is not null");
      else db.prepare("delete from docs where kind != ? and memory_id is null").run("memory");
    }
  }
  /** 全库清空（保留 schema 与 meta）。 */
  reset() {
    const db = this.open();
    db.exec("delete from docs_fts");
    db.exec("delete from docs");
    db.exec("delete from files");
    db.exec("delete from sessions");
    db.prepare("update meta set value = ? where key = ?").run(String(Date.now()), "built_at");
  }
  /** 提交一批文档（自动分批事务）。 */
  writeBatch(docs) {
    if (!Array.isArray(docs) || docs.length === 0) return 0;
    const db = this.open();
    const findOldBySeq = db.prepare(
      `select id from docs where session_id = ? and kind = ? and seq = ? limit 1`
    );
    const findOldByMemory = db.prepare(
      `select id from docs where memory_id = ? limit 1`
    );
    const delOldDocs = db.prepare("delete from docs where id = ?");
    const delOldFts = db.prepare("delete from docs_fts where rowid = ?");
    const insDoc = db.prepare(`
      insert into docs(session_id, project_key, kind, label, seq, time, turn, step, tool, memory_id, scope, status, path, truncated, text)
      values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = db.prepare("insert into docs_fts(rowid, tok) values(?, ?)");
    let written = 0;
    let i = 0;
    while (i < docs.length) {
      const slice = docs.slice(i, i + INSERT_BATCH);
      i += INSERT_BATCH;
      db.exec("begin");
      try {
        for (const doc of slice) {
          let old;
          if (doc.memoryId) old = findOldByMemory.get(doc.memoryId);
          else if (doc.sessionId && doc.seq !== null && doc.seq !== void 0) {
            old = findOldBySeq.get(doc.sessionId, doc.kind, doc.seq);
          }
          if (old !== void 0) {
            delOldFts.run(Number(old.id));
            delOldDocs.run(Number(old.id));
          }
          const info = insDoc.run(
            doc.sessionId ?? null,
            doc.projectKey ?? null,
            doc.kind,
            doc.label ?? null,
            doc.seq ?? null,
            doc.time ?? null,
            doc.turn ?? null,
            doc.step ?? null,
            doc.tool ?? null,
            doc.memoryId ?? null,
            doc.scope ?? null,
            doc.status ?? null,
            doc.path ?? null,
            doc.truncated ? 1 : 0,
            doc.text ?? ""
          );
          const id = Number(info.lastInsertRowid);
          const tok = tokenize(`${doc.label ?? ""} ${doc.text ?? ""}`);
          if (tok !== "") insFts.run(id, tok);
          written += 1;
        }
        db.exec("commit");
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
        }
        throw error;
      }
    }
    this.touch();
    return written;
  }
  /** 记下"索引内容最后更新于"。写入是唯一会改变内容的事件，所以由写入方调用。 */
  touch() {
    this.open().prepare(`
      insert into meta(key, value) values('refreshed_at', ?)
      on conflict(key) do update set value = excluded.value
    `).run(String(Date.now()));
  }
  /** 运行一次 checkpoint，把 WAL 落到主库（空闲时调用，避免 WAL 无限增长）。 */
  checkpoint() {
    try {
      this.open().exec("pragma wal_checkpoint(truncate)");
    } catch {
    }
  }
  /** 索引统计：文档数、会话数、种类分布、库体积。 */
  stats() {
    const db = this.open();
    const docs = Number(db.prepare("select count(*) as n from docs").get().n ?? 0);
    const sessions = Number(db.prepare("select count(*) as n from sessions").get().n ?? 0);
    const memories = Number(db.prepare("select count(*) as n from docs where memory_id is not null").get().n ?? 0);
    const byKind = db.prepare("select kind, count(*) as n from docs group by kind order by n desc").all();
    const last = db.prepare("select max(time) as t from docs").get();
    const builtAt = db.prepare("select value from meta where key = ?").get("built_at");
    const refreshedAt = db.prepare("select value from meta where key = ?").get("refreshed_at");
    return {
      docs,
      sessions,
      memories,
      byKind: byKind.map((row) => ({ kind: String(row.kind), count: Number(row.n) })),
      latestDocTime: last?.t === null || last?.t === void 0 ? null : Number(last.t),
      // builtAt 是"建库"时间（schema 创建那一刻），只在重建时变；
      // 界面要的是"索引内容最后更新于"，所以另记一个每次写入都刷新的时间。
      builtAt: builtAt === void 0 ? null : Number(builtAt.value),
      refreshedAt: refreshedAt === void 0 ? null : Number(refreshedAt.value)
    };
  }
  /** 会话下拉列表（供 UI 过滤）。 */
  listSessions(limit = 300) {
    return this.open().prepare(`
      select s.session_id, s.title, s.cwd, s.project_key, s.docs, s.last_time, s.origin
      from sessions s
      where s.docs > 0
      order by coalesce(s.last_time, s.created_at, 0) desc
      limit ?
    `).all(limit).map((row) => ({
      sessionId: String(row.session_id),
      title: row.title === null || row.title === void 0 ? null : String(row.title),
      cwd: row.cwd === null || row.cwd === void 0 ? null : String(row.cwd),
      projectKey: row.project_key === null || row.project_key === void 0 ? null : String(row.project_key),
      docs: Number(row.docs ?? 0),
      lastTime: row.last_time === null || row.last_time === void 0 ? null : Number(row.last_time),
      origin: row.origin === null || row.origin === void 0 ? null : String(row.origin)
    }));
  }
  /** 会话详情（含标题、文档数、时间范围）。 */
  sessionInfo(sessionId) {
    const row = this.open().prepare("select * from sessions where session_id = ?").get(sessionId);
    if (row === void 0) return void 0;
    return {
      sessionId: String(row.session_id),
      title: row.title === null || row.title === void 0 ? null : String(row.title),
      cwd: row.cwd === null || row.cwd === void 0 ? null : String(row.cwd),
      projectKey: row.project_key === null || row.project_key === void 0 ? null : String(row.project_key),
      createdAt: row.created_at === null || row.created_at === void 0 ? null : Number(row.created_at),
      parentSession: row.parent_session === null || row.parent_session === void 0 ? null : String(row.parent_session),
      origin: row.origin === null || row.origin === void 0 ? null : String(row.origin),
      agentPreset: row.agent_preset === null || row.agent_preset === void 0 ? null : String(row.agent_preset),
      delegationDepth: row.delegation_depth === null || row.delegation_depth === void 0 ? null : Number(row.delegation_depth),
      docs: Number(row.docs ?? 0),
      lastTime: row.last_time === null || row.last_time === void 0 ? null : Number(row.last_time)
    };
  }
  /**
   * 检索。
   * @param options { query, mode, kinds, sessionId, projectKey, since, until, limit, offset, context }
   * @returns { hits, total, terms, mode, relaxed }
   */
  search(options) {
    const db = this.open();
    const query = typeof options.query === "string" ? options.query : "";
    const parsed = parseQuery(query);
    if (parsed.error !== void 0) return { hits: [], total: 0, terms: [], mode: options.mode ?? "all", relaxed: false };
    const limit = Math.min(Math.max(Number(options.limit ?? 30) || 30, 1), 200);
    const offset = Math.max(Number(options.offset ?? 0) || 0, 0);
    const mode = typeof options.mode === "string" ? options.mode : "auto";
    const attempts = mode === "auto" ? ["all", "any"] : [mode];
    let lastResult = null;
    for (let i = 0; i < attempts.length; i += 1) {
      const matchMode = attempts[i];
      const match = buildMatch(parsed.groups, matchMode === "auto" ? "all" : matchMode);
      if (match === "") break;
      const result = this.#runSearch({ match, parsed, options, limit, offset, matchMode });
      lastResult = result;
      if (result.total > 0) return { ...result, relaxed: i > 0 };
    }
    return lastResult ?? { hits: [], total: 0, terms: parsed.terms, mode, relaxed: false };
  }
  #runSearch({ match, parsed, options, limit, offset, matchMode }) {
    const db = this.open();
    const where = [];
    const params = [];
    if (Array.isArray(options.kinds) && options.kinds.length > 0) {
      where.push(`d.kind in (${options.kinds.map(() => "?").join(", ")})`);
      params.push(...options.kinds);
    }
    if (typeof options.sessionId === "string" && options.sessionId !== "") {
      where.push("d.session_id = ?");
      params.push(options.sessionId);
    }
    if (typeof options.projectKey === "string" && options.projectKey !== "") {
      where.push("d.project_key = ?");
      params.push(options.projectKey);
    }
    if (typeof options.cwd === "string" && options.cwd !== "") {
      where.push("s.cwd = ?");
      params.push(options.cwd);
    }
    if (Number.isFinite(options.since)) {
      where.push("coalesce(d.time, 0) >= ?");
      params.push(options.since);
    }
    if (Number.isFinite(options.until)) {
      where.push("coalesce(d.time, 0) <= ?");
      params.push(options.until);
    }
    if (options.memoryOnly === true) where.push("d.memory_id is not null");
    if (options.memoryOnly === false) where.push("d.memory_id is null");
    if (options.excludeFiles === true) where.push("d.kind != 'file'");
    const filter = where.length > 0 ? `and ${where.join(" and ")}` : "";
    const sortMode = SORTS.includes(options?.sort) ? options.sort : "relevance";
    if (sortMode !== "relevance") {
      const timeSql = `
        select d.id, d.session_id, d.project_key, d.kind, d.label, d.seq, d.time, d.turn, d.step,
               d.tool, d.memory_id, d.scope, d.status, d.path, d.truncated, d.text,
               bm25(docs_fts) as score,
               s.title as session_title, s.cwd as session_cwd, s.origin as session_origin
        from docs_fts f
        join docs d on d.id = f.rowid
        left join sessions s on s.session_id = d.session_id
        where docs_fts match ? ${filter}
        order by d.time ${sortMode === "time-asc" ? "asc" : "desc"}, d.seq asc
        limit ? offset ?
      `;
      let timeRows;
      try {
        timeRows = db.prepare(timeSql).all(match, ...params, limit, offset);
      } catch (error) {
        return { hits: [], total: 0, terms: parsed.terms, mode: matchMode, error: error instanceof Error ? error.message : String(error) };
      }
      const countSqlT = `
        select count(*) as n from docs_fts f join docs d on d.id = f.rowid where docs_fts match ? ${filter}
      `;
      let totalT = timeRows.length;
      try {
        totalT = Number(db.prepare(countSqlT).get(match, ...params).n ?? timeRows.length);
      } catch {
      }
      const mapped = timeRows.map((row) => this.#shapeRow(row, 0));
      return { hits: mapped, total: totalT, shown: mapped.length, terms: parsed.terms, mode: matchMode, sort: sortMode };
    }
    const BUCKETS = [
      { kinds: ["title"], take: Math.max(limit, 20) },
      { kinds: ["user", "memory"], take: Math.max(limit, 20) },
      { kinds: ["assistant", "goal", "summary"], take: Math.max(limit, 20) },
      { kinds: null, take: Math.max(limit * 2, 40) }
      // 其余（含 tool），参与但不占主导
    ];
    const rows = [];
    const seenIds = /* @__PURE__ */ new Set();
    try {
      for (const bucket of BUCKETS) {
        const kindFilter = bucket.kinds === null ? "" : ` and d.kind in (${bucket.kinds.map((k) => `'${k}'`).join(",")})`;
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
        `;
        for (const row of db.prepare(bucketSql).all(match, ...params, bucket.take)) {
          const id = Number(row.id);
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          rows.push(row);
        }
      }
    } catch (error) {
      return { hits: [], total: 0, terms: parsed.terms, mode: matchMode, error: error instanceof Error ? error.message : String(error) };
    }
    const countSql = `
      select count(*) as n
      from docs_fts f
      join docs d on d.id = f.rowid
      left join sessions s on s.session_id = d.session_id
      where docs_fts match ? ${filter}
    `;
    let total = rows.length;
    try {
      total = Number(db.prepare(countSql).get(match, ...params).n ?? rows.length);
    } catch {
    }
    const now = Date.now();
    const ranked = [];
    for (const row of rows) {
      const shaped = this.#shapeRow(row, now);
      const boost = FIELD_BOOST[String(row.kind)] ?? 0;
      const rawScore = Number(row.score ?? 0);
      const normBm25 = 1 / (1 + Math.abs(rawScore));
      const timeDecay = shaped.time === null ? 0 : 1 / (1 + Math.max(0, now - shaped.time) / 2592e6);
      shaped.score = boost + normBm25 * 5 + timeDecay * 3;
      ranked.push(shaped);
    }
    ranked.sort((a, b) => b.score - a.score);
    const deduped = this.#collapse(ranked);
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
      sort: sortMode
    };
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
    const raw = row.session_title === null || row.session_title === void 0 ? null : String(row.session_title);
    if (raw !== null && raw.trim() !== "") {
      const derived2 = deriveReadableTitle({ title: raw, firstUserText: null, cwd: row.session_cwd, createdAt: row.time });
      if (derived2.source === "title") return derived2.label;
    }
    const derived = deriveReadableTitle({
      title: null,
      // title 文档的 text 就是会话的标题原文 —— 比 cwd/时间更能说明"这是哪个会话"
      titleDocText: row.kind === "title" ? row.text : null,
      firstUserText: row.kind === "user" ? row.text : null,
      // 用户消息行可直接当标题源
      cwd: row.session_cwd,
      createdAt: row.time
    });
    if (derived.source === "cwd-time" && (row.session_cwd === null || row.session_cwd === void 0)) {
      const shortId = String(row.session_id ?? "").replace(/^session-/, "").slice(0, 6);
      return shortId === "" ? derived.label : `${derived.label} \xB7 ${shortId}`;
    }
    return derived.label;
  }
  #shapeRow(row, now) {
    return {
      id: Number(row.id),
      sessionId: row.session_id === null || row.session_id === void 0 ? null : String(row.session_id),
      // 标题兜底：45.7% 的会话没有 title（234/512），空标题在结果里无法辨认。
      // 这里只派生**展示名**，绝不写回数据库、绝不改会话日志。
      sessionTitle: this.#displayTitle(row),
      cwd: row.session_cwd === null || row.session_cwd === void 0 ? null : String(row.session_cwd),
      origin: row.session_origin === null || row.session_origin === void 0 ? null : String(row.session_origin),
      projectKey: row.project_key === null || row.project_key === void 0 ? null : String(row.project_key),
      kind: String(row.kind),
      label: row.label === null || row.label === void 0 ? null : String(row.label),
      seq: row.seq === null || row.seq === void 0 ? null : Number(row.seq),
      time: row.time === null || row.time === void 0 ? null : Number(row.time),
      turn: row.turn === null || row.turn === void 0 ? null : Number(row.turn),
      step: row.step === null || row.step === void 0 ? null : Number(row.step),
      tool: row.tool === null || row.tool === void 0 ? null : String(row.tool),
      memoryId: row.memory_id === null || row.memory_id === void 0 ? null : String(row.memory_id),
      scope: row.scope === null || row.scope === void 0 ? null : String(row.scope),
      status: row.status === null || row.status === void 0 ? null : String(row.status),
      path: row.path === null || row.path === void 0 ? null : String(row.path),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? ""),
      score: 0,
      alsoAt: []
    };
  }
  #collapse(rows) {
    const kept = [];
    const byKey = /* @__PURE__ */ new Map();
    for (const row of rows) {
      const key = `${row.sessionId ?? ""}\0${row.text.slice(0, 200)}`;
      const previous = byKey.get(key);
      if (previous === void 0) {
        byKey.set(key, row);
        kept.push(row);
        continue;
      }
      const better = (KIND_WEIGHT[row.kind] ?? 0.9) > (KIND_WEIGHT[previous.kind] ?? 0.9);
      if (better) {
        previous.alsoAt.push({ id: previous.id, kind: previous.kind, seq: previous.seq });
        byKey.set(key, row);
        const at = kept.indexOf(previous);
        if (at >= 0) kept[at] = row;
        row.alsoAt.push(...previous.alsoAt);
      } else {
        previous.alsoAt.push({ id: row.id, kind: row.kind, seq: row.seq });
      }
    }
    return kept;
  }
  /** 按会话 + seq 邻域取文档（结果详情里的上下文）。 */
  context(sessionId, seq, radius = 3) {
    const db = this.open();
    const rows = db.prepare(`
      select id, kind, label, seq, time, turn, step, tool, truncated, text
      from docs
      where session_id = ? and seq is not null and seq between ? and ?
      order by seq
    `).all(sessionId, Number(seq) - radius, Number(seq) + radius);
    return rows.map((row) => ({
      id: Number(row.id),
      kind: String(row.kind),
      label: row.label === null || row.label === void 0 ? null : String(row.label),
      seq: Number(row.seq),
      time: row.time === null || row.time === void 0 ? null : Number(row.time),
      turn: row.turn === null || row.turn === void 0 ? null : Number(row.turn),
      step: row.step === null || row.step === void 0 ? null : Number(row.step),
      tool: row.tool === null || row.tool === void 0 ? null : String(row.tool),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? "")
    }));
  }
  /** 取一条文档全文（结果展开用）。 */
  doc(id) {
    const row = this.open().prepare("select * from docs where id = ?").get(id);
    if (row === void 0) return void 0;
    return {
      id: Number(row.id),
      sessionId: row.session_id === null || row.session_id === void 0 ? null : String(row.session_id),
      kind: String(row.kind),
      label: row.label === null || row.label === void 0 ? null : String(row.label),
      seq: row.seq === null || row.seq === void 0 ? null : Number(row.seq),
      time: row.time === null || row.time === void 0 ? null : Number(row.time),
      turn: row.turn === null || row.turn === void 0 ? null : Number(row.turn),
      step: row.step === null || row.step === void 0 ? null : Number(row.step),
      tool: row.tool === null || row.tool === void 0 ? null : String(row.tool),
      memoryId: row.memory_id === null || row.memory_id === void 0 ? null : String(row.memory_id),
      path: row.path === null || row.path === void 0 ? null : String(row.path),
      truncated: Number(row.truncated ?? 0) === 1,
      text: String(row.text ?? "")
    };
  }
};

// src/host/query-worker.js
var index;
try {
  index = new SearchIndex(workerData.dbPath);
  index.open();
} catch (error) {
  parentPort.postMessage({
    type: "error",
    id: workerData.id,
    error: error instanceof Error ? error.message : String(error)
  });
  parentPort.close();
}
if (index !== void 0) {
  parentPort.once("message", (message) => {
    try {
      const result = index.search(message.options);
      parentPort.postMessage({ type: "result", id: message.id, result });
    } catch (error) {
      parentPort.postMessage({
        type: "error",
        id: message.id,
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      index.close();
      parentPort.close();
    }
  });
}
