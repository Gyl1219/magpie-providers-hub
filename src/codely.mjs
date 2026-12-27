// Codely（Unity 团结引擎）渠道 —— 移植自 dsh-codearts 的 codely-* 实现，适配本仓渠道对象形态。
//
// ## 协议四段（均来自上游 codely-*.ts 的真机实测与官方客户端逆向）
//
//   1) 登录：**自有设备码轮询**（不需要本地端口）
//        POST https://codely.tuanjie.cn/auth/device/initiate
//          body {provider:'unity', client_name:'codely-vscode', auth_from:'vscode-codely'}
//          → {auth_request_token, user_code, verification_uri, verification_uri_complete,
//             interval, expires_in}
//        GET  /auth/device/poll?auth_request_token=…
//          → {status: pending|slow_down|authorized|completed|denied|expired, authorization_code?}
//        POST /auth/device/exchange {authorization_code}
//          → {access_token, refresh_token}      （都是 JWT，payload 自带 exp）
//        GET  /auth/external/me（Bearer）→ {username, email}   昵称（尽力而为）
//   2) 目录：GET /api/model-status（Bearer access_token）→ {models:[{modelGroup, status, …}]}
//        ⚠️ 它是运行状态页同源端点，不是 /v1/models。只取 `modelGroup` 当模型 id，
//        **不把 status 拼进展示名**（分钟级波动，拼进去会让显示名漂移）。
//   3) 积分：GET /api/user/usage/summary（Bearer + X-User-Agent）
//        → {remaining_points:"2400"(字符串!), is_exhausted, details:[{type, remaining_points, exhausted}]}
//        ⚠️ remaining_points 是**字符串**；解析不出不得回落成 0（0 = 已用光）。
//        details[] 是逐桶结构，必须逐桶映射（多桶账号其余桶不能被吞）。
//   4) 推理：POST https://codely-litellm.tuanjie.cn/v1/chat/completions（OpenAI 兼容）
//        每请求先 `GET /api/api-token/cli-api-key`（Bearer access_token）换发 sk- 键，
//        再用它做 Bearer + `X-Codely-Signature`（HMAC）+ 必填 `x-litellm-session-id`。
//
// ## 签名（codely-sign.ts 逐字节还原，2026-10-20 实测 200）
//
//   signingKey = HMAC_SHA256( HMAC_SHA256(SECRET, "codely-signing-v1"), cli_api_key )
//   sig        = HMAC_SHA256( signingKey, ["v1", pathname, ts].join("\n") ).base64url
//   header     = `v1.${ts}.${sig}`         // ts 秒级
//   分隔符是 **LF（\n）**，不是 "|"、不是 "\r\n"；body/query 不参与签名；时间窗 ±300s。

import { createHmac, randomUUID } from 'node:crypto'

export const CHANNEL_ID = 'codely'
export const CHANNEL_NAME = 'Codely (团结引擎)'

const CODELY_API_BASE = 'https://codely.tuanjie.cn'
const CODELY_CHAT_BASE = 'https://codely-litellm.tuanjie.cn/v1'
const CODELY_USER_AGENT = 'codely-vscode/4.3.0'
const CODELY_CLI_USER_AGENT = 'codely-cli/1.0.0-release.57 (win32; x64)'

const DEVICE_INITIATE_PATH = '/auth/device/initiate'
const DEVICE_POLL_PATH = '/auth/device/poll'
const DEVICE_EXCHANGE_PATH = '/auth/device/exchange'
const ME_PATH = '/auth/external/me'
const CLI_API_KEY_PATH = '/api/api-token/cli-api-key'
const MODEL_STATUS_PATH = '/api/model-status'
const USAGE_SUMMARY_PATH = '/api/user/usage/summary'
const REFRESH_PATH = '/auth/refresh'

const CHAT_PATH = '/v1/chat/completions'

/** 官方客户端签名根密钥（32 字节，全客户端共用，非猜测）。 */
const CODELY_SIGNING_SECRET = Buffer.from(
  '406f00f74768ba0cb0cd30f097ec6c2bdacb89c61a38b7dd140838bbd0e98018',
  'hex',
)
const CODELY_SIGNING_SALT = 'codely-signing-v1'

const DEFAULT_HTTP_TIMEOUT_MS = 30_000
const LOGIN_FLOW_TIMEOUT_MS = 15 * 60_000

// ── 工具 ──────────────────────────────────────────────────────────────────

function nonEmpty(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function accessOf(credential) {
  return nonEmpty(credential?.access_token) ?? nonEmpty(credential?.access) ?? nonEmpty(credential?.token)
}

function refreshOf(credential) {
  return nonEmpty(credential?.refresh_token) ?? nonEmpty(credential?.refresh)
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function requestJson(url, { method = 'GET', headers = {}, body, signal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      signal: controller.signal,
    })
    const text = await res.text()
    let json
    try { json = text === '' ? undefined : JSON.parse(text) } catch { json = undefined }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

// ── 签名 ──────────────────────────────────────────────────────────────────

/** 派生 per-account 签名密钥：HMAC(HMAC(SECRET, salt), cli_api_key)。 */
export function codelySigningKey(cliApiKey) {
  const stage1 = createHmac('sha256', CODELY_SIGNING_SECRET).update(CODELY_SIGNING_SALT).digest()
  return createHmac('sha256', stage1).update(cliApiKey).digest()
}

function pathnameOf(target) {
  try { return new URL(String(target)).pathname } catch { return String(target) }
}

/** 计算 `X-Codely-Signature`（只覆盖 pathname；分隔符必须是 LF）。 */
export function codelySignatureHeader(cliApiKey, target, timestampMs = Date.now()) {
  const ts = String(Math.floor(timestampMs / 1000))
  const msg = ['v1', pathnameOf(target), ts].join('\n')
  const sig = createHmac('sha256', codelySigningKey(cliApiKey)).update(msg).digest('base64url')
  return `v1.${ts}.${sig}`
}

/** 构造一次已签名的推理请求头（x-litellm-session-id 必填但不参与签名）。 */
export function signedCodelyHeaders({ cliApiKey, target, sessionId, timestampMs = Date.now() }) {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${cliApiKey}`,
    'user-agent': CODELY_CLI_USER_AGENT,
    'x-codely-signature': codelySignatureHeader(cliApiKey, target, timestampMs),
    'x-litellm-session-id': sessionId,
  }
}

// ── JWT / 生命周期 ────────────────────────────────────────────────────────

/** 解码 JWT 的 exp（毫秒）；解不出返回 undefined。 */
export function decodeCodelyJwtExpMs(token) {
  const raw = nonEmpty(token)
  if (raw === undefined) return undefined
  const parts = raw.split('.')
  if (parts.length < 2) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const exp = Number(payload?.exp)
    if (!Number.isFinite(exp) || exp <= 0) return undefined
    return exp * 1000
  } catch {
    return undefined
  }
}

export function expired(credential, now = Date.now()) {
  const at = Number(Date.parse(credential?.expires_at))
  if (Number.isFinite(at) && at > 0) return at <= now
  const fromJwt = decodeCodelyJwtExpMs(accessOf(credential))
  if (fromJwt !== undefined) return fromJwt <= now
  return false
}

// ── 登录：设备码轮询 ──────────────────────────────────────────────────────

async function deviceExchange(authToken, authorizationCode, signal) {
  const res = await requestJson(`${CODELY_API_BASE}${DEVICE_EXCHANGE_PATH}`, {
    method: 'POST',
    body: { authorization_code: authorizationCode },
    signal,
  })
  if (!res.ok || nonEmpty(res.json?.access_token) === undefined) {
    throw new Error(`设备码兑换失败：HTTP ${res.status}${res.text ? ` ${res.text.slice(0, 120)}` : ''}`)
  }
  return res.json
}

async function fetchNickname(access) {
  try {
    const res = await requestJson(`${CODELY_API_BASE}${ME_PATH}`, {
      headers: { authorization: `Bearer ${access}`, 'x-user-agent': CODELY_USER_AGENT },
    })
    if (!res.ok) return undefined
    return nonEmpty(res.json?.username) ?? nonEmpty(res.json?.email)
  } catch {
    return undefined
  }
}

async function pollUntilAuthorized(init, signal) {
  let intervalMs = Math.max(1, Number(init?.interval) || 2) * 1000
  const deadline = Date.now() + (Number(init?.expires_in) || 900) * 1000
  for (;;) {
    if (signal?.aborted) throw new Error('aborted')
    if (Date.now() > deadline) throw new Error('设备码登录超时，请重新发起')
    const res = await requestJson(
      `${CODELY_API_BASE}${DEVICE_POLL_PATH}?auth_request_token=${encodeURIComponent(init.auth_request_token)}`,
      { signal },
    )
    const status = res.json?.status
    if (status === 'authorized' || status === 'completed') {
      const code = nonEmpty(res.json?.authorization_code)
      if (code === undefined) throw new Error('设备码已授权但缺少 authorization_code')
      const tokens = await deviceExchange(init.auth_request_token, code, signal)
      const access = tokens.access_token
      const nickname = await fetchNickname(access)
      const expMs = decodeCodelyJwtExpMs(access)
      return {
        type: 'success',
        access_token: access,
        refresh_token: tokens.refresh_token,
        obtained_at: new Date().toISOString(),
        ...(expMs !== undefined ? { expires_at: new Date(expMs).toISOString() } : {}),
        ...(nickname !== undefined ? { nickname } : {}),
      }
    }
    if (status === 'denied') throw new Error('用户在浏览器中拒绝了授权')
    if (status === 'expired') throw new Error('设备码已过期，请重新发起')
    if (status === 'slow_down') intervalMs += 1000
    // pending / slow_down / 未知都继续等
    await sleep(intervalMs, signal)
  }
}

/** 起设备码流程，返回 {url, result, instructions}（result 稍后 settle）。 */
async function startDeviceFlow(_arg, { signal } = {}) {
  const res = await requestJson(`${CODELY_API_BASE}${DEVICE_INITIATE_PATH}`, {
    method: 'POST',
    body: { provider: 'unity', client_name: 'codely-vscode', auth_from: 'vscode-codely' },
    signal,
  })
  if (!res.ok || nonEmpty(res.json?.auth_request_token) === undefined) {
    throw new Error(`设备码发起失败：HTTP ${res.status}`)
  }
  const init = res.json
  const url = nonEmpty(init.verification_uri_complete) ?? nonEmpty(init.verification_uri) ?? ''
  const instructions = nonEmpty(init.user_code) !== undefined
    ? `请在浏览器打开 ${url} 并确认（代码 ${init.user_code}）；确认后本窗口自动继续。`
    : `请在浏览器打开 ${url} 并确认；确认后本窗口自动继续。`
  return { url, result: pollUntilAuthorized(init, signal), instructions }
}

export async function beginLogin(openBrowser, { flow: start = startDeviceFlow } = {}) {
  const abort = new AbortController()
  let flow
  try {
    flow = await start(undefined, { signal: abort.signal })
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error?.message ?? error))
    const result = Promise.reject(failure)
    result.catch(() => {})
    return { url: '', result, cancel: () => {}, instructions: `Codely 登录无法启动：${failure.message}` }
  }
  const result = flow.result.then((credential) => ({ ...credential, channel: CHANNEL_ID }))
  result.catch(() => {})
  if (typeof openBrowser === 'function') {
    try { openBrowser(flow.url) } catch { /* 打不开浏览器不影响登录 */ }
  }
  return { url: flow.url, result, cancel: () => abort.abort(), instructions: flow.instructions }
}

export async function refresh(credential, persist) {
  const token = refreshOf(credential)
  if (token === undefined) throw new Error('没有 refresh token：请重新登录 Codely')
  const res = await requestJson(`${CODELY_API_BASE}${REFRESH_PATH}`, {
    method: 'POST',
    body: { refresh_token: token },
  })
  if (!res.ok || nonEmpty(res.json?.access_token) === undefined) {
    throw new Error(`Codely 续期失败：HTTP ${res.status}`)
  }
  const access = res.json.access_token
  const expMs = decodeCodelyJwtExpMs(access)
  const merged = {
    ...credential,
    access_token: access,
    refresh_token: nonEmpty(res.json.refresh_token) ?? token,
    obtained_at: new Date().toISOString(),
    ...(expMs !== undefined ? { expires_at: new Date(expMs).toISOString() } : {}),
    channel: CHANNEL_ID,
  }
  if (typeof persist === 'function') {
    try { persist(merged) } catch { /* 持久化失败不该让本次请求失败 */ }
  }
  return merged
}

// ── 目录 ──────────────────────────────────────────────────────────────────

// 兜底目录：只放实测可推理的 modelGroup（宁可少列，不编 id）。
const FALLBACK_GROUPS = [
  { id: 'codely-basic', name: 'Codely Basic' },
  { id: 'codely-core', name: 'Codely Core' },
]

function prettifyGroup(id) {
  const known = FALLBACK_GROUPS.find((g) => g.id === id)
  if (known !== undefined) return known.name
  return id.replace(/^codely-/, '').replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function fallbackCatalog() {
  const out = {}
  for (const g of FALLBACK_GROUPS) {
    out[g.id] = { name: g.name, limit: {}, tool_call: true, capabilities: { toolcall: true }, options: {}, headers: {}, status: 'active', release_date: '' }
  }
  return out
}

function catalogEntryOf(group) {
  const id = nonEmpty(group?.modelGroup) ?? nonEmpty(group?.id)
  if (id === undefined) return undefined
  return {
    name: prettifyGroup(id),
    limit: {},
    tool_call: true,
    capabilities: { toolcall: true },
    options: {},
    headers: {},
    status: 'active',
    release_date: '',
  }
}

export async function catalog(credential, { signal, loadModels } = {}) {
  const access = accessOf(credential)
  if (access === undefined) return fallbackCatalog()
  try {
    const res = await requestJson(`${CODELY_API_BASE}${MODEL_STATUS_PATH}`, {
      headers: { authorization: `Bearer ${access}`, 'x-user-agent': CODELY_USER_AGENT },
      signal,
    })
    if (res.status === 401 || res.status === 403) {
      const err = new Error('Codely 目录：登录态失效')
      err.status = res.status
      throw err
    }
    if (!res.ok) return fallbackCatalog()
    const groups = Array.isArray(res.json?.models) ? res.json.models : []
    const out = {}
    for (const g of groups) {
      const entry = catalogEntryOf(g)
      if (entry !== undefined && out[entry.name] === undefined) out[nonEmpty(g.modelGroup) ?? nonEmpty(g.id)] = entry
    }
    return Object.keys(out).length > 0 ? out : fallbackCatalog()
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) throw error
    return fallbackCatalog()
  }
}

// ── 对话 ──────────────────────────────────────────────────────────────────

function parseBody(body) {
  if (typeof body === 'string') {
    try { return JSON.parse(body) } catch { return undefined }
  }
  return body
}

function errorResponse(status, message, signInExpired = false) {
  const headers = signInExpired || status === 401 ? { 'x-magpie-sign-in': 'expired' } : undefined
  return Response.json(
    { error: { type: status >= 500 ? 'upstream_error' : 'provider_error', message } },
    headers === undefined ? { status } : { status, headers },
  )
}

/** 换发 sk- CLI 键（每请求一次，与后面的 Bearer 必须同源）。 */
async function fetchCliApiKey(access, signal) {
  const res = await requestJson(`${CODELY_API_BASE}${CLI_API_KEY_PATH}`, {
    headers: { authorization: `Bearer ${access}`, 'x-user-agent': CODELY_USER_AGENT },
    signal,
  })
  if (res.status === 401 || res.status === 403) return { kind: 'credential', status: res.status }
  if (!res.ok) return { kind: 'transient', status: res.status, reason: `HTTP ${res.status}` }
  const key = nonEmpty(res.json?.cli_api_key)
  if (key === undefined) return { kind: 'malformed', reason: '响应缺少 cli_api_key' }
  return { kind: 'ok', cliApiKey: key }
}

export async function chat(credential, request = {}) {
  const access = accessOf(credential)
  if (access === undefined) {
    return errorResponse(401, '未登录：请先登录 Codely（团结引擎）', true)
  }
  if (request?.body === undefined) {
    return errorResponse(400, '请求体缺失（契约：chat(credential, { body, signal })）')
  }
  const body = parseBody(request.body)
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(400, '请求体必须是 OpenAI chat 对象（含 model/messages）')
  }

  let minted
  try {
    minted = await fetchCliApiKey(access, request.signal)
  } catch (error) {
    return errorResponse(502, `Codely 换发 cli_api_key 失败：${error?.message ?? error}`)
  }
  if (minted.kind === 'credential') {
    return errorResponse(401, 'Codely 登录态失效：请重新登录', true)
  }
  if (minted.kind !== 'ok') {
    return errorResponse(502, `Codely 换发 cli_api_key 失败（${minted.reason ?? '未知'}）`)
  }

  const target = `${CODELY_CHAT_BASE}${CHAT_PATH}`
  const headers = signedCodelyHeaders({
    cliApiKey: minted.cliApiKey,
    target,
    sessionId: randomUUID(),
  })
  let res
  try {
    res = await fetch(target, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    })
  } catch (error) {
    return errorResponse(502, `Codely 推理请求失败：${error?.message ?? error}`)
  }
  if (res.status === 401) {
    const text = await res.clone().text().catch(() => '')
    return errorResponse(401, `Codely 推理被拒（401）${text ? `：${text.slice(0, 160)}` : ''}`, true)
  }
  return res
}

// ── 用量 ──────────────────────────────────────────────────────────────────

const DETAIL_TYPE_LABELS = Object.freeze({ gift_credit: '赠送积分' })

function readPoints(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const n = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function buildUsageWindows(payload) {
  const windows = []
  const details = Array.isArray(payload?.details) ? payload.details : []
  for (const detail of details) {
    const remaining = readPoints(detail?.remaining_points)
    if (remaining === undefined) continue
    const type = nonEmpty(detail?.type) ?? '积分'
    const label = DETAIL_TYPE_LABELS[type] ?? type
    windows.push({
      name: label,
      display: detail?.exhausted === true ? `${label} · 已用光` : `剩余 ${remaining} 积分`,
      ...(detail?.exhausted === true ? { aside: '已用光' } : {}),
    })
  }
  if (windows.length === 0) {
    const remaining = readPoints(payload?.remaining_points)
    if (remaining !== undefined) {
      windows.push({
        name: '积分',
        display: payload?.is_exhausted === true ? '积分 · 已用光' : `剩余 ${remaining} 积分`,
        ...(payload?.is_exhausted === true ? { aside: '已用光' } : {}),
      })
    }
  }
  return windows
}

export async function usage(credential, { signal, loadSummary } = {}) {
  const access = accessOf(credential)
  if (access === undefined) return []
  try {
    if (typeof loadSummary === 'function') return loadSummary(access, signal)
    const res = await requestJson(`${CODELY_API_BASE}${USAGE_SUMMARY_PATH}`, {
      headers: { authorization: `Bearer ${access}`, 'x-user-agent': CODELY_USER_AGENT },
      signal,
    })
    if (!res.ok) return []
    return buildUsageWindows(res.json)
  } catch {
    return []
  }
}

export const codelyChannel = {
  id: CHANNEL_ID,
  displayName: CHANNEL_NAME,
  get fallbackModels() { return fallbackCatalog() },
  beginLogin,
  login: beginLogin,
  refresh,
  expired,
  catalog,
  chat,
  usage,
  // Codely 没有签到端点：inactive 表示「本渠道不适用」。
  checkin: () => ({ outcome: 'inactive' }),
}

export default codelyChannel
