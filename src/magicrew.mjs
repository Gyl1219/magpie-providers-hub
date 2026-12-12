// Magicrew · 超级麦吉（letsmagic.cn） / MagiCrew（magicrew.ai）
//
// 一个产品两套云，协议相同、宿主不同、模型不同 —— 本文件导出两个渠道。
//
// ═══ 协议（来自 MYCF711/magpie-magicrew-auth 实机核对）══════════════
// 业务 API   <host>/api/v1/...    要网页 JWT（Bearer）+ organization-code 头
// 模型网关   <host>/v1/...        OpenAI 兼容，要 mgw_ api_key（Bearer）
//
// 三层凭证（有效期完全不同）：
//   ① 网页登录 JWT    30 天
//   ② mgw_ api_key    2 小时   ← 每次请求前若将过期就续
//   ③ refresh_token   7 天，PUT 一次轮换一次（一次性，必须串行）
// ⇒ 登录一次拿 ①，之后 30 天全靠 ③ 自动滚。
//
// 关键端点：
//   POST /api/v1/sessions             手机号+密码登录 → { token, organization_code }
//   POST /api/v1/model-gateway/tokens 签发 api_key（body {}）
//   PUT  /api/v1/model-gateway/tokens { refresh_token } → 新 api_key + 新 refresh_token
//   GET  /api/v1/quota/points/total   积分余额（total_points / expiring_quota_details）
//   GET  /api/v1/flows/models         账号当前能选的模型（value/label/vision）
//   POST <host>/v1/chat/completions   OpenAI 兼容对话（Bearer mgw_ api_key）
//
// 精简版取舍：不含任务系统 / 邀请码 / 剪贴板 / CDP 浏览器登录。
// 登录支持两条路：手机号+密码（API 直连）、或直接粘贴 JWT + 组织码。

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assignExpiryBands, debugLog } from './shared.mjs'
import { isTrustedLoopbackRequest } from './login-security.mjs'
import { browserSelectOptions } from './browser-registry.mjs'
import { readCredsFromFirefoxProfile } from './firefox-profile-creds.mjs'

const REQUEST_TIMEOUT_MS = 30_000
/** api_key 只活 2 小时，提前 10 分钟续。 */
const REFRESH_LEAD_MS = 10 * 60_000
/** 登录窗 10 分钟。 */
const LOGIN_WINDOW_MS = 10 * 60_000

export const SITES = {
  cn: {
    id: 'magicrew',
    displayName: '超级麦吉 (MagiCrew 国内)',
    web: 'https://www.letsmagic.cn',
    host: 'https://i-magic-service.letsmagic.cn',
    /** 每日登录赠送（POST /api/v1/login-gift，当天 23:59:59 到期不累积） */
    dailyGrant: 200,
  },
  intl: {
    id: 'magicrew-intl',
    displayName: 'MagiCrew (国际版)',
    web: 'https://www.magicrew.ai',
    // ⚠ 国际站 host 是 magic-service.magicrew.ai（**无** i- 前缀）——
    //   来源：www.magicrew.ai/workspace 内嵌 MAGIC_SERVICE_BASE_URL。
    //   api.magicrew.ai 是 teamshare 网关，对 /api/v1/* 回 "not match rule path"，别用。
    host: 'https://magic-service.magicrew.ai',
    dailyGrant: 50,
  },
}

// ── HTTP 基础 ────────────────────────────────────────────────────────

class MagicrewError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'MagicrewError'
    Object.assign(this, extra)
  }
}

/** 业务请求头：JWT + organization-code（网关会看 Origin，缺了偶发 403）。 */
function headersFor(site, token, org) {
  const h = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'user-agent': UA,
    accept: 'application/json',
    origin: site.web,
  }
  if (org) h['organization-code'] = org
  return h
}

/** 统一读包：HTTP 非 2xx 或业务 code != 1000 都抛错。 */
async function readBody(res) {
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { message: text.slice(0, 200) }
  }
  if (!res.ok) {
    throw new MagicrewError(body?.message || `HTTP ${res.status}`, { status: res.status, code: body?.code })
  }
  // magic 业务码：1000 = ok，其它当错（有的端点干脆无 code，放过）
  if (body && typeof body.code === 'number' && body.code !== 1000 && body.code !== 0) {
    throw new MagicrewError(body?.message || `业务错误码 ${body.code}`, { code: body.code })
  }
  return body
}

async function jsonRequest(url, { method = 'GET', headers, body, signal } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  return readBody(res)
}

// ── 登录（手机号 + 密码）────────────────────────────────────────────

async function login({ site, phone, password, stateCode = '+86', organizationCode = '' }) {
  const body = await jsonRequest(`${site.host}/api/v1/sessions`, {
    method: 'POST',
    headers: headersFor(site, '', organizationCode),
    body: JSON.stringify({
      type: 'phone_password',
      phone: String(phone || '').replace(/[^\d]/g, ''),
      password: password || '',
      state_code: stateCode || '+86',
      organization_code: organizationCode || '',
      email: '',
      redirect: '',
      invite_code: '',
    }),
  })
  const d = body?.data ?? body
  // 字段名官方文档没有 —— 三种写法都兜住
  const token = d?.token || d?.access_token || d?.accessToken || d?.jwt || ''
  if (!token) throw new MagicrewError('登录成功但没拿到 token')
  return {
    token,
    organizationCode: d?.organization_code || d?.organizationCode || organizationCode || '',
    nickname: d?.name || d?.nickname || d?.phone || phone || undefined,
  }
}

// ── 账号资料（昵称自愈）──────────────────────────────────────────────
//
// 上游 iJetLi/dsh-providers-hub 2026-10-30 的 6fa7472 报障：昵称**只在登录那一刻**
// 取一次 ⇒ 登录响应里没带 name/phone 的账号，卡片就一直显示产品名（国际站尤其常见，
// 它不返回手机号）。修法是登录后补查一次资料。
//
// ⚠️ 端点必须是 `/api/v1/contact/accounts/me/users` ——
//    不带 `/users` 的那条实测 404（上游注释明确记过）。
const PROFILE_PATH = '/api/v1/contact/accounts/me/users'
/** 登录路径上的小超时：拿不到昵称就安静回落，不能让登录卡住。 */
const PROFILE_TIMEOUT_MS = 6_000

/**
 * 读本账号资料。**拿不到 ⇒ 抛**（不静默假装「没有昵称」）。
 * 失败语义刻意是抛，让调用方（`resolveNickname`）能区分「上游说没有昵称」与
 * 「我们根本没读到」—— 后者要留痕，前者只该安静回落。
 */
export async function fetchProfile(site, { token, organizationCode, signal } = {}) {
  const body = await jsonRequest(`${site.host}${PROFILE_PATH}`, {
    headers: headersFor(site, token, organizationCode),
    signal: signal ?? AbortSignal.timeout(PROFILE_TIMEOUT_MS),
  })
  const d = body?.data ?? {}
  const raw = d.items
  const rows = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : [d])
  const item = rows.find((x) => x && typeof x === 'object' && !Array.isArray(x))
  if (item === undefined) throw new MagicrewError('账号资料为空（上游没有返回任何条目）')
  const str = (key) => (typeof item[key] === 'string' && item[key].length > 0 ? item[key] : undefined)
  const nickname = str('nickname') ?? str('real_name')
  const realName = str('real_name') ?? ''
  const phone = str('phone') ?? ''
  if (nickname === undefined && realName.length === 0 && phone.length === 0) {
    throw new MagicrewError('账号资料里没有任何可用字段（nickname/real_name/phone）')
  }
  return { nickname: nickname ?? '', realName, phone }
}

/**
 * 取展示昵称：凭据里已有就直接用（零请求）；没有才补查一次资料。
 * 查不到 ⇒ 返回 undefined（保持「无昵称」，由上层回落到渠道显示名），**不抛**。
 */
export async function resolveNickname(site, credential, signal) {
  const existing = typeof credential?.nickname === 'string' ? credential.nickname.trim() : ''
  if (existing.length > 0) return existing
  try {
    const profile = await fetchProfile(site, {
      token: credential?.token,
      organizationCode: credential?.organizationCode,
      signal,
    })
    return profile.nickname.length > 0 ? profile.nickname : undefined
  } catch (error) {
    debugLog(`magicrew ${site.id}: 昵称自愈失败（保持无昵称）：${error?.message ?? String(error)}`)
    return undefined
  }
}

// ── 模型网关 key：签发 / 续期 ────────────────────────────────────────
// ⚠ 这些是模块级函数，site 由调用方（渠道闭包）传入 —— 凭据里**不放** site，
//   否则 site 对象会被一起序列化进 magpie 账号槽 / sidecar（冗余）。

async function issueGatewayKey(site, credential) {
  const { token, organizationCode } = credential
  const body = await jsonRequest(`${site.host}/api/v1/model-gateway/tokens`, {
    method: 'POST',
    headers: headersFor(site, token, organizationCode),
    body: '{}',
  })
  const d = body?.data ?? {}
  if (!d.api_key) throw new MagicrewError('签发密钥失败：没有 api_key')
  return {
    apiKey: d.api_key,
    refreshToken: d.refresh_token,
    apiKeyExpiresAt: d.api_key_expires_at,
    refreshTokenExpiresAt: d.refresh_token_expires_at,
  }
}

/** refresh_token 换新 api_key；refresh_token 轮换（一次性，串行调用）。 */
async function refreshGatewayKey(site, credential) {
  const { refreshToken } = credential
  if (!refreshToken) throw new MagicrewError('无 refresh_token，需重新登录')
  const body = await jsonRequest(`${site.host}/api/v1/model-gateway/tokens`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'user-agent': UA, origin: site.web },
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
  const d = body?.data ?? {}
  if (!d.api_key) throw new MagicrewError('续期失败：没有 api_key')
  return {
    apiKey: d.api_key,
    refreshToken: d.refresh_token || refreshToken,
    apiKeyExpiresAt: d.api_key_expires_at,
    refreshTokenExpiresAt: d.refresh_token_expires_at,
  }
}

// ── 积分额度 ─────────────────────────────────────────────────────────

async function fetchPoints(site, credential) {
  const { token, organizationCode } = credential
  const body = await jsonRequest(`${site.host}/api/v1/quota/points/total`, {
    headers: headersFor(site, token, organizationCode),
  })
  const d = body?.data ?? {}
  return {
    total: Number(d.total_points ?? 0),
    expiring: (d.expiring_quota_details ?? []).map((q) => ({
      points: Number(q.remaining_points ?? 0),
      expiresAt: q.expires_at,
    })),
    nextGrant: d.next_cycle_grant ?? null,
  }
}

// ── 请求体改写（四条实测，来自 MYCF711/magpie-magicrew-auth 0.3.23–0.3.26）─────
// ① max_tokens < 512 → 512：推理模型的 reasoning 会把小额度吃光，content 返回空串
//    （实测 glm-5.3-flash：64 → finish_reason:"length" 且 content:""）
// ② stream:true → 补 stream_options.include_usage：magicrew 流式默认不返回 usage，
//    magpie 新版靠收尾 chunk 判定「流正常结束」，缺了报「Stream ended without
//    finish_reason」然后重试
// ③ ④ tools 的 schema：additionalProperties:{} → true；items:{} → 删除
//    （上游网关不认这两个空对象；只走真正的 schema 位置，不碰 properties 键名/
//     enum/default 值 —— 旧写法递归一切对象会误改同名的工具参数）
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])
const SCHEMA_ONE = new Set([
  'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'contains', 'not',
  'if', 'then', 'else', 'contentSchema', 'items', 'additionalItems', 'unevaluatedItems',
])
const SCHEMA_LIST = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

function walkSchema(node, visit) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false
  let changed = visit(node)
  for (const [k, v] of Object.entries(node)) {
    if (!v || typeof v !== 'object') continue
    if (SCHEMA_MAPS.has(k) && !Array.isArray(v)) {
      for (const child of Object.values(v)) if (walkSchema(child, visit)) changed = true
      continue
    }
    if (SCHEMA_LIST.has(k) && Array.isArray(v)) {
      for (const child of v) if (walkSchema(child, visit)) changed = true
      continue
    }
    if (SCHEMA_ONE.has(k)) {
      if (Array.isArray(v)) {
        for (const child of v) if (walkSchema(child, visit)) changed = true
      } else if (walkSchema(v, visit)) changed = true
      continue
    }
    if (k === 'dependencies' && !Array.isArray(v)) {
      for (const child of Object.values(v)) {
        if (child && typeof child === 'object' && !Array.isArray(child) && walkSchema(child, visit)) changed = true
      }
    }
  }
  return changed
}

/** additionalProperties: {} → true（布尔值原样留着：false 是「不许额外属性」，语义相反） */
function loosenAdditionalProperties(node) {
  return walkSchema(node, (n) => {
    if (!Object.hasOwn(n, 'additionalProperties')) return false
    if (typeof n.additionalProperties === 'boolean') return false
    const v = n.additionalProperties
    const emptyObject = v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0
    if (!emptyObject) return false
    n.additionalProperties = true
    return true
  })
}

/** items: {} 或 items: true → 删除 items（上游不认空 items） */
function loosenEmptyItems(node) {
  return walkSchema(node, (n) => {
    if (!Object.hasOwn(n, 'items')) return false
    const v = n.items
    const emptyObject = v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0
    if (!emptyObject && v !== true) return false
    delete n.items
    return true
  })
}

/** 就地改写发往 magicrew 网关的请求体（正文是 object，不是字符串）。 */
function sanitizeChatBody(body) {
  if (!body || typeof body !== 'object') return body
  const max = Number(body.max_tokens)
  if (Number.isFinite(max) && max > 0 && max < 512) body.max_tokens = 512
  if (body.stream === true && !body.stream_options) body.stream_options = { include_usage: true }
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      const p = t?.function?.parameters
      if (!p || typeof p !== 'object') continue
      loosenAdditionalProperties(p)
      loosenEmptyItems(p)
    }
  }
  return body
}

// ── 上游「积分不足」的 400 → 402（0.3.26 实测）────────────────────────
// 上游用 HTTP 400 报「可用积分已不足」；magpie 的 retryable() 的 400 分支只查
// quotaWords（quota|余额|额度|欠费），不含「积分」「充值」⇒ 判成不可重试 ⇒
// 整轮直接失败、账号也不 rest、同 provider 的其它账号一次都不问。
// 改写成 402 Payment Required（retryable 无条件 true + failCredit 会 rest 30 分钟
// 并换下一个账号），body 原样保留。
const CREDIT_EXHAUSTED = /(?:积分|余额)(?:已|额度)?不足|可用积分不足|insufficient\s+(?:credit|credits|balance|fund|funds|point|points)|(?:credit|credits|point|points|balance)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted)|out\s+of\s+(?:credit|credits|points?|balance)/i

function isCreditExhausted(text) {
  return CREDIT_EXHAUSTED.test(String(text ?? ''))
}

// ── 模型 ─────────────────────────────────────────────────────────────

async function fetchModels(site, credential) {
  const { token, organizationCode } = credential
  const body = await jsonRequest(`${site.host}/api/v1/flows/models`, {
    headers: headersFor(site, token, organizationCode),
  })
  const list = body?.data?.models ?? []
  return list.map((m) => ({
    id: String(m.value ?? ''),
    name: String(m.label || m.value || '').trim(),
    vision: !!m.vision,
  })).filter((m) => m.id)
}

// ── 上下文窗口：向 magpie 自己的模型库查（**别自己编**）──────────────
// magicrew 的两个模型接口都不返回 context —— 早前一律填 256K，后果是反的：
// agent 拿 256K 判断「放不下了」，而实际窗口是 1M，白砍掉四分之三
// （pi-ai "context overflow" 就是这么来的）。查不到才兜底 1M：
//   给大了超限上游会报错（用户看得到）；给小了 agent 静默拒绝 —— 更难查。
const FALLBACK_CONTEXT = 1_048_576
let ctxCache = null
let ctxCacheAt = 0
const CTX_CACHE_MS = 10 * 60_000

function loadModelLibrary() {
  if (ctxCache && Date.now() - ctxCacheAt < CTX_CACHE_MS) return ctxCache
  const idx = new Map()
  try {
    const raw = readFileSync(join(homedir(), '.cache', 'magpie', 'models.json'), 'utf8')
    const walk = (o) => {
      if (Array.isArray(o)) { for (const v of o) walk(v); return }
      if (!o || typeof o !== 'object') return
      const id = typeof o.id === 'string' ? o.id : ''
      const ctx = o.limit?.context ?? o.context_length ?? o.context_window
      if (id && Number(ctx) > 0) {
        idx.set(id.toLowerCase(), Number(ctx))
        // 同一模型可能挂多个厂商前缀下，只留最大值（那才是它真能收的）
        const tail = id.toLowerCase().split('/').pop()
        if (tail) {
          const prev = idx.get(`~${tail}`) || 0
          if (Number(ctx) > prev) idx.set(`~${tail}`, Number(ctx))
        }
      }
      for (const v of Object.values(o)) walk(v)
    }
    walk(JSON.parse(raw))
  } catch { /* 模型库不存在 → 兜底 */ }
  ctxCache = idx
  ctxCacheAt = Date.now()
  return idx
}

/** 模型的上下文窗口：全名命中 → 尾段命中 → 同模型跨厂商最大值 → 兜底 1M。 */
function contextOf(modelId) {
  const id = String(modelId || '').toLowerCase()
  if (!id) return FALLBACK_CONTEXT
  const idx = loadModelLibrary()
  if (idx.has(id)) return idx.get(id)
  if (idx.has(`~${id}`)) return idx.get(`~${id}`)
  let best = 0
  for (const [k, v] of idx) {
    if (k.startsWith('~')) continue
    if (k.endsWith(`/${id}`) && v > best) best = v
  }
  return best || FALLBACK_CONTEXT
}

// ── 签到（每日登录赠送 + 新手福利任务）───────────────────────────────
// 协议（MYCF711/magpie-magicrew-auth 实测）：
//   POST /api/v1/login-gift                              无请求体 → {granted, point_amount, message}
//     · 幂等：当天已领过 → granted:false（HTTP 仍 200），可每天无脑调
//     · 国内 +200/天、国际 +50/天，奖励进当天 23:59:59 到期的额度包
//   GET  /api/v1/onboarding/tasks                        → data.tasks[]（code/title/points/status/reward_status）
//   PUT  /api/v1/onboarding/tasks/{code}/completion      body {} → data.points；9303 = 不支持手动完成
//   ⚠ 两套机制独立：每日登录赠送 ≠ 新手福利（国际站 tasks 恒空，靠它领不到每日赠送）

async function claimLoginGift(site, credential) {
  const body = await jsonRequest(`${site.host}/api/v1/login-gift`, {
    method: 'POST',
    headers: headersFor(site, credential.token, credential.organizationCode),
    body: '',
  })
  const d = body?.data ?? {}
  return { granted: Boolean(d.granted), points: Number(d.point_amount ?? 0), message: String(d.message ?? '') }
}

async function fetchOnboardingTasks(site, credential) {
  const body = await jsonRequest(`${site.host}/api/v1/onboarding/tasks`, {
    headers: headersFor(site, credential.token, credential.organizationCode),
  })
  return (body?.data?.tasks ?? []).map((t) => ({
    code: String(t.code ?? ''),
    title: String(t.title ?? t.code ?? ''),
    points: Number(t.points ?? 0),
    status: t.status,
    rewardStatus: t.reward_status,
  })).filter((t) => t.code)
}

async function completeOnboardingTask(site, credential, code) {
  return jsonRequest(`${site.host}/api/v1/onboarding/tasks/${encodeURIComponent(code)}/completion`, {
    method: 'PUT',
    headers: headersFor(site, credential.token, credential.organizationCode),
    body: '{}',
  })
}



/** 用 ctx = { site, ... } 造一个渠道对象，符合 providers-hub 的渠道契约。 */
export function makeChannel(site) {
  const CHANNEL_ID = site.id
  const DISPLAY_NAME = site.displayName

  /**
 * 载体页 HTML：一键浏览器登录（推荐）/ 手机号+密码 / 粘贴 JWT。
 * 浏览器登录卡片由浏览器登记表渲染（存在的亮、未装的灰、自定义路径可填）。
 */

/** HTML 转义（进标签体）。 */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
/** HTML 属性转义（同 esc，够用）。 */
const escAttr = esc

function renderLoginPage() {
  const browsers = browserSelectOptions()
  const card = (b) => {
    const title = b.note || (b.kind === 'bidi' ? 'WebDriver BiDi' : 'CDP')
    const tail = b.installed ? '' : '<span class="br-miss">未安装</span>'
    return `<button class="big br${b.installed ? '' : ' off'}" data-id="${escAttr(b.id)}"${b.installed ? '' : ' disabled'}>
      <span class="br-label">${esc(b.label)}${tail}</span><span class="br-kind">${esc(title)}</span>
    </button>`
  }
  const cdpCards = browsers.filter((b) => b.kind === 'chromium').map(card).join('')
  const bidiCards = browsers.filter((b) => b.kind === 'bidi').map(card).join('')
  const customCard = `
  <div class="card custom" style="margin-top:14px">
    <input id="custom-exe" placeholder="浏览器 exe 路径（如 C:\\Program Files\\Mozilla Firefox\\firefox.exe）">
    <button id="custom-go" style="background:#64748b">用自定义路径登录</button>
  </div>`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 ${DISPLAY_NAME}</title>
<style>
  :root{color-scheme:light dark}
  body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:460px;margin:40px auto;padding:0 20px}
  h1{font-size:18px;margin:0 0 4px}
  .sub{color:#888;font-size:12px;margin-bottom:20px}
  label{display:block;font-size:12px;color:#666;margin:14px 0 4px}
  input{width:100%;box-sizing:border-box;padding:9px 12px;border:1px solid #ccc;border-radius:8px;font-size:14px}
  button{width:100%;padding:11px;margin-top:16px;border:0;border-radius:8px;background:#0ea5e9;color:#fff;font-size:15px;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  .big{padding:14px;font-size:16px;background:#16a34a;display:flex;flex-direction:column;align-items:flex-start;gap:2px}
  .br{grid-column:1/-1}
  .br.off{background:#9ca3af;opacity:.55;cursor:not-allowed}
  .br-label{font-size:15px}
  .br-miss{font-size:11px;color:#fee2e2;margin-left:8px;font-weight:normal}
  .br-kind{font-size:11px;opacity:.85}
  .col{margin-top:12px;padding:10px 12px;border:1px solid #ddd;border-radius:10px}
  .col h2{font-size:13px;margin:0 0 4px;color:#666}
  .err{color:#e11d48;font-size:13px;margin-top:12px;min-height:18px}
  .ok{color:#16a34a;font-size:13px;margin-top:12px}
  .hint{color:#888;font-size:12px;margin-top:8px;line-height:1.6}
  details{margin-top:22px}
  summary{cursor:pointer;color:#666;font-size:13px}
  .sep{margin:22px 0 6px;border-top:1px solid #ddd;padding-top:14px;color:#999;font-size:12px}
</style></head><body>
<h1>登录 ${DISPLAY_NAME}</h1>
<div class="sub">${site.web}</div>

<div class="col" role="group" aria-label="CDP 浏览器">
  <h2>CDP 通道（Chrome 内核）</h2>
  ${cdpCards}
</div>
<div class="col" role="group" aria-label="BiDi 浏览器">
  <h2>BiDi 通道（WebDriver BiDi）</h2>
  ${bidiCards}
</div>
${customCard}
<div class="hint">选一个浏览器 → 弹出窗口 → 在里面用微信 / 手机号 / 邮箱 / 飞书登录 → 自动接上，无需回来点任何按钮。Firefox 走 WebDriver BiDi 通路，Chrome / Edge / Brave 走 CDP。<br>若 10 秒内没看到新窗口，请检查任务栏（窗口可能在后面或被最小化），或换另一个浏览器试试。<br>选 <b>Google</b> 登录时：请点下面第二个按钮，而不是在弹出的窗口里点你的 Google 账号 —— 插件自己那个窗口里的 Google 会被 Google 拒（「此浏览器或应用可能不安全」）。</div>
<button id="google-handoff">①′ 用上面选定的浏览器走 Google 登录</button>
<div class="hint">只把你上面选定的那个浏览器（你自己的日常实例，不是插件这个窗口）打开到同一张登录页完成 Google 登录。它不会读取任何登录态；登录完成后请点下面的 ①″。</div>
<button id="profile-login">①″ 读取我日常浏览器的登录态（不打开新窗口）</button>
<div class="hint">只读本机浏览器 profile 里 ${site.web} 的 localStorage（Firefox / Edge / Chrome 均可，不上传）。适合你已经在日常浏览器里登录过的情况——点了直接接上，连插件窗口都不用开。</div>
<div class="err" id="err"></div>

<div class="sep">或</div>

<label>手机号</label>
<input id="phone" inputmode="numeric" placeholder="不带国家码">
<label>密码</label>
<input id="password" type="password" placeholder="登录密码">
<button id="go">② 手机号 + 密码登录</button>

<details>
  <summary>③ 或者直接粘贴 JWT + 组织码</summary>
  <div class="hint">打开 ${site.web} 并登录，F12 → Network 取 <code>authorization</code>（Bearer 后的 JWT）与 <code>organization-code</code>。</div>
  <label>JWT</label>
  <input id="jwt" placeholder="eyJ...">
  <label>组织码 organization-code</label>
  <input id="org" placeholder="organization-code">
  <button id="go-jwt" style="background:#475569">用 JWT 登录</button>
</details>

<script>
const $ = (id) => document.getElementById(id)
const errEl = $('err')
const err = (m) => { errEl.textContent = m }
const okScreen = () => { document.body.innerHTML = '<h1>登录成功</h1><div class="ok">可以关闭此页面返回 magpie</div>' }
async function post(path, body) {
  let r
  try {
    r = await fetch(path, {
      method:'POST',
      headers:{'content-type':'application/json'},
      body: JSON.stringify(body || {}),
    })
  } catch (e) {
    // fetch 在网络层失败（不是 HTTP 403/500）：最常见是**这个页面背后的登录服务已经退出**
    //（换过插件、重启过 magpie、或页面开太久）。NetworkError 不会被后端捕获，必须在这里讲清楚。
    throw new Error('连不上本地登录服务（NetworkError）—— 这个页面可能已过期。请回到 magpie 重新点一次「登录」，用新打开的页面操作，不要刷新旧页面。')
  }
  return r.json()
}
// 卡片点击 → 用选中的浏览器 id 登录（未安装的按钮是 disabled，点不到）
document.querySelectorAll('button.br:not(.off)').forEach((btn) => {
  btn.addEventListener('click', () => browserLogin({ id: btn.dataset.id }, btn))
})
$('custom-go').addEventListener('click', () => browserLogin($('custom-exe').value.trim(), $('custom-go')))
async function browserLogin(which, btn) {
  btn.disabled = true
  $('google-handoff').disabled = false
  err('正在拉起浏览器…（登录成功后这里会自动跳转）')
  try {
    const r = await post('/api/browser-login', { exePath: which })
    if (!r.ok) throw new Error(r.message || '浏览器登录失败')
    okScreen()
  } catch (e) { err(e.message); btn.disabled = false }
}
$('google-handoff').addEventListener('click', async () => {
  $('google-handoff').disabled = true
  err('已切到你日常的浏览器窗口完成 Google 登录…（两只窗口就是同一张登录页）')
  try {
    const r = await post('/api/google-handoff')
    if (!r.ok) throw new Error(r.message || '交接失败')
    err('已用你选定的浏览器打开登录页 —— 完成登录后点「①″ 读取我日常浏览器的登录态」')
    $('google-handoff').disabled = false
  } catch (e) { err(e.message); $('google-handoff').disabled = false }
})
$('profile-login').addEventListener('click', async () => {
  $('profile-login').disabled = true
  err('正在读取你日常浏览器的登录态…')
  try {
    const r = await post('/api/profile-login')
    if (!r.ok) throw new Error(r.message || '读取失败')
    okScreen()
  } catch (e) { err(e.message); $('profile-login').disabled = false }
})
$('go').addEventListener('click', async () => {
  const phone = $('phone').value.trim(), password = $('password').value
  if (!phone || !password) return err('填手机号和密码')
  $('go').disabled = true; err('登录中…')
  try {
    const r = await post('/api/login', { phone, password })
    if (!r.ok) throw new Error(r.message || '登录失败')
    okScreen()
  } catch (e) { err(e.message) } finally { $('go').disabled = false }
})
$('go-jwt').addEventListener('click', async () => {
  const token = $('jwt').value.trim(), organizationCode = $('org').value.trim()
  if (!token) return err('填 JWT')
  err('校验中…')
  try {
    const r = await post('/api/login-jwt', { token, organizationCode })
    if (!r.ok) throw new Error(r.message || 'JWT 无效')
    okScreen()
  } catch (e) { err(e.message) }
})
</script>
</body></html>`
  }

  /**
   * 载体页登录：起一个本机 HTTP 服务。三条路：
   *   ① 一键浏览器登录（CDP 拉起 Chrome，读 localStorage）
   *   ② 手机号 + 密码（调 API）
   *   ③ 粘贴 JWT + 组织码
   */
  async function beginLogin(openBrowser) {
    const { createServer } = await import('node:http')
    let settleOk, settleFail
    const result = new Promise((resolve, reject) => { settleOk = resolve; settleFail = reject })
    result.catch(() => {})
    let server
    let closed = false
    let timer
    // settle 之后 waitForCreds 要能尽快停下（否则插件窗口会多开 5 分钟）
    let finished = false
    const closeServer = () => new Promise((resolve) => {
      if (closed || !server) return resolve()
      closed = true
      server.close(() => resolve())
    })
    const settle = (ok, value) => {
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      void closeServer()
      ok ? settleOk(value) : settleFail(value)
    }
    timer = setTimeout(() => settle(false, new Error(`${DISPLAY_NAME} 登录超时（10 分钟无操作）`)), LOGIN_WINDOW_MS)

    const sendJson = (res, status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }

    // ① 开窗后会话挂在这：①″（读取日常浏览器登录态）settle 之后，
    //    waitForCreds 用它检查是否该提前收工。
    let activeBrowserSession

    // ⚠ 先声明再在 listen 决议后赋值（同 astudio）：handler 要读它做同源校验。
    let port = 0
    server = createServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      try {
        // 这四个 /api/* 都改登录状态（登录、JWT 登录、浏览器登录、Google 交接），
        // 任意网页都能往 127.0.0.1 打；浏览器对 POST 必带 Origin，非本页源即为跨站。
        if (!isTrustedLoopbackRequest(req, port)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('forbidden')
          return
        }
        if (pathname === '/' || pathname === '/login') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(renderLoginPage())
          return
        }
        if (pathname === '/api/login') {
          const body = await new Response(req).json().catch(() => ({}))
          const loginResult = await login({
            site,
            phone: String(body.phone ?? ''),
            password: String(body.password ?? ''),
          })
          // 登录成功后立刻签发 api_key，做成完整凭据（凭据里不放 site）
          const gw = await issueGatewayKey(site, { token: loginResult.token, organizationCode: loginResult.organizationCode })
          sendJson(res, 200, { ok: true })
          settle(true, {
            token: loginResult.token,
            organizationCode: loginResult.organizationCode,
            nickname: await resolveNickname(site, loginResult),
            apiKey: gw.apiKey,
            refreshToken: gw.refreshToken,
            apiKeyExpiresAt: gw.apiKeyExpiresAt,
            refreshTokenExpiresAt: gw.refreshTokenExpiresAt,
          })
          return
        }
        if (pathname === '/api/login-jwt') {
          const body = await new Response(req).json().catch(() => ({}))
          const token = String(body.token ?? '').trim()
          const organizationCode = String(body.organizationCode ?? '').trim()
          // 校验：拉一次积分（能读到说明 JWT 有效）
          await fetchPoints(site, { token, organizationCode })
          const gw = await issueGatewayKey(site, { token, organizationCode })
          sendJson(res, 200, { ok: true })
          settle(true, {
            token,
            organizationCode,
            nickname: await resolveNickname(site, { token, organizationCode }),
            apiKey: gw.apiKey,
            refreshToken: gw.refreshToken,
            apiKeyExpiresAt: gw.apiKeyExpiresAt,
            refreshTokenExpiresAt: gw.refreshTokenExpiresAt,
          })
          return
        }
        if (pathname === '/api/browser-login') {
          // 一键浏览器登录：拉起选中的浏览器 → 等 localStorage 里的 jwt+org → 关窗 → 签发 key
          // ⚠ exePath 来自载体页选择器；chromium 走 CDP，Firefox 走 BiDi（分派在 launchBrowser）
          const { launchBrowser, waitForCreds, closeSession } = await import('./magicrew-browser.mjs')
          const body = await new Response(req).json().catch(() => ({}))
          // 选择器传的是 {id:'firefox'|'chrome-bidi'|...}；自定义路径传的是字符串
          const exePath = body.exePath && typeof body.exePath === 'object'
            ? { id: String(body.exePath.id ?? '') }
            : typeof body.exePath === 'string' ? body.exePath.trim() : ''
          let session
          try {
            // 直接开到登录页（/login 实测 200），省得用户再找入口
            session = await launchBrowser(exePath || undefined, `${site.web}/login`)
            activeBrowserSession = session
            // 页面可能落在任意子域，用根域匹配 target（letsmagic.cn / magicrew.ai）
            const hostFragment = new URL(site.web).hostname.replace(/^www\./, '')
            // ①″（读取日常浏览器登录态）成功后 settle 会把 finished 置 true，
            //    这里提前收工并关掉插件自己的窗口。
            const creds = await waitForCreds(session, hostFragment, {
              timeout: 300_000,
              shouldStop: () => finished,
            })
            if (!creds) {
              if (finished) return // ①″ 已经 settle 过了，不重复报错
              throw new Error('浏览器登录超时（5 分钟内未检测到登录完成）')
            }
            const { jwt, org, name } = creds
            // 用读到的 JWT 签发 api_key
            const gw = await issueGatewayKey(site, { token: jwt, organizationCode: org })
            sendJson(res, 200, { ok: true })
            settle(true, {
              token: jwt,
              organizationCode: org,
              nickname: await resolveNickname(site, { nickname: name, token: jwt, organizationCode: org }),
              apiKey: gw.apiKey,
              refreshToken: gw.refreshToken,
              apiKeyExpiresAt: gw.apiKeyExpiresAt,
              refreshTokenExpiresAt: gw.refreshTokenExpiresAt,
            })
          } finally {
            activeBrowserSession = undefined
            void closeSession(session)
          }
          return
        }
        if (pathname === '/api/google-handoff') {
          // ①′（保持上游原语义）：只用**上面选定的**浏览器打开同一张登录页，
          // 让用户在自己日常 profile 里完成 Google 登录（避开插件窗口的 webdriver 被拒）。
          // ⚠ 只打开，不读任何东西；要读取登录态请点 ①″。
          if (!activeBrowserSession) {
            return sendJson(res, 200, { ok: false, message: '请先点上面任一浏览器按钮把登录窗口拉起，再点这个按钮' })
          }
          const { openInDefaultBrowser } = await import('./magicrew-browser.mjs')
          // ⚠ 不传 session：handoff 打开的是**另一个**日常 profile 浏览器进程，
          //   插件自己的临时窗口并不拥有用户默认 profile —— 不能打 defaultProfileBound
          //   （否则 closeSession 会跳过收尾，留下一个多余 FF 窗口）。
          const target = openInDefaultBrowser(`${site.web}/login`, null, activeBrowserSession.browserPath)
          if (!target) return sendJson(res, 200, { ok: false, message: '选定的浏览器不可用，没法走 Google 交接 —— 换其它登录方式' })
          return sendJson(res, 200, { ok: true, exe: target.exe })
        }
        if (pathname === '/api/profile-login') {
          // ①″：从用户日常浏览器的 profile 只读登录态（Firefox sqlite / Chromium LevelDB）。
          // 显式点击才读；不打开任何窗口；不依赖 ① 是否开过。
          const siteHostname = new URL(site.web).hostname
          let creds = null
          try { creds = await readCredsFromFirefoxProfile(siteHostname) } catch { /* 下一来源 */ }
          if (!creds) {
            try {
              const { readCredsFromChromiumProfile } = await import('./chromium-profile-creds.mjs')
              creds = await readCredsFromChromiumProfile(siteHostname)
            } catch { /* ignore */ }
          }
          if (!creds) {
            return sendJson(res, 200, {
              ok: false,
              message: `没在你日常浏览器的 profile 里读到登录态。请确认：① 日常浏览器是 Firefox / Edge / Chrome 之一；② 已经在那个浏览器里登录过 ${site.web}。`,
            })
          }
          const gw = await issueGatewayKey(site, { token: creds.jwt, organizationCode: creds.org })
          sendJson(res, 200, { ok: true })
          settle(true, {
            token: creds.jwt,
            organizationCode: creds.org,
            nickname: await resolveNickname(site, { nickname: creds.name, token: creds.jwt, organizationCode: creds.org }),
            apiKey: gw.apiKey,
            refreshToken: gw.refreshToken,
            apiKeyExpiresAt: gw.apiKeyExpiresAt,
            refreshTokenExpiresAt: gw.refreshTokenExpiresAt,
          })
          return
        }
        sendJson(res, 404, { ok: false, message: 'not found' })
      } catch (error) {
        sendJson(res, 200, { ok: false, message: error?.message ?? String(error) })
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = server.address().port
    const url = `http://127.0.0.1:${port}/login`
    try { openBrowser?.(url) } catch { /* ignore */ }
    return { url, result }
  }

  /** 若 api_key 快过期（或没签过），续期/签发。refresh_token 一次性，串行。 */
  async function ensureApiKey(credential) {
    const now = Date.now()
    // ⚠️ apiKeyExpiresAt 是**日期字符串**（"2026-10-28 03:37:02"），Number() 得 NaN
    //    → 永远判成「没过期」→ 拿死 key 打网关（真机：403 token无效）。必须 isoMs。
    const exp = isoMs(credential?.apiKeyExpiresAt)
    const hasKey = typeof credential?.apiKey === 'string' && credential.apiKey !== ''
    const fresh = hasKey && (!Number.isFinite(exp) || exp - now > REFRESH_LEAD_MS)
    if (fresh) return credential
    if (credential?.refreshToken) {
      const gw = await refreshGatewayKey(site, credential)
      return { ...credential, ...gw }
    }
    // 没 refresh_token（如 JWT 登录但签发失败）：用 JWT 重新签
    if (credential?.token) {
      const gw = await issueGatewayKey(site, credential)
      return { ...credential, ...gw }
    }
    throw new MagicrewError('凭据已失效，请重新登录')
  }

  /**
   * 签到 = ① 每日登录赠送（+dailyGrant/天，幂等）+ ② 新手福利任务（一次性），
   * ③ 复读积分报净变化。语义照原插件 runCheckin。
   * ⚠️ first_ai_work 精简版**不做**：原插件会替账号真的建项目+发消息；
   *   PUT 它回 9303（不支持手动完成）→ 归入「需手动」。
   */
  async function checkin(credential) {
    let before
    try { before = (await fetchPoints(site, credential)).total }
    catch (e) { return { outcome: 'failed', message: `读不到积分：${e?.message ?? e}` } }

    const parts = []
    let claimedAnything = false
    let failed = false

    // ① 每日登录赠送（幂等 —— 已领过 granted:false，不是错误）。
    //   ⚠️ granted:false = 今日的赠送**已经入账**（登录时自动领）—— 如实报 claimed
    //   + 今日额度：magpie 对 done/inactive 渲染成黄/灰「稍后再问」，用户报障
    //   「明明领到了为啥不显示成功」。
    let todayCredit = 0
    try {
      const gift = await claimLoginGift(site, credential)
      if (gift.granted) { claimedAnything = true; todayCredit += gift.points; parts.push(`每日登录 +${gift.points}`) }
      else { claimedAnything = true; todayCredit += site.dailyGrant; parts.push(`每日登录已领过（今日 +${site.dailyGrant} 已入账）`) }
    } catch (e) { failed = true; parts.push(`每日登录失败：${e?.message ?? e}`) }

    // ② 新手福利任务（一次性）
    try {
      const tasks = await fetchOnboardingTasks(site, credential)
      if (tasks.length === 0) {
        parts.push('无新手任务')
      } else {
        const pending = tasks.filter((t) => t.status !== 'COMPLETED' && t.rewardStatus !== 'GRANTED')
        if (pending.length === 0) parts.push(`新手福利 ${tasks.length} 项均已领完`)
        else {
          let ok = 0
          const skipped = []
          const errs = []
          for (const t of pending) {
            if (t.code === 'first_ai_work') { skipped.push(t.title); continue }
            try {
              await completeOnboardingTask(site, credential, t.code)
              ok++
              claimedAnything = true
            } catch (e) {
              if (String(e?.code) === '9303') skipped.push(t.title)
              else errs.push(`${t.title}：${e?.message ?? e}`)
            }
            await new Promise((r) => setTimeout(r, 400)) // 服务端限流留余地
          }
          if (ok > 0) parts.push(`新手福利完成 ${ok} 项`)
          if (skipped.length) parts.push(`需手动：${skipped.join('、')}`)
          if (errs.length) { failed = true; parts.push(`新手福利失败：${errs.join('；')}`) }
        }
      }
    } catch (e) { failed = true; parts.push(`新手任务读取失败：${e?.message ?? e}`) }

    // ③ 复读积分，报净变化。credit：本次净增优先；无净增（都领过了）时报
    //   今日已入账的每日赠送 —— 让 magpie 显示绿色「今日已签到 +N」而不是黄/灰。
    let after = before
    try { after = (await fetchPoints(site, credential)).total } catch { /* 读不到按无变化 */ }
    const gained = Math.max(0, after - before)
    if (gained > 0) claimedAnything = true
    const credit = gained > 0 ? gained : todayCredit
    const head = gained > 0 ? `积分 +${gained}（${before} → ${after}）` : `积分 ${after}（本次无变动）`
    return {
      outcome: claimedAnything ? 'claimed' : failed ? 'failed' : 'done',
      ...(credit > 0 ? { credit } : {}),
      message: [head, ...parts].join('。'),
    }
  }

  async function usage(credential) {
    try {
      const points = await fetchPoints(site, credential)
      const nowMs = Date.now()
      // ── 滚动指针分档（shared.mjs 的 assignExpiryBands）+ **长期合并** ──
      // 每个到期积分包先成一个桶；「临期」= 最早到期的未耗尽桶（FEFO 头）单独显示
      // —— 服务端正在扣的就是它。⚠️ 其余**长期包合并成一个窗口**（用户定案：
      // 「长期分那么多包干嘛？合并」—— 新手任务/活动奖励每笔各成一包，一条条列
      // 出来一屏全是黄胶囊）。合并窗 display 照 AutoClaw：「共 K 批 · 最早 MM-DD 到期」。
      const endOfToday = new Date(nowMs)
      endOfToday.setHours(23, 59, 59, 0)
      const eodMs = endOfToday.getTime()
      const isDailyGrant = (q) => {
        const ms = isoMs(q.expiresAt)
        return ms !== undefined && Math.abs(ms - eodMs) <= 60_000 // 当天 23:59:59
      }
      const buckets = []
      for (const q of points.expiring) {
        buckets.push({
          label: isDailyGrant(q) ? '每日赠送' : '积分包',
          remaining: q.points,
          expireMs: isoMs(q.expiresAt),
          expireRaw: q.expiresAt,
        })
      }
      const expiringSum = points.expiring.reduce((s, q) => s + q.points, 0)
      const permanent = Math.max(0, points.total - expiringSum)
      if (permanent > 0) {
        buckets.push({ label: '积分余额', remaining: permanent, expireMs: undefined, expireRaw: '' })
      }
      assignExpiryBands(buckets, nowMs)

      const shortDate = (v) => {
        const ms = isoMs(v)
        return ms === undefined ? undefined : fmtDate(ms)
      }
      const windows = []
      // ① 临期指针单独显示（最早到期的未耗尽桶）
      const pointer = buckets.find((b) => typeof b.band === 'string' && b.band.startsWith('临期'))
      if (pointer !== undefined) {
        const expiryShort = shortDate(pointer.expireRaw)
        /**
         * ⚠️ 「每日赠送」有**确定的分母**：`site.dailyGrant`（国内 200 / 国际 50，
         * 与签到接口的发放量同源）。没有它时进度条只能恒满（`used: 0`），
         * 用户看不出今天已经花掉多少 —— 真机 2026-10-31 报障。
         * 只在这一桶的剩余量不超过发放量时启用（超了就说明不是纯当日赠送，
         * 宁可不给分母，也不显示「250 / 200」这种不可能的数）。
         */
        const dailyTotal = pointer.label === '每日赠送' && Number.isFinite(site.dailyGrant)
          && pointer.remaining <= site.dailyGrant ? site.dailyGrant : undefined
        const usedAmount = dailyTotal !== undefined
          ? Math.min(dailyTotal, Math.max(0, dailyTotal - pointer.remaining))
          : undefined
        windows.push({
          name: `${pointer.label} · ${pointer.band}`,
          used: usedAmount !== undefined ? Math.round((usedAmount / dailyTotal) * 100) : 0,
          // 有分母才给 amount/limit/unit —— 有它们 magpie 才拼「剩余 / 总量 积分 · 剩余 X%」
          ...(usedAmount !== undefined ? { amount: usedAmount, limit: dailyTotal, unit: '积分' } : {}),
          // resetsAt = 窗口边界：magpie 靠它画「剩余额度走势」的**投影虚线**
          //（不带就只有空坐标轴 —— 真机 2026-10-31 用户报障「没有虚线功能」）。
          ...(Number.isFinite(pointer.expireMs) ? { resetsAt: new Date(pointer.expireMs).toISOString() } : {}),
          display: `剩余 ${pointer.remaining}${expiryShort !== undefined ? ` · ${expiryShort} 到期` : ''}`,
        })
      }
      // ② 长期包合并成一个窗口（多批带批数 + 最早到期；单批带自己的到期日）
      const longs = buckets.filter((b) => b.band === '长期')
      if (longs.length > 0) {
        const sum = longs.reduce((s, b) => s + b.remaining, 0)
        const earliestMs = longs.map((b) => b.expireMs).filter(Number.isFinite).sort((a, b) => a - b)[0]
        const tail = longs.length > 1
          ? ` · 共 ${longs.length} 批 · 最早 ${fmtDate(earliestMs)} 到期`
          : ` · ${fmtDate(earliestMs)} 到期`
        windows.push({
          name: '积分包 · 长期',
          used: 0,
          // 合并窗口的边界 = 最早到期那批（先失效的那笔决定窗口结束）
          ...(Number.isFinite(earliestMs) ? { resetsAt: new Date(earliestMs).toISOString() } : {}),
          display: `剩余 ${sum}${tail}`,
        })
      }
      // ③ 永久余额单独
      for (const b of buckets.filter((x) => x.band === '永久')) {
        // ⚠️⚠️ **不要发 balance**（2026-10-31 真机，用户报障「永久没有进度条和百分比」）。
        //    magpie 的渲染规则（从二进制里的前端代码读到，非猜测）：
        //      quotaNoShare(w) = !!w.text || w.used == null || **w.balance != null**
        //      quotaText(w)    = w.balance != null ? "{n} left" : count + " · " + pct
        //      if (!w.unlimited && !quotaNoShare(w)) 才 append(track)   ← 进度条
        //    ⇒ 带 balance 的窗口被当成「钱包」，**永远不出百分比、不出进度条**，
        //      只显示「981 积分」。这正是我们之前那张卡的样子。
        //    正确形态（对齐 community 的 officeace-auth）：给 limit + amount + unit，
        //      quotaCount = `${limit - amount} / ${limit} ${unit}`（quotaLeft 口径）
        //      pct        = 100 - used
        //    ⇒ 卡片显示「981 / 981 积分 · 剩余 100%」+ 满进度条。
        //    ⚠️ 永久余额没有「上限」可言，limit 取当前余额（= 这堆存量一分未动），
        //      与 officeace 对试用桶的做法同款（500 / 500 · 剩余 100%）。
        windows.push({
          name: `${b.label} · 永久`,
          used: 0,
          amount: 0,
          limit: b.remaining,
          unit: '积分',
          display: `剩余 ${b.remaining}`,
        })
      }
      // ④ 已耗尽 → aside 折叠（不占主位）
      for (const b of buckets.filter((x) => x.band === '已耗尽')) {
        windows.push({ name: `${b.label} · 已耗尽`, used: 100, aside: true, display: `剩余 ${b.remaining}` })
      }
      if (windows.length === 0) windows.push({ name: '积分余额', used: 0, display: `剩余 ${points.total}` })
      return windows
    } catch (error) {
      const expired = /401|403|token|登录|会话|失效|unauthor/i.test(error?.message ?? '')
      return [{ name: DISPLAY_NAME, used: 0, display: expired ? '登录会话已失效，需重新登录' : `积分查询失败：${error?.message ?? error}` }]
    }
  }

  async function refresh(credential) {
    // 续期就是换 api_key（refresh_token 轮换）。返回更新后的完整凭据。
    const next = await ensureApiKey(credential)
    return next
  }

  /**
   * 模型目录：`GET /api/v1/flows/models`（网页模型选择器里能选的那些）。
   * ⚠️ 别用 /v1/models —— 那个混着 VIP 锁定、生图、embedding，用户会选到调不动的。
   * 上下文窗口向 magpie 模型库查（接口不返回 context）。
   */
  async function catalog(credential) {
    const models = await fetchModels(site, credential)
    const out = {}
    for (const m of models) {
      out[m.id] = {
        name: m.name,
        limit: { context: contextOf(m.id), output: 64_000 },
        tool_call: true,
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: m.vision,
          // ⚠️ magpie 判定"模型说过能看图"读的是 capabilities.input.image（见 lingxi.mjs 注释）；
          //    只写顶层 modalities 会被当成 unsaid，所有模型都被放行。
          input: { text: true, image: m.vision },
          output: { text: true },
        },
        options: {},
        headers: {},
        status: 'active',
        release_date: '',
      }
    }
    return out
  }

  /**
   * 直传网关：<host>/v1/chat/completions（Bearer mgw_ api_key）。
   * ⚠️ 契约（聚合层 loader）：`chat(credential, { body, signal, renew })` → **Response 原样返回**
   *   —— body 在第二参的 body 字段里；错误转 Response.json(provider_error)，不抛不包。
   *   api_key 只活 2 小时：临期/缺失先走 renew（gatedRenew：落盘 + 去重闸 ——
   *   refresh_token 轮换不落盘就是 STS5.1806 同款死法）。
   */
  async function chat(credential, { body, signal, renew }) {
    let cred = credential
    // ⚠️ 同上：日期字符串必须 isoMs（Number() = NaN → 永远「没过期」→ 死 key）
    const exp = isoMs(cred?.apiKeyExpiresAt)
    const fresh = cred?.apiKey && (!Number.isFinite(exp) || exp - Date.now() > REFRESH_LEAD_MS)
    if (!fresh) {
      cred = typeof renew === 'function'
        ? await renew(cred)
        : (cred?.refreshToken ? { ...cred, ...(await refreshGatewayKey(site, cred)) } : cred)
    }
    const headers = {
      authorization: `Bearer ${cred.apiKey}`,
      'content-type': 'application/json',
      'user-agent': UA,
      origin: site.web,
      accept: body?.stream ? 'text/event-stream' : 'application/json',
    }
    // ⚠ 国际站 /v1/* **强制**要求 organization-code（不带 → HTTP 500 裸文本）。
    //   国内站带不带都行；统一带上更稳。
    if (cred.organizationCode) headers['organization-code'] = cred.organizationCode
    // 请求体改写（max_tokens / stream_options / tools schema —— 见上方四条的实测出处）
    sanitizeChatBody(body)
    const res = await fetch(`${site.host}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal, // 流生命周期交给 magpie（不挂硬超时，长对话会被 120s 掐断）
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      // 「可用积分不足」的 400/422 → 402：让 magpie 的 retryable() 换下一个账号
      if ((res.status === 400 || res.status === 422) && isCreditExhausted(text)) {
        const h2 = new Headers(res.headers)
        // body 已解压，原 length/encoding 不再成立
        h2.delete('content-length')
        h2.delete('content-encoding')
        return new Response(text, { status: 402, statusText: 'Payment Required', headers: h2 })
      }
      return Response.json(
        { error: { type: 'provider_error', message: `${DISPLAY_NAME} 网关（HTTP ${res.status}）：${text.slice(0, 160)}` } },
        { status: res.status >= 400 ? res.status : 502 },
      )
    }
    // OpenAI 兼容（含 SSE）原样透传
    return res
  }

  return {
    id: CHANNEL_ID,
    displayName: DISPLAY_NAME,
    fallbackModels: {},
    beginLogin,
    refresh,
    expired: (credential) => {
      // ⚠️ refreshTokenExpiresAt 同样是日期字符串 —— Number() = NaN（见 ensureApiKey）
      const raw = isoMs(credential?.refreshTokenExpiresAt)
      return Number.isFinite(raw) && raw > 0 && raw <= Date.now()
    },
    catalog,
    chat,
    usage,
    checkin,
    // 供测试用
    _login: login,
    _issueGatewayKey: issueGatewayKey,
    _refreshGatewayKey: refreshGatewayKey,
    _fetchPoints: fetchPoints,
    _fetchModels: fetchModels,
  }
}

function isoMs(v) {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  if (Number.isFinite(n) && n > 1e12) return n
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : undefined
}

function fmtDate(v) {
  const ms = isoMs(v)
  if (ms === undefined) return String(v)
  const d = new Date(ms)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export const magicrewChannel = makeChannel(SITES.cn)
export const magicrewIntlChannel = makeChannel(SITES.intl)
