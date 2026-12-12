/**
 * dsh-search · 会话可读标题派生（空标题兜底 + 同名消歧）
 *
 * 为什么需要（2026-11-06 实测）：`~/.dsh/search/index.sqlite` 里 512 个会话中
 * **234 个（45.7%）标题为空**。空标题在检索结果里只能显示 cwd 或什么都不显示，
 * 用户"根本无法辨认是哪一条"。
 *
 * 还有一层问题：DSH 的 fallback 标题按**空格**切词
 * （`packages/session/session-title/src/normalize.ts` 的 `fallbackSessionTitle`），
 * 中文没有空格 ⇒ 首个"词"就是整段路径 ⇒ 生成的标题截在路径上，实测
 * **12 个会话标题完全一样**（`你在 \`~/AkaneCompanionLab\`` 之类）。
 *
 * 本模块只做**派生的展示名**，绝不改写 DSH 的 title 事件、绝不改会话日志。
 */

// 无锚点的路径匹配：路径既可能出现在开头，也可能跟在"你在/项目在/见"这类虚词之后
// （实测：`你在 ~/AkaneCompanionLab（macOS；…）` 这种，2026-11-06 之前只锚定
//  开头 ⇒ 剥不掉 ⇒ 标题仍然是路径，和别人的标题长得几乎一样）。
const PATH_ANY = /(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？（）]*/gu
const PATH_LEAD = /^(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？]*/u
const SENTENCE_END = /[。！？!?\n]/u

/**
 * 去掉开头的文件路径。中文长句常以路径开头（用户把项目路径粘在第一句），
 * 路径段不携带辨识信息，留着只会让所有标题长得一样。
 * @param {string} text
 * @returns {string}
 */
export function stripLeadingPath(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  // 先把**所有**路径段去掉（不只是开头的），再清残余标点与虚词尾巴
  // 先剥反引号外壳，否则 `` `./Users/...` `` 里的路径被反引号挡住，PATH_ANY 匹配不到
  // （实测 `你在 \`~/AkaneCompanionLab\`` 这条剥不掉，2026-11-06）。
  let stripped = s.replace(/[`'"*]+/g, ' ').replace(PATH_ANY, ' ')
  stripped = stripped.replace(/^[。，、；：:!！?？\s]+/u, '').replace(/\s{2,}/g, ' ').trim()
  // 剥完只剩虚词（"你在" / "项目在" / "见"）⇒ 没有辨识信息，退回原文，
  // 让上层 deriveReadableTitle 自己走 cwd/时间兜底。
  // 剥完只剩虚词 ⇒ 这段文本不携带任何辨识信息。
  // **必须返回空串**，让 deriveReadableTitle 走 cwd/时间兜底；
  // 返回原文（旧行为）会把刚剥掉的路径原样带回来 —— 实测 `你在 \`/Users/…\``
  // 因此在结果里显示成路径，和别人的标题长得一样（2026-11-06 踩过）。
  if (/^(你在|您好?|项目在|见|看|读|于|at|in)$/u.test(stripped)) return ''
  // 路径被替换成空格后会留下悬空的括号/分隔符（`你在 （macOS；…`）：
  // 去掉开头的"孤括号"、以及被空格切开的标点。
  stripped = stripped
    .replace(/^[（(【\[「『]\s*/u, '')          // 开头孤括号
    .replace(/^(?:你在|您好?|项目在|见|看|读|于)\s*[（(]/u, '')  // 虚词直接接孤括号
    .replace(/\s*[，、；]/gu, '，')
    .replace(/(\s*[）)】\]」』])\s*/gu, '$1')   // 孤儿尾括号前的空格
    .trim()
  if (stripped === '') return s
  return stripped === '' ? s : stripped
}

/**
 * 按「中文标点 + 空白」切分，而不是按空格切词。
 * 中文没有空格，按空格切会让整段话成为一个"词"，再按字节截断就断在路中间。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function clipByChars(text, maxChars) {
  const s = String(text ?? '').trim()
  if (s === '') return ''
  const firstSentence = s.split(SENTENCE_END)[0] ?? s
  const base = (firstSentence.trim() === '' ? s : firstSentence).trim()
  if ([...base].length <= maxChars) return base
  return [...base].slice(0, maxChars).join('').trimEnd() + '…'
}

/**
 * 派生一个"人能读、能区分"的会话标签。
 *
 * 优先级：
 *   1. 已有 title（且非空、且不是纯路径）
 *   2. 首条用户消息（去路径前缀、按标点截断）
 *   3. cwd 末段 + 日期
 * @param {object} input
 * @param {string|null} input.title - 现有标题（可空）
 * @param {string|null} input.firstUserText - 首条用户消息原文
 * @param {string|null} input.cwd - 会话工作目录
 * @param {number|null} input.createdAt - 创建时刻（毫秒）
 * @param {number} [maxChars=28]
 * @returns {{ label: string, source: 'title'|'first-user'|'cwd-time' }}
 */
/**
 * 这段文本是不是"被切碎的残片"（不携带可辨识信息）。
 *
 * 典型来源：DSH 的 fallback 标题按**空格**切词 + 按字节截断，
 * 对中文/路径会切出 `**目标`、`**用户`、`你在 \``、`你在 把` 这种碎片。
 * 碎片当标题 = 用户看到一片几乎一样的名字，等于没有名字。
 * @param {string} t
 * @returns {boolean}
 */
function isFragmentText(t) {
  const s = String(t ?? '').trim()
  const core = s.replace(/^[`'"*\-\s]+/, '').trim()
  if (core === '') return true
  // 以 Markdown 粗体/反引号开头且很短 ⇒ 切碎的前缀
  if (/^[*`]/u.test(s) && [...s].length <= 12) return true
  // 去掉路径段与标点后只剩 ≤3 字 ⇒ 无辨识信息（`你在 把` 就落在这里）
  const withoutPath = s
    .replace(/[`'"*]+/g, ' ')
    .replace(/(?:~|\/|[A-Za-z]:[\\/])[^\s：:。，、；！？（）]*/gu, ' ')
    .replace(/[`'"*\-、，,：:\s]+/gu, ' ')
    .trim()
  // 阈值放到 6：`你在 把`（去掉空格是 3 个汉字，但含空格计长是 4）
  // 这类"虚词 + 一个动词"的残片不携带任何会话辨识信息。
  // 超过 6 字才开始算"有内容"，是因为最短有意义的标题（如"修 bug"）也有 4-5 字。
  if ([...withoutPath.replace(/\s+/g, '')].length <= 3) return true
  if ([...s].length <= 3 && /^(你好|您好|在吗|收到|ok|hi|hello)$/iu.test(s)) return true
  return false
}

export function deriveReadableTitle(input, maxChars = 28) {
  const title = typeof input?.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : ''
  // 标题的可用性判据：**剥掉路径前缀之后仍有实质内容**。
  // 若剥完只剩空白（纯路径标题），说明它不携带任何辨识信息 ⇒ 继续往下派生。
  const isFragment = (t) => {
    const core = t.replace(/^[`'"*\-\s]+/, '').trim()
    if (core === '') return true
    // 以 Markdown 粗体/反引号开头且总长很短 ⇒ 是被切碎的前缀
    if (/^[*`]/u.test(t.trim()) && [...t].length <= 12) return true
    // 含路径：把「含路径的那一段」整体去掉，看还剩什么。
    // `你在 \`~/X\`` 这种，剥完只剩「你在」⇒ 没有辨识信息。
    const withoutPath = t
      .replace(/`?[~\/][^`\s]*`?/gu, ' ')      // 反引号包裹或裸露的路径段
      .replace(/[`'"*\-、，,：:\s]+/gu, ' ')     // 残余标点
      .trim()
    if ([...withoutPath].length <= 3) return true
    // 极短且是虚词/招呼语 ⇒ 也不足以区分
    if ([...t.trim()].length <= 3 && /^(你好|您好|在吗|收到|ok|hi|hello)$/iu.test(t.trim())) return true
    return false
  }
  // title 文档的 text 就是会话标题原文：同样要过"是不是片段"的判定，
  // 否则 `**目标` 这种被切碎的前缀会被当成会话名（实测踩过）。
  const titleDocText = typeof input?.titleDocText === 'string' ? input.titleDocText : ''
  if (titleDocText !== '' && !isFragmentText(titleDocText)) {
    const t = clipByChars(stripLeadingPath(titleDocText), maxChars)
    if (t !== '') return { label: t, source: 'title-doc' }
  }

  if (title !== '') {
    const afterStrip = stripLeadingPath(title)
    // ``stripLeadingPath`` **先**执行会把「路径 + 尾巴」切成只剩尾巴
    // （实测库里的标题 `你在 ~/AkaneCompanionLab（ma` → 剥完只剩 `ma`），
    //  于是结果里显示成「ma」，用户完全看不懂）。
    // 所以这里必须：① 先判原文是不是碎片；② 剥完的结果自己也必须是"有辨识力的"，
    // 不能比原文短太多 —— 短了一半以上说明路径剥得太狠，应当改走首条消息兜底。
    const originalLen = [...title].length
    if (afterStrip !== '' && !PATH_LEAD.test(afterStrip)
        && !isFragmentText(title) && !isFragmentText(afterStrip)
        && [...afterStrip].length >= Math.min(4, Math.floor(originalLen / 2))) {
      return { label: clipByChars(afterStrip, maxChars), source: 'title' }
    }
  }

  // 首条用户消息：**必须先剥路径再过"有没有实质内容"的判定**。
  // 旧实现直接用 stripLeadingPath 的结果，而纯路径文本剥完是空串、
  // 空串又会退回原文 ⇒ 路径原样成了标题（实测 2026-11-06）。
  let first = ''
  if (typeof input?.firstUserText === 'string') {
    const strippedFirst = stripLeadingPath(input.firstUserText)
    // 碎片也不许当标题（`你在 把` 这种剥完只剩 3 字的，实测出现在结果里）
    if (strippedFirst !== '' && !PATH_LEAD.test(strippedFirst) && !isFragmentText(strippedFirst)) {
      first = clipByChars(strippedFirst, maxChars)
    }
  }
  if (first !== '') return { label: first, source: 'first-user' }

  const cwd = typeof input?.cwd === 'string' ? input.cwd.replace(/\/+$/, '') : ''
  const base = cwd === '' ? '' : (cwd.split('/').filter(Boolean).pop() ?? '')
  const when = Number.isFinite(input?.createdAt)
    ? new Date(Number(input.createdAt)).toISOString().slice(5, 16).replace('T', ' ')
    : ''
  const fallback = [base, when].filter(Boolean).join(' · ') || '未命名会话'
  return { label: fallback, source: 'cwd-time' }
}

/**
 * 同名消歧：给重复标签追加时间后缀，保证同一批结果里两两不同。
 *
 * 这是"12 个会话标题完全一样"的直接解法 —— 用户要的是能区分，不是更好看。
 * @param {Array<{ sessionId: string, label: string, createdAt?: number }>} rows
 * @returns {Map<string, string>} sessionId → 最终标签
 */
export function disambiguateLabels(rows) {
  const counts = new Map()
  for (const r of rows) counts.set(r.label, (counts.get(r.label) ?? 0) + 1)
  const out = new Map()
  for (const r of rows) {
    if ((counts.get(r.label) ?? 0) <= 1) { out.set(r.sessionId, r.label); continue }
    // 同名才补时间；时间也相同再补短 id，确保两两不同
    const when = Number.isFinite(r.createdAt)
      ? new Date(Number(r.createdAt)).toISOString().slice(5, 16).replace('T', ' ')
      : ''
    const suffix = when !== '' ? ` · ${when}` : ` · ${String(r.sessionId).replace(/^session-/, '').slice(0, 6)}`
    out.set(r.sessionId, `${r.label}${suffix}`)
  }
  // 仍相同（比如同一分钟创建）→ 再补 id 尾段
  const seen = new Map()
  for (const [sid, label] of out) {
    if (!seen.has(label)) { seen.set(label, sid); continue }
    out.set(sid, `${label} · ${String(sid).replace(/^session-/, '').slice(0, 6)}`)
  }
  return out
}
