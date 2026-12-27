/**
 * QuWork（`quwork.cn`）渠道 —— 移植自 codearts 的 qurwork 系列实现，
 * 按 magpie-providers-hub 的 hub 渠道契约重写。
 *
 * ## 协议事实（2026-12-08 上游实测，逐条对齐 codearts 源码）
 *
 * - 两条凭据、两个域：
 *   - 模型推理 `https://llm.quwork.cn/v1`，Bearer `llm_token`（`sk-…`，登录时下发一次，无换发端点）。
 *   - 积分查询 `https://llm.rrzu.com`，Bearer `access_token`（JWT，约 2h 过期，可 `/api/user/refresh` 换新）。
 * - ⚠️ `qurworkHeaders(llmToken, accept)` 的**第二参是 Accept**：
 *   `Content-Type` 恒为 `application/json`，只有 `Accept` 才写 `text/event-stream`。
 *   旧实现把 event-stream 写进 Content-Type → 上游 400 `Model name not specified`。
 * - 网页登录：可见 Chromium 开 `quwork.cn/chat/login`，CDP 读 `localStorage['quwork-chat-auth'].session`；
 *   登录后 URL 从 /chat/login 跳 /chat/，旧 CDP sessionId 失效 ⇒ 每轮重新 attach。
 * - 远端 `/v1/models` 只下发 `id` / `ability_tags` / `name`，**不下发上下文字段** ⇒
 *   窗口/输出上限/识图能力只能从兜底表按 id 查，查不到就留空、绝不编造。
 *
 * ## 逐请求 credit
 * chat 原样透传上游 Response（不重建 body），上游若带 `usage.credit` 自动落盘；
 * 与七牛同形的 `tools[].function.parameters` 规范化由 qiniu 的共用实现承担。
 *
 * @module src/quwork.mjs
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expiryBandedWindows } from './shared.mjs'
import { qiniuSanitizeToolSchema } from './qiniu.mjs'

const CHANNEL_ID = 'quwork'
const DISPLAY_NAME = 'QuWork'
const API_BASE = 'https://llm.quwork.cn/v1'
const ACCOUNT_BASE = 'https://llm.rrzu.com'
const LOGIN_URL = 'https://quwork.cn/chat/login'
const SESSION_KEY = 'quwork-chat-auth'
const REQUEST_TIMEOUT_MS = 30_000
const CATALOG_TTL_MS = 300_000
const LOGIN_TIMEOUT_MS = 240_000
const LOGIN_POLL_MS = 1500
const CDP_TIMEOUT_MS = 15_000

const CHAT_URL = `${API_BASE}/chat/completions`
const MODELS_URL = `${API_BASE}/models`
const SELF_URL = `${ACCOUNT_BASE}/api/user/self`
const REFRESH_URL = `${ACCOUNT_BASE}/api/user/refresh`

const fail = (message, status = 502) =>
  Response.json({ error: { type: 'provider_error', message } }, { status })

// ── 兜底模型表（qurvis-desktop-model-config v11 投影，13 条）──────────────
// ⚠️ 必须是**对象**：聚合层直接 Object.keys() 取数量。
// key 不含斜杠：magpie 的模型 id = `<provider>/<key>`，带斜杠会被 resolve() 截断。
const THINK_EFFORTS = ['off', 'low', 'high', 'max']
const variantsOf = (efforts) =>
  Object.fromEntries(efforts.map((effort) => [effort, { reasoning_effort: effort }]))

const FALLBACK_MODEL_ROWS = [
  // id, name, context, output, image, efforts
  ['deepseek-flash', 'DeepSeek-V4.1-Flash', 1_000_000, 384_000, true, THINK_EFFORTS],
  ['deepseek-v4-pro', 'DeepSeek-V4-Pro', 1_000_000, 384_000, false, THINK_EFFORTS],
  ['kimi-k2.7-code', 'Kimi-K2.7-Code', 1_000_000, 128_000, false, null],
  ['kimi-k2.6', 'Kimi-K2.6', 1_000_000, 262_144, true, null],
  ['glm-5.2', 'GLM-5.2', 1_000_000, 128_000, false, null],
  ['glm-5.4', 'GLM-5.4', 1_000_000, 128_000, true, null],
  ['glm-5.3-flash', 'GLM-5.3 Flash', 1_000_000, 128_000, true, null],
  ['qwen3.7-plus', 'Qwen3.7-Plus', 1_000_000, 128_000, true, null],
  ['qwen3.8-flash', 'Qwen3.8-Flash', 1_000_000, 128_000, true, null],
  ['qwen3.8-max', 'Qwen3.8-Max', 1_000_000, 128_000, false, null],
  ['qwen4-max', 'Qwen4-Max', 1_000_000, 128_000, false, null],
  ['MiniMax-M2.5', 'MiniMax-M2.5', 1_000_000, 32_768, false, null],
  ['MiniMax-M4', 'MiniMax-M4', 1_000_000, 32_768, true, null],
]

function modelEntry(id, name, context, output, image, efforts) {
  return {
    name,
    limit: { context, output },
    tool_call: true,
    ...(efforts !== null
      ? { reasoning: true, variants: variantsOf(efforts), defaultEffort: 'low' }
      : { variants: {} }),
    modalities: { input: image ? ['text', 'image'] : ['text'] },
    options: {},
    headers: {},
    status: 'active',
    release_date: '',
  }
}

export const fallbackModels = Object.fromEntries(
  FALLBACK_MODEL_ROWS.map(([id, name, context, output, image, efforts]) =>
    [id, modelEntry(id, name, context, output, image, efforts)]),
)

const FALLBACK_IDS = FALLBACK_MODEL_ROWS.map((row) => row[0])

// ── 凭据解析（对齐 qurwork.ts）──────────────────────────────────────────
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function hasLlmToken(credential) {
  return nonEmpty(credential?.llm_token) !== undefined || nonEmpty(credential?.key) !== undefined
}

function llmTokenOf(credential) {
  return nonEmpty(credential?.llm_token) ?? nonEmpty(credential?.key)
}

/** 解析 localStorage['quwork-chat-auth'] 原始串 → session。 */
export function parseQurworkChatSession(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let parsed
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const session = parsed.session
  if (typeof session !== 'object' || session === null) return undefined
  const out = {}
  const accessToken = nonEmpty(session.accessToken)
  const llmToken = nonEmpty(session.llmToken)
  const expiresAt = typeof session.expiresAt === 'number' && Number.isFinite(session.expiresAt)
    ? session.expiresAt : undefined
  const user = typeof session.user === 'object' && session.user !== null ? session.user : undefined
  if (accessToken !== undefined) out.accessToken = accessToken
  if (llmToken !== undefined) out.llmToken = llmToken
  if (expiresAt !== undefined) out.expiresAt = expiresAt
  if (user !== undefined) out.user = user
  return out
}

/** session → 可持久化凭据；llmToken 空白（未激活账号）返回 undefined。 */
export function buildQurworkCredential(session) {
  const token = nonEmpty(session?.llmToken)
  if (token === undefined) return undefined
  const user = session.user ?? {}
  const userId = (typeof user.id === 'number' || typeof user.id === 'string') ? String(user.id) : undefined
  const username = nonEmpty(user.username)
  const nickname = nonEmpty(user.displayName)
  const phone = nonEmpty(user.phone)
  const out = { llm_token: token }
  if (nonEmpty(session.accessToken) !== undefined) out.access_token = nonEmpty(session.accessToken)
  if (typeof session.expiresAt === 'number' && Number.isFinite(session.expiresAt)) out.access_expires_at = session.expiresAt
  if (userId !== undefined) out.user_id = userId
  if (username !== undefined) out.username = username
  if (nickname !== undefined) out.nickname = nickname
  if (phone !== undefined) out.phone = phone
  return out
}

/** 账号显示名：昵称 → 用户名 → 打码手机 → token 短哈希。 */
export function qurworkDisplayName(credential) {
  const nickname = nonEmpty(credential?.nickname)
  if (nickname !== undefined) return nickname
  const username = nonEmpty(credential?.username)
  if (username !== undefined) return username
  const phone = nonEmpty(credential?.phone)
  if (phone !== undefined && /^1\d{10}$/u.test(phone)) return `${phone.slice(0, 3)}****${phone.slice(-4)}`
  if (phone !== undefined) return phone
  const token = llmTokenOf(credential) ?? ''
  return `QuWork-${createHash('sha256').update(token).digest('hex').slice(0, 8)}`
}

/** 请求头：第二参是 Accept，Content-Type 恒 application/json。 */
export function qurworkHeaders(llmToken, accept = 'application/json') {
  return {
    Authorization: `Bearer ${llmToken}`,
    'Content-Type': 'application/json',
    Accept: accept,
  }
}

// ── 模型目录 ────────────────────────────────────────────────────────────
const NON_CHAT_PATTERNS = ['embedding', 'tts', 'image', 'seedream', 'seedance', 'wan', 'happyhorse', 'viduq']

function isChatModel(record) {
  const id = typeof record?.id === 'string' ? record.id.trim() : ''
  if (id === '') return false
  const tags = Array.isArray(record.ability_tags)
    ? record.ability_tags.filter((t) => typeof t === 'string').map((t) => t.toLowerCase()) : []
  if (tags.some((t) => ['image', 'video', 'audio', 'embedding'].includes(t))) return false
  const lower = id.toLowerCase()
  return !NON_CHAT_PATTERNS.some((p) => lower.includes(p))
}

function positiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function fallbackOf(id) {
  const row = FALLBACK_MODEL_ROWS.find((r) => r[0].toLowerCase() === id.toLowerCase())
  if (row === undefined) return undefined
  return { name: row[1], context: row[2], output: row[3], image: row[4], efforts: row[5] }
}

/** 解析 GET /v1/models 响应 → 模型条目数组（远端无上下文字段时从兜底表补）。 */
export function parseQurworkModels(body) {
  const data = body?.data
  if (!Array.isArray(data)) return []
  const out = []
  const seen = new Set()
  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null || !isChatModel(raw)) continue
    const id = raw.id.trim()
    if (seen.has(id)) continue
    seen.add(id)
    const fallback = fallbackOf(id)
    const name = nonEmpty(raw.name) ?? fallback?.name ?? id
    const remoteContext = positiveInt(raw.context_length) ?? positiveInt(raw.context_window)
    const context = remoteContext ?? fallback?.context
    const output = positiveInt(raw.max_tokens) ?? fallback?.output
    const remoteInput = Array.isArray(raw.modalities?.input)
      ? raw.modalities.input.filter((v) => typeof v === 'string') : undefined
    const image = remoteInput === undefined ? fallback?.image ?? false : remoteInput.includes('image')
    if (context === undefined) continue // 绝不编造窗口：缺窗口的模型不选（上游硬约定）
    out.push({
      id, name, context,
      output: output ?? Math.min(8192, context),
      image,
      efforts: fallback?.efforts ?? null,
    })
  }
  return out
}

/** 模型条目数组 → magpie 渠道模型对象（key=id）。 */
export function makeModels(entries) {
  return Object.fromEntries(entries.map((e) => [e.id, modelEntry(e.id, e.name, e.context, e.output, e.image, e.efforts)]))
}

let catalogCache = { token: null, at: 0, value: null }
export function resetQuworkCatalogCache() { catalogCache = { token: null, at: 0, value: null } }

async function catalog(credential) {
  const token = llmTokenOf(credential)
  if (token === undefined) return { ...fallbackModels }
  if (catalogCache.token === token && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return { ...catalogCache.value }
  }
  try {
    const response = await fetch(MODELS_URL, {
      headers: { Authorization: `Bearer ${token}` }, // 仅 Authorization，不带 Content-Type
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const entries = parseQurworkModels(await response.json())
    const models = entries.length > 0 ? makeModels(entries) : { ...fallbackModels }
    catalogCache = { token, at: Date.now(), value: models }
    return { ...models }
  } catch {
    return { ...fallbackModels }
  }
}

// ── chat（标准 OpenAI 透传）─────────────────────────────────────────────
function sanitizeToolParameters(body) {
  if (!Array.isArray(body?.tools)) return body
  let changed = false
  const tools = body.tools.map((tool) => {
    const fn = tool?.function
    if (fn === null || typeof fn !== 'object' || fn.parameters === undefined) return tool
    const params = qiniuSanitizeToolSchema(fn.parameters)
    if (params === fn.parameters) return tool
    changed = true
    return { ...tool, function: { ...fn, parameters: params } }
  })
  return changed ? { ...body, tools } : body
}

async function chat(credential, { body, signal } = {}) {
  const token = llmTokenOf(credential)
  if (token === undefined) return fail('未登录：缺少 QuWork 模型令牌（llm_token）', 401)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  if (model === '') return fail('请求缺少 model', 400)

  const stream = body?.stream !== false
  const outBody = sanitizeToolParameters({ ...body, model })
  let response
  try {
    response = await fetch(CHAT_URL, {
      method: 'POST',
      headers: qurworkHeaders(token, stream ? 'text/event-stream' : 'application/json'),
      body: JSON.stringify(outBody),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    return fail(`连接 QuWork 失败：${error?.message ?? error}`)
  }
  // 401/403 是密钥被拒 → 标记需重新登录，让 magpie 走换号而不是普通失败
  if (response.status === 401 || response.status === 403) {
    const headers = new Headers(response.headers)
    headers.set('x-magpie-sign-in', 'expired')
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
  // 原样透传：上游 usage.credit 自动落盘，不重建 body
  return response
}

// ── 积分余额（对齐 qurwork-credits.ts）──────────────────────────────────
function readNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** 解析 GET /api/user/self 的 data。 */
export function parseQurworkSelf(body) {
  const data = body?.data
  if (typeof data !== 'object' || data === null) return undefined
  const ent = typeof data.points_entitlement === 'object' && data.points_entitlement !== null
    ? data.points_entitlement : undefined
  const sub = ent !== undefined && typeof ent.active_subscription === 'object' && ent.active_subscription !== null
    ? ent.active_subscription : undefined
  const num = (v) => readNumber(v)
  return {
    ...(typeof data.id === 'number' || typeof data.id === 'string' ? { userId: String(data.id) } : {}),
    ...(nonEmpty(data.display_name) !== undefined ? { nickname: nonEmpty(data.display_name) } : {}),
    ...(nonEmpty(data.phone) !== undefined ? { phone: nonEmpty(data.phone) } : {}),
    totalPoints: num(ent?.total_points),
    limitedPoints: num(ent?.limited_points),
    permanentPoints: num(ent?.permanent_points),
    subscription: sub === undefined ? undefined : {
      planName: nonEmpty(sub.plan_name),
      totalPoints: num(sub.total_points),
      usedPoints: num(sub.used_points),
      remainingPoints: num(sub.remaining_points),
      expiresAt: nonEmpty(sub.expires_at),
    },
  }
}

/** self → expiryBandedWindows 的 buckets（三桶：订阅/永久/限时）。 */
export function balanceBucketsOf(self) {
  if (self === undefined) return []
  const buckets = []
  const sub = self.subscription
  const subRemaining = sub?.remainingPoints
  if (sub !== undefined && typeof subRemaining === 'number' && subRemaining > 0) {
    const expiresMs = sub.expiresAt !== undefined ? Date.parse(sub.expiresAt) : undefined
    buckets.push({
      label: nonEmpty(sub.planName) ? `QuWork ${nonEmpty(sub.planName)}` : 'QuWork 订阅积分',
      remaining: subRemaining,
      ...(Number.isFinite(expiresMs) && expiresMs > 0
        ? { expireMs: expiresMs, expireRaw: sub.expiresAt }
        : {}),
      ...(typeof sub.totalPoints === 'number' && sub.totalPoints > 0 ? { poolTotal: sub.totalPoints } : {}),
    })
  }
  if (typeof self.permanentPoints === 'number' && self.permanentPoints > 0) {
    buckets.push({ label: '永久积分', remaining: self.permanentPoints })
  }
  if (typeof self.limitedPoints === 'number' && self.limitedPoints > 0) {
    // 上游只给聚合标量、不给到期时刻：不编 expireMs（会落 '永久' 档），label 里说清
    buckets.push({ label: '限时积分（到期未知）', remaining: self.limitedPoints })
  }
  return buckets
}

async function readJson(url, token, signal) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await response.text().catch(() => '')
  let json
  try { json = text !== '' ? JSON.parse(text) : undefined } catch { json = undefined }
  return { status: response.status, json }
}

/** 401 时用旧 access_token 换新（{token, expire}），失败返回 undefined。 */
async function refreshAccessToken(token, signal) {
  const result = await readJson(REFRESH_URL, token, signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS))
  if (result.status !== 200) return undefined
  const data = result.json?.data
  if (typeof data !== 'object' || data === null || nonEmpty(data.token) === undefined) return undefined
  const expire = readNumber(data.expire)
  return { token: nonEmpty(data.token), expiresAt: expire !== undefined ? expire * 1000 : undefined }
}

/** 积分窗口：缺 access_token / 查询失败都返回说明条，不抛。 */
export async function usage(credential, { signal } = {}) {
  let token = nonEmpty(credential?.access_token) ?? nonEmpty(credential?.accessToken) ?? nonEmpty(credential?.access)
  if (token === undefined) {
    return [{ name: '积分余额', used: 0, display: '缺少网页登录态（access_token）；粘贴 llm_token 仅可推理' }]
  }
  let result
  try {
    result = await readJson(SELF_URL, token, signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS))
    if (result.status === 401) {
      const refreshed = await refreshAccessToken(token, signal)
      if (refreshed !== undefined) {
        token = refreshed.token
        result = await readJson(SELF_URL, token, signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      }
    }
  } catch (error) {
    return [{ name: '积分余额', used: 0, display: `积分查询失败：${error?.message ?? error}` }]
  }
  if (result.status !== 200) {
    return [{ name: '积分余额', used: 0, display: `积分查询失败（HTTP ${result.status}）` }]
  }
  const self = parseQurworkSelf(result.json)
  const buckets = balanceBucketsOf(self)
  if (buckets.length === 0) {
    return [{ name: '积分余额', used: 0, display: '积分查询失败（上游未返回积分字段）' }]
  }
  return expiryBandedWindows(buckets)
}

// ── 浏览器登录（CDP 读 localStorage，对齐 qurwork-browser-login.ts）─────
const SESSION_EXPRESSION = `(() => { try { return window.localStorage.getItem(${JSON.stringify(SESSION_KEY)}) || "" } catch { return "" } })()`

function browserCandidates() {
  const env = process.env.ZCODE_CHROME_PATH
  const list = []
  if (nonEmpty(env) !== undefined) list.push(nonEmpty(env))
  if (process.platform === 'win32') {
    for (const p of [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]) if (existsSync(p)) list.push(p)
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }
  return list.find((p) => existsSync(p))
}

function launchBrowser(url) {
  const exe = browserCandidates()
  if (exe === undefined) throw new Error('本机没找到 Chrome / Edge / Chromium（QuWork 浏览器登录需要其中之一）')
  const dir = join(tmpdir(), `quwork-login-${process.pid}-${Date.now()}`)
  const child = spawn(exe, [
    `--user-data-dir=${dir}`,
    '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-extensions',
    url,
  ], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref?.()
  return { child, dir }
}

async function waitDebugPort(dir, timeoutMs = CDP_TIMEOUT_MS) {
  const portFile = join(dir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const { readFile } = await import('node:fs/promises')
      const text = await readFile(portFile, 'utf8')
      const port = Number(text.split('\n')[0])
      if (Number.isInteger(port) && port > 0) return port
    } catch { /* 还没写出来 */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  return undefined
}

async function cdpTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(CDP_TIMEOUT_MS) })
  return await res.json()
}

/** 连一个 target 的 WS，发一条 CDP 命令，收一条回复。 */
function cdpSend(target, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error(`CDP ${method} 超时`)) }, CDP_TIMEOUT_MS)
    ws.addEventListener('open', () => {
      try { ws.send(JSON.stringify({ id: 1, method, params })) } catch (e) { clearTimeout(timer); reject(e) }
    })
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(ev.data) } catch { return }
      if (msg.id !== 1) return
      clearTimeout(timer)
      try { ws.close() } catch {}
      msg.error ? reject(new Error(msg.error.message ?? JSON.stringify(msg.error))) : resolve(msg.result)
    })
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`CDP 连接失败：${e?.message ?? e}`)) })
  })
}

/** 每轮重新 attach（登录后旧 sessionId 失效），读 localStorage 的 session。 */
async function readSessionViaCdp(port) {
  try {
    const targets = await cdpTargets(port)
    const pages = targets.filter((t) => t?.type === 'page' && t.webSocketDebuggerUrl
      && (() => { try { const h = new URL(t.url).hostname; return h === 'quwork.cn' || h.endsWith('.quwork.cn') } catch { return false } })())
    for (const page of pages) {
      try {
        const attached = await cdpSend(page, 'Target.attachToTarget', { targetId: page.id, flatten: true })
        const sessionId = attached?.sessionId
        if (sessionId === undefined) continue
        try {
          const reply = await cdpSend({ webSocketDebuggerUrl: page.webSocketDebuggerUrl }, 'Runtime.evaluate', {
            expression: SESSION_EXPRESSION, awaitPromise: true, returnByValue: true, sessionId,
          })
          const raw = reply?.result?.value
          const session = parseQurworkChatSession(raw)
          if (session !== undefined) return session
        } finally {
          try { await cdpSend({ webSocketDebuggerUrl: page.webSocketDebuggerUrl }, 'Target.detachFromTarget', { sessionId }) } catch { /* ignore */ }
        }
      } catch { /* 这一轮 target 换了，下一轮重试 */ }
    }
  } catch { /* 页面还在加载 */ }
  return undefined
}

function renderLoginPage() {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>QuWork 登录</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;line-height:1.7;color:#222}
code{background:#f2f2f2;padding:2px 6px;border-radius:4px}</style>
<h2>QuWork 登录</h2><p>已在独立浏览器窗口打开 <a href="${LOGIN_URL}" target="_blank">QuWork 登录页</a>。</p>
<p>用手机号验证码或微信扫码登录；登录成功后插件会自动读取会话并关闭本页。</p>
<p id="s">等待登录…</p><script>setInterval(async()=>{try{const r=await fetch('/status');const j=await r.json();document.getElementById('s').textContent=j.message}catch{}},1500)</script></html>`
}

/** magpie 契约：beginLogin(openBrowser) → { url, result, opened, cancel, instructions }。 */
export async function beginLogin(openBrowser) {
  const { createServer } = await import('node:http')
  let settleOk, settleFail
  const result = new Promise((resolve, reject) => { settleOk = resolve; settleFail = reject })
  result.catch(() => {})

  let session
  let timer
  let pollTimer
  let settled = false
  let message = '已打开 QuWork 登录页，请在浏览器里完成登录；插件会自动读取会话。'
  let server

  const settle = (ok, value) => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    if (server !== undefined) { try { server.close() } catch { /* ignore */ } }
    ok ? settleOk(value) : settleFail(value)
  }

  // 先起本地状态页（失败不抛，登录本身在浏览器那侧）
  const port = await new Promise((resolve) => {
    let done = false
    try {
      server = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/status') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ message }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(renderLoginPage())
      })
      server.once('error', (e) => { if (done) return; done = true; resolve(undefined) })
      server.listen(0, '127.0.0.1', () => {
        if (done) return
        done = true
        server.unref()
        const addr = server.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    } catch { if (!done) { done = true; resolve(undefined) } }
  })

  timer = setTimeout(() => settle(false, new Error('QuWork 登录超时（4 分钟未完成）')), LOGIN_TIMEOUT_MS)
  timer.unref?.()

  // 起独立可见浏览器；openBrowser 是宿主给的「打开默认浏览器」回调，
  // 这里优先自己起隔离 profile（要读 localStorage），所以回 opened:true。
  let opened = false
  try {
    session = launchBrowser(LOGIN_URL)
    opened = true
  } catch (error) {
    message = `无法自动打开浏览器：${error?.message ?? error}；请手动登录 ${LOGIN_URL}`
    if (openBrowser) { try { openBrowser(LOGIN_URL) } catch { /* ignore */ } }
  }

  if (session !== undefined) {
    const debugPort = await waitDebugPort(session.dir)
    if (debugPort === undefined) {
      message = `浏览器调试端口未就绪；请手动登录 ${LOGIN_URL} 后重试`
      try { session.child.kill() } catch { /* ignore */ }
      session = undefined
    } else {
      const poll = async () => {
        if (settled) return
        const found = await readSessionViaCdp(debugPort)
        if (settled) return
        if (found !== undefined) {
          const credential = buildQurworkCredential(found)
          if (credential === undefined) {
            message = '已读到会话，但账号未下发模型令牌（llm_token 为空）；请在 QuWork 网页端确认已开通模型权限。'
          } else {
            message = '登录成功，可以关闭此页面'
            settle(true, credential)
            return
          }
        }
        pollTimer = setTimeout(() => { void poll() }, LOGIN_POLL_MS)
        pollTimer.unref?.()
      }
      pollTimer = setTimeout(() => { void poll() }, 0)
      pollTimer.unref?.()
    }
  }

  const url = port !== undefined ? `http://127.0.0.1:${port}/login` : LOGIN_URL
  return {
    url,
    ...(opened ? { opened: true } : {}),
    result,
    cancel: (reason = 'QuWork 登录已取消') => {
      settle(false, new Error(reason))
      if (session !== undefined) { try { session.child.kill() } catch { /* ignore */ } }
    },
    instructions: port !== undefined
      ? '在独立浏览器窗口登录 QuWork；插件自动读取会话。'
      : `请在浏览器打开 ${LOGIN_URL} 登录后重试。`,
  }
}

// ── refresh / expired ───────────────────────────────────────────────────
/** llm_token 没有换发端点；只做有效性对账，不假装续期。 */
async function refresh(credential) {
  if (!hasLlmToken(credential)) {
    throw new Error('QuWork：模型令牌不可用。请在 QuWork 面板重新登录。')
  }
  return credential
}

async function expired(credential) {
  return !hasLlmToken(credential)
}

export const quworkChannel = {
  id: CHANNEL_ID,
  displayName: DISPLAY_NAME,
  fallbackModels,
  beginLogin,
  login: beginLogin,
  refresh,
  expired,
  catalog,
  chat,
  usage,
  checkin: () => ({ outcome: 'inactive' }),
}

// 供单测使用（非渠道契约）
export {
  CHAT_URL as QURWORK_CHAT_URL,
  MODELS_URL as QURWORK_MODELS_URL,
  SELF_URL as QURWORK_SELF_URL,
  REFRESH_URL as QURWORK_REFRESH_URL,
  FALLBACK_IDS as QURWORK_FALLBACK_IDS,
  isChatModel as qurworkIsChatModel,
  parseQurworkModels as qurworkParseModels,
  makeModels as qurworkMakeModels,
  sanitizeToolParameters as qurworkSanitizeToolParameters,
  refreshAccessToken as qurworkRefreshAccessToken,
  llmTokenOf as qurworkLlmTokenOf,
  hasLlmToken as qurworkHasLlmToken,
}
