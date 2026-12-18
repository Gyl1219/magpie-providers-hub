// Today（国内 todayai.cn / 国际 today.ai）渠道共享实现。
//
// 协议事实来自上游 iJetLi/dsh-providers-hub@1559b54e 的 src/today-product.ts /
// today.ts / today-adapter.ts / today-rpc.ts / today-auth.ts 的**公开端点观察**，
// 本文件是重新实现，不含上游源码。
//
// ## 为什么两个渠道必须拆开
// 国内版与国际版的账号体系、Cookie、套餐配额相互独立、互不通用；模型目录在宿主按
// provider id 各自缓存一份，合并成单 id 会让两站目录串台。两个 id 由各自模块导出
// （`today` / `today-intl`），聚合层拼成 `hub-today` / `hub-today-intl`。
//
// ## 协议不是 OpenAI 兼容，也没有 SSE
//   Cookie → POST {appBase}/api/token {audience: apiBase, expiresIn:3600} → JWT
//   之后 {apiBase}/v1/* 全部带 Authorization: Bearer <JWT>
//   切模型：PUT /v1/pricing/model-option {optionId}
//   发消息：POST /v1/messages {content, messageType:'text', clientMessageId, channel:'main'}
//   收回复：GET /v1/conversations/messages?isMainChat=true&limit=10 轮询到 completed
// 因此 `chat()` 是**轮询式**的：先发消息，再轮询增量文本，最后按宿主需要合成
// OpenAI 的 JSON（非流式）或 SSE chunk 流（流式）。

import { createHash, randomBytes } from 'node:crypto'
import { notSignedIn, withUsageCredit } from './shared.mjs'

// ── 站点常量 ─────────────────────────────────────────────────────────────

/** Today 国内版（todayai.cn）。 */
export const TODAY = {
  id: 'today',
  realm: 'cn',
  displayName: 'Today (国内版)',
  appBase: 'https://todayai.cn',
  apiBase: 'https://api.todayai.cn',
  authBase: 'https://auth.todayai.cn',
  supportsEmailOtp: false,
  fetchTimeoutMs: 240_000,
  initialPollIntervalMs: 200,
  maxPollIntervalMs: 1_000,
}

/** Today 国际版（today.ai）。 */
export const TODAY_INTL = {
  id: 'today-intl',
  realm: 'global',
  displayName: 'Today (国际版)',
  appBase: 'https://today.ai',
  apiBase: 'https://api.today.ai',
  authBase: 'https://auth.today.ai',
  supportsEmailOtp: true,
  fetchTimeoutMs: 240_000,
  initialPollIntervalMs: 200,
  maxPollIntervalMs: 1_000,
}

/**
 * 已知模型元数据（上游 TODAY_KNOWN_MODELS 的等价物）。
 *
 * ⚠️ 只有这里列出的模型才有 `contextWindow` / `maxTokens`；未知模型一律不虚构
 *    上下文长度（上游审计纪律：假分母比没有更糟，会把「已用/总」比例画错）。
 */
export const TODAY_KNOWN_MODELS = [
  { optionId: 'model.deepseek-v4.1-flash', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 131_072, maxTokens: 8192 },
  { optionId: 'model.glm-5.3', id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 131_072, maxTokens: 8192 },
  { optionId: 'model.minimax-m31-flash', id: 'minimax-m31-flash', name: 'MiniMax M3.1 Flash', contextWindow: 131_072, maxTokens: 8192 },
]

/** 兜底目录：结构必须是**普通对象**（聚合层对它 Object.keys() 取数量）。 */
export function fallbackModelsOf(known = TODAY_KNOWN_MODELS) {
  const out = {}
  for (const m of known) {
    out[m.id] = {
      name: m.name,
      limit: { context: m.contextWindow, output: m.maxTokens },
      tool_call: false,
      options: {},
      headers: {},
      status: 'active',
      release_date: '',
    }
  }
  return out
}

// ── Cookie 归一化 ────────────────────────────────────────────────────────

const COOKIE_ATTR_KEYS = new Set([
  'path', 'domain', 'max-age', 'expires', 'samesite', 'httponly', 'secure',
  'partitioned', 'priority', 'version', 'comment', 'samesite',
])

/**
 * 把用户粘贴的内容归一化成 `a=b; c=d` 的 Cookie 头。
 *
 * 接受：裸 cookie 串、`cookie:`/`set-cookie:` 前缀、多行 header、tab 分隔行、
 * JSON（`[{name,value}]` / `{cookie_raw|session|cookie|name+value|token}`）、
 * cURL `-b`/`-H 'cookie: …'`、PowerShell `System.Net.Cookie(...)` 形态。
 * 属性键（path/domain/expires…）剔除；同名后者覆盖前者。
 *
 * @returns {{ text: string, cookies: Map<string,string> }}
 */
export function normalizeTodayCookieInput(raw) {
  const empty = { text: '', cookies: new Map() }
  if (raw === undefined || raw === null) return empty
  let text = String(raw).trim()
  if (text === '') return empty

  // JSON 形态
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      const fromJson = pairsFromJson(parsed)
      if (fromJson.size > 0) return finalizePairs(fromJson)
    } catch { /* 不是 JSON，按文本继续 */ }
  }

  // PowerShell System.Net.Cookie("name","value",...)
  const psd = text.match(/Cookie\s*\(\s*"([^"]+)"\s*,\s*"([^"]*)"/i)
  if (psd) return finalizePairs(new Map([[psd[1], psd[2]]]))

  // 去掉 cURL / 命令行前缀包装
  text = text
    .replace(/^\s*(?:-b|--cookie)\s+/i, '')
    .replace(/^\s*-H\s+/i, '')
    .replace(/^\s*["']?(?:cookie|set-cookie)\s*:\s*/i, '')
    .replace(/["']\s*$/g, '')

  const pairs = new Map()
  // 分隔符：分号 / 换行 / tab（header 行）
  for (const segment of text.split(/[;\r\n\t]+/)) {
    const s = segment.trim()
    if (s === '') continue
    const eq = s.indexOf('=')
    if (eq <= 0) continue
    const name = s.slice(0, eq).trim()
    let value = s.slice(eq + 1).trim()
    if (name === '' || COOKIE_ATTR_KEYS.has(name.toLowerCase())) continue
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    pairs.set(name, value)
  }
  return finalizePairs(pairs)
}

function pairsFromJson(parsed) {
  const out = new Map()
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof item.name === 'string' && item.value !== undefined) {
        out.set(item.name, String(item.value))
      }
    }
    return out
  }
  if (parsed && typeof parsed === 'object') {
    for (const key of ['cookie_raw', 'cookieRaw', 'cookie', 'session', 'session_cookie', 'sessionToken', 'token']) {
      const v = parsed[key]
      if (typeof v === 'string' && v.trim() !== '') {
        // 里面可能已经是 `a=b; c=d`
        const nested = normalizeTodayCookieInput(v)
        if (nested.cookies.size > 0) return nested.cookies
      }
    }
    if (typeof parsed.name === 'string' && parsed.value !== undefined) {
      out.set(parsed.name, String(parsed.value))
    }
  }
  return out
}

function finalizePairs(pairs) {
  const parts = []
  for (const [name, value] of pairs) parts.push(`${name}=${value}`)
  return { text: parts.join('; '), cookies: pairs }
}

/** 凭据 → 归一化后的 Cookie 头（空串表示未登录）。 */
export function cookieOf(credential) {
  const raw = credential?.cookie
    ?? credential?.cookie_raw
    ?? credential?.cookieRaw
    ?? credential?.session
    ?? credential?.session_cookie
    ?? credential?.key
    ?? ''
  return normalizeTodayCookieInput(typeof raw === 'string' ? raw : '').text
}

/** 从文本里推断这份 Cookie 来自哪一站（用于误填提示）。 */
export function detectRealmHint(text) {
  const s = String(text ?? '')
  if (/todayai\.cn|mytoday\.cn/i.test(s)) return 'cn'
  if (/today\.ai/i.test(s)) return 'global'
  return undefined
}

// ── 模型解析 ─────────────────────────────────────────────────────────────

/** 按 id / optionId / `model.<id>` 命中已知表；未知返回 undefined（不虚构元数据）。 */
export function resolveTodayModelEntry(modelId, known = TODAY_KNOWN_MODELS) {
  const raw = typeof modelId === 'string' ? modelId.trim() : ''
  if (raw === '') return undefined
  const bare = raw.startsWith('model.') ? raw.slice('model.'.length) : raw
  return known.find((m) => m.id === bare || m.optionId === raw || m.optionId === `model.${bare}`)
}

/** 请求里的模型名 → 上游 optionId（已知用表里的，未知按 `model.<bare>` 透传）。 */
export function optionIdOf(modelId, known = TODAY_KNOWN_MODELS) {
  const entry = resolveTodayModelEntry(modelId, known)
  if (entry) return entry.optionId
  const bare = typeof modelId === 'string' ? modelId.trim().replace(/^model\./, '') : ''
  return bare === '' ? '' : `model.${bare}`
}

/**
 * 从 `GET /v1/pricing/status` 的响应解析模型目录。
 *
 * 读 `status.modelOptions.options[]`，跳过 `disabled === true`；
 * optionId=item.id（剥 `model.` 前缀为短 id）；显示名取 `item.display.title`
 * → 已知名 → 短 id；contextWindow/maxTokens **仅已知模型才有**。
 */
export function parseTodayModelsFromPricingStatus(payload, known = TODAY_KNOWN_MODELS) {
  const status = payload?.data?.status ?? payload?.status ?? payload?.data ?? payload ?? {}
  const options = status?.modelOptions?.options
  const rows = Array.isArray(options) ? options : []
  const models = {}
  for (const item of rows) {
    if (item === null || typeof item !== 'object') continue
    if (item.disabled === true) continue
    const optionId = typeof item.id === 'string' && item.id !== '' ? item.id : ''
    if (optionId === '') continue
    const shortId = optionId.startsWith('model.') ? optionId.slice('model.'.length) : optionId
    const entry = resolveTodayModelEntry(optionId, known)
    const displayTitle = item?.display?.title ?? item?.display?.name
    const name = (typeof displayTitle === 'string' && displayTitle !== '')
      ? displayTitle
      : (entry?.name ?? shortId)
    models[entry?.id ?? shortId] = {
      name,
      ...(entry ? { limit: { context: entry.contextWindow, output: entry.maxTokens } } : {}),
      tool_call: false,
      options: {},
      headers: {},
      status: 'active',
      release_date: '',
    }
  }
  return models
}

// ── 提示词拼装（DSH messages → Today 单条 prompt）────────────────────────

function contentTextOf(message) {
  const c = message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
      .filter((s) => s !== '')
      .join('\n')
  }
  return ''
}

/**
 * 把 OpenAI 风格 messages 压成 Today 的 `[系统指令]/[历史对话]/[当前消息]` 结构。
 *
 * ⚠️ Today 不支持工具调用：请求里的 `tools` / `tool_calls` / `role:'tool'` 一律丢弃，
 *    只拼文本；因此目录里每个模型都声明 `tool_call: false`（声明 true 会让宿主任发工具，
 *    而工具永远到不了上游，结果被静默吞掉）。
 */
export function buildTodayPrompt(messages) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return ''
  const system = list.filter((m) => m?.role === 'system').map(contentTextOf).filter((s) => s !== '').join('\n\n')
  const rest = list.filter((m) => m?.role !== 'system')
  const last = rest[rest.length - 1]
  const history = rest.slice(0, -1)
  let out = ''
  if (system !== '') out += `[系统指令]\n${system}\n\n`
  if (history.length > 0) {
    out += '[历史对话]\n'
    out += history.map((m) => `${m?.role === 'assistant' ? '助手' : '用户'}：${contentTextOf(m)}`).join('\n')
    out += '\n\n'
  }
  out += `[当前消息]\n${contentTextOf(last)}`
  return out
}

/** 从一条 assistant 消息里抽出正文（body.parts 里 messageType==='text' 的 content.text）。 */
export function textOfTodayMessage(message) {
  const parts = message?.body?.parts
  if (Array.isArray(parts)) {
    const texts = parts
      .filter((p) => p && (p.messageType === 'text' || p.type === 'text' || p.text !== undefined))
      .map((p) => (typeof p?.content?.text === 'string' ? p.content.text : (typeof p?.text === 'string' ? p.text : '')))
      .filter((s) => s !== '')
    if (texts.length > 0) return texts.join('')
  }
  if (typeof message?.content === 'string') return message.content
  if (typeof message?.body?.text === 'string') return message.body.text
  return ''
}

// ── 错误分类 ─────────────────────────────────────────────────────────────

/** Today HTTP 状态 → {kind, status}（status 是回给 magpie 的状态码，影响其重试/换号）。 */
export function classifyTodayStatus(httpStatus) {
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'auth', status: 401 }
  if (httpStatus === 429) return { kind: 'rate_limit', status: 429 }
  if (httpStatus === 402) return { kind: 'quota', status: 402 }
  if (httpStatus === 408 || httpStatus === 504) return { kind: 'timeout', status: 504 }
  if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) return { kind: 'invalid_request', status: 400 }
  if (httpStatus >= 500) return { kind: 'server', status: 502 }
  return { kind: 'transport', status: 502 }
}

class TodayHttpError extends Error {
  constructor(message, httpStatus) {
    super(message)
    this.name = 'TodayHttpError'
    this.httpStatus = httpStatus
    const { kind, status } = classifyTodayStatus(httpStatus)
    this.kind = kind
    this.status = status
  }
}

// ── 网络层：JWT 换取与带 token 的请求 ────────────────────────────────────

const TOKEN_LEAD_MS = 60_000
/** 进程内 JWT 缓存：`<productId>\n<cookieHash>` → { token, expMs }。 */
const jwtCache = new Map()
/**
 * 每个账号「当前生效的 model-option」：`<productId>|<cookieHash>` → { optionId, at }。
 *
 * ⚠️ 不能按 `…|<optionId>` 记「这个 option 设过」——一个账号同一时刻只有一个当前模型，
 *    按 optionId 记忆会让 A→B→A 的第三次误判「已设置」而跳过 PUT，账号实际停在 B，
 *    于是 B 作答、响应 model 却写成 A。at 是 TTL：超过 MODEL_OPTION_TTL_MS 后即使同 id
 *    也重设一次，兜住外部（用户自己的 Today App）改过模型的漂移。
 */
const currentModelOption = new Map()
const MODEL_OPTION_TTL_MS = 10 * 60 * 1000

/**
 * 每账号一条串行队列：同一账号的「切模型→发消息→收回复」不得交错。
 * 一个账号同一时刻只有一个当前模型，两个不同模型的并发请求会互相改对方的模型。
 *
 * state = { locked: boolean, waiters: Array<entry> }，entry = { grant() }。
 */
const accountQueues = new Map()

function accountState(key) {
  let state = accountQueues.get(key)
  if (state === undefined) {
    state = { locked: false, waiters: [] }
    accountQueues.set(key, state)
  }
  return state
}

function dropAccountStateIfIdle(key, state) {
  if (!state.locked && state.waiters.length === 0 && accountQueues.get(key) === state) {
    accountQueues.delete(key)
  }
}

/**
 * 取某账号的独占锁，返回幂等 `release()`。
 *
 * 保证释放的路径（除显式 release 外）：
 *   - 流式：sseResponse 的 cancel / 正常关闭 / 出错三处兜底；
 *   - 非流式：分支内显式 release；
 *   - **持锁超过 maxHoldMs 自动释放** —— 兜住「流根本没启动」「Response 被直接丢弃」
 *     这类没有任何回调可挂的情况（否则同账号后续请求会永久卡住）。
 *
 * 排队等锁期间 signal 中止 → 退出队列并按 AbortError 拒绝，绝不让取消后的排队继续
 * 占锁或永久等待。
 *
 * @param {string} key
 * @param {{ signal?: AbortSignal, maxHoldMs?: number }} [opts]
 * @returns {Promise<() => void>}
 */
function acquireAccountLock(key, { signal, maxHoldMs = 0 } = {}) {
  const state = accountState(key)
  if (signal?.aborted) return Promise.reject(abortError())

  const makeRelease = () => {
    let released = false
    let holdTimer
    function release() {
      if (released) return
      released = true
      if (holdTimer !== undefined) clearTimeout(holdTimer)
      state.locked = false
      const next = state.waiters.shift()
      if (next !== undefined) next.grant()
      else dropAccountStateIfIdle(key, state)
    }
    if (maxHoldMs > 0) {
      holdTimer = setTimeout(release, maxHoldMs)
      holdTimer.unref?.()
    }
    return release
  }

  const grantFn = () => {
    state.locked = true
    return makeRelease()
  }

  if (!state.locked) return Promise.resolve(grantFn())

  return new Promise((resolve, reject) => {
    const entry = {
      grant() {
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve(grantFn())
      },
    }
    function onAbort() {
      const i = state.waiters.indexOf(entry)
      if (i >= 0) state.waiters.splice(i, 1)
      dropAccountStateIfIdle(key, state)
      reject(abortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    state.waiters.push(entry)
  })
}

function cookieHash(cookie) {
  return createHash('sha256').update(String(cookie)).digest('hex').slice(0, 16)
}

function resolveFetch(fetchImpl) {
  return typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
}

function unwrapJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try { return JSON.parse(text) } catch { return null }
}

async function readBodyText(response) {
  try { return await response.text() } catch { return '' }
}

/**
 * 用 Cookie 换 JWT（内存缓存，到期前 60s 刷新）。
 * @returns {Promise<string>}
 */
export async function fetchTodayJwt(product, cookie, { fetchImpl, signal, force = false } = {}) {
  const doFetch = resolveFetch(fetchImpl)
  const key = `${product.id}\n${cookieHash(cookie)}`
  const cached = jwtCache.get(key)
  if (!force && cached && cached.expMs - Date.now() > TOKEN_LEAD_MS) return cached.token

  const res = await doFetch(`${product.appBase}/api/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      cookie,
      origin: product.appBase,
      referer: `${product.appBase}/`,
    },
    body: JSON.stringify({ audience: product.apiBase, expiresIn: 3600 }),
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await readBodyText(res)
  if (res.status === 401 || res.status === 403) {
    throw notSignedIn(`Today 会话 Cookie 被拒绝（HTTP ${res.status}），请在 ${product.displayName} 渠道重新登录`)
  }
  if (!res.ok) throw new TodayHttpError(`换取 Today 令牌失败：HTTP ${res.status} ${text.slice(0, 200)}`, res.status)
  const payload = unwrapJson(text) ?? {}
  const token = payload?.token ?? payload?.data?.token ?? payload?.access_token ?? payload?.data?.access_token
  if (typeof token !== 'string' || token === '') {
    throw new TodayHttpError(`Today 令牌响应缺少 token 字段：${text.slice(0, 200)}`, 502)
  }
  const expiresIn = Number(payload?.expiresIn ?? payload?.data?.expiresIn ?? 3600)
  const expMs = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000
  jwtCache.set(key, { token, expMs })
  return token
}

/**
 * 带 JWT 的 Today API 请求；遇到 401/403 强刷一次 token 重试。
 * @returns {Promise<any>} 解析后的 JSON
 */
export async function todayApi(product, cookie, path, { method = 'GET', body, fetchImpl, signal } = {}) {
  const doFetch = resolveFetch(fetchImpl)
  const send = async (token) => {
    const res = await doFetch(`${product.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        accept: 'application/json',
        origin: product.appBase,
        referer: `${product.appBase}/`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    })
    const text = await readBodyText(res)
    return { res, text }
  }

  let token = await fetchTodayJwt(product, cookie, { fetchImpl, signal })
  let { res, text } = await send(token)
  if (res.status === 401 || res.status === 403) {
    token = await fetchTodayJwt(product, cookie, { fetchImpl, signal, force: true })
    ;({ res, text } = await send(token))
    if (res.status === 401 || res.status === 403) {
      throw notSignedIn(`Today 会话 Cookie 已失效（HTTP ${res.status}），请重新登录`)
    }
  }
  if (!res.ok) throw new TodayHttpError(`Today 请求 ${path} 失败：HTTP ${res.status} ${text.slice(0, 300)}`, res.status)
  if (text.trim() === '') return null
  const json = unwrapJson(text)
  if (json === null) throw new TodayHttpError(`Today ${path} 返回非 JSON：${text.slice(0, 200)}`, 502)
  return json
}

// ── 对话：切模型 / 发消息 / 轮询 ────────────────────────────────────────

async function ensureModelOption(product, cookie, optionId, { fetchImpl, signal } = {}) {
  if (optionId === '') return
  const key = `${product.id}|${cookieHash(cookie)}`
  const current = currentModelOption.get(key)
  if (current && current.optionId === optionId && current.at > Date.now()) return
  // ⚠️ 切模型失败必须**失败**，不能吞掉后继续发消息：否则账号停在旧模型，
  //    回复其实由旧模型（或 server default）作答，响应 model 却写成请求的模型。
  //    这里不 try/catch —— 让 todayApi 的错误（含 signIn / HTTP 状态）直接上抛。
  await todayApi(product, cookie, '/v1/pricing/model-option', {
    method: 'PUT',
    body: { optionId },
    fetchImpl,
    signal,
  })
  currentModelOption.set(key, { optionId, at: Date.now() + MODEL_OPTION_TTL_MS })
}

async function sendMessage(product, cookie, content, { fetchImpl, signal } = {}) {
  const clientMessageId = `msg_${randomBytes(9).toString('hex')}`
  const json = await todayApi(product, cookie, '/v1/messages', {
    method: 'POST',
    body: { content, messageType: 'text', clientMessageId, channel: 'main' },
    fetchImpl,
    signal,
  })
  const data = json?.data ?? json ?? {}
  const threadId = data?.threadId ?? data?.thread_id
  const messageId = data?.messageId ?? data?.message_id
  if (typeof threadId !== 'string' || threadId === '') {
    throw new TodayHttpError(`Today 发消息响应缺少 threadId：${JSON.stringify(json).slice(0, 200)}`, 502)
  }
  return { threadId, messageId, clientMessageId }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError() {
  const err = new Error('Today 请求已取消')
  err.name = 'AbortError'
  return err
}

/**
 * 轮询直到拿到匹配 threadId 的 assistant 回复。
 * 逐轮 yield `{ type:'delta', text }` 或 `{ type:'replace', text }`（上游改写时）。
 * 完成时若上游消息带逐请求积分，先 yield `{ type:'usage', usage }`，再 return `{ finalText }`。
 */
async function* pollReply(product, cookie, ctx, { fetchImpl, signal } = {}) {
  const deadline = Date.now() + product.fetchTimeoutMs
  let interval = product.initialPollIntervalMs
  let emitted = ''
  while (Date.now() < deadline) {
    const json = await todayApi(product, cookie, '/v1/conversations/messages?isMainChat=true&limit=10', { fetchImpl, signal })
    const items = Array.isArray(json?.items) ? json.items
      : Array.isArray(json?.data?.items) ? json.data.items
        : Array.isArray(json?.data) ? json.data : []
    const match = pickAssistant(items, ctx.threadId)
    if (match) {
      const full = textOfTodayMessage(match)
      const state = match.state ?? match.status
      if (state === 'failed' || state === 'error' || state === 'canceled') {
        throw new TodayHttpError(`Today 回复失败（${state}）：${full || '无内容'}`, 502)
      }
      if (full.startsWith(emitted)) {
        const delta = full.slice(emitted.length)
        if (delta !== '') { emitted = full; yield { type: 'delta', text: delta } }
      } else if (full !== emitted) {
        emitted = full
        yield { type: 'replace', text: full }
      }
      if (state === 'completed' || match.isFinal === true) {
        // Today 上游公开实现只暴露套餐百分比余额，没有逐请求 credit 样本。
        // 这里只做结构保真：消息顶层或 usage 里若给出数值 credit 就原样带出，
        // 没有就不写，绝不拿余额百分比折算或估算。
        const usage = withUsageCredit(withUsageCredit(undefined, match), match.usage)
        if (usage !== undefined) yield { type: 'usage', usage }
        return { finalText: full }
      }
    }
    await sleep(interval, signal)
    interval = Math.min(Math.round(interval * 1.5), product.maxPollIntervalMs)
  }
  throw new TodayHttpError('Today 回复超时（240s 内未完成）', 504)
}

function pickAssistant(items, threadId) {
  let found
  for (const it of items) {
    if (!it || it.role !== 'assistant') continue
    const tid = it.threadId ?? it.thread_id
    if (tid !== threadId) continue
    found = it
  }
  return found
}

// ── 响应构造 ─────────────────────────────────────────────────────────────

function errorResponse(error) {
  const status = Number.isFinite(error?.status) ? error.status : (error?.signIn ? 401 : 502)
  const message = error instanceof Error ? error.message : String(error)
  const headers = { 'content-type': 'application/json; charset=utf-8' }
  if (error?.signIn) headers['X-Magpie-Sign-In'] = 'expired'
  return new Response(JSON.stringify({ error: { type: error?.signIn ? 'auth_error' : 'provider_error', message } }), { status, headers })
}

function jsonCompletion(model, content, usage) {
  const id = `chatcmpl-today-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  return new Response(JSON.stringify({
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    ...(usage !== undefined ? { usage } : {}),
  }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function sseResponse(generator, onDone) {
  const encoder = new TextEncoder()
  const iterator = generator[Symbol.asyncIterator]()
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    try { onDone?.() } catch { /* release 必须幂等且不抛 */ }
  }
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next()
        if (done) { finish(); controller.close() }
        else controller.enqueue(encoder.encode(value))
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    async cancel() {
      try { await iterator.return?.() } catch { /* 已结束/已取消 → 忽略 */ }
      finish()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function* toOpenAiChunks(events, model) {
  const id = `chatcmpl-today-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, usage = undefined) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage !== undefined ? { usage } : {}) })}\n\n`
  yield chunk({ role: 'assistant' })
  let usage
  for await (const ev of events) {
    if (ev.type === 'delta' && ev.text !== '') yield chunk({ content: ev.text })
    // 流式无法回撤已发内容，改写时把终态全文补发（宿主以最后累积为准的场景可恢复）
    else if (ev.type === 'replace' && ev.text !== '') yield chunk({ content: ev.text })
    else if (ev.type === 'usage') usage = ev.usage
  }
  yield chunk({}, 'stop', usage)
  yield 'data: [DONE]\n\n'
}

// ── 渠道工厂 ─────────────────────────────────────────────────────────────

/**
 * 造一个 Today 渠道对象。`product` 决定站点（TODAY / TODAY_INTL）。
 * @param {object} product
 * @param {{ fetchImpl?: Function }} [deps] 单测注入 fetch
 */
export function makeTodayChannel(product, deps = {}) {
  const fetchImpl = deps.fetchImpl
  // 持锁硬上限：默认复用 product.fetchTimeoutMs 再加一点余量，兜住「流未启动 / Response
  // 被丢弃」时没人释放的情况。单测可用 deps.lockHoldMs 调小以便快速验证。
  const lockHoldMs = Number.isFinite(deps.lockHoldMs) ? deps.lockHoldMs : product.fetchTimeoutMs + 60_000
  const fallbackModels = fallbackModelsOf()

  async function catalog(credential) {
    const cookie = cookieOf(credential)
    if (cookie === '') return { ...fallbackModels }
    try {
      const status = await todayApi(product, cookie, '/v1/pricing/status', { fetchImpl })
      const models = parseTodayModelsFromPricingStatus(status)
      if (Object.keys(models).length > 0) return models
    } catch { /* 断网 / 未授权 → 兜底目录 */ }
    return { ...fallbackModels }
  }

  async function chat(credential, { body, signal } = {}) {
    const cookie = cookieOf(credential)
    if (cookie === '') return errorResponse(notSignedIn(`未登录：缺少 ${product.displayName} 会话 Cookie`))

    const model = typeof body?.model === 'string' ? body.model : ''
    const prompt = buildTodayPrompt(body?.messages)
    if (prompt === '') return errorResponse(Object.assign(new Error('请求缺少 messages'), { status: 400 }))

    // 同一账号串行：切模型 → 发消息 → 收回复整段独占，避免并发请求互相改模型。
    // 排队等锁尊重 signal：取消后立即退出队列，不占锁、不永久等待。
    let release
    try {
      release = await acquireAccountLock(`${product.id}|${cookieHash(cookie)}`, { signal, maxHoldMs: lockHoldMs })
    } catch (error) {
      return errorResponse(error)
    }
    let ctx
    try {
      await ensureModelOption(product, cookie, optionIdOf(model), { fetchImpl, signal })
      ctx = await sendMessage(product, cookie, prompt, { fetchImpl, signal })
    } catch (error) {
      release()
      return errorResponse(error)
    }

    const events = pollReply(product, cookie, ctx, { fetchImpl, signal })
    if (body?.stream === false) {
      let text = ''
      let usage
      try {
        for await (const ev of events) {
          if (ev.type === 'delta') text += ev.text
          else if (ev.type === 'replace') text = ev.text
          else if (ev.type === 'usage') usage = ev.usage
        }
      } catch (error) {
        release()
        return errorResponse(error)
      }
      release()
      return jsonCompletion(model, text, usage)
    }
    // 流式：锁持有到整段回复读完。release 交给 sseResponse —— 正常关闭 / 出错 / 客户端
    // 取消（含「读 body 前取消」「读一块后取消」）三处都兜底；真正的「Response 被直接
    // 丢弃、无人回调」由 acquireAccountLock 的 maxHoldMs 硬上限释放。
    return sseResponse(toOpenAiChunks(events, model), release)
  }

  return {
    id: product.id,
    displayName: product.displayName,
    realm: product.realm,
    supportsEmailOtp: product.supportsEmailOtp,

    /**
     * 粘贴型登录：只有一格 Cookie。magpie 存 `{type:'api', key}`，读取时映射成
     * `{ cookie }`（见 aggregate.mjs 的 credentialOfApiAuth）。
     */
    apiAuth: {
      label: `粘贴 ${product.displayName} 会话 Cookie`,
      placeholder: 'session_token=…（浏览器 DevTools → Application → Cookies 复制）',
      keyField: 'cookie',
    },

    fallbackModels,

    catalog,
    chat,

    /**
     * Today 没有 refresh_token、也没有上游续期端点（上游 refreshable 恒 false）。
     * 短命 JWT 在请求期按需换取；Cookie 过期只能人工重登 —— 对齐本仓 astudio 口径。
     */
    async refresh() {
      throw new Error(`${product.displayName} 无程序化续期：会话 Cookie 过期后请重新粘贴登录`)
    },

    /** Cookie 缺失即视为「未登录/已过期」；有 Cookie 时不预判（真伪留给请求期 401 判定）。 */
    expired: (credential) => cookieOf(credential) === '',

    /** Today 无签到端点 → inactive（绝不用 failed，会把卡片涂红）。 */
    checkin: () => ({ outcome: 'inactive' }),
  }
}
