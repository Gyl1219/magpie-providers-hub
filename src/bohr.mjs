// 玻尔·科学空间（Bohrium）渠道 —— 把 magpie-bohr@0.3.5（MIT，作者 baijiu666）的直连实现
// 适配成本仓的渠道对象形态。
//
// ## 上游是什么
//
//   https://github.com/baijiu666/magpie-bohr 是 magpie 的**原生插件**（自己写
//   `config.provider[bohr]`、自己挂 `auth.loader`、自己起 CDP 浏览器）。本仓的渠道
//   对象由 `aggregate.mjs` 的 `makeHubPlugin` 装配，所以上游的 `index.mjs` 没有 vendor：
//   这里只导出 `bohrChannel`，不碰宿主任何文件。
//
// ## 与上游的差异（本仓适配）
//
//   · provider id = `hub-bohr`（渠道 id `bohr`，`aggregate` 的 providerIdOf 默认拼
//     `hub-`）。上游是裸 `bohr` —— 我们不用裸 id，原因是第三方包 `magpie-bohrium`
//     已经在本机占了一个 `bohrium` 槽，而本仓习惯是全部 `hub-*`（见 AGENTS.md:157）。
//   · 内置邀请码改成本仓维护者的码（`BsUGi8tmUJDwcYMkRU48Ej`，见 manifest.mjs）；
//     上游默认码 `C3Ey16xb4X27W6c7AOZkot` 不再使用。
//   · 邀请码链状态文件从 `~/.config/magpie/<provider>.json` 挪到
//     `~/.magpie-providers-hub/hub-bohr-invite-chain.json`（见 invite-chain.mjs 的
//     `stateDirectory`）—— 不在 magpie 的配置目录里新建文件（no-host-writes 红线④）。
//   · 上游 3 个登录方法（oauth / api keyless / api key）映射为本仓契约：
//       - `loginMethods` 两个入口：浏览器登录（自起 Chromium 隔离窗口）、从本机导入
//         （读玻尔桌面端 `com.bohrium.scix/.cookies` 里的 brmToken）
//       - `apiAuth` 粘贴入口：模型网关 API Key（`cpa_` 前缀），keyField `key`
//     `apiAuth` 渠道的凭据在 aggregate 里是 `{key}`（不是 `{access}`），所以下面所有
//     读取 token 的地方都同时认 `access` 与 `key`（`gatewayKeyOf` 就是这么写的）。
//
// ## 凭据形态
//
//   浏览器登录 / 本机导入：`{type:'success', channel:'bohr', access:<cpa_ 网关 Key>,
//     refresh:<portal token brmToken>, expires:0, accountId, uid, keyId}`
//   API Key 粘贴：`{type:'api', channel:'bohr', key:<cpa_ Key>}`（refresh 为空 →
//     只能聊天，不能签到 / 看光子 —— 上游对 API Key 登录的态度就是如此）
//
// ## 签到（checkin）
//
//   上游把 5 件事并行跑完再汇总：每日任务、新手任务、客户端注册赠送、学术写作升级
//   赠送、邀请活跃档。这里原样保留：5 个 `Promise.allSettled`，`outcome` 只有
//   `claimed` / `done` / `failed` / `ineligible` 四种，文本来自上游的 message。
//
// ## 署名
//
//   移植自 GitHub `baijiu666/magpie-bohr`（MIT，上游仓库根目录无 LICENSE 文件，
//   README 声明 MIT）。来源与文件清单见 NOTICE.md，许可见 LICENSES/。

import { BohrError, ERROR_TEXT, errorResponse, gatewayKeyOf, portalTokenOf } from './bohr/http.mjs'
import { GATEWAY_PATHS, gatewayUrl } from './bohr/config.mjs'
import * as chatLib from './bohr/chat.mjs'
import * as modelsLib from './bohr/models.mjs'
import * as quotaLib from './bohr/quota.mjs'
import * as rewardsLib from './bohr/rewards.mjs'
import * as noviceLib from './bohr/novice-tasks.mjs'
import * as writingLib from './bohr/academic-writing.mjs'
import * as inviteLib from './bohr/invite-activity.mjs'
import * as loginLib from './bohr/login.mjs'
import * as browserLib from './bohr/browser-runtime.mjs'
import { CHANNEL_ID, provider, PROVIDER_OPTIONS, optionOf } from './bohr/manifest.mjs'

export const CHANNEL_NAME = provider.name

/** 登录 / 额度里的「整次」信号；与上游相同的 5 分钟。 */
const LOGIN_TIMEOUT_MS = 300_000

const LOGIN_METHODS = Object.freeze([
  Object.freeze({ label: '浏览器登录（Chromium 隔离窗口）', arg: 'browser' }),
  Object.freeze({ label: '从本机导入（玻尔桌面端）', arg: 'local' }),
])

const API_AUTH = Object.freeze({
  label: '粘贴玻尔模型网关 API Key（cpa_ 开头）',
  placeholder: 'cpa_...',
  keyField: 'key',
})

// ── 凭据读取 ────────────────────────────────────────────────────────────

/** 只认非空字符串（宿主可能给 `access` 也可能给 `key`）。 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/**
 * 把 hub 凭据转成上游那套 `{access, refresh}`。
 * `gatewayKeyOf` = `auth.access ?? auth.key`；`portalTokenOf` = `auth.refresh ?? auth.brmToken`。
 */
function upstreamAuthOf(credential) {
  return {
    access: nonEmpty(credential?.access) || nonEmpty(credential?.key),
    refresh: nonEmpty(credential?.refresh) || nonEmpty(credential?.refreshToken) || nonEmpty(credential?.brmToken),
  }
}

/** 凭据的网关 Key（聊天 / 目录用）。 */
function keyOf(credential) {
  return upstreamAuthOf(credential).access
}

/** 凭据的 portal token（光子 / 签到用）。 */
function tokenOf(credential) {
  return upstreamAuthOf(credential).refresh
}

/** 上游 oauth 登录返回的凭据带 `channel` 字段，这里补上并保留其它字段。 */
function credentialOf(value) {
  const access = nonEmpty(value?.access) || nonEmpty(value?.key)
  const refresh = nonEmpty(value?.refresh)
  const out = {
    ...(value && typeof value === 'object' ? value : {}),
    channel: CHANNEL_ID,
    access,
    refresh,
    expires: 0,
  }
  if (value?.uid !== undefined) out.uid = value.uid
  if (value?.keyId !== undefined) out.keyId = value.keyId
  return out
}

// ── 过期 / 续期 ─────────────────────────────────────────────────────────

/**
 * 玻尔的网关 Key 长期有效；浏览器登录拿到的 portal token 也没有过期时间（上游
 * expires 恒为 0）。只有调用方显式写了一个正的 `expires`（毫秒）且已过期才判过期。
 */
export function expired(credential, now = Date.now()) {
  const exp = Number(credential?.expires)
  return Number.isFinite(exp) && exp > 0 && exp <= now
}

/**
 * 续期：有 portal token 就重新 `ensureGatewayKey`（取已有 magpie key 的 reveal，
 * 没有就建一个），再用它换出一份新凭据；只有 API Key 的凭据没有可续期的东西。
 */
export function createRefresh(lib) {
  return async function refresh(credential, persist) {
    const auth = upstreamAuthOf(credential)
    if (!auth.refresh) {
      throw new BohrError(
        auth.access ? '玻尔 API Key 登录无法续期，请重新粘贴 Key' : ERROR_TEXT.signInExpired,
        { status: 401, signIn: 'expired' },
      )
    }
    const account = await lib.ensureGatewayKey(auth.refresh)
    const next = {
      ...credential,
      channel: CHANNEL_ID,
      access: nonEmpty(account?.key),
      refresh: auth.refresh,
      expires: 0,
      accountId: nonEmpty(credential?.accountId) || nonEmpty(account?.accountId),
      uid: account?.uid ?? credential?.uid,
      keyId: account?.keyId ?? credential?.keyId,
    }
    if (!next.access) {
      throw new BohrError('玻尔续期失败：没有拿到模型网关 API Key', { status: 502 })
    }
    try {
      if (typeof persist === 'function') await persist(next)
    } catch { /* 落盘失败不影响本次请求：下一轮会用新 Key 再续 */ }
    return next
  }
}

// ── 登录 ────────────────────────────────────────────────────────────────

/** 永不抛错的登录启动外壳：失败也返回一个 `{url:'', result(已 catch), cancel}`。 */
function failedStart(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误')
  const result = Promise.reject(error instanceof Error ? error : new Error(message))
  result.catch(() => {})
  return {
    url: '',
    result,
    cancel: () => {},
    instructions: `玻尔登录无法启动：${message}`,
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function bindInviteOf(options) {
  // options 是渠道 options（makeHubPlugin(channel, options) / 页面设置）；缺省用 manifest 默认值 true
  return optionOf(options ?? {}, 'invite')
}

/**
 * 浏览器登录（上游的 oauth 方法）：自起一个 Chromium 隔离窗口（临时 profile），
 * 打开玻尔桌面端登录页，CDP 轮询 cookie 等 brmToken，再换网关 Key。
 *
 * 注意这是**同步返回 started 形态**：aggregate 的 buildOne 要求 beginLogin 立刻给出
 * `{url, opened, instructions, result}`，不能用 `await` 把启动过程暴露出去。
 * launcher 是 async 的 —— 用一个内部 deferred 让外层立刻返回。
 */
function startBrowserLogin({ bindInvite, lib, options }) {
  const abort = new AbortController()
  const { promise: result, resolve, reject } = deferred()
  result.catch(() => {})
  const instructions = '在打开的玻尔登录窗口里完成登录（浏览器窗口由本插件启动，登录成功后会自动关闭）。'

  void (async () => {
    let launched = null
    try {
      const executable = lib.findChromiumBrowser({ overridePath: process.env.MAGPIE_BROWSER ?? '' })
      if (!executable) {
        throw new BohrError('没有找到 Chromium 内核浏览器，无法打开登录页（可用环境变量 MAGPIE_BROWSER 指定浏览器路径）', { status: 500 })
      }
      launched = await lib.launchChromiumLoginWindow({
        url: lib.DESKTOP_LOGIN_URL,
        executable,
        profilePrefix: 'magpie-bohr-',
        signal: abort.signal,
        ...(options && typeof options === 'object' ? {} : {}),
      })
      const token = await lib.waitForLoginToken({ port: launched.port, signal: abort.signal, timeoutMs: LOGIN_TIMEOUT_MS })
      if (typeof token !== 'string' || token.trim() === '') {
        throw new BohrError('没有读到玻尔登录状态（brmToken），请重试', { status: 499 })
      }
      const credential = await lib.loginWithToken(token, { signal: abort.signal, bindInvite })
      resolve(credentialOf(credential))
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    } finally {
      if (launched) {
        try { await launched.stop?.() } catch { /* 关窗失败不影响登录结论 */ }
      }
    }
  })()

  return {
    url: lib.DESKTOP_LOGIN_URL,
    opened: true,
    instructions,
    result,
    cancel: () => { try { abort.abort() } catch {} },
  }
}

/** 从本机导入（上游的 api keyless 方法）：读玻尔桌面端的 brmToken，再换网关 Key。 */
function startLocalImport({ bindInvite, lib }) {
  const abort = new AbortController()
  const { promise: result, resolve, reject } = deferred()
  result.catch(() => {})
  void (async () => {
    try {
      const token = lib.localBrmToken({})
      const credential = await lib.loginWithToken(token, { signal: abort.signal, bindInvite })
      resolve(credentialOf(credential))
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })()
  return {
    url: '',
    result,
    cancel: () => { try { abort.abort() } catch {} },
    instructions: '读取本机玻尔桌面端的登录信息（需要先在本机登录过玻尔桌面端）。',
  }
}

/**
 * 渠道契约：`beginLogin(openBrowser, { arg, options })`。
 * 绝不抛错 —— 启动失败也返回 `{url:'', result: rejected, instructions}`。
 */
export function createBeginLogin(lib) {
  return function beginLogin(_openBrowser, { arg, options } = {}) {
    const bindInvite = bindInviteOf(options)
    try {
      if (arg === 'local') return startLocalImport({ bindInvite, lib })
      return startBrowserLogin({ bindInvite, lib, options })
    } catch (error) {
      return failedStart(error)
    }
  }
}

// ── 目录 ────────────────────────────────────────────────────────────────

const INPUT_DEFAULTS = Object.freeze({
  text: true, image: false, audio: false, video: false, pdf: false,
})
const OUTPUT_DEFAULTS = Object.freeze({
  text: true, image: false, audio: false, video: false,
})

function modalityList(flags) {
  return Object.entries(flags).filter(([, on]) => on === true).map(([name]) => name)
}

/**
 * 把上游 `entryOf(row)` 的条目补成 hub 目录的标准形状。
 *
 * 上游 chat 条目没有 `modalities`；图片 / 视频 / 音频 / embedding / rerank 条目带
 * `api`（上游用来区分「不是聊天模型」）。hub / magpie 这里统一：
 *   - chat：`tool_call` + `capabilities{temperature,reasoning,attachment,input,output}`，
 *     `limit` 只在有值时给（**不编上下文上限**）
 *   - 非 chat：保留 `api`，output 相应为 image/video/audio 等，`tool_call:false`
 */
function catalogEntryOf(id, entry) {
  if (!entry || typeof entry !== 'object') return null
  const caps = entry.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities : {}
  const isChat = entry.api === undefined
  const input = { ...INPUT_DEFAULTS, ...(caps.input && typeof caps.input === 'object' ? caps.input : {}) }
  const output = isChat
    ? { ...OUTPUT_DEFAULTS, ...(caps.output && typeof caps.output === 'object' ? caps.output : {}) }
    : { text: false, image: false, audio: false, video: false, ...(caps.output && typeof caps.output === 'object' ? caps.output : {}) }
  const out = {
    id,
    name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
    tool_call: Boolean(entry.tool_call),
    capabilities: {
      temperature: isChat,
      reasoning: Boolean(entry.reasoning),
      attachment: Boolean(caps.attachment) || input.image === true || input.pdf === true,
      input,
      output,
    },
    modalities: { input: modalityList(input), output: modalityList(output) },
    options: {},
    headers: {},
    variants: entry.variants && typeof entry.variants === 'object' ? { ...entry.variants } : {},
    status: 'active',
    release_date: '',
  }
  if (entry.limit && typeof entry.limit === 'object') {
    const limit = {}
    for (const key of ['context', 'input', 'output']) {
      const n = Number(entry.limit[key])
      if (Number.isFinite(n) && n > 0) limit[key] = n
    }
    if (Object.keys(limit).length > 0) out.limit = limit
  }
  if (isChat && entry.rate !== undefined) out.rate = entry.rate
  if (entry.api && typeof entry.api === 'object') {
    out.api = { id: entry.api.id ?? id, ...(entry.api.url ? { url: entry.api.url } : {}), ...(entry.api.npm ? { npm: entry.api.npm } : {}) }
  }
  return out
}

export function createCatalog(lib) {
  return async function catalog(credential, { signal } = {}) {
    const auth = upstreamAuthOf(credential)
    if (!auth.access) return {}
    const raw = await lib.listModels({ auth, signal })
    const out = {}
    for (const [id, entry] of Object.entries(raw ?? {})) {
      const normalized = catalogEntryOf(id, entry)
      if (normalized) out[id] = normalized
    }
    return out
  }
}

// ── 聊天 / 图片 / 视频 ──────────────────────────────────────────────────

function missingBodyError() {
  return errorResponse(new BohrError('请求体缺失（契约：chat(credential, { body, signal })）', { status: 400 }))
}

/**
 * 聊天：把 hub 给的 `body`（已去皮模型名、已是对象）串成一次发往玻尔网关的
 * `POST {GATEWAY}/chat/completions`，再交给上游 `forward` 做鉴权 / 路径白名单 / 透传。
 * 返回 Response，绝不抛错（AbortError 原样抛给上游做取消）。
 */
export function createChat(lib) {
  return async function chat(credential, request = {}) {
    const key = keyOf(credential)
    if (!key) {
      return errorResponse(new BohrError(ERROR_TEXT.signInExpired, { status: 401, signIn: 'expired' }))
    }
    if (request.body === undefined || request.body === null) return missingBodyError()
    const signal = request.signal
    try {
      const req = new Request(gatewayUrl(GATEWAY_PATHS.chat), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
        ...(signal === undefined ? {} : { signal }),
      })
      return await lib.forward(req, { auth: upstreamAuthOf(credential), signal })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      return errorResponse(error)
    }
  }
}

export function createImages(lib) {
  return async function images(credential, { body, signal } = {}) {
    const key = keyOf(credential)
    if (!key) {
      return errorResponse(new BohrError(ERROR_TEXT.signInExpired, { status: 401, signIn: 'expired' }))
    }
    try {
      const req = new Request(gatewayUrl(GATEWAY_PATHS.images), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        ...(signal === undefined ? {} : { signal }),
      })
      return await lib.forward(req, { auth: upstreamAuthOf(credential), signal })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      return errorResponse(error)
    }
  }
}

/** 把 hub 侧的视频路径（`/v1/videos`、`/videos/{id}`、`/videos/{id}/content`）截成上游要的后缀。 */
function videoTailOf(pathname) {
  const match = /\/videos(\/[^/]+(?:\/content)?)?$/.exec(String(pathname ?? ''))
  return match === null ? null : (match[1] ?? '')
}

export function createVideo(lib) {
  return async function video(credential, { method = 'POST', pathname = '', body, signal } = {}) {
    const key = keyOf(credential)
    if (!key) {
      return errorResponse(new BohrError(ERROR_TEXT.signInExpired, { status: 401, signIn: 'expired' }))
    }
    const tail = videoTailOf(pathname)
    if (tail === null) {
      return errorResponse(new BohrError(`本插件不支持该视频接口：${String(pathname ?? '').slice(0, 120)}`, { status: 400 }))
    }
    const verb = String(method || 'POST').toUpperCase()
    try {
      const hasBody = body !== undefined && body !== null && ['POST', 'PUT', 'PATCH'].includes(verb)
      const req = new Request(gatewayUrl(GATEWAY_PATHS.videos + tail), {
        method: verb,
        ...(hasBody ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
        ...(signal === undefined ? {} : { signal }),
      })
      return await lib.forward(req, { auth: upstreamAuthOf(credential), signal })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      return errorResponse(error)
    }
  }
}

// ── 额度 ────────────────────────────────────────────────────────────────

const PHOTON_UNIT = '光子'

/**
 * 把上游 quota 窗口（`{name, unit:'光子', amount, limit, used, marker}` 或
 * `{name, unit, balance, balanceText}` 或 `{name, display, aside:true}`）转成 hub
 * `usage()` 的窗口行。
 *
 * hub 的 `normalizeWindowAmounts` 要求：缺 amount 且 limit>0 且 used 有限时会用
 * `limit*used/100` 反算 —— 所以「余额」型窗口必须写成 `{used:0, amount:0, limit:余额}`，
 * 不能只给 `limit` 而不给 `used`（否则被算成 0 用量、100% 剩余，显示对但 Progress 反了）。
 * 每行必须带 `name` 与 `display`（`tierSummarize` 按 display 排）。
 */
function hubWindowOf(row) {
  if (!row || typeof row !== 'object') return null
  const name = typeof row.name === 'string' && row.name !== '' ? row.name : PHOTON_UNIT
  const unit = typeof row.unit === 'string' && row.unit !== '' ? row.unit : PHOTON_UNIT
  if (row.aside === true) {
    return { name, used: 0, display: typeof row.display === 'string' && row.display !== '' ? row.display : name, aside: true }
  }
  const limit = Number(row.limit)
  const amount = Number(row.amount)
  const percent = Number(row.used)
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(amount) && Number.isFinite(percent)) {
    const used = Math.min(100, Math.max(0, percent))
    return {
      name,
      unit,
      used,
      amount: Math.max(0, amount),
      limit,
      display: typeof row.display === 'string' && row.display !== ''
        ? row.display
        : `已用 ${Math.max(0, amount)} / 共 ${limit} ${unit}（${used}%）`,
    }
  }
  const balance = Number(row.balance)
  if (row.balance !== undefined && row.balance !== null && Number.isFinite(balance)) {
    return {
      name,
      unit,
      used: 0,
      amount: 0,
      limit: Math.max(0, balance),
      display: typeof row.display === 'string' && row.display !== ''
        ? row.display
        : `剩余 ${balance} ${unit}`,
    }
  }
  return {
    name,
    used: 0,
    display: typeof row.display === 'string' && row.display !== ''
      ? row.display
      : (typeof row.balanceText === 'string' && row.balanceText !== '' ? `${name}：${row.balanceText}` : name),
  }
}

export function createUsage(lib) {
  return async function usage(credential, { signal } = {}) {
    const auth = upstreamAuthOf(credential)
    if (!auth.access && !auth.refresh) return []
    // 出错就抛：aggregate 的 usageWindowsOf 会接住并渲染成「额度查询失败：…」，
    // 比静默返回 [] 更能让用户看到原因（例如 portal token 过期）。
    const value = await lib.readUsage({ auth, signal })
    const rows = Array.isArray(value?.windows) ? value.windows : []
    return rows.map(hubWindowOf).filter((row) => row !== null)
  }
}

// ── 签到 ────────────────────────────────────────────────────────────────

function describeError(error) {
  return error?.name === 'AbortError' ? '已取消' : String(error?.message ?? error).slice(0, 200)
}

/**
 * 签到：照搬上游 index.mjs 的 5 件事汇总（每日任务 / 新手任务 / 客户端注册赠送 /
 * 学术写作升级赠送 / 邀请活跃档）。只有 portal token 的账号能做；API Key 登录返回
 * `ineligible`（`ERROR_TEXT.keyOnlyTasks`）。
 */
export function createCheckin(lib) {
  return async function checkin(credential, { signal } = {}) {
    const auth = upstreamAuthOf(credential)
    const account = {
      access: auth.access || undefined,
      refresh: auth.refresh || undefined,
      uid: credential?.uid,
      accountId: credential?.accountId,
    }
    if (!portalTokenOf(account)) {
      return { outcome: 'ineligible', message: ERROR_TEXT.keyOnlyTasks }
    }
    const token = auth.refresh
    const [daily, novice, desktop, writing, invite] = await Promise.allSettled([
      lib.completeDailyTasks(account, { signal }),
      (async () => {
        const result = await lib.completeNoviceTasks({ token, signal })
        const summary = await lib.noviceSummary(account, { signal })
        const claim = /本次领取 [^；]+/.exec(summary?.message ?? '')
        return { ...result, message: claim ? `${result.message}；${claim[0]}` : result.message }
      })(),
      lib.claimClientRegisterForCheckin(account, { signal }),
      lib.claimAcademicWritingPhotons(account, { signal }),
      lib.completeInviteActivity(account, { signal }),
    ])

    const parts = []
    let claimed = false
    let credit = 0
    let failed = false

    if (daily.status === 'fulfilled') {
      const value = daily.value ?? {}
      parts.push(`每日任务：${value.message ?? ''}`)
      if (value.claimed) {
        claimed = true
        credit += Number(value.credit) || 0
      }
    } else {
      failed = true
      parts.push(`每日任务：失败（${describeError(daily.reason)}）`)
    }

    if (novice.status === 'fulfilled') {
      const value = novice.value ?? {}
      if (value.message) parts.push(String(value.message))
      if ((Number(value.claimed) || 0) > 0) claimed = true
    } else {
      failed = true
      parts.push(`新手任务：失败（${describeError(novice.reason)}）`)
    }

    if (desktop.status === 'fulfilled') {
      const value = desktop.value ?? {}
      if (value.outcome === 'received') {
        const amount = Number(value.amount) || 0
        claimed = true
        credit += amount
        parts.push(`客户端注册赠送：已补领${amount ? ` ${amount} 光子` : '光子'}`)
      } else if (value.outcome === 'skipped') {
        parts.push('客户端注册赠送：已处理（跳过）')
      } else {
        parts.push(`客户端注册赠送：${value.message || value.outcome || '未领取'}`)
        if (value.outcome === 'failed') failed = true
      }
    } else {
      failed = true
      parts.push(`客户端注册赠送：失败（${describeError(desktop.reason)}）`)
    }

    if (writing.status === 'fulfilled') {
      const value = writing.value ?? {}
      if (value.message) parts.push(String(value.message))
      if (value.outcome === 'received') {
        claimed = true
        credit += Number(value.amount) || 0
      } else if (value.outcome === 'failed') {
        failed = true
      }
    } else {
      failed = true
      parts.push(`学术写作升级赠送：失败（${describeError(writing.reason)}）`)
    }

    if (invite.status === 'fulfilled') {
      const value = invite.value ?? {}
      if (value.outcome === 'triggered') {
        claimed = true
        if (value.message) parts.push(String(value.message))
      } else if (value.outcome === 'failed') {
        failed = true
        if (value.message) parts.push(String(value.message))
      } else if (value.outcome === 'done') {
        if (value.message) parts.push(String(value.message))
      } else {
        parts.push(`邀请活跃档：${value.reason || value.message || value.outcome || ''}`)
      }
    } else {
      parts.push(`邀请活跃档：失败（${describeError(invite.reason)}）`)
    }

    return {
      outcome: failed && !claimed ? 'failed' : claimed ? 'claimed' : 'done',
      credit,
      message: parts.filter(Boolean).join('；'),
    }
  }
}

// ── 渠道对象 ────────────────────────────────────────────────────────────

/** 默认真实实现（单测通过 createBohrChannel({...overrides}) 注入替身）。 */
export const BOHR_DEPS = Object.freeze({
  findChromiumBrowser: browserLib.findChromiumBrowser,
  launchChromiumLoginWindow: browserLib.launchChromiumLoginWindow,
  waitForLoginToken: loginLib.waitForLoginToken,
  localBrmToken: loginLib.localBrmToken,
  loginWithToken: loginLib.loginWithToken,
  ensureGatewayKey: loginLib.ensureGatewayKey,
  DESKTOP_LOGIN_URL: loginLib.DESKTOP_LOGIN_URL,
  listModels: modelsLib.listModels,
  forward: chatLib.forward,
  readUsage: quotaLib.usage,
  completeDailyTasks: rewardsLib.completeDailyTasks,
  noviceSummary: rewardsLib.noviceSummary,
  completeNoviceTasks: noviceLib.completeNoviceTasks,
  claimClientRegisterForCheckin: quotaLib.claimClientRegisterForCheckin,
  claimAcademicWritingPhotons: writingLib.claimAcademicWritingPhotons,
  completeInviteActivity: inviteLib.completeInviteActivity,
})

/**
 * 造一个玻尔渠道对象（测试注入用）。默认的 `bohrChannel` 是 `createBohrChannel()`。
 *
 * 可覆盖依赖：见 BOHR_DEPS。
 */
export function createBohrChannel(overrides = {}) {
  const lib = { ...BOHR_DEPS, ...overrides }
  return {
    id: CHANNEL_ID,
    displayName: CHANNEL_NAME,
    // 上游目录必须带 Key 现拉；拉不到时没有可信的兜底 id（不编模型名）→ 空目录，
    // aggregate 会按未登录 / 目录失败处理。
    fallbackModels: {},
    loginMethods: LOGIN_METHODS,
    apiAuth: API_AUTH,
    beginLogin: createBeginLogin(lib),
    refresh: createRefresh(lib),
    expired,
    catalog: createCatalog(lib),
    chat: createChat(lib),
    images: createImages(lib),
    video: createVideo(lib),
    usage: createUsage(lib),
    checkin: createCheckin(lib),
  }
}

export const bohrChannel = createBohrChannel()

export default bohrChannel
