// Loomy（讯飞）渠道实现 —— 移植自 DSH `loomy.ts` / `loomy-sign.ts` /
// `loomy-oauth.ts` / `loomy-product.ts` / `loomy-credits.ts` / `loomy-adapter.ts`。
//
// ## 协议总览（全部 DSH 真机实测）
//
// ```
// 业务基址  https://loomyad.xunfei.cn/api/v1
//   POST /chat/completions        认证：Authorization Bearer + token 双头
//   GET  /models                  认证：只认小写 token 头
//   GET  /points/records          只读余额（两池：永久 balance + 每日 dailyBalance）
//   POST /points/first-login      每日额度签到（幂等判据 alreadyProcessed）
// 账号基址  https://account.xfinfr.com（HMAC-SHA1 签名，Authorization: account {ak}:{sig}）
//   POST /login/phone/sendMsgCode → { base, param:{ ccode, phone, expire:300 } }
//   POST /login/phone/checkCode   → { base, param:{ ccode, phone, mcode, msgid, expire:1209600 } }
//   POST /login/thirdAccount/bind/auth     微信 code 换 rcode（{tcode:{code},type:'wx'}）
//   POST /login/thirdAccount/bind/sendMsg  绑定手机号发码（{rcode,phone,ccode,expire}）
//   POST /login/thirdAccount/bind/checkCode 验码完成绑定+登录（{rcode,mcode,msgid,expire}）
//   POST /login/thirdAccount/bind/skip     已绑手机号时跳过绑定直接换 session
// ```
//
// ## 四个必须记住的坑（loomy.ts 文件头实测）
//
// 1. **两套认证头**：chat 只认 `Authorization: Bearer`；models/points 只认
//    小写 `token`。带错的那个 → HTTP 200 + `{"code":"100002","desc":"缺少 token"}`。
//    chat 两个都发（官方客户端同款）。
// 2. **业务失败恒 HTTP 200**：成败只能读 body 的 `code`（'000000' = OK，
//    '100002' = 登录失效 → 不重试、提示重登）。
// 3. **没有 refresh 端点**：session 登录时声明 14 天，过期只能重新登录。
// 4. **短信登录是三步表单流**（无 URL 可开）：sendMsgCode → msgid →
//    checkCode(session)。msgid 必须原样带回。
//
// ## 登录方式（#614 差异：微信扫码为独有，绿标 opencode-loomy-auth 没有）
//
// 本地页双路并存：**微信扫码**（二维码 + 长轮询 + 可选绑手机号）与 **短信验证码**。
// 微信流程：开放平台 OAuth 页取 uuid（redirect_uri 写死官方地址，只用于取 uuid，
// 回调页实测 404 不参与）→ 二维码 data URL → 长轮询（405=确认带 wx_code）→
// bind/auth 换 rcode → 已绑手机号走 skip 直接换 session，未绑走短信绑定。

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { isTrustedLoopbackRequest } from './login-security.mjs'

export const CHANNEL_ID = 'loomy'
export const DISPLAY_NAME = 'Loomy (讯飞)'

const API_BASE = 'https://loomyad.xunfei.cn/api/v1'
const ACCOUNT_BASE = 'https://account.xfinfr.com'

const OK_CODE = '000000'
const AUTH_ERROR_CODE = '100002'

// ── 上游网关自身故障（与账号无关）──────────────────────────────────────
//
// DSH 侧用 UPSTREAM 码把这类故障从「换号重试」里摘出去：网关 5xx 与
// 「模型服务暂时不可用」原来落进 other 分支，宿主每轮白重试 5 次（6 → 1）。
// 这里按 HTTP 契约复原同一语义：**识别出来，一次即止**。
//
// 判据两条，任一命中：
//   ① HTTP 5xx —— 网关级故障；
//   ② 业务信封（HTTP 200 + code）正文里明确说服务暂时不可用。
const UPSTREAM_FAULT_TEXT = /(?:该)?模型服务(?:暂时|临时)?不可用|服务(?:暂时|临时)不可用|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+time(?:d)?-?out|upstream\s+(?:error|timeout|unavailable|failure)/i

/**
 * 上游故障对 magpie 的出口状态：**照真实语义给 5xx**（拿不到具体码时用 503）。
 *
 * issue #39 实测（0.13.30 回归）：以前这里压成 400，本意是「网关级故障不换号」。
 * 但 magpie 的 `retryable()`（internal/gateway/fallback.go:1757）里 400 只有
 * 正文命中 quotaWords/unservedWords/shapeWords 等词才可重试；**其余 400 一律
 * 判 `other` ⇒ 整个请求就地结束、组内后面的候选一个都不问**。于是 loomy 一天
 * 85 次 429 打满全部变成 `tries=1 fail:"other"`，同组另外 12 个候选一次没被问过。
 *
 * 5xx 在 `retryable()` 里恒为可重试 ⇒ 交给组内下一个候选；这才是「本渠道此刻
 * 答不了」的正确表达（「同渠道账号共网关、换号无益」只否定 provider 内换号，
 * 不该连跨 provider 的组转移一起挡掉）。
 */
const GATEWAY_FAULT_FALLBACK_STATUS = 503

/** 上游故障判定：HTTP 5xx 或正文命中「服务暂时不可用」类文案。 */
function isUpstreamFault(status, text) {
  if (Number.isFinite(status) && status >= 500) return true
  return UPSTREAM_FAULT_TEXT.test(String(text ?? ''))
}

/** 上游故障响应：类型独立（upstream_error），状态码保留真实 5xx 让 magpie 换候选。 */
function upstreamFaultResponse(status, message) {
  const code = Number.isFinite(status) && status >= 500 ? status : GATEWAY_FAULT_FALLBACK_STATUS
  return Response.json(
    {
      error: {
        type: 'upstream_error',
        code: 'upstream_unavailable',
        message: `Loomy 上游网关故障（HTTP ${status}）：${message}`
          + '——这是网关级故障，与账号无关；本轮交给组内下一个候选，稍后重发即可。',
      },
    },
    { status: code },
  )
}
const REQUEST_TIMEOUT_MS = 60_000
const SMS_CODE_TTL_SECONDS = 300
/** 登录会话 14 天（登录请求里向服务端声明的 expire）。 */
const SESSION_TTL_SECONDS = 1_209_600

// 讯飞账号 AccessKey（客户端 .env.prod 随包分发 + AES 混淆，本质公开；
// 只用于账号端点的 HMAC 签名，与用户数据无关）。导出供测试重算签名。
export const ACCESS_KEY_ID = '2thryby66wxi53sk'
export const ACCESS_KEY_SECRET = 'zsak6eadrbawz683wf5r3m2snrwj868r'
const APP_ID = 'GM3LOOMY'

// ── 讯飞账号 HMAC-SHA1 签名（逐字移植 loomy-sign.ts）─────────────────────
//
// 签名串 9 段 \n 连接：METHOD / ESCAPED_PATH / ESCAPED_QUERY / Content-MD5 /
// Content-Type / Date / Nonce / SignedHeaders(空) / CanonicalizedHeaders(空)
// —— 后两段空串使串以 \n\n 结尾，不要「顺手」去掉尾随换行。
// RFC3986 转义 = encodeURIComponent + 补转 ! ' ( ) *。

const escapeRfc3986 = (value) => encodeURIComponent(value)
  .replace(/!/g, '%21').replace(/'/g, '%27')
  .replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A')

const contentMd5 = (body) => (body.length === 0 ? '' : createHash('md5').update(body, 'utf8').digest('base64'))

function buildEscapedPath(rawPath) {
  let clean = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean.split('/').map((seg) => (seg.length > 0 ? escapeRfc3986(seg) : '')).join('/')
}

function buildEscapedQuery(queryParams) {
  if (queryParams === undefined) return ''
  const entries = Object.entries(queryParams)
  if (entries.length === 0) return ''
  return entries
    .map(([key, value]) => `${escapeRfc3986(key)}=${value === null || value === undefined ? '' : escapeRfc3986(String(value))}`)
    .join('&')
}

/**
 * 账号端点请求头。⚠️ body 必须与签名用的是**同一个字符串**（二次序列化即失效）。
 * `date`/`nonce` 可注入（测试用固定值锁死拼串）；缺省时现生成（与客户端一致）。
 */
export function loomyAuthHeaders({ path, queryParams, body, contentType = 'application/json', date, nonce }) {
  const finalDate = date ?? new Date().toUTCString()
  const finalNonce = nonce ?? randomUUID()
  const stringToSign = [
    'POST',
    buildEscapedPath(path),
    buildEscapedQuery(queryParams),
    contentMd5(body),
    contentType,
    finalDate,
    finalNonce,
    '',
    '',
  ].join('\n')
  const signature = createHmac('sha1', ACCESS_KEY_SECRET).update(stringToSign, 'utf8').digest('base64')
  const headers = {
    Authorization: `account ${ACCESS_KEY_ID}:${signature}`,
    Date: finalDate,
    Nonce: finalNonce,
    'Content-Type': contentType,
  }
  const md5 = contentMd5(body)
  if (md5.length > 0) headers['Content-MD5'] = md5
  return headers
}

// ── 业务信封 ────────────────────────────────────────────────────────────

/** ⚠️ Loomy 的业务失败恒 HTTP 200，成败只能读 body 的 code。 */
function parseEnvelope(payload) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, code: '', message: '响应不是 JSON 对象', data: undefined }
  }
  const code = typeof payload.code === 'string' ? payload.code : ''
  // 余额不足等失败走 HTTP 402 + {error:{message}}，没有 code/desc 信封；
  // 不取这一层会显示成「业务错误 (缺少 code)」，看不出是没积分了。
  const errorMessage = typeof payload.error?.message === 'string' ? payload.error.message : ''
  const message = typeof payload.desc === 'string' && payload.desc.length > 0
    ? payload.desc
    : (typeof payload.message === 'string' && payload.message.length > 0
        ? payload.message
        : errorMessage)
  if (code !== OK_CODE) {
    return { ok: false, code, message: message.length > 0 ? message : `业务错误 ${code || '(缺少 code)'}`, data: undefined }
  }
  return { ok: true, code, message, data: payload.data }
}

// ── 账号端点请求（body 序列化一次、签名与发送共用 —— 签名能通过的前提）────

function buildAccountBody(param) {
  return {
    base: {
      appid: APP_ID,
      modelid: 'Web',
      version: '1.0.0',
      devid: 'web',
      // ⚠️ 硬编码 macOS：客户端在 Windows 上发的也是这个值，照抄不要改。
      ua: 'Loomy|Desktop|Electron|macOS',
      traceid: randomUUID().replace(/-/g, ''),
    },
    param,
  }
}

async function postAccount(path, param) {
  const serialized = JSON.stringify(buildAccountBody(param))
  const headers = loomyAuthHeaders({ path, body: serialized })
  const response = await fetch(`${ACCOUNT_BASE}${path}`, {
    method: 'POST', headers, body: serialized,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  let parsed
  try {
    parsed = await response.json()
  } catch {
    throw new Error(`讯飞账号响应不是 JSON（${path}，HTTP ${response.status}）`)
  }
  const envelope = parseEnvelope(parsed)
  if (!envelope.ok) throw new Error(envelope.message)
  return envelope.data
}

// ── 登录一：短信三步（账号端点，HMAC 签名）────────────────────────────────

async function sendSmsCode(phone) {
  const data = await postAccount('/login/phone/sendMsgCode', { ccode: '86', phone, expire: SMS_CODE_TTL_SECONDS })
  const msgid = typeof data?.msgid === 'string' ? data.msgid : ''
  // ⚠️ 不返回空串：上层会拿它去登录，服务端报「msgid 无效」，与真实原因无关
  if (msgid.length === 0) throw new Error('短信验证码响应缺少 msgid')
  return msgid
}

async function loginBySmsCode(phone, code, msgid) {
  const data = await postAccount('/login/phone/checkCode', {
    ccode: '86', phone, mcode: code, msgid, expire: SESSION_TTL_SECONDS,
  })
  const session = typeof data?.session === 'string' ? data.session : ''
  const userid = typeof data?.userid === 'string' ? data.userid : ''
  if (session.length === 0) throw new Error('登录响应缺少 session')
  if (userid.length === 0) throw new Error('登录响应缺少 userid')
  return { session, userid }
}

// ── 登录二：微信扫码（移植 loomy-wechat.ts）──────────────────────────────

const WECHAT_OPEN_BASE = 'https://open.weixin.qq.com'
const WECHAT_LONG_POLL_BASE = 'https://long.open.weixin.qq.com'
/** 微信开放平台的 appid（讯飞 Loomy 官方客户端同款，写死）。 */
export const LOOMY_WECHAT_APP_ID = 'wx18d60be432287cf8'
/** 微信 OAuth 回调地址 —— 微信校验域名白名单，必须写死官方地址；只用于取 uuid。 */
export const LOOMY_WECHAT_REDIRECT_URI = 'https://loomy.xunfei.cn/oauth/wechat/callback'
const WECHAT_POLL_TIMEOUT_MS = 40_000
/** 长轮询要求客户端 UA（默认 UA 实测也会过，但照抄官方同款最稳）。 */
const WECHAT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 长轮询状态（移植 LOOMY_WECHAT_POLL_STATUS）。 */
export const LOOMY_WECHAT_POLL_STATUS = Object.freeze({
  waiting: 'waiting',
  scanned: 'scanned',
  confirmed: 'confirmed',
  cancelled: 'cancelled',
  expired: 'expired',
  error: 'error',
})

/** 拼微信授权页 URL（state 任意；只用于**取 uuid**，回调页不参与）。 */
export function buildLoomyWechatAuthUrl(state) {
  const query = new URLSearchParams({
    appid: LOOMY_WECHAT_APP_ID,
    scope: 'snsapi_login',
    redirect_uri: LOOMY_WECHAT_REDIRECT_URI,
    state,
    login_type: 'jssdk',
    self_redirect: 'default',
  })
  return `${WECHAT_OPEN_BASE}/connect/qrconnect?${query.toString()}`
}

/** 从授权页 HTML 里提取二维码 uuid（两个来源任一命中即可）。 */
export function extractLoomyWechatUuid(html) {
  const fromImg = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/)
  if (fromImg !== null && String(fromImg[1] ?? '').length > 0) return String(fromImg[1])
  const fromPoll = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/)
  if (fromPoll !== null) {
    const candidate = String(fromPoll[1] ?? '')
    if (candidate.length > 0) return candidate
  }
  return undefined
}

/** 二维码图片地址。 */
export function buildLoomyWechatQrImageUrl(uuid) {
  return `${WECHAT_OPEN_BASE}/connect/qrcode/${encodeURIComponent(uuid)}`
}

/** 拉授权页并提取 uuid。 */
export async function fetchLoomyWechatUuid(state, fetcher = fetch) {
  const authUrl = buildLoomyWechatAuthUrl(state)
  const response = await fetcher(authUrl, {
    headers: { 'User-Agent': WECHAT_UA },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`微信授权页拉取失败：HTTP ${response.status}`)
  const html = await response.text()
  const uuid = extractLoomyWechatUuid(html)
  if (uuid === undefined || uuid === '') throw new Error('微信授权页未包含二维码 uuid（页面结构可能变化）')
  return uuid
}

/** 下载二维码图片并转成 data URL（实测 JPEG ~47KB）。 */
export async function fetchLoomyWechatQrImage(uuid, fetcher = fetch) {
  const url = buildLoomyWechatQrImageUrl(uuid)
  const response = await fetcher(url, {
    headers: { 'User-Agent': WECHAT_UA, Referer: buildLoomyWechatAuthUrl('') },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`二维码图片拉取失败：HTTP ${response.status}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  return `data:image/jpeg;base64,${buffer.toString('base64')}`
}

/**
 * 长轮询一次。状态机（官方 JS 同款判据）：
 *   405 = 已确认（带 wx_code）；404 = 已扫待确认；403 = 取消；
 *   402 = 二维码失效；408 与未知 = 继续等。网络异常归 error 不抛。
 */
export async function pollLoomyWechatOnce(uuid, lastErrcode, fetcher = fetch) {
  const query = `uuid=${encodeURIComponent(uuid)}`
    + (lastErrcode.length > 0 ? `&last=${encodeURIComponent(lastErrcode)}` : '')
    + `&_=${Date.now()}`
  const url = `${WECHAT_LONG_POLL_BASE}/connect/l/qrconnect?${query}`

  let body
  try {
    const response = await fetcher(url, {
      headers: { 'User-Agent': WECHAT_UA, Referer: buildLoomyWechatAuthUrl('') },
      signal: AbortSignal.timeout(WECHAT_POLL_TIMEOUT_MS),
    })
    body = await response.text()
  } catch (error) {
    // 网络异常归 error 状态（**不抛**）：长轮询偶发失败不该终止整个流程。
    return { status: LOOMY_WECHAT_POLL_STATUS.error, code: '', errcode: error instanceof Error ? error.message : 'network' }
  }

  const errcode = (body.match(/wx_errcode\s*=\s*(\d+)/) ?? [])[1] ?? ''
  const code = (body.match(/wx_code\s*=\s*'([^']*)'/) ?? [])[1] ?? ''

  // ⚠️ 405 = 已确认（官方 JS 在此分支用 wx_code 拼回调 URL）。
  if (errcode === '405') {
    return code.length > 0
      ? { status: LOOMY_WECHAT_POLL_STATUS.confirmed, code, errcode }
      // 405 却没带 code：异常形态。保守判 scanned（继续轮询），绝不拿空 code 换 session。
      : { status: LOOMY_WECHAT_POLL_STATUS.scanned, code: '', errcode }
  }
  if (errcode === '404') return { status: LOOMY_WECHAT_POLL_STATUS.scanned, code: '', errcode }
  if (errcode === '403') return { status: LOOMY_WECHAT_POLL_STATUS.cancelled, code: '', errcode }
  if (errcode === '402') return { status: LOOMY_WECHAT_POLL_STATUS.expired, code: '', errcode }
  return { status: LOOMY_WECHAT_POLL_STATUS.waiting, code: '', errcode }
}

// ── 登录三：微信 code 换会话（移植 loomy-oauth.ts 的绑定四步）────────────

/**
 * 第 1 步：微信 code 换 rcode，并得知是否已绑手机号。
 * `bind` 缺失时归 0（走绑定流程）：保守方向 —— 已绑最多多填一次手机号，
 * 未绑却跳过会拿到没有手机号的账号。
 */
async function bindThirdAccount(code) {
  const data = await postAccount('/login/thirdAccount/bind/auth', { tcode: { code }, type: 'wx' })
  const rcode = typeof data?.rcode === 'string' ? data.rcode : ''
  if (rcode.length === 0) throw new Error('微信授权响应缺少 rcode')
  const bind = data?.bind === 1 ? 1 : 0
  return {
    bind,
    rcode,
    ...(typeof data?.nickname === 'string' && data.nickname.length > 0 ? { nickname: data.nickname } : {}),
  }
}

/** 第 2 步：向待绑定的手机号下发验证码（返回 msgid，第 3 步原样带回）。 */
async function bindSendMsg(rcode, phone) {
  const data = await postAccount('/login/thirdAccount/bind/sendMsg', { rcode, phone, ccode: '86', expire: SMS_CODE_TTL_SECONDS })
  const msgid = typeof data?.msgid === 'string' ? data.msgid : ''
  if (msgid.length === 0) throw new Error('绑定手机号响应缺少 msgid')
  return msgid
}

/** 第 3 步：验证短信验证码，通过即完成绑定 + 登录（返回 session/userid/phone）。 */
async function bindCheckCode(rcode, mcode, msgid) {
  const data = await postAccount('/login/thirdAccount/bind/checkCode', { rcode, mcode, msgid, expire: SESSION_TTL_SECONDS })
  const session = typeof data?.session === 'string' ? data.session : ''
  const userid = typeof data?.userid === 'string' ? data.userid : ''
  const phone = typeof data?.phone === 'string' ? data.phone : ''
  if (session.length === 0) throw new Error('绑定登录响应缺少 session')
  if (userid.length === 0) throw new Error('绑定登录响应缺少 userid')
  return { session, userid, phone }
}

/** 第 4 步（bind===1 时走）：跳过绑定直接换 session。 */
async function bindSkip(rcode) {
  const data = await postAccount('/login/thirdAccount/bind/skip', { rcode, expire: SESSION_TTL_SECONDS })
  const session = typeof data?.session === 'string' ? data.session : ''
  const userid = typeof data?.userid === 'string' ? data.userid : ''
  if (session.length === 0) throw new Error('微信登录响应缺少 session')
  if (userid.length === 0) throw new Error('微信登录响应缺少 userid')
  return { session, userid }
}

// ── 目录（GET /models，token 头）────────────────────────────────────────

/** 查表键：小写去空白（两张能力覆盖表唯一的查表口径）。 */
const catalogKey = (modelId) => String(modelId ?? '').trim().toLowerCase()

/**
 * spark-x 远端虚报 1048576，官方客户端本地表与上游墙位都是 262144
 * （issue IKJW31：越墙 = 0 输出 + max-tokens 且不自动重试）。
 */
const CONTEXT_OVERRIDES = { 'spark-x': 262_144 }
/** 远端声明纯文本但实测能读图的模型（input_modalities 漏报，真机颜色测试）。 */
const IMAGE_OVERRIDES = new Set(['qwen-3.8-max'])
/** 全部 chat 模型同一份档位（真机采集），默认档 DSH 取 high（不采信远端的 low）。 */
const LOOMY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh']
const LOOMY_DEFAULT_EFFORT = 'high'

/** 倍率藏在 name 末尾括号里（三种括号风格混用）或已规范化的 ` · x{n}`。 */
function splitRate(rawName) {
  const original = String(rawName ?? '').trim()
  if (original.length === 0) return { name: '', rate: '' }
  const bracketed = original.match(/^(.*?)\s*[（(]\s*(x\s*[\d.]+)\s*[)）]\s*$/i)
  if (bracketed !== null) {
    const name = String(bracketed[1] ?? '').trim()
    const rate = String(bracketed[2] ?? '').replace(/\s+/g, '').toLowerCase()
    if (name.length > 0) return { name, rate }
    return { name: original, rate: '' }
  }
  const normalized = original.match(/^(.*?)\s*·\s*(x\s*[\d.]+)\s*$/i)
  if (normalized !== null) {
    const name = String(normalized[1] ?? '').trim()
    const rate = String(normalized[2] ?? '').replace(/\s+/g, '').toLowerCase()
    if (name.length > 0) return { name, rate }
  }
  return { name: original, rate: '' }
}

const contextWindowOf = (modelId, declared) =>
  CONTEXT_OVERRIDES[catalogKey(modelId)] ?? declared
const supportsImageOf = (modelId, declared) =>
  IMAGE_OVERRIDES.has(catalogKey(modelId)) || declared

/**
 * 本渠道目录里认的行类型（#32）：chat / image / video。
 * 上游 2026-11 起 /models 的扁平行带 `type`；视频（Seedance）/图片（Seedream）模型
 * 必须写进 capabilities.output.{video,image} —— magpie 的视频/图片模型选择器只认这两个位，
 * 只写 text 会让它们进不了选择器（yetone #32 / 社区 loomy 0.1.16 同因修复）。
 */
const LOOMY_ROW_TYPES = ['chat', 'image', 'video']
/** 按行类型给出 capabilities.output（magpie 判定「能产出什么」的位）。 */
const outputCapabilitiesOf = (type) => ({
  text: type === 'chat',
  image: type === 'image',
  audio: false,
  video: type === 'video',
  pdf: false,
})
/** 按行类型给出 modalities.output（OpenCode 配置形态，与 capabilities 一致）。 */
const outputModalitiesOf = (type) => (type === 'image' ? ['image'] : type === 'video' ? ['video'] : ['text'])

async function fetchCatalogOne(credential) {
  const r = await fetch(`${API_BASE}/models`, {
    headers: { Accept: 'application/json', token: credential.access_token },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!r.ok) throw new Error(`Loomy 目录读取失败：HTTP ${r.status}`)
  const body = await r.json()
  // 上游 2026-11 起 /models 已改成 OpenAI 标准形状 {object:"list",data:[…]}，
  // 不再带 {code:"000000"} 信封。旧信封仍兼容。
  // ⚠️ 只认信封会让解析恒失败 → 静默回落到 FALLBACK_MODELS（全是已下线模型，
  //    上游对未知模型 ID 静默转 spark-x2.6：真机 2026-11-18 请求
  //    qwen-3.8-max / Kimi-k2.6 / mimo-v2.5 全部回了 spark-x2.6）。
  let rows
  if (Array.isArray(body?.data)) {
    rows = body.data
  } else {
    const envelope = parseEnvelope(body)
    if (!envelope.ok) throw new Error(`Loomy 目录读取失败：${envelope.message}`)
    rows = Array.isArray(envelope.data) ? envelope.data : []
  }
  const models = {}
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (id.length === 0) continue
    // 行类型决定产出什么：#32 起 chat / image / video 都保留（其余类型不是本渠道能力）。
    const type = (typeof row.type === 'string' && row.type.trim() !== '') ? row.type.trim().toLowerCase() : 'chat'
    if (!LOOMY_ROW_TYPES.includes(type)) continue
    const display = splitRate(row.name ?? '').name
    const rate = splitRate(row.name ?? '').rate
    const declaredContext = Number(row.context_length)
    const declaredOutput = Number(row.max_output_tokens)
    const inputModalities = Array.isArray(row.input_modalities)
      ? row.input_modalities.map((m) => String(m).toLowerCase())
      : []
    const limit = {
      context: contextWindowOf(id, Number.isFinite(declaredContext) ? declaredContext : 128_000),
      output: Number.isFinite(declaredOutput) && declaredOutput > 0 ? declaredOutput : 8_192,
    }
    const name = rate !== '' ? `${display} · ${rate}` : display
    if (type !== 'chat') {
      // 视频/图片模型：不是聊天模型，capabilities.output 按类型写，让 magpie 的视频/
      // 图片选择器认得（只写 text 会让它们进不了选择器，见 #32 / 社区 loomy 0.1.16）。
      const canImage = inputModalities.includes('image')
      models[id] = {
        name,
        limit,
        tool_call: false,
        capabilities: {
          temperature: false,
          reasoning: false,
          attachment: canImage,
          input: { text: true, image: canImage, audio: false, video: false, pdf: false },
          output: outputCapabilitiesOf(type),
        },
        modalities: { input: canImage ? ['text', 'image'] : ['text'], output: outputModalitiesOf(type) },
        options: {},
        headers: {},
        variants: {},
        status: 'active',
        release_date: '',
      }
      continue
    }
    // 上游 default_reasoning_effort 实测为 low；强制 high 会让简单请求也等长思考
    // （真机同一问句：无档 37.7s / low 11.9s）。远端没给时才回落本地默认。
    const defaultEffort = typeof row.default_reasoning_effort === 'string' && row.default_reasoning_effort !== ''
      ? row.default_reasoning_effort
      : LOOMY_DEFAULT_EFFORT
    const efforts = Array.isArray(row.reasoning_efforts)
      ? row.reasoning_efforts.filter((e) => typeof e === 'string' && e !== '')
      : undefined
    models[id] = {
      name,
      limit,
      tool_call: true,
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: supportsImageOf(id, inputModalities.includes('image')),
      },
      options: {},
      headers: {},
      variants: Object.fromEntries((efforts ?? LOOMY_EFFORTS).map((effort) => [effort, { reasoning_effort: effort }])),
      status: 'active',
      release_date: '',
    }
    if (efforts !== undefined && efforts.length > 0) {
      models[id].defaultEffort = defaultEffort
      recordModelEfforts(id, efforts)
    }
  }
  return models
}

/**
 * 多账号目录取并集（上游 7f4f4e4b5b / GitHub #207）：按 id 去重、**先到先得**。
 * 同一 id 在不同账号目录里可能带不同 name（活动标签按账号下发），保守取先出现的那份，
 * 不拼接、不覆盖（拼接会造出上游没下发的组合）。
 * ⚠️ 实测「目录 ≠ 可用性」：任一账号都能调其它账号独有的模型（全部 200），
 *    所以并集就够，不需要按账号过滤选号。
 */
export function mergeLoomyRemoteCatalogs(catalogs) {
  const merged = {}
  for (const catalog of Array.isArray(catalogs) ? catalogs : []) {
    if (catalog === null || typeof catalog !== 'object') continue
    for (const [id, model] of Object.entries(catalog)) {
      if (!Object.prototype.hasOwnProperty.call(merged, id)) merged[id] = model
    }
  }
  return merged
}

/**
 * 目录入口：单个 credential 走单账号；**credential 数组**时逐账号拉取并取并集
 * （单账号失败不拖垮整体，全空才算失败）。本仓聚合层当前按 `channel.id` 只缓存
 * 一份凭据（`memoryCredentials` 一个渠道一个 key）⇒ 正常调用只会传单对象；
 * 数组形态供将来账号池/测试直接使用。
 */
async function fetchCatalog(credential) {
  if (Array.isArray(credential)) {
    const catalogs = await Promise.all(credential.map((one) => fetchCatalogOne(one).catch(() => ({}))))
    const merged = mergeLoomyRemoteCatalogs(catalogs)
    if (Object.keys(merged).length === 0) throw new Error('Loomy 目录读取失败：所有账号均无可用目录')
    return merged
  }
  return fetchCatalogOne(credential)
}

// 兜底目录（DSH 实测 8 个 chat 模型；spark-x 窗口已按真实墙位降档）
const FALLBACK_MODELS = {
  'deepseek-v4-flash-0731': { name: 'DeepSeek V4 Flash 0731 · x3.0', limit: { context: 1_048_576, output: 8_192 } },
  'MiniMax-M3': { name: 'MiniMax M3 · x4.0', limit: { context: 1_048_576, output: 8_192 } },
  'Kimi-k2.6': { name: 'Kimi k2.6 · x6.5', limit: { context: 262_144, output: 8_192 } },
  'qwen-3.8-max': { name: 'Qwen 3.8 Max · x12.0', limit: { context: 1_000_000, output: 8_192 } },
  'GLM-5.3-Flash': { name: 'GLM 5.3 Flash · x0.8', limit: { context: 1_048_576, output: 8_192 } },
  'qwen3.8-flash': { name: 'qwen 3.8 flash · x0.8', limit: { context: 1_000_000, output: 8_192 } },
  'spark-x': { name: 'Spark X2.5 · x0.1', limit: { context: 262_144, output: 8_192 } },
  'mimo-v2.5': { name: 'MiMo V2.5 · x3.3', limit: { context: 1_048_576, output: 8_192 } },
}

// ── 积分（两池：永久 balance + 每日 dailyBalance）───────────────────────

async function pointsEnvelope(credential, path, init) {
  const headers = { Accept: 'application/json', token: credential.access_token }
  let payload
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method: init?.method ?? 'GET',
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const parsed = await response.json().catch(() => undefined)
  return parseEnvelope(parsed)
}

const readNumber = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const DAILY_QUOTA = 5000

/**
 * 额度两池分开（用户明确要求：永久与每日分开计算）：
 * 每日桶 resetsAt = 下一北京午夜（每日 5000 未用完随日重置）、span 86400s；
 * 永久桶无到期 —— 用 amount/limit 形态（balance 会让 magpie 关掉进度条）。
 * ⚠️ used 必须按真实消耗算（MYCF711 实测纪律）：used 是路由排序的输入，
 * 硬编码 0 = 满额，额度烧穿的账号反而排到队首继续接活。
 */
async function usage(credential) {
  const result = await pointsEnvelope(credential, '/points/records?pageNo=1&pageSize=1&recordType=all')
  if (!result.ok) {
    return [{ name: DISPLAY_NAME, used: 0, display: result.code === AUTH_ERROR_CODE ? '登录会话已失效，需重新登录' : `积分查询失败：${result.message}` }]
  }
  const data = typeof result.data === 'object' && result.data !== null ? result.data : {}
  const permanent = readNumber(data.balance)
  const daily = readNumber(data.dailyBalance) ?? 0
  const dailyUsedPercent = Math.max(0, Math.min(100, Math.round(((DAILY_QUOTA - daily) / DAILY_QUOTA) * 100)))
  const windows = []
  if (permanent !== undefined) {
    windows.push({ name: '永久积分', used: 0, amount: 0, limit: permanent, unit: '积分', display: `剩余 ${permanent}` })
  }
  // 每日池重置点 = 下一北京午夜（Asia/Shanghai），span 86400s 让 magpie 识别为周期窗口
  const nowBeijing = new Date(Date.now() + 8 * 3600_000)
  const nextMidnight = Date.UTC(nowBeijing.getUTCFullYear(), nowBeijing.getUTCMonth(), nowBeijing.getUTCDate() + 1) - 8 * 3600_000
  windows.push({
    name: '每日赠送',
    used: dailyUsedPercent,
    span: 86_400,
    resetsAt: new Date(nextMidnight).toISOString(),
    display: `剩余 ${daily}`,
  })
  return windows
}

/** 一键签到 = 触发每日额度（语义是「重置每日额度」，不是 +5000 积分）。 */
const LOOMY_DAILY_QUOTA_DESCRIPTION = '每日赠送额度（消耗后不回补）'
async function checkin(credential) {
  const result = await pointsEnvelope(credential, '/points/first-login', { method: 'POST', body: {} })
  if (!result.ok) {
    return {
      outcome: 'failed',
      message: result.code === AUTH_ERROR_CODE ? '登录会话已失效，需重新登录' : result.message,
      ...(result.code === AUTH_ERROR_CODE ? { signIn: 'expired' } : {}),
    }
  }
  const data = typeof result.data === 'object' && result.data !== null ? result.data : {}
  const dailyQuota = readNumber(data.dailyQuota)
  const dailyBalance = readNumber(data.dailyBalance)
  if (data.alreadyProcessed === true) {
    // alreadyProcessed = 今天的每日额度已经领到。如实报 claimed + 今日发放量
    //（magpie 对 done 渲染黄色「可能签到日没翻页」，用户报障过）。
    return {
      outcome: 'claimed',
      credit: dailyQuota ?? DAILY_QUOTA,
      message: dailyQuota === undefined ? '今日额度已初始化' : `今日额度已初始化（每日 ${dailyBalance ?? 0}/${dailyQuota}）`,
    }
  }
  const dailyConsumed = readNumber(data.dailyConsumed)
  const granted = dailyQuota !== undefined && dailyConsumed !== undefined
    ? Math.max(0, dailyQuota - dailyConsumed)
    : (dailyQuota ?? 0)
  return { outcome: 'claimed', credit: granted, message: LOOMY_DAILY_QUOTA_DESCRIPTION }
}

// ── chat（OpenAI 兼容直传，双头认证）────────────────────────────────────

const modelIndex = []
const effortsOf = (modelId) => modelIndex.find((m) => catalogKey(m.id) === catalogKey(modelId))?.efforts

/** catalog 每读一次就把各模型的真实档位记进来 —— chat 的档位白名单（effortsOf）靠它生效。 */
function recordModelEfforts(modelId, efforts) {
  const key = catalogKey(modelId)
  const known = modelIndex.find((m) => catalogKey(m.id) === key)
  if (known !== undefined) known.efforts = efforts
  else modelIndex.push({ id: modelId, efforts })
}

// ── 429 限流：插件内退避重试 ──────────────────────────────────────────────
//
// 真机实测（2026-12-24，同一账号，绕开 magpie 与代理直连 loomyad.xunfei.cn）：
//   - 429 只出现在 chat；/models 与 /points/records 一直 200，登录态与积分正常；
//   - 429 在 130~540ms 内就回，正文恒为 rate_limit_error（provider_name
//     iflytek-spark-loomy-2），既没有 Retry-After 也没有任何 x-ratelimit 头；
//   - 连打 45 次：11 次 200、34 次 429，两种结果交替出现，没有固定周期；
//   - 最坏一轮连吃 11 次 429，第 12 次（起算 37.2s）拿到 200 并正常回包。
// ⇒ 是上游按账号/短时并发的闸门，退避重试能拿到正常回复。
//
// 预算取 20s（issue #39）：45s 的纯等不值 —— 打满后本轮交给组内下一个候选
// 只要秒级就能拿到回答，而实测最坏一轮 37.2s 才转好，等满 45s 只是把整轮往后拖。
// 20s 内能翻盘就翻盘，翻不了就交给下一个候选（见 rateLimitedResponse 的 429 出口）。
const RATE_LIMIT_BUDGET_MS = 20_000
const RATE_LIMIT_BASE_DELAY_MS = 800
const RATE_LIMIT_MAX_DELAY_MS = 4_000

/** 可被调用方 abort 打断的 sleep —— 重试期间用户取消要立刻停。 */
function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 预算用尽仍被限流时的出口：**429 + upstream_error**（issue #39）。
 *
 * 为什么是 429 而不是原来的 400：
 *   - magpie `retryable()`（internal/gateway/fallback.go:1766）里 429 恒为可重试
 *     ⇒ 组内下一个候选会被问到；400 非额度文案则整轮就地失败（实测 85 次全部
 *     `tries=1 fail:"other"`，后面的候选一次没被问）。
 *   - 429 走 `failure()` 的 429 分支 → `failRate`，rest 是分钟级（rateRest 起算
 *     1 分钟、最长 30 分钟），冷却后亲和会把 loomy 排回来，不会像 out-of-quota
 *     那样被摁 15 分钟以上。
 *
 * ⚠️ 但 429 的正文仍必须「一个额度词都不留」，否则 magpie `failure()` 会把
 * `status < 500 && usedUpWords.Match(body)` 读成 failQuota（15 分钟起、最长 8 天），
 * 或把 `status == 429 && plannedWords` 读成套餐用尽。这些词包括：
 * quota / usage.?limit / 额度 / 用量 / 套餐 / 上限 / rate.?limit / exceeded /
 * 积分…不足 / 余额 / 欠费 / 限流 / 频率 / 频繁 / 速率。所以：
 *   - JSON 里 `type`/`code` 都写 upstream_busy，**不能出现 rate_limit**；
 *   - message 不写「限流/额度/上限/用量」，也不把上游 429 原文（含
 *     `"type":"rate_limit_error"`）整段拼进来；
 *   - `said` 只取上游 `error.message` 的**文案**，再过一遍 SAFE_WORDS，命中就丢。
 * 数字 429 不算文字，可以留。
 */
const SAFE_WORDS = /quota|insufficient|balance|credit|billing|rate.?limit|too many requests|overloaded|exceeded|余额|额度|欠费|限流|频率|频繁|速率|套餐|用量|上限/i

/** 429 打满的出口状态：可重试 ⇒ magpie 换到组内下一个候选，rest 仅分钟级。 */
const RATE_LIMIT_STATUS = 429

function rateLimitedResponse(attempts, text) {
  let said = ''
  try {
    const saidRaw = String(JSON.parse(String(text ?? ''))?.error?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    said = SAFE_WORDS.test(saidRaw) ? '' : saidRaw // 命中就不用它
  } catch { /* 不是 JSON：不带原文（原文可能是任意形态，风险不值得冒） */ }
  return Response.json(
    {
      error: {
        type: 'upstream_error',
        code: 'upstream_busy',
        // attempts 是真实请求数（含最后一次 429），不是「重试次数」
        message: `Loomy 上游持续返回 HTTP 429：已连续 ${attempts} 次收到 HTTP 429`
          + `（${said || '模型服务当前繁忙，请稍候'}）。这是讯飞网关的短时并发闸口，`
          + '账号本身没有消耗；本轮交给组内下一个候选，稍后重发即可。',
      },
    },
    { status: RATE_LIMIT_STATUS },
  )
}

/**
 * 只对 429 做退避重试：拿到别的状态码立刻返回，交给 chat 原有的
 * 登录失效 / 上游故障 / 成功解析三态处理。
 *
 * 第三个参数只为测试能把预算压到 0（否则用尽预算的用例要真等 45 秒），
 * 生产路径不传。
 */
export async function retryRateLimited(sendOnce, signal, budgetMs = RATE_LIMIT_BUDGET_MS) {
  const startedAt = Date.now()
  let attempts = 0
  for (;;) {
    const response = await sendOnce()
    if (response.status !== 429) return { response, attempts }
    attempts += 1
    // 读掉 429 的正文（拿原话进错误说明），同时避免未消费的 body 挂着
    const said = await response.text().catch(() => '')
    const delay = Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.round(RATE_LIMIT_BASE_DELAY_MS * 1.4 ** (attempts - 1)))
    if (Date.now() - startedAt + delay > budgetMs) {
      return { limited: rateLimitedResponse(attempts, said), attempts }
    }
    await sleepUnlessAborted(delay, signal)
  }
}

async function chat(credential, { body: openaiBody, signal, renew }) {
  const inner = String(openaiBody?.model ?? '')
  const efforts = effortsOf(inner)
  // 档位白名单：不在该模型 efforts 内的值静默不下发（上游对未知字段静默忽略）
  const requested = typeof openaiBody?.reasoning_effort === 'string' ? openaiBody.reasoning_effort : undefined
  const effort = requested !== undefined && efforts !== undefined && efforts.includes(requested) ? requested : undefined
  const payload = {
    model: inner,
    messages: Array.isArray(openaiBody?.messages) ? openaiBody.messages : [],
    stream: openaiBody?.stream !== false,
    ...(Number.isSafeInteger(Number(openaiBody?.max_tokens)) && Number(openaiBody.max_tokens) > 0
      ? { max_tokens: Number(openaiBody.max_tokens) } : {}),
    ...(typeof openaiBody?.temperature === 'number' ? { temperature: openaiBody.temperature } : {}),
    ...(Array.isArray(openaiBody?.stop) && openaiBody.stop.length > 0 ? { stop: openaiBody.stop } : {}),
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    ...(Array.isArray(openaiBody?.tools) && openaiBody.tools.length > 0 ? { tools: openaiBody.tools } : {}),
  }

  const send = (cred) => fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cred.access_token}`,
      token: cred.access_token,
    },
    body: JSON.stringify(payload),
    ...(signal !== undefined ? { signal } : {}),
  })

  // 429 先在插件内退避重试；重试预算用尽再按上游故障（400）出口，
  // 不让 magpie 把账号 rest 掉。
  const sendWithRateLimit = (cred) => retryRateLimited(() => send(cred), signal)

  let got = await sendWithRateLimit(credential)
  if (got.limited !== undefined) return got.limited
  let response = got.response
  // 业务失败恒 HTTP 200 + code 100002 —— 必须读 body 判，只看状态码会把
  // 「登录失效」误判成成功
  if (typeof renew === 'function' && await looksAuthDead(response)) {
    let renewed
    try {
      renewed = await renew(credential)
    } catch {
      renewed = undefined
    }
    if (renewed !== undefined) {
      got = await sendWithRateLimit(renewed)
      if (got.limited !== undefined) return got.limited
      response = got.response
    }
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('text/event-stream')) {
    const text = await response.text().catch(() => '')
    // ⓪ 网关 5xx：直接判上游故障，不再往下走成功解析。
    //    真机形态：网关挂掉时 body 可能是 HTML 报错页，甚至带上 choices 样的
    //    残片 —— 先判 5xx 才能保证这类故障一定落到「一次即止」的分支里。
    if (Number.isFinite(response.status) && response.status >= 500) {
      return upstreamFaultResponse(response.status, text.slice(0, 200) || '网关无正文')
    }
    // ① 非流式成功就是 OpenAI 的 chat.completion JSON（没有 {code,…} 信封）
    //    —— 真机：stream:false 上游回了 200 + content:"OK"，读成信封会误判 502
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed?.choices)) {
        if (withPointsCredit(parsed.usage)) {
          return new Response(JSON.stringify(parsed), {
            status: response.status,
            headers: { 'content-type': contentType || 'application/json; charset=utf-8' },
          })
        }
        return new Response(text, {
          status: response.status,
          headers: { 'content-type': contentType || 'application/json; charset=utf-8' },
        })
      }
    } catch { /* 不是 JSON → 下面按信封/原文报错 */ }
    // ② 业务失败恒 HTTP 200 + {code,…}（100002 = 登录失效）
    let message = text.slice(0, 200)
    try {
      const envelope = parseEnvelope(JSON.parse(text))
      message = envelope.message
      if (envelope.code === AUTH_ERROR_CODE) {
        return Response.json(
          { error: { type: 'provider_error', message: 'Loomy 登录会话已失效，需重新登录' } },
          { status: 401 },
        )
      }
    } catch { /* 原样 */ }
    // ③ HTTP 200 信封但正文说「服务暂时不可用」：同样是网关故障。
    //    放在成功解析与 100002 之后 —— 正常回答的正文里出现这几个字（模型在
    //    复述这段话）不能被误判，只有走到这条报错路径时才做文案匹配。
    if (isUpstreamFault(response.status, message)) {
      return upstreamFaultResponse(response.status, message)
    }
    return Response.json(
      { error: { type: 'provider_error', message: `Loomy 返回（HTTP ${response.status}）：${message}` } },
      { status: response.status >= 400 ? response.status : 502 },
    )
  }
  // 标准 OpenAI SSE（data: 帧 + 空 data: 终止，无加密无信封）；
  // 唯一改动是把末帧 usage 里的 points_consumed 映射成 magpie 认的 credit。
  // 先过首字超时：上游迟迟不出第一个字节时给 504 让 magpie 换候选，而不是挂到
  // 客户端 10 分钟取消。
  const firstToken = await withFirstTokenTimeout(response)
  if (firstToken.timeout !== undefined) return firstToken.timeout
  return streamWithPoints(firstToken.response)
}

// ── 逐请求积分：points_consumed → usage.credit ─────────────────────────
//
// 上游 chat 的 `usage` 里直接带本次请求消耗的积分（`points_consumed`，非流式与
// 流式末帧都有；真机实测 1 分 = 消耗 1 积分）。magpie 内核只认 `usage.credit`
// （internal/gateway/chat.go 的 `Credit *float64`），故这里改名映射，原字段保留。
//
// ⚠️ 不走 `/points/records` 流水回查：真机实测流水写入有延迟（0/1.5/3/6s 轮询
//    全查不到本次请求），且条目没有 requestId 可对账 —— 响应体是唯一可靠来源。

/** 把 `usage.points_consumed` 映射成 `usage.credit`（原地改）；命中返回 true。 */
function withPointsCredit(usage) {
  if (!usage || typeof usage !== 'object') return false
  const raw = usage.points_consumed
  const points = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(points) || points < 0) return false
  usage.credit = Math.round(points * 100) / 100
  return true
}

/** 在一段 SSE 文本里找下一个事件分隔符（`\n\n` 或 `\r\n\r\n`）。 */
function nextSseDelimiter(buffer) {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  if (lf === -1 && crlf === -1) return null
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 }
  return { index: lf, length: 2 }
}

// ── 首字超时（issue #39 建议 4）────────────────────────────────────────
//
// chat 路径此前只有调用方的 signal 兜底：上游迟迟不吐第一个字节时，只能挂到
// 客户端 10 分钟取消。这里只在**第一个 chunk** 上等 FIRST_TOKEN_TIMEOUT_MS；
// 拿到首字之后不再设任何超时（AGENTS.md：长对话不能被硬超时掐断）。
// 超时返回 504（magpie retryable 里 5xx 恒可重试）⇒ 交给组内下一个候选。
const FIRST_TOKEN_TIMEOUT_MS = 90_000
const FIRST_TOKEN_TIMED_OUT = Symbol('loomy-first-token-timeout')

/**
 * 等上游第一个字节；超时返回 `{ timeout: Response(504) }`，
 * 否则返回 `{ response }`（包了一层流，行为与原始响应一致）。
 */
export async function withFirstTokenTimeout(response, ms = FIRST_TOKEN_TIMEOUT_MS) {
  if (response.body === null) return { response }
  const reader = response.body.getReader()
  let timer
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(FIRST_TOKEN_TIMED_OUT), ms)
  })
  let first
  try {
    first = await Promise.race([reader.read(), timedOut])
  } finally {
    clearTimeout(timer)
  }
  if (first === FIRST_TOKEN_TIMED_OUT) {
    try {
      await reader.cancel()
    } catch {
      // 忽略
    }
    return {
      timeout: Response.json(
        {
          error: {
            type: 'upstream_error',
            code: 'first_token_timeout',
            message: `Loomy 上游 ${Math.round(ms / 1000)} 秒内没有发出第一个字节，已中止；`
              + '本轮交给组内下一个候选，稍后重发即可。',
          },
        },
        { status: 504 },
      ),
    }
  }
  const stream = new ReadableStream({
    async start(controller) {
      try {
        if (first.done) {
          controller.close()
          return
        }
        controller.enqueue(first.value)
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          controller.enqueue(next.value)
        }
        controller.close()
      } catch (error) {
        try {
          controller.error(error)
        } catch {
          // 消费者已取消
        }
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason)
      } catch {
        return undefined
      }
    },
  })
  return {
    response: new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  }
}

/**
 * 流式：把带 `usage` 的 data 帧重写成加了 `credit` 的帧，其余字节原样透传
 * （`[DONE]`、空行分隔符、非 JSON 的 data 行都不动）。
 */
function streamWithPoints(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  const rewrite = (block) => {
    const trimmed = block.trim()
    if (!trimmed.startsWith('data:')) return null
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') return null
    let value
    try {
      value = JSON.parse(payload)
    } catch {
      return null
    }
    if (!withPointsCredit(value?.usage)) return null
    return `data: ${JSON.stringify(value)}`
  }

  const stream = new ReadableStream({
    async start(controller) {
      let buffer = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (;;) {
            const delimiter = nextSseDelimiter(buffer)
            if (!delimiter) break
            const block = buffer.slice(0, delimiter.index)
            const separator = buffer.slice(delimiter.index, delimiter.index + delimiter.length)
            const rewritten = rewrite(block)
            controller.enqueue(encoder.encode((rewritten ?? block) + separator))
            buffer = buffer.slice(delimiter.index + delimiter.length)
          }
        }
        buffer += decoder.decode()
        if (buffer) {
          const rewritten = rewrite(buffer)
          controller.enqueue(encoder.encode(rewritten ?? buffer))
        }
        controller.close()
      } catch (error) {
        try {
          controller.error(error)
        } catch {
          // 消费者已取消
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // 忽略
        }
      }
    },
    cancel(reason) {
      try {
        reader.cancel(reason)
      } catch {
        // 忽略
      }
    },
  })

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}

/**
 * 非 SSE 响应是否是「登录失效」（100002）。
 *
 * 网关 5xx 一律不算登录失效：那时候信封里的 code 不可信（可能是网关自己
 * 造的），拿它去 renew 只会白打一次换号请求 —— 与本渠道「上游故障一次即止」
 * 的语义相悖。
 */
async function looksAuthDead(response) {
  if (Number.isFinite(response.status) && response.status >= 500) return false
  const clone = response.clone()
  try {
    const envelope = parseEnvelope(await clone.json())
    return envelope.code === AUTH_ERROR_CODE
  } catch {
    return false
  }
}

// ── 视频 / 图片生成（OpenAI 形状，magpie 发进同一个 loader.fetch）──────────
//
// 宿主对 POST /videos、/images/generations 没有单独钩子：这类请求原样交给
// auth.loader().fetch。渠道只认 chat 时，视频请求会被当成聊天解析（body 里没有
// messages）而失败。故这里声明 video/images 两个能力，由 aggregate 按 URL 路径
// 分发过来；形状与语义按社区 loomy 插件的实测写法（#609 / #207）。

const LOOMY_CLIENT_VERSION = '2.0.0'
/** Loomy 客户端自身拒收的上限：视频请求体序列化后不得超过 3 MiB。 */
const VIDEO_MAX_BYTES = 3 * 1024 * 1024
const VIDEO_SIZES = new Map([
  ['720p', '720p'],
  ['1280x720', '1280x720'],
  ['16:9', '720p'],
  ['1080p', '1080p'],
  ['1920x1080', '1920x1080'],
])
/** 视频任务 id：上游恒为 `video-` 前缀，长度有界（客户端按它校验收到的任务）。 */
export const LOOMY_VIDEO_ID_RE = /^video-[A-Za-z0-9_-]{1,180}$/
/** Fast / Mini / Flash 系模型最高只出 720p。 */
const VIDEO_720P_ONLY = /(?:^|[^a-z])(?:fast|mini|flash)(?:[^a-z]|$)/i

const isJsonObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const clipText = (text, limit = 4096) => String(text ?? '').slice(0, limit)

/** 首帧图：magpie 传 data URL 字符串，也接受 OpenAI 的 image_url 形状。 */
export function loomyFirstFrameUrl(raw) {
  if (typeof raw === 'string') return raw.trim()
  if (!isJsonObject(raw)) return ''
  const imageUrl = raw.image_url
  if (typeof imageUrl === 'string') return imageUrl.trim()
  if (isJsonObject(imageUrl) && typeof imageUrl.url === 'string') return imageUrl.url.trim()
  if (typeof raw.url === 'string') return raw.url.trim()
  return ''
}

/**
 * 下载地址是否「公网 https」：只有这样的地址才允许**不带 session** 去取
 * （客户端同规则）。私网/回环/带凭据的 URL 一律拒绝，避免把请求发去内网。
 */
export function isPublicHttpsUrl(href) {
  let parsed
  try {
    parsed = new URL(href)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127))
  }
  if (host.includes(':')) {
    return !(host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:'))
  }
  return true
}

/**
 * magpie 的视频请求（OpenAI 形状）→ Loomy /videos 的请求体。
 * 返回 `{ json, status: 200 }`（可直接发）或 `{ status, message }`（本地拒收）。
 */
export function loomyVideoBody(req) {
  if (!isJsonObject(req)) return { status: 400, message: '视频请求体必须是 JSON 对象' }
  const model = typeof req.model === 'string' ? req.model.trim() : ''
  if (model.length === 0) return { status: 400, message: '视频请求缺少 model' }
  const refs = Array.isArray(req.reference_images) ? req.reference_images.length : (req.reference_images ? 1 : 0)
  if (req.last_frame || refs > 0) {
    return { status: 400, message: 'Loomy 的视频只收一张首帧图（image / input_reference），不收尾帧和参考图' }
  }
  const asked = req.size == null ? '' : String(req.size).trim()
  const size = asked.length === 0 ? '720p' : VIDEO_SIZES.get(asked.toLowerCase())
  if (size === undefined) {
    return { status: 400, message: `Loomy 的视频只有 720p（1280x720）和 1080p（1920x1080）两种尺寸，不支持 ${asked}` }
  }
  if (VIDEO_720P_ONLY.test(model) && (size === '1080p' || size === '1920x1080')) {
    return { status: 400, message: `模型 ${model} 最高支持 720p，请改用 720p，或换支持 1080p 的模型` }
  }
  const body = { model }
  const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : ''
  if (prompt.length > 0) body.prompt = prompt
  body.size = size
  if (req.seconds != null && req.seconds !== '') {
    const seconds = Number(req.seconds)
    if (!Number.isInteger(seconds) || (seconds !== -1 && (seconds < 4 || seconds > 15))) {
      return { status: 400, message: `Loomy 的视频时长是 4 到 15 秒的整数，或 -1（由模型决定），不支持 ${String(req.seconds)}` }
    }
    body.seconds = seconds
  }
  body.generate_audio = typeof req.generate_audio === 'boolean' ? req.generate_audio : true
  const first = req.input_reference ?? req.image
  if (first != null && first !== '') {
    const url = loomyFirstFrameUrl(first)
    if (!/^(?:data:image\/|https:\/\/)/i.test(url)) {
      return { status: 400, message: '首帧图要是图片的 data URL 或 https 地址' }
    }
    body.frame_images = [{ type: 'image_url', image_url: { url }, frame_type: 'first_frame' }]
  }
  if (body.prompt === undefined && body.frame_images === undefined) {
    return { status: 400, message: '视频需要提示词或首帧图' }
  }
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json, 'utf8') > VIDEO_MAX_BYTES) {
    return { status: 413, message: '视频请求超过 Loomy 的 3 MiB 上限，请缩小首帧图后再试' }
  }
  return { json, status: 200 }
}

/**
 * Loomy 的任务对象 → magpie 认的 OpenAI 视频对象。
 * `acceptance_unknown`（上游还不知道收没收到）仍算进行中；cancelled / expired
 * 已终结，折成 failed 并说明原因。
 */
export function asOpenAIVideo(task) {
  const source = isJsonObject(task) ? task : {}
  const out = { ...source }
  if (out.object === undefined || out.object === null) out.object = 'video'
  const detail = isJsonObject(source.error) ? source.error : null
  const errorOf = (fallbackCode, fallbackMessage) => ({
    code: String(detail?.code ?? detail?.type ?? fallbackCode),
    message: String(detail?.message || fallbackMessage),
  })
  switch (source.status) {
    case 'acceptance_unknown':
      out.status = 'in_progress'
      break
    case 'cancelled':
      out.status = 'failed'
      out.error = errorOf('cancelled', 'Loomy 的视频任务已取消')
      break
    case 'expired':
      out.status = 'failed'
      out.error = errorOf('expired', 'Loomy 的视频任务已过期，视频不再保留')
      break
    case 'failed':
      out.error = errorOf('failed', 'Loomy 没有说明视频为什么失败')
      break
    default:
      break
  }
  if (typeof out.seconds === 'number') out.seconds = String(out.seconds)
  return out
}

/** 设备 id：随账号派生（同一账号稳定），上游据此做客户端侧画像。 */
function loomyDeviceId(credential) {
  const who = credential?.userid ?? credential?.userId ?? credential?.uid ?? credential?.accountId
  if (typeof who !== 'string' || who.trim().length === 0) return ''
  const hex = createHash('sha256').update(`loomy-device:${who.trim()}`).digest('hex')
  return `desktop-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-v${hex.slice(15, 18)}-${hex.slice(18, 30)}`
}

/** 客户端身份头（与 Loomy 2.0 桌面端一致）；图片路径不声明 kernel。 */
export function loomyClientHeaders(credential, { kernel = true, purpose = '' } = {}) {
  const headers = {
    'X-Loomy-Client': `loomy-desktop/${LOOMY_CLIENT_VERSION}`,
    ...(kernel ? { 'X-Loomy-Kernel': 'pi/1.4.0' } : {}),
    ...(purpose !== '' ? { 'X-Loomy-Request-Purpose': purpose } : {}),
    traceparent: `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`,
    TurnId: randomUUID(),
  }
  const device = loomyDeviceId(credential)
  if (device.length > 0) headers['X-Loomy-Device-ID'] = device
  return headers
}

function loomySignInExpired() {
  const response = Response.json(
    { error: { type: 'provider_error', code: 'loomy_auth_expired', message: 'Loomy 登录会话已失效，需重新登录' } },
    { status: 401 },
  )
  response.headers.set('x-magpie-sign-in', 'expired')
  return response
}

function loomyRequestError(status, message) {
  return Response.json({ error: { type: 'provider_error', message } }, { status })
}

/**
 * JSON 信封判定：纯 OpenAI JSON（无 code）原样放行；业务码非 000000 则拒绝
 * （100002 = 登录失效 → 401；其它 → 502 带上游原话）。
 */
function loomyEnvelopeVerdict(text) {
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return {}
  }
  if (!isJsonObject(payload)) return {}
  const code = typeof payload.code === 'string' ? payload.code : ''
  if (code === '' || code === OK_CODE) return {}
  const said = typeof payload.desc === 'string' && payload.desc.length > 0
    ? payload.desc
    : (typeof payload.message === 'string' ? payload.message : '')
  if (code === AUTH_ERROR_CODE) return { response: loomySignInExpired() }
  return { response: loomyRequestError(502, `Loomy 拒绝了请求：${said || '无错误说明'}（code=${code}）`) }
}

/**
 * 401/403 但正文没有登录业务码 → 是代理/防火墙拦的，不是掉登录：
 * 502 + `x-magpie-sign-in: kept`（保住账号槽，别把用户踢下线）。
 */
async function loomyDenied(response) {
  const text = await response.text().catch(() => '')
  let code = ''
  let said = ''
  try {
    const payload = JSON.parse(text)
    code = typeof payload?.code === 'string' ? payload.code : ''
    said = typeof payload?.desc === 'string' ? payload.desc : (typeof payload?.message === 'string' ? payload.message : '')
  } catch { /* 非 JSON：按拦截处理 */ }
  if (code === AUTH_ERROR_CODE) return loomySignInExpired()
  const words = String(said || text).replace(/\s+/g, ' ').trim().slice(0, 300)
  const blocked = Response.json({
    error: {
      type: 'provider_error',
      message: `Loomy 网关返回 HTTP ${response.status}，不是登录失效（登录失效是 HTTP 200 + 业务码 100002），`
        + `多半是代理或网络拦截了这次请求${words.length > 0 ? `：${words}` : ''}`,
    },
  }, { status: 502 })
  blocked.headers.set('x-magpie-sign-in', 'kept')
  return blocked
}

async function videoRequest(method, path, payload, credential, signal) {
  const headers = {
    Accept: 'application/json',
    token: credential.access_token,
    Authorization: `Bearer ${credential.access_token}`,
    'X-Loomy-Client': `loomy-desktop/${LOOMY_CLIENT_VERSION}`,
  }
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json;charset=utf-8'
    headers['Idempotency-Key'] = randomUUID()
    headers.TurnId = randomUUID()
  }
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      ...(signal !== undefined ? { signal } : {}),
      redirect: 'manual',
    })
    return { response }
  } catch (error) {
    return { error: loomyRequestError(502, `连接 Loomy 视频服务失败：${error?.message ?? String(error)}`) }
  }
}

async function videoTask(method, path, payload, credential, signal, wantId) {
  const got = await videoRequest(method, path, payload, credential, signal)
  if (got.error !== undefined) return got.error
  const response = got.response
  if (response.status === 401 || response.status === 403) return await loomyDenied(response)
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    return loomyRequestError(response.status, `Loomy 视频服务返回 ${response.status}: ${clipText(text) || '无错误说明'}`)
  }
  const text = await response.text().catch(() => '')
  const verdict = loomyEnvelopeVerdict(text)
  if (verdict.response !== undefined) return verdict.response
  let task
  try {
    task = JSON.parse(text)
  } catch {
    return loomyRequestError(502, 'Loomy 视频服务的回答不是 JSON')
  }
  if (!isJsonObject(task) || typeof task.id !== 'string' || !LOOMY_VIDEO_ID_RE.test(task.id)
    || (wantId !== undefined && task.id !== wantId)) {
    return loomyRequestError(502, 'Loomy 视频服务回答的不是视频任务')
  }
  return Response.json(asOpenAIVideo(task), { status: 200 })
}

async function videoContent(id, credential, signal) {
  const got = await videoRequest('GET', `/videos/${encodeURIComponent(id)}/content`, undefined, credential, signal)
  if (got.error !== undefined) return got.error
  const response = got.response
  let download = response
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const at = response.headers.get('location')
    let target = ''
    try {
      target = new URL(at ?? '', `${API_BASE}/`).href
    } catch { target = '' }
    // 只在「公网 https」或「与网关同源」时才跟随；且不带 session 去取
    const sameOrigin = target !== '' && new URL(target).origin === new URL(API_BASE).origin
    if (target === '' || (!isPublicHttpsUrl(target) && !sameOrigin)) {
      return loomyRequestError(502, `Loomy 视频服务给的下载地址不可用：${clipText(at ?? '', 200) || '空'}`)
    }
    try {
      download = await fetch(target, { ...(signal !== undefined ? { signal } : {}), redirect: 'error' })
    } catch (error) {
      return loomyRequestError(502, `视频下载失败：${error?.message ?? String(error)}`)
    }
    if (!download.ok) return loomyRequestError(502, `视频下载失败：HTTP ${download.status}`)
  } else {
    if (response.status === 401 || response.status === 403) return await loomyDenied(response)
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return loomyRequestError(response.status, `Loomy 视频服务返回 ${response.status}: ${clipText(text) || '无错误说明'}`)
    }
    // 该出视频却回 JSON：要么登录失效，要么任务还没产出，绝不是文件
    if (/json/i.test(response.headers.get('content-type') ?? '')) {
      const text = await response.text().catch(() => '')
      const verdict = loomyEnvelopeVerdict(text)
      if (verdict.response !== undefined) return verdict.response
      return loomyRequestError(502, `Loomy 没有给出视频文件：${clipText(text, 600) || '空'}`)
    }
  }
  const contentType = download.headers.get('content-type') ?? ''
  const headers = { 'content-type': contentType.startsWith('video/') ? contentType : 'video/mp4' }
  const length = download.headers.get('content-length')
  if (length !== null) headers['content-length'] = length
  return new Response(download.body, { status: 200, headers })
}

/** 视频能力入口（aggregate 按路径分发）。 */
async function video(credential, { method, pathname, body, signal }) {
  if (typeof credential?.access_token !== 'string' || credential.access_token.length === 0) {
    return loomySignInExpired()
  }
  const asked = /\/videos\/([^/]+)(\/content)?$/.exec(pathname)
  if (method === 'POST' && /\/videos$/.test(pathname)) {
    const made = loomyVideoBody(body)
    if (made.json === undefined) return loomyRequestError(made.status, made.message)
    return videoTask('POST', '/videos', made.json, credential, signal)
  }
  if (method === 'GET' && asked !== null) {
    const id = decodeURIComponent(asked[1])
    if (!LOOMY_VIDEO_ID_RE.test(id)) return loomyRequestError(404, `不是 Loomy 的视频任务：${clipText(id, 200)}`)
    if (asked[2] !== undefined) return videoContent(id, credential, signal)
    return videoTask('GET', `/videos/${encodeURIComponent(id)}`, undefined, credential, signal, id)
  }
  return loomyRequestError(404, '视频接口只支持 POST /videos、GET /videos/{id}、GET /videos/{id}/content')
}

/** 图片能力入口：body 原样透传（聊天路径的重写都针对 messages，画图没有）。 */
async function images(credential, { body, signal }) {
  if (typeof credential?.access_token !== 'string' || credential.access_token.length === 0) {
    return loomySignInExpired()
  }
  const token = credential.access_token
  let response
  try {
    response = await fetch(`${API_BASE}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        Accept: 'application/json',
        token,
        Authorization: `Bearer ${token}`,
        ...loomyClientHeaders(credential, { kernel: false, purpose: 'image_generate' }),
      },
      body: JSON.stringify(body ?? {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  } catch (error) {
    return loomyRequestError(502, `连接 Loomy 图片服务失败：${error?.message ?? String(error)}`)
  }
  if (response.status === 401 || response.status === 403) return await loomyDenied(response)
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    if (Number.isFinite(response.status) && response.status >= 500) {
      return upstreamFaultResponse(response.status, clipText(text, 200) || '网关无正文')
    }
    return loomyRequestError(response.status, `Loomy 上游返回 ${response.status}: ${clipText(text) || '无错误说明'}`)
  }
  const text = await response.text().catch(() => '')
  const verdict = loomyEnvelopeVerdict(text)
  if (verdict.response !== undefined) return verdict.response
  return new Response(text, {
    status: 200,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8' },
  })
}

// ── 本地载体页：微信扫码 + 短信 双路登录 ────────────────────────────────

/**
 * 页面 HTML：双路并存 —— 微信扫码（默认区块）与短信验证码。
 * 单文件、内联二维码（data URL），无外部资源。
 * 页面自己负责：轮询状态 → 需要时显示绑定手机号表单 → 成功后提示关闭。
 */
function renderLoginPage(qrDataUrl) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 Loomy</title>
<style>
body{font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;background:#111;color:#eee;
     max-width:420px;margin:40px auto;padding:24px;border-radius:12px;background:#1a1a1a}
h2{margin-top:0}h3{margin:18px 0 8px;font-size:14px;color:#ccc}
label{display:block;margin:14px 0 6px;font-size:13px;color:#aaa}
input{width:100%;padding:10px;box-sizing:border-box;border:1px solid #333;border-radius:6px;
      background:#0d0d0d;color:#eee}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:6px;background:#3b82f6;
       color:#fff;font-size:15px;cursor:pointer}
button:disabled{background:#444;cursor:not-allowed}
#msg{margin-top:14px;font-size:13px;min-height:20px;color:#9ca3af}
.qr{width:220px;height:220px;display:block;margin:0 auto;border:1px solid #333;border-radius:8px}
.status{margin-top:10px;font-size:13px;min-height:20px;color:#9ca3af;text-align:center}
.bindform{display:none}
.bindform[data-show="1"]{display:block}
</style></head><body>
<h2>登录 Loomy</h2>
<p style="font-size:13px;color:#9ca3af">微信扫码（推荐）或手机短信验证码。会话有效期 14 天。</p>

<h3>方式一：微信扫码</h3>
<img class="qr" id="wxqr" alt="微信二维码" src="${qrDataUrl}">
<div class="status" id="wxstatus">等待扫码…</div>
<div class="bindform" id="bindform">
  <p style="font-size:13px;color:#9ca3af">该微信账号未绑定手机号，绑定后完成登录：</p>
  <label>手机号</label><input id="bphone" autocomplete="tel">
  <button id="bsend">获取验证码</button>
  <label>验证码</label><input id="bcode" placeholder="6 位数字">
  <button id="bgo">绑定并登录</button>
</div>

<h3>方式二：短信验证码</h3>
<label>手机号</label><input id="mobile" autocomplete="tel">
<button id="send">获取验证码</button>
<label>验证码</label><input id="code" placeholder="6 位数字">
<button id="go">登录</button>
<div id="msg"></div>
<script>
let msgid = null;
let cooldown = 0;
let lastErr = '';
let stopped = false;
const msg = (t) => { document.getElementById('msg').textContent = t };
const wxs = (t) => { document.getElementById('wxstatus').textContent = t };
document.getElementById('send').onclick = async () => {
  const mobile = document.getElementById('mobile').value.trim();
  if (!mobile) return msg('请填手机号');
  if (cooldown > 0) return;
  msg('正在发送验证码…');
  try {
    const r = await fetch('/sms/send', { method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ mobile }) });
    const j = await r.json();
    if (!j.ok) { msg(j.message || '发送失败'); return }
    msgid = j.msgid;
    msg('验证码已发送（5 分钟内有效）');
    cooldown = 60;
    const btn = document.getElementById('send');
    const t = setInterval(() => {
      cooldown -= 1;
      btn.textContent = cooldown > 0 ? cooldown + 's' : '获取验证码';
      if (cooldown <= 0) clearInterval(t);
    }, 1000);
  } catch (e) { msg('发送失败：' + e.message) }
};
document.getElementById('go').onclick = async () => {
  const mobile = document.getElementById('mobile').value.trim();
  const code = document.getElementById('code').value.trim();
  if (!mobile || !code) return msg('请填手机号和验证码');
  if (!msgid) return msg('请先获取验证码');
  msg('登录中…');
  try {
    const r = await fetch('/sms/login', { method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ mobile, code, msgid }) });
    const j = await r.json();
    msg(j.ok ? '登录成功，可以关闭此页面' : (j.message || '登录失败'));
  } catch (e) { msg('登录失败：' + e.message) }
};
// 微信长轮询（页面每 2 秒打一次，服务器转发一次微信长轮询）
async function pollWechat() {
  if (stopped) return;
  try {
    const r = await fetch('/wechat/poll');
    const j = await r.json();
    if (j.status === 'done') { stopped = true; wxs('登录成功，可以关闭此页面'); return }
    if (j.status === 'need_phone') {
      stopped = true;
      wxs('微信未绑定手机号，请在下方绑定表单完成');
      document.getElementById('bindform').dataset.show = '1';
      return;
    }
    if (j.status === 'confirmed') { wxs('已确认，正在完成登录…'); }
    else if (j.status === 'scanned') { wxs('已扫码，请在手机上确认…'); }
    else if (j.status === 'cancelled') { wxs('已取消，请刷新二维码重试'); }
    else if (j.status === 'expired') { wxs('二维码已过期，请重新发起登录'); stopped = true; return }
    else if (j.status === 'error') { wxs('网络抖动，继续等待…'); }
  } catch (e) { /* 轮询失败继续 */ }
  setTimeout(pollWechat, 2000);
}
pollWechat();
document.getElementById('bsend').onclick = async () => {
  const phone = document.getElementById('bphone').value.trim();
  if (!phone) return wxs('请填手机号');
  wxs('正在发送验证码…');
  try {
    const r = await fetch('/wechat/complete', { method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ action: 'send_sms', phone }) });
    const j = await r.json();
    wxs(j.ok ? '验证码已发送' : (j.message || '发送失败'));
  } catch (e) { wxs('发送失败：' + e.message) }
};
document.getElementById('bgo').onclick = async () => {
  const phone = document.getElementById('bphone').value.trim();
  const code = document.getElementById('bcode').value.trim();
  if (!phone || !code) return wxs('请填手机号和验证码');
  wxs('绑定并登录中…');
  try {
    const r = await fetch('/wechat/complete', { method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ action: 'verify_sms', phone, code }) });
    const j = await r.json();
    if (j.ok && j.done) { stopped = true; wxs('登录成功，可以关闭此页面'); }
    else wxs(j.message || '绑定失败');
  } catch (e) { wxs('绑定失败：' + e.message) }
};
</script></body></html>`
}

/**
 * 起本地载体服务（微信扫码 + 短信双路），立刻返回 loginUrl + result。
 *
 * 微信流程（移植 loomy-wechat-login.ts）：
 *   页面加载时已带二维码（beginLogin 先取 uuid + 图片）；
 *   GET /wechat/poll  → 转发一次长轮询；confirmed 时 bind/auth 换 rcode：
 *     bind===1 → bind/skip 直接换 session（settle 完成）；
 *     bind===0 → 回 need_phone，页面显示绑定表单；
 *   POST /wechat/complete → send_sms / verify_sms 完成绑定登录。
 */
async function beginLogin(openBrowser) {
  const LOGIN_WINDOW_MS = 10 * 60 * 1000
  let settleOk, settleFail
  const result = new Promise((resolve, reject) => { settleOk = resolve; settleFail = reject })
  result.catch(() => {})
  let server
  let closed = false
  let timer
  const closeServer = () => new Promise((resolve) => {
    if (closed || !server) return resolve()
    closed = true
    server.close(() => resolve())
  })
  const settle = (ok, value) => {
    if (timer !== undefined) clearTimeout(timer)
    void closeServer()
    ok ? settleOk(value) : settleFail(value)
  }

  // 微信状态（移植 FlowState）
  const state = { uuid: '', lastErrcode: '', wechatCode: '', rcode: '', bind: 0, nickname: '', bindMsgid: '' }

  timer = setTimeout(() => settle(false, new Error('Loomy 登录超时（超过 10 分钟无操作）')), LOGIN_WINDOW_MS)
  timer.unref?.() // 不吊住宿主退出（与 server.unref 同理）

  // ⚠ 先声明再在 listen 决议后赋值（同 astudio）：handler 要读它做同源校验，
//   用 `const port` 会让 listen 已开始收连接后早到的请求撞 TDZ。
  let port = 0
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    try {
      // 跨站 POST 一律挡在路由之前：/sms/login、/wechat/complete 都改登录状态，
      // 任意网页都能打，浏览器对 POST 必带 Origin，非本页源即为跨站。
      if (!isTrustedLoopbackRequest(req, port)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('forbidden')
        return
      }
      if (pathname === '/' || pathname === '/login') {
        // 页面加载时取二维码（uuid 在 beginLogin 开始时已取好）
        const qrDataUrl = await fetchLoomyWechatQrImage(state.uuid)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(renderLoginPage(qrDataUrl))
        return
      }
      if (pathname === '/wechat/poll') {
        if (state.wechatCode.length > 0) return sendJson(200, { status: 'done' })
        const polled = await pollLoomyWechatOnce(state.uuid, state.lastErrcode)
        if (polled.errcode.length > 0) state.lastErrcode = polled.errcode
        if (polled.status === LOOMY_WECHAT_POLL_STATUS.confirmed && polled.code.length > 0) {
          state.wechatCode = polled.code
          try {
            const bound = await bindThirdAccount(polled.code)
            state.rcode = bound.rcode
            state.bind = bound.bind
            state.nickname = bound.nickname ?? ''
            if (bound.bind === 1) {
              const login = await bindSkip(bound.rcode)
              settle(true, buildWechatCredential(login, state.nickname))
              return sendJson(200, { status: 'done' })
            }
            return sendJson(200, { status: 'need_phone' })
          } catch (error) {
            settle(false, error)
            return sendJson(200, { status: 'error', message: error instanceof Error ? error.message : String(error) })
          }
        }
        return sendJson(200, { status: polled.status })
      }
      if (pathname === '/wechat/complete') {
        const body = await new Response(req).json().catch(() => ({}))
        const action = typeof body.action === 'string' ? body.action : ''
        if (action === 'send_sms') {
          state.bindMsgid = await bindSendMsg(state.rcode, String(body.phone ?? ''))
          return sendJson(200, { ok: true })
        }
        if (action === 'verify_sms') {
          const login = await bindCheckCode(state.rcode, String(body.code ?? ''), state.bindMsgid)
          settle(true, {
            access_token: login.session,
            userid: login.userid,
            phone: login.phone.length > 0 ? login.phone : String(body.phone ?? ''),
            ...(state.nickname.length > 0 ? { nickname: state.nickname } : {}),
            expires_at: String(Date.now() + SESSION_TTL_SECONDS * 1000),
          })
          return sendJson(200, { ok: true, done: true })
        }
        return sendJson(200, { ok: false, message: `未知 action: ${action}` })
      }
      if (pathname === '/sms/send') {
        const body = await new Response(req).json().catch(() => ({}))
        const msgid = await sendSmsCode(String(body.mobile ?? ''))
        return sendJson(200, { ok: true, msgid, message: '短信验证码已发送（5 分钟内有效）' })
      }
      if (pathname === '/sms/login') {
        const body = await new Response(req).json().catch(() => ({}))
        const login = await loginBySmsCode(String(body.mobile ?? ''), String(body.code ?? ''), String(body.msgid ?? ''))
        settle(true, {
          access_token: login.session,
          userid: login.userid,
          phone: String(body.mobile ?? ''),
          expires_at: String(Date.now() + SESSION_TTL_SECONDS * 1000),
        })
        return sendJson(200, { ok: true, message: '登录成功，可以关闭此页面' })
      }
      res.writeHead(404); res.end('not found')
    } catch (error) {
      sendJson(200, { ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  })

  port = await new Promise((resolve, reject) => {
    let settled = false
    server.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    server.listen(0, '127.0.0.1', () => {
      settled = true
      server.on('error', () => {})
      // ⚠️ unref：登录窗口是独立的用户流程，不该吊住宿主进程的退出
      //   （测试里未结算 result 的用例否则会挂满 10 分钟超时）。
      server.unref()
      const addr = server.address()
      resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
    })
  }).catch((error) => {
    settle(false, new Error(`Loomy 回调端口无法监听（${error.message}）`))
    throw error
  })

  // uuid 在起服务前取好（失败则整个流程起不来）
  state.uuid = await fetchLoomyWechatUuid(randomUUID())

  const url = `http://127.0.0.1:${port}/login`
  if (openBrowser) openBrowser(url)
  return { url, result, instructions: `在打开的页面里完成登录（微信扫码或短信），完成后本窗口自动继续。也可以手动打开：${url}` }
}

/** 微信登录结果 → 渠道凭据（session 14 天）。 */
function buildWechatCredential(login, nickname) {
  return {
    access_token: login.session,
    userid: login.userid,
    ...(login.phone !== undefined && login.phone !== '' ? { phone: login.phone } : {}),
    ...(nickname !== undefined && nickname !== '' ? { nickname } : {}),
    expires_at: String(Date.now() + SESSION_TTL_SECONDS * 1000),
  }
}

// ── 渠道对象 ────────────────────────────────────────────────────────────

export const loomyChannel = {
  id: CHANNEL_ID,
  displayName: DISPLAY_NAME,
  fallbackModels: FALLBACK_MODELS,
  beginLogin,
  loginMethods: [{ label: '浏览器登录（微信扫码或手机短信）' }],
  // ⚠️ 无 refresh 端点（诚实标记）：session 14 天，过期只能重新登录
  async refresh() {
    throw new Error('Loomy 无自动续期：会话有效期 14 天，过期后请重新登录')
  },
  expired: (credential) => {
    const raw = Number(credential?.expires_at)
    // 无 expires_at 视为不过期：宁可拿可能过期的凭据去试（服务端回 100002 我们能识别），
    // 也不凭猜测阻止用户使用（DSH 同款取舍）
    return Number.isFinite(raw) && raw > 0 && raw <= Date.now()
  },
  catalog: fetchCatalog,
  chat,
  // 视频 / 图片：宿主把 POST /videos、/images/generations 也发进同一个
  // loader.fetch；aggregate 按路径分发到这两个能力（见 src/aggregate.mjs）。
  video,
  images,
  checkin,
  usage,
}
