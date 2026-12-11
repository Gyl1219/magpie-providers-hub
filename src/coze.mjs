// 扣子 Coze 渠道 —— 把 magpie-coze-home@0.9.2（MIT，作者 jinghong993）的直连实现
// 适配成本仓的渠道对象形态。
//
// ## 登录：官方 Coze CLI 的 OAuth 客户端 + 设备码
//
//   1. `coze config get clientId` → 客户端标识（形如 `xxx.app.coze`）。**必须**有它：
//      扣子只给官方 CLI 发了授权，自造 client_id 一律 `invalid_client`。
//   2. `POST https://api.coze.cn/api/permission/oauth2/device/code` → device_code + verification_uri
//   3. 用户在浏览器确认，插件轮询 `/token`（`authorization_pending` / `slow_down` 都只是等待）
//   4. 成功后 `coze auth status` 读账号名与 user_id
//
//   所以本渠道有**唯一一条 npm 运行时依赖** `@coze/cli`：它既提供 clientId，
//   也被 `models.mjs` 用来列 project（云端桥接通道要用 project_id）。
//
// ## 两条通道
//
//   · `integration`（原生工具调用通道）：`POST https://integration.coze.cn/api/v3/chat/completions`
//   · `project`（云端桥接通道）：走 project-chat，需要 project_id（由 CLI 列/建）
//   `routeOfModel()` 按目录里登记的通道分流，目录没拉到前按 id 形状猜。
//
// ## 与上游包的差异（本仓适配）
//
//   · 上游 `provider.mjs` 是 magpie **原生插件**形态（自己写 `config.provider[MODEL]`、
//     自己挂 `auth.loader`，且它自己占的 provider id 是 `coze-home`）；本仓渠道对象由
//     `aggregate.mjs` 的 `makeHubPlugin` 装配，所以**没有 vendor 这个文件**，
//     这里只导出 `cozeChannel`，不碰宿主任何文件。
//   · providerId 裸写 `coze`（用户拍板）：`src/shared.mjs` 的 `OWN_BARE_PROVIDER_IDS`
//     精确匹配账号槽，绝不吞第三方包 `coze-home` 的槽。
//
// ## 署名
//
//   移植自 npm 包 `magpie-coze-home`（MIT）。原包 LICENSE 与作者署名见 NOTICE.md。

import { CozeError } from './coze/cli.mjs'
import { authorize, refresh as cozeRefresh } from './coze/auth.mjs'
import { directModels } from './coze/models.mjs'
import { directReply } from './coze/home.mjs'
import { usage as cozeUsage } from './coze/usage.mjs'

export const CHANNEL_ID = 'coze'
export const CHANNEL_NAME = '扣子 Coze'

/** 取第一个非空字符串（凭据字段在宿主里可能是 `access` 也可能是 `access_token`）。 */
function nonEmpty(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 凭据里的 access token。
 *
 * 本渠道自己发的凭据是 `{type:'success', access, refresh, expires, clientId, …}`；
 * 手工粘贴的槽位历史上用过 `access_token`，两种都认。
 */
function accessOf(credential) {
  return nonEmpty(credential?.access) ?? nonEmpty(credential?.access_token)
}

// ── 兜底目录 ──────────────────────────────────────────────────────────────
//
// id 与显示名取自上游包 2026-12-10 的真机目录缓存（`coze-models-cache.json`，14 条）。
// 远端目录拉到就以远端为准；拉不到才用这张表 —— **宁可少列，不编 id**。
// `limit` 留空：扣子目录不公开 context/output 上限，没有实测值就不写假分母。
const FALLBACK_MODELS = Object.freeze({
  'glm-5.3-flash': { name: 'GLM-5.3-Flash', reasoning: true, attachment: false },
  'glm5.1': { name: 'GLM-5.1', reasoning: true, attachment: false },
  'kimi-k2.7-code': { name: 'Kimi-K2.7 Code', reasoning: true, attachment: false },
  'deepseek-v4.1-flash-1017': { name: 'DeepSeek-V4.1-Flash', reasoning: true, attachment: false },
  'deepseek-v4-pro-0813': { name: 'DeepSeek-v4-Pro', reasoning: true, attachment: false },
  'deepseek-v4-flash-0731': { name: 'DeepSeek-v4-Flash', reasoning: true, attachment: false },
  'seed-2.1-pro': { name: 'Doubao-Seed-2.1-pro', reasoning: true, attachment: false },
  'seed-2.1-turbo-paid': { name: 'Doubao-Seed-2.1-turbo', reasoning: true, attachment: true },
  'ali_qwen3.7_plus': { name: 'Qwen-3.7-Plus', reasoning: true, attachment: false },
  'openai_qwen3.7-max': { name: 'Qwen-3.7-Max', reasoning: true, attachment: false },
  'minimax-m3': { name: 'Minimax-M3', reasoning: true, attachment: false },
  'doubao-seed-2-0-pro-260215': { name: 'Doubao-Seed-2.0-pro', reasoning: true, attachment: true },
  'doubao-seed-2-0-lite-260215': { name: 'Doubao-Seed-2.0-lite', reasoning: true, attachment: true },
  'doubao-seed-2-0-mini-260215': { name: 'Doubao-Seed-2.0-mini', reasoning: true, attachment: true },
})

/** 把兜底表展开成渠道模型条目（每次新建对象，防止调用方改到共享常量）。 */
function fallbackCatalog() {
  const out = {}
  for (const [id, model] of Object.entries(FALLBACK_MODELS)) {
    out[id] = {
      name: model.name,
      limit: {},
      tool_call: true,
      capabilities: {
        temperature: true,
        reasoning: model.reasoning === true,
        attachment: model.attachment === true,
        toolcall: true,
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
 * 上游 choice → 渠道模型条目。
 *
 * 上游 `modelChoice()` 已经给出 `tool_call/attachment/reasoning/temperature/
 * modalities/capabilities/description`，这里只补渠道层要求的
 * `limit/options/headers/status/release_date`，其余原样带过去。
 */
function catalogEntryOf(choice) {
  const id = nonEmpty(choice?.id)
  if (id === undefined) return undefined
  return {
    name: nonEmpty(choice.name) ?? id,
    limit: {},
    tool_call: choice.tool_call !== false,
    capabilities: choice.capabilities ?? { toolcall: true },
    options: {},
    headers: {},
    status: 'active',
    release_date: '',
    ...(typeof choice.description === 'string' && choice.description !== ''
      ? { description: choice.description }
      : {}),
  }
}

// ── 生命周期 ──────────────────────────────────────────────────────────────

/**
 * 凭据是否已过期。
 *
 * 上游只给 `expires`（毫秒时间戳）。**没有该字段时按「未知」处理成可用** ——
 * 把它当过期会让老槽位每次都被判死，而真过期时上游会回 401 让宿主重新登录。
 */
export function expired(credential, now = Date.now()) {
  const at = Number(credential?.expires)
  if (!Number.isFinite(at) || at <= 0) return false
  return at <= now
}

/**
 * 发起登录。
 *
 * 契约（与 qwenwork-intl 一致）：返回 `{url, result, cancel, instructions}`，
 * `result` 解析出凭据对象；起不动流程时也返回该形状，只是 `result` 立刻拒绝
 * —— 绝不抛，宿主拿不到对象就没法显示错误。
 */
export async function beginLogin(openBrowser, { flow: start = authorize } = {}) {
  const abort = new AbortController()
  let flow
  try {
    flow = await start(undefined, { signal: abort.signal })
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error?.message ?? error))
    const result = Promise.reject(failure)
    result.catch(() => {}) // 宿主未必回调，防 unhandledRejection
    return { url: '', result, cancel: () => {}, instructions: `扣子登录无法启动：${failure.message}` }
  }

  const result = flow.callback(undefined, { signal: abort.signal })
    .then((credential) => ({ ...credential, channel: CHANNEL_ID }))
  result.catch(() => {})

  if (typeof openBrowser === 'function') {
    try {
      openBrowser(flow.url)
    } catch {
      // 打不开浏览器不影响登录：网址已经在 url 字段里交给宿主
    }
  }

  return {
    url: flow.url,
    result,
    cancel: () => abort.abort(),
    instructions: flow.instructions,
  }
}

/**
 * 续期。
 *
 * 扣子的 refresh_token 会轮换（`tokens()` 用 `priorRefresh` 兜底），所以换完要
 * 立刻通过 `persist` 写回，别让并发入口拿旧 RT 去打。
 */
export async function refresh(credential, persist) {
  const token = nonEmpty(credential?.refresh) ?? nonEmpty(credential?.refresh_token)
  if (token === undefined) throw new Error('没有 refresh token：请重新登录扣子 Coze')
  const next = await cozeRefresh({ ...credential, refresh: token })
  const merged = { ...credential, ...next, channel: CHANNEL_ID }
  if (typeof persist === 'function') {
    try {
      persist(merged)
    } catch {
      // persist 失败只是丢掉新的 RT，不该让本次请求失败
    }
  }
  return merged
}

// ── 目录 ──────────────────────────────────────────────────────────────────

/**
 * 远端目录。失败一律退兜底表 —— 返回空目录会让整条渠道在宿主里消失。
 */
export async function catalog(credential, { signal, loader = directModels, options = {} } = {}) {
  const access = accessOf(credential)
  if (access === undefined) return fallbackCatalog()
  let live
  try {
    live = await loader(access, signal, { ...options })
  } catch (error) {
    if (error?.status === 401) throw error // 登录态失效要让宿主看见
    return fallbackCatalog()
  }
  const out = {}
  for (const choice of live?.values?.() ?? []) {
    const entry = catalogEntryOf(choice)
    if (entry !== undefined) out[choice.id] = entry
  }
  return Object.keys(out).length > 0 ? out : fallbackCatalog()
}

// ── 对话 ──────────────────────────────────────────────────────────────────

/** 宿主 body 可能是对象，也可能已是 JSON 串。 */
function parseBody(body) {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body)
    } catch {
      return undefined
    }
  }
  return body
}

/** 上游错误 → OpenAI 错误响应。登录态失效带 `X-Magpie-Sign-In: expired`。 */
function errorResponseOf(error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 502
  const message = nonEmpty(error?.message) ?? '扣子请求失败'
  const headers = error?.signIn === 'expired' || status === 401
    ? { 'X-Magpie-Sign-In': 'expired' }
    : undefined
  return Response.json(
    { error: { type: status === 401 ? 'provider_error' : 'upstream_error', message } },
    headers === undefined ? { status } : { status, headers },
  )
}

/**
 * 一轮对话。**返回 Response，绝不抛** —— 抛了 magpie 拿不到 headers 只能报 502。
 */
export async function chat(credential, request = {}) {
  const access = accessOf(credential)
  if (access === undefined) {
    return Response.json(
      { error: { type: 'provider_error', message: '未登录：请先登录扣子 Coze' } },
      { status: 401, headers: { 'X-Magpie-Sign-In': 'expired' } },
    )
  }
  if (request?.body === undefined) {
    return Response.json(
      { error: { type: 'invalid_request', message: '请求体缺失（契约：chat(credential, { body, signal })）' } },
      { status: 400 },
    )
  }
  const body = parseBody(request.body)
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json(
      { error: { type: 'invalid_request', message: '请求体必须是 OpenAI chat 对象（含 model/messages）' } },
      { status: 400 },
    )
  }

  // `reply` 只是给单测的注入位；magpie 只会传 body/signal/renew，永远不会传它。
  const reply = typeof request.reply === 'function' ? request.reply : directReply
  try {
    return await reply({ access, body, signal: request.signal, options: request.options ?? {} })
  } catch (error) {
    if (error instanceof CozeError) return errorResponseOf(error)
    return errorResponseOf({ status: 502, message: `扣子请求失败：${error?.message ?? error}` })
  }
}

// ── 用量 ──────────────────────────────────────────────────────────────────

/**
 * 用量窗口。
 *
 * 上游返回 `{plan, user?, balance?, windows:[{name, used, runsOutAt?, display}]}`。
 * 本仓要的是**数组**，且 `runsOutAt` 是「作废」语义 —— 积分批次过期即作废，
 * 正好对应上游 `expired_at`，不要换成 `resetsAt`（那会让卡片画成「会回满」）。
 */
export async function usage(credential, { loader = cozeUsage, options = {} } = {}) {
  const access = accessOf(credential)
  if (access === undefined) return []
  try {
    const out = await loader(async () => credential, undefined, options)
    if (out?.error) return []
    return (Array.isArray(out?.windows) ? out.windows : []).map((window) => ({
      name: nonEmpty(window?.name) ?? '积分',
      display: nonEmpty(window?.display) ?? '',
      ...(Number.isFinite(Number(window?.used)) ? { used: Number(window.used) } : {}),
      ...(nonEmpty(window?.runsOutAt) !== undefined ? { runsOutAt: window.runsOutAt } : {}),
    }))
  } catch {
    // 用量是附加信息：拉不到就空着，别把渠道涂红
    return []
  }
}

export const cozeChannel = {
  id: CHANNEL_ID,
  providerId: 'coze',
  displayName: CHANNEL_NAME,
  // getter：每次取都新建，调用方改坏一份不影响下一份
  get fallbackModels() {
    return fallbackCatalog()
  },
  beginLogin,
  login: beginLogin,
  refresh,
  expired,
  catalog,
  chat,
  usage,
  // 扣子没有签到端点：`inactive` 表示「本渠道不适用」，用 `failed` 会把卡片涂红
  checkin: () => ({ outcome: 'inactive' }),
}

export default cozeChannel
