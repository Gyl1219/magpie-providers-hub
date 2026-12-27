/**
 * ModelScope（魔搭，阿里达摩院）渠道 —— 粘贴 `ms-…` 访问令牌即用。
 *
 * 协议移植自 gitee `iJetLi/deepseek-harness-codearts` 的
 * `src/modelscope.ts` / `modelscope-product.ts` / `modelscope-credits.ts` /
 * `modelscope-checkin.ts`（MIT，见 NOTICE.md）。
 *
 * ## 与上游的差异（有意为之）
 *
 * 上游是「DSH 插件」，要把 OpenAI 形状转成 Anthropic Messages；
 * 本仓是 magpie 供应商插件，直接透传 OpenAI 兼容请求 —— 所以只保留
 * **协议事实**（端点、鉴权、目录、余额、签到）与**产品常量**（兜底模型表），
 * 不搬 adapter / messages 这两层。
 *
 * ## 三条硬事实（踩过才知道）
 *
 * 1. **两站同协议，站点由账号决定**：国内 `api-inference.modelscope.cn`、
 *    国际 `api-inference.modelscope.ai`；`.cn` 与 `.ai` 是两套账号体系，
 *    Key 不通用。缺省必须按**国内**处理（存量账号没有 region 字段，
 *    缺省成国际会让所有老 Key 静默 401）。
 * 2. **余额端点不在推理 host 上**：它在 `www.modelscope.cn/openapi/v1/magicubes/balance`，
 *    前缀是 `/openapi/`（不是 `/api/`、不是 `/v1/`）。用 baseUrl 拼会 404。
 *    认证只要 `Authorization: Bearer ms-…`（无凭据 401）。
 * 3. **`/v1/models` 只下发 4 个字段**（id/object/owned_by/created），
 *    没有 `context_window`、没有 `modalities` ⇒ 能力与窗口一律回落到本地兜底表；
 *    且目录会继续列**已下线**的快照 id ⇒ 必须靠兜底表 + 日期快照归一兜住。
 *
 * @module src/modelscope.mjs
 */

const CHANNEL_ID = 'modelscope'
const DISPLAY_NAME = 'ModelScope (魔搭)'

const CATALOG_TIMEOUT_MS = 15_000
const BALANCE_TIMEOUT_MS = 15_000
const CHECKIN_TIMEOUT_MS = 15_000

/** 单站点（区域）的全部 host 侧入口。 */
const SITES = Object.freeze({
  cn: Object.freeze({
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    balanceUrl: 'https://www.modelscope.cn/openapi/v1/magicubes/balance',
    siteBase: 'https://www.modelscope.cn',
  }),
  intl: Object.freeze({
    baseUrl: 'https://api-inference.modelscope.ai/v1',
    balanceUrl: 'https://www.modelscope.ai/openapi/v1/magicubes/balance',
    siteBase: 'https://www.modelscope.ai',
  }),
})

const DEFAULT_CONTEXT = 128_000
const DEFAULT_OUTPUT = 8_192

/** `ms-` 前缀 + 至少 16 位的合法令牌形状（只用于打码与签到前置校验）。 */
const KEY_PATTERN = /^ms-[A-Za-z0-9_-]{16,}$/

// ── 凭据 ────────────────────────────────────────────────────────────────

/**
 * 取凭据里的令牌。
 *
 * 兼容三种粘贴形态：裸 `ms-…`、`Bearer ms-…`、以及 JSON 里取 `access_token`/`token`。
 * 与上游一致，字段名首选 `access_token`（magpie 用 apiAuth 的 keyField 存，这里两种都认）。
 */
export function normalizeModelscopeKey(credential) {
  let raw = ''
  if (typeof credential === 'string') raw = credential
  else if (credential && typeof credential === 'object') {
    for (const field of ['token', 'access_token', 'key', 'apiKey']) {
      if (typeof credential[field] === 'string' && credential[field].trim() !== '') {
        raw = credential[field]
        break
      }
    }
  }
  let value = raw.trim()
  if (/^bearer\s+/i.test(value)) value = value.replace(/^bearer\s+/i, '').trim()
  return value
}

/** 打码：`ms-…尾 4 位`；形状不合法返回空串（绝不原样回显任意输入）。 */
export function maskModelscopeKey(key) {
  if (typeof key !== 'string') return ''
  const trimmed = key.trim()
  if (!KEY_PATTERN.test(trimmed)) return ''
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`
}

/**
 * 解析账号所属站点。
 *
 * 优先级：插件 options（`modelscopeRegion` / `region`）> 凭据里的 `region` > 国内。
 * ⚠️ apiAuth 只支持单字段输入，所以「国内/国际」这类二元选择走插件 options：
 *   magpie plugin options <插件> '{"modelscopeRegion":"intl"}'
 */
export function modelscopeRegionOf(credential, options) {
  const pick = (value) => {
    if (typeof value !== 'string') return undefined
    const lowered = value.trim().toLowerCase()
    if (['intl', 'international', 'ai', 'global'].includes(lowered)) return 'intl'
    if (['cn', 'china', 'mainland', 'domestic'].includes(lowered)) return 'cn'
    return undefined
  }
  return pick(options?.modelscopeRegion) ?? pick(options?.region)
    ?? pick(credential?.region) ?? 'cn'
}

/** 站点入口（按 region 解析）。 */
export function modelscopeSite(region) {
  return region === 'intl' ? SITES.intl : SITES.cn
}

/** 发往魔搭的请求头（Accept 按用途区分：目录要 JSON，对话要 SSE）。 */
export function modelscopeHeaders(apiKey, accept = 'text/event-stream') {
  return {
    'content-type': 'application/json',
    accept,
    authorization: `Bearer ${apiKey}`,
  }
}

// ── 模型 id / key ───────────────────────────────────────────────────────

/** 归一化模型 id：**只去空白**，绝不剥命名空间前缀（剥了上游 404）。 */
export function normalizeModelscopeModelId(raw) {
  return typeof raw === 'string' ? raw.trim() : ''
}

/** 模型 key：不含斜杠。取最后一段，仍有斜杠则换 `-`。 */
function keyFor(id) {
  const raw = String(id)
  const short = raw.slice(raw.lastIndexOf('/') + 1)
  return short.includes('/') ? short.replace(/\//g, '-') : short
}

/** 短名全局唯一才用短名，否则用完整 id（斜杠换 `-`）。 */
function planKeys(ids) {
  const list = [...new Set(ids.map(String))].sort()
  const counts = new Map()
  for (const id of list) {
    const short = keyFor(id)
    counts.set(short, (counts.get(short) ?? 0) + 1)
  }
  const out = new Map()
  for (const id of list) {
    const short = keyFor(id)
    out.set(id, counts.get(short) === 1 ? short : String(id).replace(/\//g, '-'))
  }
  return out
}

/** key → 上游真实 id（catalog 时刷新；chat 用它还原）。 */
const upstreamByKey = new Map()

function rememberUpstream(ids) {
  const keys = planKeys(ids)
  for (const id of ids) upstreamByKey.set(keys.get(id) ?? keyFor(id), id)
}

/** 把聚合层给的模型 key 还原成上游 id；认不出就原样发（让上游报 400 比猜错强）。 */
export function resolveModelscopeUpstreamId(model) {
  if (typeof model !== 'string' || model.trim() === '') return ''
  const trimmed = model.trim()
  if (upstreamByKey.has(trimmed)) return upstreamByKey.get(trimmed)
  if (trimmed.includes('/')) return trimmed
  return trimmed
}

// ── 兜底模型表 ──────────────────────────────────────────────────────────
//
// 上游 `/v1/models` 不下发窗口/模态，所以这些值是本地登记（出处见
// codearts 的 modelscope-product.ts 注释：1_048_576 / 1_000_000 为仓库实测，
// 512_000 为「无先例的保守占位」）。只声明**确证过**的思考档位（`none`）。

const FALLBACK_ROWS = Object.freeze([
  // DeepSeek 系
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', name: 'DeepSeek-V4.1-Flash (魔搭)', context: 1_048_576, image: true, efforts: ['none'] },
  { id: 'deepseek-ai/DeepSeek-V4-Pro', name: 'DeepSeek-V4-Pro (魔搭)', context: 1_048_576, image: false },
  { id: 'deepseek-ai/DeepSeek-V4-Flash-0731', name: 'DeepSeek-V4-Flash-0731 (魔搭)', context: 1_048_576, image: false },
  { id: 'deepseek-ai/DeepSeek-V4-Pro-0813', name: 'DeepSeek-V4-Pro-0813 (魔搭)', context: 1_048_576, image: false },
  // GLM / 智谱 系
  { id: 'ZhipuAI/GLM-5.2', name: 'GLM-5.2 (魔搭)', context: 1_048_576, image: false },
  { id: 'ZhipuAI/GLM-4.7-Flash', name: 'GLM-4.7-Flash (魔搭)', context: 1_048_576, image: false },
  // MiniMax 系
  { id: 'MiniMax/MiniMax-M3', name: 'MiniMax-M3 (魔搭)', context: 1_000_000, image: false },
  { id: 'MiniMax/MiniMax-M1-80k', name: 'MiniMax-M1-80k (魔搭)', context: 512_000, image: false },
  // Qwen 系
  { id: 'Qwen/Qwen3.8-Flash-Next', name: 'Qwen3.8-Flash-Next (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen3.8-27B', name: 'Qwen3.8-27B (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen3.5-27B', name: 'Qwen3.5-27B (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen3.5-35B-A3B', name: 'Qwen3.5-35B-A3B (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen3.5-122B-A10B', name: 'Qwen3.5-122B-A10B (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen3.5-397B-A17B', name: 'Qwen3.5-397B-A17B (魔搭)', context: 1_048_576, image: false },
  { id: 'Qwen/Qwen-Image-Edit', name: 'Qwen-Image-Edit (魔搭)', context: 1_048_576, image: false },
  { id: 'MusePublic/Qwen-Image-Edit', name: 'Qwen-Image-Edit (魔搭·镜像)', context: 1_048_576, image: false },
  { id: 'XGenerationLab/XiYanSQL-QwenCoder-32B-2412', name: 'XiYanSQL-QwenCoder-32B-2412 (魔搭)', context: 1_048_576, image: false },
  { id: 'XGenerationLab/XiYanSQL-QwenCoder-32B-2504', name: 'XiYanSQL-QwenCoder-32B-2504 (魔搭)', context: 1_048_576, image: false },
  // InternVL 系（视觉未实测 ⇒ 诚实记 false）
  { id: 'OpenGVLab/InternVL3_5-241B-A28B', name: 'InternVL3.5-241B-A28B (魔搭)', context: 1_048_576, image: false },
  // 无仓库先例：保守占位 512_000
  { id: 'Shanghai_AI_Laboratory/Intern-S1', name: 'Intern-S1 (魔搭)', context: 512_000, image: false },
  { id: 'Shanghai_AI_Laboratory/Intern-S1-mini', name: 'Intern-S1-mini (魔搭)', context: 512_000, image: false },
  { id: 'Shanghai_AI_Laboratory/Intern-S2-Preview', name: 'Intern-S2-Preview (魔搭)', context: 512_000, image: false },
  { id: 'stepfun-ai/Step-3.7-Flash', name: 'Step-3.7-Flash (魔搭)', context: 512_000, image: false },
  { id: 'stepfun-ai/Step-3.5-Flash', name: 'Step-3.5-Flash (魔搭)', context: 512_000, image: false },
  { id: 'nex-agi/Nex-N2.5-Pro', name: 'Nex-N2.5-Pro (魔搭)', context: 512_000, image: false },
  { id: 'nex-agi/Nex-N2.5-mini', name: 'Nex-N2.5-mini (魔搭)', context: 512_000, image: false },
  { id: 'mistralai/Mistral-Large-Instruct-2407', name: 'Mistral-Large-Instruct-2407 (魔搭)', context: 512_000, image: false },
  { id: 'PaddlePaddle/ERNIE-4.5-300B-A47B-PT', name: 'ERNIE-4.5-300B-A47B (魔搭)', context: 512_000, image: false },
  { id: 'PaddlePaddle/ERNIE-4.5-21B-A3B-PT', name: 'ERNIE-4.5-21B-A3B (魔搭)', context: 512_000, image: false },
  { id: 'PaddlePaddle/ERNIE-4.5-VL-28B-A3B-PT', name: 'ERNIE-4.5-VL-28B (魔搭)', context: 512_000, image: false },
  { id: 'PaddlePaddle/ERNIE-4.5-0.3B-PT', name: 'ERNIE-4.5-0.3B (魔搭)', context: 512_000, image: false },
  { id: 'MedAIBase/AntAngelMed', name: 'AntAngelMed (魔搭)', context: 512_000, image: false },
  { id: 'opencompass/CompassJudger-1-32B-Instruct', name: 'CompassJudger-1-32B (魔搭)', context: 512_000, image: false },
  { id: 'early-access/EA-29B-A4B', name: 'EA-29B-A4B (魔搭·早期体验)', context: 512_000, image: false },
  { id: 'meituan-longcat/LongCat-Flash-Lite', name: 'LongCat-Flash-Lite (魔搭)', context: 512_000, image: false },
  { id: 'ACE-Step/acestep-v15-xl-sft', name: 'ACE-Step-v15-xl (魔搭)', context: 512_000, image: false },
])

/** 剥掉末尾日期快照后缀（4 位或 8 位纯数字）。 */
function stripSnapshot(id) {
  return id.replace(/-(?:\d{4}|\d{8})$/, '')
}

/** 在兜底表里查 id（精确 → 剥快照同族 → `-` 边界前缀 → 最长优先）。 */
export function findModelscopeFallback(id) {
  const exact = FALLBACK_ROWS.find((row) => row.id === id)
  if (exact) return exact
  const bare = stripSnapshot(id)
  let best
  for (const row of FALLBACK_ROWS) {
    if (stripSnapshot(row.id) === bare || id.startsWith(`${row.id}-`)) {
      if (!best || row.id.length > best.id.length) best = row
    }
  }
  return best
}

/** 单条模型条目 → magpie 模型对象。 */
function modelEntry(id, override) {
  const base = override ?? findModelscopeFallback(id) ?? {}
  const context = Number(base.context) > 0 ? Number(base.context) : DEFAULT_CONTEXT
  const entry = {
    name: base.name ?? id,
    limit: { context, output: Math.min(DEFAULT_OUTPUT, context) },
    tool_call: true,
    modalities: { input: base.image === true ? ['text', 'image'] : ['text'] },
  }
  if (Array.isArray(base.efforts) && base.efforts.length > 0) entry.reasoning = [...base.efforts]
  return entry
}

/** 由 id 列表构建模型表（key → 模型对象）。 */
export function buildModelscopeModels(ids) {
  const models = {}
  const keys = planKeys(ids)
  for (const id of ids) {
    const key = keys.get(id) ?? keyFor(id)
    models[key] = modelEntry(id)
  }
  return models
}

/** 兜底模型表（未登录 / 断网 / 目录异常时用；**必须是对象**）。 */
const fallbackKeys = planKeys(FALLBACK_ROWS.map((row) => row.id))
const fallbackModels = Object.freeze(
  Object.fromEntries(FALLBACK_ROWS.map((row) => [
    fallbackKeys.get(row.id) ?? keyFor(row.id),
    Object.freeze(modelEntry(row.id, row)),
  ])),
)
rememberUpstream(FALLBACK_ROWS.map((row) => row.id))

// ── 通用响应工具 ────────────────────────────────────────────────────────

/** 面向 magpie 的错误响应。 */
function fail(message, status = 502) {
  return Response.json({ error: { type: 'provider_error', message } }, { status })
}

/** 从错误体里抽人可读片段（不把整坨 JSON 抛给用户）。 */
function readableDetail(body) {
  const text = String(body ?? '').trim()
  if (text === '') return '（上游未返回错误详情）'
  try {
    const data = JSON.parse(text)
    const nested = data && typeof data.error === 'object' && data.error !== null
      ? data.error.message
      : data?.error
    const parts = [data?.message, nested, data?.msg]
      .filter((value) => typeof value === 'string' && value.length > 0)
    if (parts.length > 0) return parts.join(' ')
  } catch {
    // 非 JSON：截断原文
  }
  const code = (() => {
    try { return JSON.parse(text)?.code } catch { return undefined }
  })()
  return `${typeof code === 'string' ? `${code}：` : ''}${text.length > 400 ? `${text.slice(0, 400)}…` : text}`
}

function isAuthRejected(status) {
  return status === 401 || status === 403
}

/** 认证失败：保留上游响应体，只打上 `x-magpie-sign-in: expired` 让 magpie 提示重新登录。 */
async function passthroughExpired(response) {
  const headers = new Headers(response.headers)
  headers.set('x-magpie-sign-in', 'expired')
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/**
 * 把上游非 2xx 归类成用户可读错误。
 *
 * ⚠️ 文案刻意避开 magpie 的额度关键词（额度/限流/频率/上限/用量/套餐/余额），
 * 除非**确实是额度耗尽** —— 否则 magpie 会把账号按「额度类」封到次日零点
 * （hub-loomy PR#37 的同一个坑）。所以：上下文超限、限流、普通拒绝都用中性词。
 */
export function modelscopeErrorResponse(status, body) {
  const detail = readableDetail(body)
  const lower = String(body ?? '').toLowerCase()

  // 上下文超限：不重试、不封号
  if (
    lower.includes('maximum context length')
    || lower.includes('context length')
    || lower.includes('context window')
    || (lower.includes('context') && lower.includes('limit'))
    || lower.includes('context_length_exceeded')
    || lower.includes('reduce the length')
    || lower.includes('too many tokens')
    || lower.includes('input tokens exceed')
  ) {
    return fail(`魔搭：超出模型上下文窗口（本次请求过长被拒绝，不会重试）：${detail}`, 400)
  }
  if (isAuthRejected(status)) return fail(`魔搭：登录态无效，请重新粘贴访问令牌（HTTP ${status}）`, status)
  if (status === 429 || lower.includes('too many requests') || lower.includes('rate limit') || lower.includes('throttl')) {
    return fail(`魔搭上游暂时繁忙，重试后仍被拒（HTTP ${status}）。这不是账号额度问题：${detail}`, 429)
  }
  // 真正的额度耗尽（402 / insufficient / 魔粒不足）→ 归额度类
  if (status === 402 || lower.includes('insufficient') || lower.includes('quota') || lower.includes('魔粒') || lower.includes('exceed') || lower.includes('balance')) {
    return fail(`魔搭魔粒余额不足，请到控制台充值后再试（HTTP ${status}）：${detail}`, 402)
  }
  if (status === 400 || status === 422) return fail(`魔搭：请求被拒绝（HTTP ${status}）：${detail}`, 400)
  if (status >= 500) return fail(`魔搭上游错误（HTTP ${status}）：${detail}`, 502)
  return fail(`魔搭请求失败（HTTP ${status}）：${detail}`, 502)
}

// ── 目录 ────────────────────────────────────────────────────────────────

async function fetchRemoteModels(key, region, signal) {
  const site = modelscopeSite(region)
  const response = await fetch(`${site.baseUrl}/models`, {
    method: 'GET',
    headers: modelscopeHeaders(key, 'application/json'),
    signal,
  })
  if (!response.ok) return null
  let wire
  try {
    wire = await response.json()
  } catch {
    return null
  }
  const rows = Array.isArray(wire?.data) ? wire.data : Array.isArray(wire) ? wire : []
  const ids = rows
    .map((row) => normalizeModelscopeModelId(row?.id))
    .filter((id) => id !== '')
  return ids.length > 0 ? ids : null
}

async function catalog(credential, extras = {}) {
  const options = extras?.options ?? {}
  const key = normalizeModelscopeKey(credential)
  if (key === '') return { ...fallbackModels }
  const region = modelscopeRegionOf(credential, options)
  let ids = null
  try {
    ids = await fetchRemoteModels(key, region, AbortSignal.timeout(CATALOG_TIMEOUT_MS))
  } catch {
    ids = null
  }
  if (ids === null) return { ...fallbackModels }
  rememberUpstream(ids)
  return buildModelscopeModels(ids)
}

// ── 对话 ────────────────────────────────────────────────────────────────

async function chat(credential, { body, signal, options } = {}) {
  const key = normalizeModelscopeKey(credential)
  if (key === '') return fail('未登录：缺少魔搭访问令牌（ms-…）', 401)

  const model = resolveModelscopeUpstreamId(body?.model)
  if (model === '') return fail('请求缺少 model', 400)

  const region = modelscopeRegionOf(credential, options)
  const site = modelscopeSite(region)
  const stream = body?.stream !== false
  const outBody = { ...body, model }

  let response
  try {
    response = await fetch(`${site.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: modelscopeHeaders(key, stream ? 'text/event-stream' : 'application/json'),
      body: JSON.stringify(outBody),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    return fail(`连接魔搭失败：${error?.message ?? error}`)
  }

  if (response.ok) return response
  if (isAuthRejected(response.status)) return passthroughExpired(response)
  const text = await response.text()
  return modelscopeErrorResponse(response.status, text)
}

// ── 额度（魔粒余额）────────────────────────────────────────────────────

async function usage(credential, extras = {}) {
  const options = extras?.options ?? {}
  const key = normalizeModelscopeKey(credential)
  if (key === '') return [{ name: '魔粒余额', display: '未登录：缺少魔搭访问令牌（ms-…）' }]
  const region = modelscopeRegionOf(credential, options)
  const site = modelscopeSite(region)

  let response
  try {
    response = await fetch(site.balanceUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    })
  } catch (error) {
    return [{ name: '魔粒余额', display: `读取余额失败：${error?.message ?? error}` }]
  }
  if (isAuthRejected(response.status)) {
    return [{ name: '魔粒余额', display: `魔搭登录态无效（HTTP ${response.status}），请重新粘贴访问令牌` }]
  }
  if (!response.ok) {
    return [{ name: '魔粒余额', display: `读取余额失败（HTTP ${response.status}）` }]
  }
  let wire
  try {
    wire = await response.json()
  } catch {
    return [{ name: '魔粒余额', display: '余额响应不是 JSON' }]
  }
  const data = wire?.data ?? wire
  const available = toFiniteNumber(data?.available_balance ?? data?.total_balance)
  if (available === undefined) {
    return [{ name: '魔粒余额', display: '余额响应未包含魔粒字段' }]
  }
  const frozen = toFiniteNumber(data?.frozen_amount)
  const window = {
    name: '魔粒余额',
    remaining: available,
    display: frozen !== undefined && frozen > 0
      ? `剩余 ${formatAmount(available)} 魔粒（冻结 ${formatAmount(frozen)}）`
      : `剩余 ${formatAmount(available)} 魔粒`,
  }
  return [window]
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function formatAmount(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
}

// ── 签到（读魔粒发放流水判定）───────────────────────────────────────────

const DAILY_RULES = new Set(['daily_active', 'aliyun_bindlogin'])
const RULE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
const PAGE_SIZE = 50
const MAX_PAGES = 10

/** 上海时区（UTC+8）的日期串 YYYY-MM-DD。 */
function utc8DateString(ms = Date.now()) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10)
}

/** 解析上游时间戳（秒/毫秒/日期串）。 */
function timestampOf(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000
  if (typeof raw === 'string' && raw.trim() !== '') {
    const asNumber = Number(raw)
    if (Number.isFinite(asNumber) && raw.trim() !== '') {
      if (/^\d+$/.test(raw.trim())) return asNumber > 1e12 ? asNumber : asNumber * 1000
    }
    const parsed = Date.parse(raw.replace(' ', 'T'))
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

async function readWeb(path, key, region, signal) {
  const site = modelscopeSite(region)
  const response = await fetch(new URL(path, site.siteBase), {
    redirect: 'error',
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      referer: `${site.siteBase}/`,
      'user-agent': 'Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36',
    },
    signal,
  })
  const mediaType = response.headers.get('content-type') ?? ''
  if (mediaType.includes('text/html')) {
    throw new Error('魔搭返回了网页而不是接口数据 —— 登录态可能已失效，请重新粘贴访问令牌')
  }
  if (response.status === 401) throw new Error('魔搭登录态无效，请检查访问令牌')
  if (response.status === 403) throw new Error('魔搭拒绝了请求（HTTP 403），请检查访问令牌权限')
  if (!response.ok) throw new Error(`魔搭接口返回 HTTP ${response.status}`)
  try {
    return await response.json()
  } catch {
    throw new Error('魔搭接口返回的不是 JSON')
  }
}

/** 读当天（含 since 起）的 EARN 流水。 */
async function readGrants(key, since, region, signal) {
  const until = utc8DateString()
  const grants = []
  const seen = new Set()
  let readCount = 0
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await readWeb(
      `/openapi/v1/magicubes/transactions?page=${page}&page_size=${PAGE_SIZE}`,
      key, region, signal,
    )
    const rows = Array.isArray(data?.records) ? data.records : []
    if (rows.length === 0) break
    const pageKey = JSON.stringify(rows)
    if (seen.has(pageKey)) break
    seen.add(pageKey)
    for (const row of rows) {
      const time = timestampOf(row?.gmt_created)
      if (!Number.isFinite(time)) continue
      const day = utc8DateString(time)
      if (day >= since && day <= until && row?.type === 'EARN') grants.push(row)
    }
    readCount += rows.length
    const total = toFiniteNumber(data?.total)
    if (total !== undefined && readCount >= total) break
    if (rows.length < PAGE_SIZE) break
  }
  return grants
}

function dailyAmount(grants) {
  let sum = 0
  for (const grant of grants) {
    if (typeof grant?.rule_key !== 'string' || !DAILY_RULES.has(grant.rule_key)) continue
    const amount = toFiniteNumber(grant?.total_amount)
    if (amount === undefined || amount < 0) continue
    sum += amount
  }
  return Math.round(sum * 100) / 100
}

async function checkin(credential, extras = {}) {
  const options = extras?.options ?? {}
  const key = normalizeModelscopeKey(credential)
  if (key === '' || !KEY_PATTERN.test(key)) {
    return { outcome: 'inactive', message: '没有可用的魔搭访问令牌（请先粘贴 ms-… 令牌）' }
  }
  const region = modelscopeRegionOf(credential, options)
  const signal = AbortSignal.timeout(CHECKIN_TIMEOUT_MS)
  try {
    const day = utc8DateString()
    const before = await readGrants(key, day, region, signal)
    const beforeAmount = dailyAmount(before)
    if (before.some((row) => row.rule_key === 'daily_active') && beforeAmount > 0) {
      return { outcome: 'claimed', credit: beforeAmount, message: `今日登录赠送的魔粒已到账（${formatAmount(beforeAmount)}）` }
    }
    // 访问登录信息页会触发当日登录赠送
    try {
      await readWeb('/api/v1/users/login/info', key, region, signal)
    } catch (error) {
      return { outcome: 'failed', message: error?.message ?? '魔搭签到请求失败' }
    }
    const after = await readGrants(key, day, region, signal)
    const credit = Math.round((dailyAmount(after) - beforeAmount) * 100) / 100
    if (credit > 0) {
      return { outcome: 'claimed', credit, message: `签到成功 +${formatAmount(credit)} 魔粒` }
    }
    const unrecognized = [...new Set(
      after
        .filter((row) => row.type === 'EARN' && typeof row.rule_key === 'string' && !DAILY_RULES.has(row.rule_key))
        .map((row) => row.rule_key),
    )].filter((ruleKey) => RULE_KEY_PATTERN.test(ruleKey))
    return {
      outcome: 'inactive',
      message: unrecognized.length === 0
        ? '登录请求成功，发放记录暂未新增魔粒（可能今日已领、或平台未投放）'
        : `魔搭发放记录出现未登记的规则（${unrecognized.slice(0, 3).join('、')}${unrecognized.length > 3 ? ` 等 ${unrecognized.length} 条` : ''}），魔粒可能已到账但本插件不识别`,
    }
  } catch (error) {
    return { outcome: 'failed', message: error?.message ?? '魔搭签到请求失败' }
  }
}

// ── 渠道对象 ────────────────────────────────────────────────────────────

export const modelscopeChannel = {
  id: CHANNEL_ID,
  displayName: DISPLAY_NAME,

  apiAuth: {
    label: '粘贴魔搭访问令牌',
    placeholder: 'ms-…（modelscope.cn 控制台 → 访问令牌）',
    keyField: 'token',
  },

  /** ⚠️ 必须是对象：聚合层对它 Object.keys() 取数量。 */
  fallbackModels,

  catalog,
  chat,
  usage,
  checkin,

  /** 静态 API Key：没有续期端点，过期只能回控制台重新生成。 */
  async refresh() {
    throw new Error('魔搭访问令牌无法程序化续期：请在控制台重新生成后粘贴')
  },

  /** 只有空令牌才预判为过期；有令牌时不预判（真失效由上游 401 反映）。 */
  expired: (credential) => normalizeModelscopeKey(credential) === '',
}

// 供单测使用（非渠道契约）
export {
  CHANNEL_ID as MODELSCOPE_CHANNEL_ID,
  DISPLAY_NAME as MODELSCOPE_DISPLAY_NAME,
  SITES as MODELSCOPE_SITES,
  FALLBACK_ROWS as MODELSCOPE_FALLBACK_ROWS,
  DAILY_RULES as MODELSCOPE_DAILY_RULES,
  keyFor as modelscopeKeyFor,
  planKeys as modelscopePlanKeys,
  readableDetail as modelscopeReadableDetail,
  utc8DateString as modelscopeUtc8DateString,
  readGrants as modelscopeReadGrants,
  dailyAmount as modelscopeDailyAmount,
}
