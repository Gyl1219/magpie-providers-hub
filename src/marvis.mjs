// 腾讯 Marvis —— 公开渠道（本机按需，暂不随包，id `marvis`）
//
// 协议来源：gitee.com/iJetLi/deepseek-harness-codearts（公开仓库）的
//    src/marvis.ts + marvis-product.ts + marvis-auth.ts + marvis-adapter.ts。
//    本文件是这些实现的压平移植；**不引用任何私仓代码**。
//    本机自用的私有那条在同目录 marvis-private.mjs（gitignore，不进包）。
//
// 上游只有一个：https://yybadaccess.3g.qq.com
//   推理  /v1/chat/completions   （OpenAI 兼容；只要 Ual-Access-* 头，**不要**签名）
//   业务  /v3/*                  （钱包；要 md5(query + timestamp + accessKey + nonce) 签名）
//
// ⚠ 两套鉴权**不能混**：把 md5 签名头加到模型网关，会从 403 风控变成 401 登录态过期（实测）。
//
// ⚠ 模型网关的 UA 必须是 `AsyncOpenAI/Python 2.32.0`（Marvis agent 自己的）。
//    换浏览器 UA 或 magpie 的 UA 都会被风控拦（4100404）。
//
// ⚠ 模型表是**静态**的：Marvis 没有列模型接口，注册表在其客户端加密配置里。
//    `model` 字段填的是**槽位名**，服务端再路由到真实模型；响应体的 `model` 回真实模型名。
//
// 协议事实出处：codearts 的 marvis.ts 模块头（UAL 签名矩阵、uskey 长度、MarvisExt 形状）。

import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

import { mintUskey } from './marvis-uskkey.mjs'

/** 卡片上的供应商名：必须 `<中文> <English>` */
// 名称沿用移植来源 deepseek-harness-codearts 的 marvis-product.ts（「腾讯 Marvis」）。
// 本文件是**公开渠道**，待新域名与 OAuth app id 审核后单独 PR；当前不进 npm 包。
// 私有那条在 marvis-private.mjs（不进包）。
const DISPLAY_NAME = '腾讯 Marvis'

/** 业务接口基址（/v3/*：用户信息、钱包） */
const BASE = 'https://yybadaccess.3g.qq.com'
/** 推理基址 —— 渠道自己拼 `/chat/completions` */
const BASE_V1 = `${BASE}/v1`
const CHAT_URL = `${BASE_V1}/chat/completions`
const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

/** 上游 business id（请求头 Ual-Access-Businessid） */
const BUSINESS_ID = 'marvis_client'

/** 业务接口签名用的 accessKey —— 明文硬编码在 Marvis 渲染层里，不是密钥 */
const ACCESS_KEY = 'fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi'

/** 模型网关必须用的 UA（换别的会被风控 4100404） */
const CLIENT = 'AsyncOpenAI/Python 2.32.0'
/** 业务接口（/v3/*）用的浏览器 UA，照抄 Marvis 自己的 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36'

const AGENT_CLIENT_VERSION = '1.60.3800.870'
const CLIENT_PLATFORM_VERSION = '1.60.3800.92'
const AGENT_TAG = 'main'

/** uskey 总长（字节）—— 无 qimei36 时旧随机兜底的长度；有 qimei36 时签出的本地票是 504 字符 */
const USKEY_BYTES = 376

/** `Marvis-Scene`：必须是官方 agent 的 `agent_chat`（2026-12-18 实测，其它场景会被 4100404）。 */
const SCENE = 'agent_chat'

/** 2026-12-17 起模型网关要求 `Ual-Access-Login-Type` 恒为 PC Marvis agent 的 `6`，不是账号的 QC/WX 码（1/2）。 */
const LOGIN_TYPE_PC_MARVIS = '6'

// ── 设备指纹（2026-12-18 起必须真签，随机票必 4100404）────────────────────
//
// 结论来源（实测 2026-12-27）：/v1/chat/completions 校验 `Ual-Access-MarvisExt.uskey`
// 是**本次请求**由 Beacon SDK 用 `bus_info` 现签的票。随机 base64、以及旧 SDK 的
// 524 字符票都会被 403 4100404。修复在 facron2004/magpie-marvis-fix 0.2.61：
// 纯 JS 本地签出 504 字符 uskey（算法来自 MiraiHub，MIT），只需一个 36 位 hex 的
// `qimei36`（本机真实设备号，来自原生 Marvis 客户端的 beacon 数据）。
// 实测：换 loginType=6 + 本地签 uskey + qimei36 → 200；其余组合 4100404。

const QIMEI36_RX = /^[0-9a-f]{36}$/i
let detectedQimei36 = ''
let detectedQimei36Done = false

/** 找本机 qimei36：插件目录 native/qimei36.txt，其次原生 Marvis 客户端 beacon 库里的 `"A153"` 字段 */
function detectQimei36() {
  if (detectedQimei36Done) return detectedQimei36
  detectedQimei36Done = true
  let pluginRoot = ''
  try {
    pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  } catch {
    pluginRoot = ''
  }
  if (pluginRoot) {
    for (const dir of [pluginRoot, join(pluginRoot, 'native')]) {
      for (const name of ['qimei36.txt', 'qimei.txt']) {
        try {
          const v = readFileSync(join(dir, name), 'utf8').trim().toLowerCase()
          if (QIMEI36_RX.test(v)) {
            detectedQimei36 = v
            return v
          }
        } catch {
          /* 没有这个文件就继续找 */
        }
      }
    }
  }
  const dbDir = process.env.APPDATA ? join(process.env.APPDATA, 'Tencent', 'Marvis', 'db') : ''
  if (dbDir && existsSync(dbDir)) {
    try {
      for (const name of readdirSync(dbDir)) {
        if (!/\.db$/i.test(name)) continue
        const file = join(dbDir, name)
        try {
          if (statSync(file).size > 64 * 1024 * 1024) continue
          const text = readFileSync(file).toString('latin1')
          const m = /"A153"\s*:\s*"([0-9a-f]{36})"/i.exec(text)
          if (m) {
            detectedQimei36 = m[1].toLowerCase()
            return detectedQimei36
          }
        } catch {
          /* 单个库读失败不影响其它库 */
        }
      }
    } catch {
      /* 目录不可读就放弃 */
    }
  }
  return ''
}

/** 当前可用的 qimei36：环境变量 MARVIS_QIMEI36 优先，其次本机原生客户端数据 */
export function marvisQimei36() {
  const env = String(process.env.MARVIS_QIMEI36 ?? '').trim().toLowerCase()
  if (QIMEI36_RX.test(env)) return env
  return detectQimei36()
}

/** 测试用：清掉本机探测缓存 */
export function marvisResetFingerprintCache() {
  detectedQimei36 = ''
  detectedQimei36Done = false
}

function hex32() {
  return randomUUID().replace(/-/g, '')
}

/**
 * 一次模型请求的 Marvis 上下文：busInfo 与请求头共用同一份（uskey 票里绑的就是它）。
 */
export function marvisRequestIdentity(acct, opts = {}) {
  const agentTag = opts.agentTag || AGENT_TAG
  const scene = opts.scene || SCENE
  const model = opts.model || 'main-auto'
  const conversationId = opts.conversationId || `conv_${hex32()}`
  const responseId = opts.responseId || `resp_${hex32()}`
  const nonce = opts.nonce || randomUUID()
  const busInfo = [
    `marvisAgentTag=${agentTag}`,
    `marvisConversationID=${conversationId}`,
    `marvisResponseID=${responseId}`,
    `marvisScene=${scene}`,
    `model=${model}`,
    `nonce=${nonce}`,
    `originOpenID=${acct?.openid ?? ''}`,
  ].join('&')
  return { agentTag, scene, model, conversationId, responseId, nonce, loginType: LOGIN_TYPE_PC_MARVIS, busInfo }
}

// ── 请求头 ─────────────────────────────────────────────────────────────────

/**
 * 模型网关要求的 `Ual-Access-MarvisExt`。
 * 字段顺序与官方客户端逐字段核对过（上游按原文字符串校验，多一个字段、顺序错都被判风控）。
 */
function marvisExt(acct, identity) {
  const qimei = marvisQimei36()
  // 有 qimei36 就必须真签；没有时只能退回旧随机票（会 4100404，但不阻塞别的流程）
  const uskey = qimei ? mintUskey(qimei, identity.busInfo) : randomBytes(USKEY_BYTES).toString('base64')
  return JSON.stringify({
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: 'Windows-10-10.0.26200',
    guid: acct.guid ?? '',
    uskey,
    nonce: identity.nonce,
    reqScene: 0,
    taskType: 'user',
    clientVersion: AGENT_CLIENT_VERSION,
    clientPlatform: 'Windows',
    clientPlatformVersion: CLIENT_PLATFORM_VERSION,
    isIoa: false,
  })
}

/**
 * 模型网关的完整请求头。
 * ⚠ uskey 每请求现签（绑定本次 busInfo），所以头必须每次重建。
 */
function llmHeaders(acct, opts = {}) {
  const identity = marvisRequestIdentity(acct, opts)
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': CLIENT,
    'X-Stainless-Lang': 'python',
    'X-Stainless-Package-Version': '2.32.0',
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'other:amd64',
    'X-Stainless-Runtime': 'CPython',
    'X-Stainless-Runtime-Version': '3.11.9',
    'X-Stainless-Async': 'async:asyncio',
    'X-Stainless-Raw-Response': 'true',
    'x-stainless-read-timeout': '600.0',
    'x-stainless-retry-count': '0',
    Authorization: 'Bearer placeholder',
    'Ual-Access-Openid': acct.openid,
    'Ual-Access-Access-Token': acct.accessToken,
    'Ual-Access-Login-Type': identity.loginType,
    'Ual-Access-Guid': acct.guid ?? '',
    'Ual-Access-Requestid': identity.responseId,
    'Marvis-AgentTag': identity.agentTag,
    'Marvis-Conversation-ID': identity.conversationId,
    'Marvis-Response-ID': identity.responseId,
    'Marvis-Scene': identity.scene,
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': acct.guid ?? '',
    'Ual-Access-MarvisExt': marvisExt(acct, identity),
  }
}

/** `/v3/*` 业务接口签名：md5(query + timestamp + accessKey + nonce) */
function ualSignature(query, timestamp, nonce) {
  return createHash('md5').update(query + timestamp + ACCESS_KEY + nonce).digest('hex')
}

/** `/v3/*` 业务接口的完整请求头 */
function businessHeaders(acct, { query, method = 'GET' }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: '*/*',
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': BROWSER_UA,
    'Ual-Access-Businessid': BUSINESS_ID,
    'Ual-Access-Timestamp': timestamp,
    'Ual-Access-Nonce': nonce,
    'Ual-Access-Signature': ualSignature(query, timestamp, nonce),
    'Ual-Access-Guid': acct.guid ?? '',
    'Ual-Access-Access-Token': acct.accessToken,
    'Ual-Access-Login-Type': acct.loginType ?? '1',
    'Ual-Access-Openid': acct.openid,
    ...(method === 'POST' ? {} : {}),
  }
}

// ── 模型目录（静态） ───────────────────────────────────────────────────────
//
// 每条：`[槽位 id, 真实模型名, 上下文, 能力]`
//   · `main-auto` 是服务端自动路由槽位（按难度匹配）
//   · 只列**真实存在**的槽位（来自 config_defaults.yaml 的注册表），不猜不补
//   · 真实模型 id **不能**直接当 `model` 传（会 400 无效模型 id），只能填槽位名
//
// 为什么不分 file-auto / computer-auto / browser-auto / app-auto：
//   实测全部路由到 `deepseek-v4-1-flash-261017`，与 main-auto 一模一样，列出来只是 4 条重名。
//
// 已移除（上游 400 无效模型 id / 500 / 空响应）：
//   glm-5v-turbo-thinking · claude-opus-4-6-thinking · memory-compress · profile-request-placeholder
//   kimi-k2.5（500 RPC）· hunyuan-2.0-instruct-20251111（空响应）· venus-vision-llm（→ default）
// ⚠️ 只有一条，与 codearts 一致：Marvis **没有远端目录端点**（上游实测 10 个候选
//    端点全 404/400），槽位表是静态兜底。猜别的槽位名会让用户看到「点了就
//    4100402 无效模型」的假模型 —— 宁可少列。
//
// ⚠️⚠️ 上行槽位 2026-11-14 由 `main-auto` 改为 `deepseek-v4-pro-external`
//    （codearts 的用户裁定）。两者**真实下行是同一个模型**
//    `deepseek-v4-1-flash-261017`（响应体 model 字段可证），所以展示名
//    「DeepSeek V4.1 Flash」不变，对用户透明。
//    存量配置里的 `main-auto` / 下标 `0` / 真实模型 id 由 canonicalModelId 归一，
//    否则老会话会「目录未命中」静默退化成未知模型（text-only、无上下文、不报错）。
//
//    ⚠️ `claude-*` / `gpt-5.4` 在实测账号下是 `400 4130001 无效模型id`（未授权），
//    「槽位表里有」不等于「这个号能用」；槽位还按账号/套餐下发。
//    本机想用更多槽位，在 marvis-private.mjs 里覆写 fallbackModels/catalog。
const TABLE = [
  ['deepseek-v4-pro-external', 'DeepSeek V4.1 Flash', 1_000_000, { tools: true, vision: true }],
]

/** 默认输出上限（Marvis 的 default 槽位写的是 32000） */
const DEFAULT_OUTPUT = 32_000

/** 槽位名 → 显示名（也是 hub 侧的模型 key） */
const slotToName = new Map(TABLE.map(([slot, name]) => [slot, name]))
/** 显示名 → 槽位名 */
const nameToSlot = new Map(TABLE.map(([slot, name]) => [name, slot]))
/** 旧版存量：magpie 把数组下标持久化成了 `"0"…"7"`，路由里写 `marvis/0` */
const MODEL_ALIASES = Object.fromEntries(TABLE.map(([slot], index) => [String(index), slot]))
const LEGACY_SLOTS = Object.freeze({
  // 2026-11-14 前的上行槽位；两个槽位下行同一个真实模型，换过去对用户无感
  'main-auto': 'deepseek-v4-pro-external',
})
const REAL_MODEL_IDS = Object.freeze({
  // 响应体 model 字段被用户粘进配置过；真实 id 直传上游会 400 无效模型id
  'deepseek-v4-1-flash-261017': 'deepseek-v4-pro-external',
})

/** 把任意写法的模型 id 归一到槽位名：下标 / 旧槽位 / 真实 id / 显示名 / 槽位名都能进来 */
function canonicalModelId(id) {
  const raw = typeof id === 'string' ? id.trim() : ''
  if (raw === '') return TABLE[0][0]
  if (MODEL_ALIASES[raw]) return MODEL_ALIASES[raw]
  if (LEGACY_SLOTS[raw]) return LEGACY_SLOTS[raw]
  if (REAL_MODEL_IDS[raw]) return REAL_MODEL_IDS[raw]
  if (nameToSlot.has(raw)) return nameToSlot.get(raw)
  if (slotToName.has(raw)) return raw
  // 未知名字原样交给上游 —— 让它给出明确的 4100402，而不是我们静默换模型
  return raw
}

/** hub 侧模型表（key = 显示名） */
function fallbackModels() {
  /** @type {Record<string, any>} */
  const out = {}
  for (const [slot, name, context, cap] of TABLE) {
    const vision = Boolean(cap.vision)
    const tools = Boolean(cap.tools)
    const reasoning = Boolean(cap.reasoning)
    out[name] = {
      name,
      // ⚠ magpie 真正读的是**顶层** `attachment` / `tool_call` / `reasoning`
      //    与 `capabilities.input.image`，两处都写，避免能力静默为假。
      //    只写嵌套那层（lingxi 早前的写法）时，读顶层的那条路径取不到值，
      //    `tool_call ?? true` 会把不会调工具的模型默认成会调。
      attachment: vision,
      tool_call: tools,
      reasoning,
      modalities: { input: vision ? ['text', 'image'] : ['text'] },
      capabilities: {
        temperature: true,
        reasoning,
        attachment: vision,
        toolcall: tools,
        input: { text: true, image: vision, audio: false, video: false, pdf: false },
        output: { text: true },
      },
      limit: { context, output: DEFAULT_OUTPUT },
    }
  }
  return out
}

/** 目录：静态表就是权威（没有列模型接口），登录前后一致 */
async function catalog() {
  return fallbackModels()
}

// ── 凭据 ───────────────────────────────────────────────────────────────────

/**
 * 把粘贴进来的一串解析成凭据。
 *
 * 接受三种写法（都能从浏览器 F12 里拼出来）：
 *   1. `openid|accessToken|guid|loginType`   ← 推荐，一行搞定
 *   2. JSON：`{"openid":"…","accessToken":"…","guid":"…","loginType":"1"}`
 *   3. 只给 accessToken —— 不行，openid 缺了网关必拒，直接报清楚。
 */
export function parseCredential(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') throw new Error('未登录：请粘贴 Marvis 凭据')

  // JSON 形态
  if (text.startsWith('{')) {
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error('凭据解析失败：看起来是 JSON 但解析不了')
    }
    const acct = {
      openid: String(json.openid ?? json.openId ?? '').trim(),
      accessToken: String(json.accessToken ?? json.access_token ?? json.token ?? '').trim(),
      guid: String(json.guid ?? '').trim(),
      loginType: String(json.loginType ?? json.login_type ?? '1').trim(),
    }
    return requireComplete(acct)
  }

  // 竖线分隔
  if (text.includes('|')) {
    const parts = text.split('|').map((each) => each.trim())
    const acct = {
      openid: parts[0] ?? '',
      accessToken: parts[1] ?? '',
      guid: parts[2] ?? '',
      loginType: parts[3] || '1',
    }
    return requireComplete(acct)
  }

  throw new Error(
    '凭据格式不对：需要 `openid|accessToken|guid|loginType` 四段（竖线分隔），' +
      '或一段 JSON。只有 accessToken 不够 —— 网关同时校验 openid 与 guid。',
  )
}

function requireComplete(acct) {
  const missing = []
  if (!acct.openid) missing.push('openid')
  if (!acct.accessToken) missing.push('accessToken')
  if (!acct.guid) missing.push('guid')
  if (missing.length) {
    throw new Error(`凭据不完整，缺少：${missing.join(' / ')}（guid 缺了会被上游判 -109 参数错误）`)
  }
  if (acct.loginType !== '1' && acct.loginType !== '2') acct.loginType = '1'
  return acct
}

/** 渠道凭据 → 请求用的账号对象 */
function acctOf(credential) {
  if (!credential || typeof credential !== 'object') return undefined
  const openid = String(credential.openid ?? '').trim()
  // magpie 存 OAuth 凭据时把 token 放在 access（refresh 放 refresh）；
  // 渠道自己登录时用的是 accessToken/refreshToken。两种都认。
  const accessToken = String(credential.accessToken ?? credential.access ?? credential.key ?? '').trim()
  const guid = String(credential.guid ?? '').trim()
  if (!openid || !accessToken || !guid) return undefined
  return { openid, accessToken, guid, loginType: String(credential.loginType ?? '1') }
}

// ── 工具 schema 兼容 ───────────────────────────────────────────────────────
//
// 实测（DSH 真实请求，57 个工具）：只要有**一个** `function.parameters` 缺顶层
// `type: "object"`，上游就回 `{"code":3000101,"msg":"invalid parameter"}`。
// 只补缺失的 type，不动 properties / required / additionalProperties。

function withObjectType(schema) {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) {
    let changed = false
    const out = schema.map((each) => {
      const next = withObjectType(each)
      if (next !== each) changed = true
      return next
    })
    return changed ? out : schema
  }

  let changed = false
  const out = { ...schema }
  if (out.properties && typeof out.properties === 'object' && !out.type) {
    out.type = 'object'
    changed = true
  }

  for (const key of ['properties', 'patternProperties']) {
    const map = out[key]
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    const next = {}
    let mapChanged = false
    for (const [name, child] of Object.entries(map)) {
      const value = withObjectType(child)
      next[name] = value
      if (value !== child) mapChanged = true
    }
    if (mapChanged) {
      out[key] = next
      changed = true
    }
  }

  for (const key of ['items', 'additionalProperties', 'not', 'if', 'then', 'else']) {
    if (out[key] && typeof out[key] === 'object') {
      const value = withObjectType(out[key])
      if (value !== out[key]) {
        out[key] = value
        changed = true
      }
    }
  }

  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    if (Array.isArray(out[key])) {
      const value = withObjectType(out[key])
      if (value !== out[key]) {
        out[key] = value
        changed = true
      }
    }
  }

  return changed ? out : schema
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return tools
  let changed = false
  const out = tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool
    const fn = tool.function
    if (!fn || typeof fn !== 'object' || !fn.parameters) return tool
    const params = withObjectType(fn.parameters)
    if (params === fn.parameters) return tool
    changed = true
    return { ...tool, function: { ...fn, parameters: params } }
  })
  return changed ? out : tools
}

// ── 请求体净化 ─────────────────────────────────────────────────────────────
//
// 两件事，都是**发出去之前**做的，命中不了就原样放行（绝不猜）：

/**
 * 空 `tools` 必须整键删除。
 *
 * 真机（IKVL6C）实录：上游收到 `tools: []` 会认为「本轮有函数能力、但零个定义」，
 * 模型于是把工具调用写成正文里的 DSML 标记（`<|DSML|invoke ...`），宿主当成
 * 普通文本渲染。没有工具就干脆不声明这个字段。
 *
 * @returns {{ body: object, dropped: boolean }}
 */
function dropEmptyTools(body) {
  if (!Array.isArray(body?.tools) || body.tools.length > 0) return { body, dropped: false }
  const out = { ...body }
  delete out.tools
  return { body: out, dropped: true }
}

/**
 * 英文身份句在 `messages[]` 里会被腾讯网关拉黑（4100406 非法请求）。
 *
 * 真机逐格二分（39 次实发）：**中英不对称** —— 同一句约束写成中文放行，
 * 写成英文身份句就 4100406。所以只替换**那一句身份本体**，句后所有约束原样保留。
 *
 * 只认明确点名厂商/产品的身份句；认不出的一律不动 —— 静默改写别人的 system
 * 提示比 403 更难查。
 *
 * 2026-11-25 对照上游 `iJetLi/deepseek-harness-codearts` 的
 * `src/marvis-identity.ts`（master，39 次真机）修掉三个洞：
 *
 * ① **厂商白名单认不出两族不带厂商名的身份句** —— 上游实测
 *    `You are an AI coding assistant.` 与
 *    `You are an AI agent powered by DeepSeek Harness.` 都是 403/4100406，
 *    后者还是 DSH 自己的身份句。旧白名单里没有这两个词，整条漏改。
 *    更要紧的是 `You are an AI coding assistant, powered by a large language model.`
 *    也 403 —— 那是「共用登记表」的**替换产物**，即上一段管线自己改出来的句子
 *    同样在名单里，漏改它等于把 403 留给下一跳。
 * ② **必须带句末 `.`/`。`** 才命中 —— 无尾句点的裸句
 *    `You are Claude Code, Anthropic's official CLI for Claude` 因此漏改，
 *    而上游实测这句同样 403。
 * ③ **整句替换到第一个句点为止** —— `You are Claude Code, and you must never
 *    run git push.` 会被整句换成身份句，**同句里的硬约束被静默删除**。上游
 *    两次审计（正向 P2-1 与对抗 P1-1）从相反方向打中同一处：`[^.\n]*\.?` 吞
 *    终止符，改成「到句点为止」则吞整句约束。
 *
 * 修法（与上游同构）：只换**本体**这几个词，末尾用**不消费字符的前瞻**限定边界，
 * 于是同位语（`, Anthropic's official CLI for Claude`）与后续约束原样保留。
 * 前瞻同时挡住两类过宽：复数 `assistants.` 与名词短语 `assistant manager.`；
 * 所有格 `Claude Code's successor` 由开头的否定前瞻挡掉（上游实测整句替换会把
 * 它改成 `…coding agent's successor`）。
 *
 * 端到端效果（上游 13 格样本回放）：9 条 403 全改、2 条 200 不动、
 * `never`/`must` 约束零丢失。
 *
 * ⚠️ 本机 2026-11-25 已无法复验：三个账号 × 三个槽位 × 三种请求头形态全部被
 * 前置风控 4100404 拦下，连最简请求都过不去（龙娘实测）。此处依据是上游的 39 次
 * 真机记录，不是本机实测。
 */
const IDENTITY_SENTENCE = /(?:You\s+are|You['’]re|I\s+am|I['’]m|This\s+is)\s+(?!Claude\s+Code['’]s)([^,.;!?。！？；\n]{1,120})(?!['’]s)(?=\s*(?:,|[.:;!?。！？；]|$))/gi

/**
 * 命中这些词才算身份句。两族固定短语（上游实测 403，无厂商名）+ 原有厂商白名单。
 * 放行句 `You are an AI agent for coding work` 不在此表 ⇒ 不会被二次改写（幂等）。
 */
const IDENTITY_MARK = /claude|codex|anthropic|openai|chatgpt|gpt-\d|gemini|copilot|cursor|windsurf|deepseek\s+harness|ai\s+coding\s+assistant/i

/**
 * 替换成中性中文身份句（等价语义：终端里的编程助手），不引入厂商名。
 * 不带句末标点：原句的 `, …` / `.` / `!` 留在原位，约束与语气一并保留。
 */
const NEUTRAL_IDENTITY = '你是运行在开发者终端里的编程助手'

function rewriteIdentityText(text) {
  if (typeof text !== 'string' || text === '') return { text, changed: false }
  let changed = false
  const out = text.replace(IDENTITY_SENTENCE, (whole, head) => {
    if (!IDENTITY_MARK.test(head)) return whole
    changed = true
    return NEUTRAL_IDENTITY
  })
  return { text: out, changed }
}

/** 内容可能是字符串，也可能是 `[{type:'text',text}]` 块数组（两种形态都要走）。 */
function rewriteIdentityContent(content) {
  if (typeof content === 'string') {
    const rewritten = rewriteIdentityText(content)
    return { content: rewritten.text, changed: rewritten.changed }
  }
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const out = content.map((part) => {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') return part
    const rewritten = rewriteIdentityText(part.text)
    if (!rewritten.changed) return part
    changed = true
    return { ...part, text: rewritten.text }
  })
  return { content: changed ? out : content, changed }
}

/**
 * 把 `messages[]` 里 system / developer 角色的身份句换成中性中文句。
 * 只碰 system/developer —— 用户自己写的内容一个字都不动。
 *
 * @returns {{ body: object, rewritten: number }}
 */
function rewriteIdentityMessages(body) {
  if (!Array.isArray(body?.messages)) return { body, rewritten: 0 }
  let rewritten = 0
  const messages = body.messages.map((message) => {
    if (!message || typeof message !== 'object') return message
    if (message.role !== 'system' && message.role !== 'developer') return message
    const result = rewriteIdentityContent(message.content)
    if (!result.changed) return message
    rewritten += 1
    return { ...message, content: result.content }
  })
  return { body: rewritten > 0 ? { ...body, messages } : body, rewritten }
}

/**
 * 发送前的完整净化（幂等）：空 tools 删键 + system 身份句中文化。
 *
 * @returns {{ body: object, droppedTools: boolean, rewrittenIdentity: number }}
 */
function sanitizeChatBody(body) {
  const tools = dropEmptyTools(body)
  const identity = rewriteIdentityMessages(tools.body)
  return {
    body: identity.body,
    droppedTools: tools.dropped,
    rewrittenIdentity: identity.rewritten,
  }
}

// ── 错误分流 ───────────────────────────────────────────────────────────────
//
// 上游业务错误放在响应体里，HTTP 可能仍是 200/4xx。magpie 只看状态码决定
// 「换账号 / 重试 / 搁置模型」，所以必须按语义翻译：
//   登录态过期 → 401 + X-Magpie-Sign-In: expired（摘号重登）
//   风控       → 503（让宿主能换账号试，但**不承诺重试有效** —— 见 L674 的说明）
//   模型不可用 → 404（只搁置这个模型，不打死账号）

const MODEL_ISSUE = /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|4100402/i
const RISK_BLOCK = /4100404|风控拦截/
const AUTH_EXPIRED = /4100403|登录态过期|未登录/
// 4100406「非法请求」= 请求体被判非法（实测最常见成因是 messages[] 里的英文身份句）。
// ⚠ 换账号、重试都救不回来（同一个 body 打到哪个账号都一样），必须报 400 让
//   magpie 停下，而不是像 unknown 那样 403 原样透出让宿主每轮重打。
const INVALID_REQUEST = /4100406|非法请求/

// 3000101「invalid parameter」是上游**随机瞬时抖动**（不是报文非法）：同一 body 重放
// 多账号/多次可成功（上游 2026-11-17 实证：同 body 重放 11 账号 11/11、同号连发 30/30
// 全 200），换号 + 重发能翻盘，绝不能像 4130001「无效模型id」那样一口咬死。
const TRANSIENT_INVALID_PARAMETER_CODES = [3000101]

/** 从响应体抽 Marvis 业务码（`{"code":4100403,...}`）；非 JSON / 无 code 返回 undefined。 */
function marvisBusinessCode(body) {
  try {
    const data = JSON.parse(body)
    if (typeof data.code === 'number' && Number.isFinite(data.code)) return data.code
    if (typeof data.code === 'string' && data.code.trim() !== '') {
      const parsed = Number(data.code)
      return Number.isFinite(parsed) ? parsed : undefined
    }
  } catch {
    /* 非 JSON */
  }
  return undefined
}

/** `marvis: HTTP 400 — {…}` 包装消息 → 原始响应体（直接 parse 会因前缀不是 JSON 丢业务码）。 */
function marvisErrorBodyOf(message) {
  const matched = /^marvis: HTTP \d{3} — ([\s\S]*)$/.exec(message)
  return matched?.[1] ?? message
}

/** 该错误是否属于「上游瞬时参数抖动」（值得换号/重发，不是额度/限流）。 */
function isTransientMarvisInvalidParameter(message) {
  const code = marvisBusinessCode(marvisErrorBodyOf(message))
  return code !== undefined && TRANSIENT_INVALID_PARAMETER_CODES.includes(code)
}

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: 'upstream_error', code, message } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

// ── chat ───────────────────────────────────────────────────────────────────

/**
 * 转发一次对话。
 *
 * ⚠ 成功响应**绝不读 body**（读了就是「只有第一段就结束」）—— 原样交给宿主。
 *    只有错误响应才读 body 来做分流。
 *
 * @param {object} acct 请求用的四件套
 * @param {object} request hub 信封 `{ body, signal, renew }`
 * @param {{ renewTarget?: object, retried?: boolean }} [opts] 401 硬续期的重试状态
 */
async function chat(acct, request, opts = {}) {
  // 401 硬续期要按**完整凭据**调 renew（identityOf 用 refreshToken 键控去重闸）
  const renewTarget = opts.renewTarget ?? acct
  const retried = opts.retried === true

  // ⚠ 契约：第二参是信封 `{ body, signal, renew }`，请求体在 **`body` 字段**里。
  //   把整个信封当 body 发出去，上游会看到 renew/signal 这两个陌生键（AGENTS §5 真机 502 踩过）。
  const rawBody = request?.body
  if (rawBody === undefined) throw new Error('Marvis 请求体缺失（契约：chat(credential, { body, signal })）')
  let body
  let parsed = undefined
  if (typeof rawBody === 'string') {
    body = rawBody
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = undefined
    }
  } else if (rawBody && typeof rawBody === 'object') {
    parsed = { ...rawBody }
    body = JSON.stringify(parsed)
  } else {
    throw new Error('Marvis 请求体为空')
  }

  // 归一：模型 id（下标 / 显示名 → 槽位名）+ 工具 schema（补 type: "object"）
  //      + 空 tools 删键 + system 身份句中文化（见 sanitizeChatBody）
  if (parsed) {
    let changed = false
    const canonical = canonicalModelId(parsed.model)
    if (canonical !== parsed.model) {
      parsed.model = canonical
      changed = true
    }
    const tools = normalizeTools(parsed.tools)
    if (tools !== parsed.tools) {
      parsed.tools = tools
      changed = true
    }
    const sanitized = sanitizeChatBody(parsed)
    if (sanitized.body !== parsed) {
      parsed = sanitized.body
      changed = true
    }
    // 上游有这些扩展头管着场景与配额，请求体里不需要再带
    if (changed) body = JSON.stringify(parsed)
  }

  let headers
  try {
    const identityModel = parsed && typeof parsed.model === 'string' && parsed.model ? parsed.model : 'main-auto'
    headers = llmHeaders(acct, { agentTag: AGENT_TAG, scene: SCENE, model: identityModel })
  } catch (err) {
    return errorResponse(503, 'header_unavailable', `请求头构造失败：${err?.message ?? err}`)
  }
  // 保留调用方原有的头，只覆盖鉴权那几项
  // ⚠ 合并方向必须**反过来**：上游头先铺底，调用方只补协议头之外的东西。
  //   早前是「调用方的 contentType 覆盖我们的」，一旦宿主传 `text/event-stream`
  //   就把 `application/json` 盖掉，上游按非 JSON 拒（参考 loader 也是这个方向）。
  const protocolHeader = /^(content-(type|length|encoding)|authorization|user-agent|x-stainless-.*|ual-access-.*|marvis-.*|x-device-guid)$/i
  for (const [key, value] of Object.entries(request?.headers ?? {})) {
    if (typeof value !== 'string') continue
    if (protocolHeader.test(key)) continue
    headers[key] = value
  }
  // body 被改写过 → 让 fetch 重算长度
  delete headers['content-length']
  delete headers['Content-Length']
  delete headers['content-encoding']
  delete headers['Content-Encoding']

  // ⚠ signal 透传，**不挂硬超时**：120s 会掐断长对话（AGENTS §5）
  let response
  try {
    response = await fetch(CHAT_URL, {
      method: 'POST',
      headers,
      body,
      ...(request?.signal ? { signal: request.signal } : {}),
    })
  } catch (err) {
    return errorResponse(503, 'upstream_unreachable', `连不上 Marvis 网关：${err?.message ?? err}`)
  }

  if (response.ok) {
    // 上游流式响应的 content-type 常是 text/plain，但 body 是标准 SSE。
    // 部分 OpenAI 客户端按 content-type 决定走不走 SSE 解析器，这里归一化。
    const contentType = response.headers.get('content-type') ?? ''
    if (response.body && !/event-stream/i.test(contentType)) {
      const fixed = new Headers(response.headers)
      fixed.set('content-type', 'text/event-stream; charset=utf-8')
      return new Response(response.body, { status: response.status, headers: fixed })
    }
    return response
  }

  // 错误分流：只读错误的 body
  let text = ''
  try {
    text = await response.clone().text()
  } catch {
    /* 读不出来就按状态码判 */
  }

  if (AUTH_EXPIRED.test(text) || response.status === 401) {
    // 硬续期：本地判「过期」时服务端往往还收 refresh_token（微信 2 小时档最常见）。
    // ⚠ 换取实测「access_token 不变、只重置有效期」—— 续期成功就重发，
    //   不能学 accio 的「token 没变就不重发」。只重试一次，防打转。
    if (!retried && typeof request?.renew === 'function') {
      let fresh
      try {
        fresh = await request.renew(renewTarget)
      } catch {
        fresh = undefined // 续期没成功 —— 如实 401 摘号
      }
      const renewed = fresh === undefined ? undefined : acctOf(fresh)
      if (renewed !== undefined) {
        return chat(renewed, request, { renewTarget: fresh, retried: true })
      }
    }
    return errorResponse(401, 'sign_in_expired', 'Marvis 登录态已过期，请重新登录。', {
      'X-Magpie-Sign-In': 'expired',
    })
  }
  if (RISK_BLOCK.test(text)) {
    // ⚠️ issue #20：早前这里写「通常是一次性 uskey 用完了，重试即可」，这是**未经验证的
    //    因果**。uskey 由 `marvisExt()` 每请求现签（src/marvis.mjs:104），根本不存在
    //    「用完」；而报障人的现象是「登录后测试模型即 4100404」，重试不会变。把编出来的
    //    成因写进用户可见文案，会让人一直重试下去 —— 换成只报观察到的事实，并把能自己
    //    核对的两项一起带出来（槽位 / loginType）。
    //
    //    「guid 是否随请求带」这一项在 L0NE-6 复核（2026-12-02）后删掉：它在能走到这行
    //    时永远不是「缺失」——`acctOf()` 对 openid/accessToken/guid 三样缺一返回
    //    undefined（:327），`chat` 入口 `acctOf(credential) ?? parseCredentialRaw(credential)`
    //    在缺 guid 时已抛错转 401（:2141-2153），到不了这条 4100404 分支。缺 guid 的
    //    凭据根本发不出请求；写在文案里只会让报障人以为还有「设备 guid 缺失」这一种
    //    可自查的情况。
    const slot = parsed?.model ?? '(未指定)'
    return errorResponse(
      503,
      'risk_blocked',
      `上游风控拦截（4100404）：${text.slice(0, 200)}。`
        + `服务端只回这条通用文案，没有给出具体成因，因此不能断定重试一定有效。`
        + `已排除一项：不是 uskey 用尽（uskey 每次请求现签）。`
        + `可自查：槽位 ${slot}、loginType ${acct.loginType ?? '1'}`
        + `（缺 guid 的凭据过不了凭据校验，401 在这条之前）。`
        + `该槽位自 2026-11-14 起就是本插件的默认上行槽位（所有用户同一个），`
        + `单凭这条文案推不出是账号、设备还是槽位被拦；本机一次实测里换账号、换槽位、`
        + `换请求头形态均无改善，所以别把重试当解法——继续拿真账号试只会消耗信任度，`
        + `直接报故障等上游处理。`,
    )
  }
  // 3000101：上游随机瞬时参数抖动 —— 不是额度/限流问题，换号（或重发）可翻盘。
  //   本仓 chat() 每次只拿一个凭据、账号池与 failover 在 magpie 宿主侧，所以用
  //   503（可重试/换号，且**不会**像 402/429 那样被标成额度/限流并把号 rest 30 分钟）
  //   表达「换个号或重发即可」，而不是像 4100406 那样当报文错误 400 一口咬死。
  if (isTransientMarvisInvalidParameter(text)) {
    return errorResponse(
      503,
      'upstream_transient_invalid_parameter',
      `Marvis 上游瞬时参数错误（3000101 invalid parameter）：${text.slice(0, 200)}。`
        + `这是上游随机抖动、不是额度或限流问题（服务器对同一报文重放常常成功），`
        + `换号或重试即可，请勿当作额度/限流问题处理。`,
    )
  }
  // 4130001「无效模型id」：换号无益，一口咬死 400（不换号、不自愈）。
  if (marvisBusinessCode(text) === 4130001) {
    return errorResponse(
      400,
      'invalid_request',
      `上游判模型/参数非法（4130001，不换账号也不会自愈）：${text.slice(0, 300)}`,
    )
  }
  if (MODEL_ISSUE.test(text) || response.status === 404) {
    return errorResponse(404, 'model_unavailable', `该模型在当前账号不可用：${text.slice(0, 300)}`)
  }
  // 4100406 要在最终「原样透出」之前拦下：透出去是 403，magpie 会当成可重试，
  // 每轮都拿同一个 body 重打，永远 4100406（真机 100% 403 就是这么来的）。
  if (INVALID_REQUEST.test(text)) {
    return errorResponse(
      400,
      'invalid_request',
      `上游判请求体非法（4100406，不换账号也不会自愈）：${text.slice(0, 300)}`,
    )
  }
  return new Response(text || null, { status: response.status, headers: response.headers })
}

// ── usage ──────────────────────────────────────────────────────────────────
//
// Marvis 的额度是**令牌钱包**：总额 10,000,000 tokens，用掉多少、剩多少。
// 上游 `POST /v3/marvis_get_wallet` 返回
//   { total_tokens, used_tokens, frozen_tokens, avail_tokens, total_cost, status }
//
// ⚠ 这里是**余额型**窗口（无作废包、无到期窗口）—— AGENTS §1「别硬套滚动指针」。
//   分档门禁的判据是「文件含『到期』+ 命名式 usage 函数声明」，而本文件的「到期」
//   全是**登录 token 有效期**（refresh/expiry 段），与额度窗口无关 —— 所以内部取数
//   函数叫 walletWindows，usage 只留渠道属性（autoclaw 同类形状），别改回命名式
//   的 usage 函数声明，会把门禁误伤成「手拼到期档位」。

const fmt = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '0')

async function walletWindows(credential) {
  const acct = acctOf(credential)
  if (acct === undefined) return []

  const body = '{}'
  let wallet
  try {
    const res = await fetch(WALLET_URL, {
      method: 'POST',
      headers: businessHeaders(acct, { query: body, method: 'POST' }),
      body,
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`)
    wallet = JSON.parse(text)?.data
    if (!wallet) throw new Error(`返回体没有 data：${text.slice(0, 200)}`)
  } catch (err) {
    // 读失败不把整次判死，但也不能静默返回空数组 —— 那样卡片只剩「已登录」，
    // 用户看不出是钱包接口挂了。按 qiniu 惯例出一行**不带 used** 的说明窗口
    // （无 used = text-only，只上卡片，不参与路由）。
    return [{ name: '令牌用量', display: `读取令牌钱包失败：${err?.message ?? err}` }]
  }

  const total = Number(wallet.total_tokens ?? 0)
  const used = Number(wallet.used_tokens ?? 0)
  const avail = Number(wallet.avail_tokens ?? Math.max(0, total - used))
  const frozen = Number(wallet.frozen_tokens ?? 0)
  if (!Number.isFinite(total) || total <= 0) return []

  const windows = [
    {
      name: '令牌用量',
      amount: Number.isFinite(used) ? Math.max(0, Math.min(total, used)) : 0,
      limit: total,
      // ⚠ `amount` + `limit` 必须同时有 `used`：magpie < 0.1.1934 会把没有 used 的窗口
      //    当 text-only 丢掉，该号在智能路由里等于不存在（quota.mjs 的结论）。
      used: total > 0 ? Math.round((Math.max(0, Math.min(total, used)) / total) * 10000) / 100 : 0,
      unit: 'tokens',
      display: `${fmt(avail)} 可用 / 共 ${fmt(total)}`,
    },
  ]
  if (Number.isFinite(frozen) && frozen > 0) {
    windows.push({ name: '冻结中', display: `冻结 ${fmt(frozen)}` })
  }
  return windows
}

// ══ 登录：QQ / 微信 OAuth ═══════════════════════════════════════════════
//
// 压平自参考实现的 hooks/methods.mjs + marvis/{login,browser,device,expiry,profile}.mjs。
// 两条登录路，与参考 methods() 的形态一致：
//   · QQ / 微信：起**隔离浏览器**（一次性 profile、Marvis Electron UA、抹 navigator.webdriver），
//     CDP `Fetch.requestPaused` 在**请求阶段**拦下回调（请求不出网，code 保持未消费），
//     再由 Node 带**本次登录专属的虚拟 guid** 把 code 换唯一那一次。
//
// ⚠ 契约（hub）：beginLogin(openBrowser, { arg }) 必须**立刻**返回
//   `{ url, opened: true, instructions, result }` —— 在这里 await 用户登录会与
//   magpie 双向死锁。重活全部放 `result` 这条 promise（deferred 起步，连
//   findBrowser 的 1.4 秒注册表扫描都不挡 authorize 返回），aggregate 挂 toast 链
//   + callback 各自 await 它。
//
// ⚠ `opened: true` 让宿主**不要**再开系统默认浏览器。
//
// ⚠⚠ `-109 RC_PARAMS_INVALID` 的根因（已修）：`marvis_oauth` 是**参数检查**失败，
//   最常见的是**缺设备 guid**。实测：缺 guid → 恒定 -109；带 `Ual-Access-Guid`
//   后，假 code / 已消费 code 变成 `-107 RC_NO_AUTH_ERR`。官方成功路径是
//   「回调 → 302 + Set-Cookie 写入登录态」，不是 JSON 响应体。

/** 上游只给 QQ（QC）和微信（WX）两种登录；`Ual-Access-Login-Type` 取值 QC=1、WX=2 */
const LOGIN_TYPE = { QC: '1', WX: '2' }
const QQ_APP_ID = '1903794758'
const WX_APP_ID = 'wxb650708317d56f88'

/**
 * redirect_uri 的**基址**（固定在 Marvis 服务端，QQ 互联预注册过，改不了 ——
 * 所以不能起本地 loopback 收回调）。
 * ⚠⚠ 换取时必须拼 `?login_type=<QC|WX>`：它决定服务端用哪个 app 的身份换 code，
 *   少了直接 `-109`。
 */
const OAUTH_REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`

/** 回调地址判据：跳到 marvis_oauth 且带 code= */
const CALLBACK = /marvis_client_login\/marvis_oauth\?[^#]*\bcode=/i
/** CDP `Fetch.enable` 的拦截模式（故意放松到「路径含 marvis_oauth」，isCallbackUrl 再筛） */
const CALLBACK_PATTERN = '*marvis_oauth*'
/** 回调端点的路径片段 —— 「这是不是回调」的兜底判据 */
const CALLBACK_PATH = 'marvis_client_login/marvis_oauth'

/** `-109` 的可执行提示：参数检查没通过，最常见是缺 guid */
const PARAM_HINT =
  '  [提示] 服务端参数检查未通过（最常见是缺设备 guid）。这不是 code 过期，' +
  '请把这条提示反馈给插件作者。'
/** 拦截没生效（浏览器自己把回调请求发了出去）时的追加提示 */
const NOT_INTERCEPTED_HINT =
  '（本次未能在请求发出前拦下回调，code 很可能已被浏览器消费 —— 换个 Chromium 内核浏览器再试）'

// ── 登录有效期归一 ─────────────────────────────────────────────────────────
//
// ⚠ 上游两条链路的字段语义不同（2026-11-07 真实事故）：
//   `access_token_expire_time` 是**绝对**时间（秒 10 位/毫秒 13 位）；
//   `expires_in` 是**相对**秒数 —— 微信只有 7200（2 小时），QQ ≈30 天。
//   旧写法 `> 1e9` 三目把微信的 7200 判成「不是时间戳」回退 30 天 —— 错 60 倍，
//   微信 token 2 小时过期插件却以为还有 30 天，从不续期（「微信被踢下线」根因）。

/** 上游一个都不给时的兜底：30 天 */
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60_000
/** 微信侧 `expires_in` 只有 2 小时（实测 7200）；拿不到真实值时按它兜底 */
const WX_TTL_MS = 2 * 60 * 60_000

/** 把上游返回的登录态算成**绝对毫秒时间戳**：绝对 → 相对 → 兜底 TTL */
function expiresAtOf(info, { fallbackMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  const abs = Number(info?.access_token_expire_time ?? 0)
  if (Number.isFinite(abs) && abs > 0) return abs > 1e12 ? abs : abs * 1000
  const rel = Number(info?.expires_in ?? 0)
  if (Number.isFinite(rel) && rel > 0) return now + rel * 1000
  return now + fallbackMs
}

/** 按登录方式给兜底 TTL —— 微信 2 小时、QQ 30 天，差 360 倍，不能共用一个 */
function ttlFor(loginType) {
  const s = String(loginType ?? '').toUpperCase()
  return s === '2' || s === 'WX' || s === 'WXAPP' ? WX_TTL_MS : DEFAULT_TTL_MS
}

// ── 虚拟设备 guid（每账号一台「虚拟设备」）────────────────────────────────
//
// ⚠ 实测：Marvis 上游把 token 绑定在 `guid` 上（同 token + 随机 guid → 401）。
//   客户端默认所有账号共用同一台本机设备，**新号登录会把旧号顶掉**；给每个账号
//   分配独立 guid，多个号就能并存。
// ⚠ 登录过程中的 state → guid 映射**不能**用模块级变量：宿主同进程服务多个账号，
//   两个登录窗口并行会串号 —— 按 OAuth state 分开存。

/** 生成一个 32 位小写 hex 的设备 guid（登录时使用） */
function newDeviceGuid() {
  return randomBytes(16).toString('hex')
}

/** 登录过程中的 state → guid 暂存表（10 分钟 TTL，take 一次性取走） */
function createDeviceRegistry({ ttlMs = 10 * 60_000, now = Date.now } = {}) {
  /** @type {Map<string, { guid: string, at: number }>} */
  const map = new Map()
  const prune = () => {
    const t = now()
    for (const [k, v] of map) if (t - v.at > ttlMs) map.delete(k)
  }
  return {
    remember(state, guid) {
      if (!state || !guid) return
      prune()
      map.set(String(state), { guid: String(guid), at: now() })
    },
    take(state) {
      if (!state) return ''
      prune()
      const hit = map.get(String(state))
      if (!hit) return ''
      map.delete(String(state))
      return hit.guid
    },
    get size() {
      prune()
      return map.size
    },
  }
}

/** 从 URL 里取 OAuth state（字符串原样 —— QQ 的 state 是小数，转数字会变形） */
function stateOfUrl(url) {
  try {
    return new URL(String(url)).searchParams.get('state') ?? ''
  } catch {
    return ''
  }
}

/** 登录过程中的 state → 虚拟设备 guid 映射（模块级单表，按 state 隔离多账号） */
const pendingDevices = createDeviceRegistry()

// ── OAuth 授权码换取（login.mjs 压平）─────────────────────────────────────

/**
 * 拼授权页地址。
 * ⚠ `redirect_uri` 必须拼 `?login_type=<QC|WX>`；QQ 的 `state` 必须是
 *   `Math.random()*100` 的**小数字符串**（与渲染层 `Bpe(e)` 逐字一致，格式不符判参数无效）；
 *   微信的 state **本身就是 guid**（token 绑 guid，全程同一个）。
 */
function authorizeUrl(loginType, guid) {
  if (loginType === 'WX') {
    const p = new URLSearchParams({
      appid: WX_APP_ID,
      redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
      response_type: 'code',
      scope: 'snsapi_login',
      state: guid,
    })
    return `https://open.weixin.qq.com/connect/qrconnect?${p}`
  }
  const p = new URLSearchParams({
    which: 'Login',
    display: 'pc',
    response_type: 'code',
    client_id: QQ_APP_ID,
    redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
    state: String(Math.random() * 100),
  })
  return `https://graph.qq.com/oauth2.0/authorize?${p}`
}

/** 从粘贴内容里抠授权码：纯 code / 完整回调 URL / JSON 里的 code 字段 */
function extractCode(input) {
  const s = String(input ?? '').trim()
  if (!s) return null
  try {
    const c = new URL(s).searchParams.get('code')
    if (c) return c
  } catch {
    /* 不是 URL */
  }
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s)
      const c = j?.code ?? j?.user_info?.code ?? j?.data?.code
      if (typeof c === 'string' && c.length > 4) return c
    } catch {
      /* 不是 JSON */
    }
  }
  const m = /(?:^|[?&])code=([^&\s]+)/.exec(s)
  if (m) return decodeURIComponent(m[1])
  if (/^[A-Za-z0-9_-]{8,}$/.test(s)) return s
  return null
}

/** `logintype` / QC / WX / "1" / "2" → `Ual-Access-Login-Type` 的 "1" / "2" */
function loginTypeCode(raw) {
  const s = String(raw ?? '')
  if (s === '2') return '2'
  return /^WX/i.test(s) ? '2' : '1'
}

/**
 * 把响应头里的 `Set-Cookie` 拆成 `name -> value`（同名只留第一个）。
 * ⚠ 不能按逗号 split —— `Expires=Wed, 01 Jan…` 里的逗号会把一条 cookie 劈成两半；
 *   Node 22+ 的 `getSetCookie()` 是可靠来源。
 */
function parseSetCookies(headers) {
  /** @type {string[]} */
  const lines =
    typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : String(headers?.get?.('set-cookie') ?? '')
          .split(/,(?=\s*[^;=]+=)/)
          .filter(Boolean)
  const jar = new Map()
  for (const line of lines) {
    const pair = String(line).split(';')[0]
    const i = pair.indexOf('=')
    if (i <= 0) continue
    const name = pair.slice(0, i).trim()
    const value = pair.slice(i + 1).trim()
    if (!name || jar.has(name)) continue
    jar.set(name, value)
  }
  return jar
}

/** 302 的 `Set-Cookie` 集合 → 内部账号形状（缺 openid/accesstoken 就不算成功） */
function accountFromCookies(jar, opts = {}) {
  const openid = jar.get('openid')
  const accessToken = jar.get('accesstoken') ?? jar.get('access_token')
  if (!openid || !accessToken) return null
  return normalizeLogin(
    {
      access_token: accessToken,
      openid,
      refresh_token: jar.get('refreshtoken') || undefined,
      nick_name: jar.get('nickname') || undefined,
      head_img_url: jar.get('head_img_url') || undefined,
      access_token_expire_time: jar.get('access_token_expire_time') || undefined,
      login_type: jar.get('logintype') || opts.loginType || '',
    },
    accessToken,
    openid,
    {
      guid: opts.guid,
      appid: jar.get('appid'),
      scope: jar.get('scope'),
      isLocked: /^(1|true|yes)$/i.test(jar.get('is_locked') ?? ''),
    },
  )
}

/**
 * 换取失败的两个死码 —— **都不是「账号错」**：
 *   `-109` 参数检查没通过（缺 guid / login_type / code…；发生在 code 校验**之前**，
 *        不能据此判断 code 是否过期）；
 *   `-107` 参数已通过、认证/会话校验失败（code 无效/过期/已消费）。
 */
function loginError(errCode, msg) {
  const code = Number(errCode)
  const hint =
    code === -109
      ? '（-109 RC_PARAMS_INVALID：请求参数检查未通过 —— 最常见是缺设备 guid（Ual-Access-Guid），也可能是缺 login_type / code、非 GET 或 login_type 非法。参数检查在 code 校验之前，不能据此判断 code 是否过期）'
      : code === -107
        ? '（-107：参数已通过，认证/会话校验失败 —— code 无效、已过期或已被消费，或本次会话不能完成授权。请重新走一遍登录；与账号本身无关）'
        : ''
  return new Error(`登录失败（code=${errCode}）：${msg}${hint}`)
}

/**
 * 用授权码换登录态。
 * ⚠⚠ 必须 `redirect: "manual"`：跟随 302 只会落到落地页，登录态（Set-Cookie）就丢了。
 * ⚠ 不要带业务签名头（WAF 直接 400）；`Ual-Access-Guid` 是唯一必须的 `Ual-` 头，
 *   且必须是**这次授权生成的那个**（token 绑 guid）。
 * ⚠ query 里只能有 login_type / code / state —— 多一个参数服务端就 -109。
 */
async function exchangeCode(code, loginType, guid, state) {
  if (!code) {
    throw new Error('换取登录态失败：没有授权码（回调地址里取不到 code=）。请重新走一遍登录。')
  }
  if (!guid) {
    throw new Error(
      '换取登录态失败：缺少设备 guid（请求头 Ual-Access-Guid）。' +
        '不带它服务端一律 -109 RC_PARAMS_INVALID —— 先取一个设备 guid 再换。',
    )
  }
  const params = { login_type: loginType, code }
  if (state) params.state = String(state)
  const url = `${OAUTH_REDIRECT}?${new URLSearchParams(params).toString()}`

  const res = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'User-Agent': BROWSER_UA,
      'Ual-Access-Guid': String(guid),
    },
    signal: AbortSignal.timeout(30_000),
  })

  // ① 成功形态（官方实测）：302 + Set-Cookie
  const fromCookie = accountFromCookies(parseSetCookies(res.headers), { loginType, guid })
  if (fromCookie) return fromCookie

  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location') ?? ''
    throw new Error(
      `登录失败：服务端返回 ${res.status}，但没有下发登录 Cookie（Location=${to || '空'}）。请重新走一遍登录。`,
    )
  }

  // ② 兼容形态：200 + JSON
  const text = await res.text()
  /** @type {any} */
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(
      `登录接口返回的既不是 302 + Cookie 也不是 JSON（HTTP ${res.status}）：${text.slice(0, 200) || '空响应'}`,
    )
  }
  const info = body?.user_info ?? body?.data ?? body ?? null
  const accessToken = info?.access_token ?? info?.accessToken ?? body?.access_token
  const openid = info?.openid ?? info?.openId ?? info?.open_id
  const biz = Number(body?.code ?? 0)
  if (accessToken && openid && (biz === 0 || Number.isNaN(biz))) {
    return normalizeLogin(info, accessToken, openid, { guid })
  }
  throw loginError(biz || res.status, body?.msg ?? '未返回 access_token / openid')
}

/** 从回调地址里取 `state`（**字符串原样**保留 —— QQ 的 state 是小数，变形就比对不过） */
function stateOfCallback(callbackUrl) {
  try {
    return new URL(String(callbackUrl)).searchParams.get('state') ?? ''
  } catch {
    const m = /[?&]state=([^&\s#]+)/.exec(String(callbackUrl ?? ''))
    return m ? m[1] : ''
  }
}

/**
 * 从回调里拿登录态。
 * **主路径**：回调请求被 CDP 在**跳转前**拦下（body 恒为空），Node 带 guid + state 换一次。
 * **兜底**：URL 里取不到 code 但正文是 JSON（旧路径）也认。
 */
async function parseCallback(callbackUrl, body, opts = {}) {
  const loginType = opts.loginType ?? 'QC'
  const state = stateOfCallback(callbackUrl) || opts.state || ''
  // guid 绝不能是 undefined（老代码传 undefined 只会拿到 -109）
  const guid =
    opts.guid || (loginType === 'WX' && /^[0-9a-f]{32}$/i.test(state) ? state : '') || newDeviceGuid()

  const text = String(body ?? '').trim()
  // ⚠ 不能只看 startsWith("{") —— 浏览器渲染 JSON 会加缩进/包装；抠第一个 { 到最后一个 }
  const jsonText = (() => {
    const a = text.indexOf('{')
    const b = text.lastIndexOf('}')
    return a >= 0 && b > a ? text.slice(a, b + 1) : ''
  })()
  if (jsonText) {
    /** @type {any} */
    let body0
    try {
      body0 = JSON.parse(jsonText)
    } catch {
      body0 = null
    }
    if (body0) {
      const biz = body0.code
      const info = body0.user_info ?? body0.data ?? body0
      const accessToken = info?.access_token ?? info?.accessToken
      const openid = info?.openid ?? info?.openId ?? info?.open_id
      if (typeof biz === 'number' && biz !== 0) throw loginError(biz, body0.msg ?? '未返回用户信息')
      if (accessToken && openid) return normalizeLogin(info, accessToken, openid, { guid })
    }
  }

  const code = extractCode(callbackUrl)
  if (!code) {
    throw new Error(
      `没能从回调地址里取出授权码（${String(callbackUrl).slice(0, 160) || '空'}）。请重新走一遍登录。`,
    )
  }
  return exchangeCode(code, loginType, guid, state)
}

/** 上游登录态（cookie 解析 / user_info）→ 内部账号形状 */
function normalizeLogin(info, accessToken, openid, extra = {}) {
  const nickname = info?.nick_name ? safeDecode(info.nick_name) : ''
  return {
    openid: String(openid),
    accessToken: String(accessToken),
    refreshToken: info?.refresh_token ? String(info.refresh_token) : undefined,
    nickname: nickname || undefined,
    avatar: info?.head_img_url ? safeDecode(info.head_img_url) : undefined,
    loginType: loginTypeCode(info?.login_type),
    expiresAt: expiresAtOf(info, { fallbackMs: ttlFor(loginTypeCode(info?.login_type)) }),
    ...(extra.guid ? { guid: String(extra.guid) } : {}),
    ...(extra.appid ? { appid: extra.appid } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
    ...(extra.isLocked ? { isLocked: true } : {}),
  }
}

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s))
  } catch {
    return String(s)
  }
}

// ── 隔离浏览器 + CDP 拦回调（browser.mjs 压平）────────────────────────────
//
// ⚠ 取舍照搬参考实现：一次性 user-data-dir（关窗即毁）、伪装 Marvis Electron UA、
//   `Page.addScriptToEvaluateOnNewDocument` 抹 navigator.webdriver（不用
//   `--disable-blink-features=AutomationControlled` —— 会挂「不受支持的标记」警告条）。
// ⚠ 所有钩子（Network.* / Fetch.enable）必须在 `Page.navigate` **之前**装好 ——
//   装晚了首次请求就漏过去，拦截永远不触发（先开 about:blank 就是为了这个）。
// ⚠ 退出码不可靠（浏览器可能吞掉调试参数），以「CDP 端口能不能连上」为准。

/** Windows 候选浏览器（Chrome → 国产 Chromium → Edge 最后：Edge 策略最多） */
const WIN_EXES = [
  'chrome.exe',
  '360ChromeX.exe',
  '360chrome.exe',
  '360se.exe',
  'QQBrowser.exe',
  'Brave.exe',
  'vivaldi.exe',
  'opera.exe',
  'SogouExplorer.exe',
  '2345Explorer.exe',
  'liebao.exe',
  'Maxthon.exe',
  'UCBrowser.exe',
  'Quark.exe',
  'msedge.exe',
]

/**
 * 静态完成页 —— 回调被拦下后由 CDP `Fetch.fulfillRequest` **合成**响应喂给浏览器。
 * 不能 continue（请求一出去 code 就被消费），页面只告诉用户「授权完成」。
 */
const COMPLETE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权完成</title>
<style>
  html,body{margin:0;height:100%;background:#f6f7f9;color:#1a1a1a;
    font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #e6e8eb;border-radius:14px;padding:36px 44px;
    box-shadow:0 12px 32px rgba(0,0,0,.06);text-align:center;max-width:420px}
  .tick{font-size:44px;line-height:1}
  h1{font-size:20px;margin:14px 0 8px;font-weight:600}
  p{margin:6px 0;color:#4b5563;font-size:14px}
  .muted{color:#9aa2ae;font-size:13px;margin-top:18px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tick">✓</div>
      <h1>授权完成</h1>
      <p>已拿到授权码，正在换取登录态…</p>
      <p class="muted">这个窗口会自动关闭，请回到 magpie 查看结果。</p>
    </div>
  </div>
</body>
</html>`

/**
 * 这个 URL 是不是登录回调？先按调用方判据（match）认；不中再按「路径 + 带 code/error」兜底。
 * ⚠ 授权页自己的地址里也带 `marvis_oauth` 字样（redirect_uri 被百分号编码），
 *   所以不能用「包含 marvis_oauth」当判据，必须看未编码的路径片段。
 */
function isCallbackUrl(url, matcher) {
  const u = String(url ?? '')
  if (!u) return false
  if (matcher && matcher.test(u)) return true
  if (!u.includes(CALLBACK_PATH)) return false
  try {
    const params = new URL(u).searchParams
    return params.has('code') || params.has('error') || params.has('error_description')
  } catch {
    return false
  }
}

/** Windows 注册表 App Paths 查浏览器；查不到返回空串 */
function registryAppPath(exe) {
  if (process.platform !== 'win32') return ''
  for (const root of ['HKCU', 'HKLM']) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync('reg', ['query', `${root}\\${tail}`, '/ve'], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        const line = out.split('\n').find((l) => /REG_SZ/i.test(l))
        const path = line?.split('REG_SZ')[1]?.trim()
        if (path && existsSync(path)) return path
      } catch {
        /* 没有这个键 */
      }
    }
  }
  return ''
}

/** 候选浏览器（按优先级，不做存在性检查 —— 方便测试与排序） */
function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath } = {}) {
  const h = env.HOME || env.USERPROFILE || ''
  const local = env.LOCALAPPDATA || ''
  const roaming = env.APPDATA || ''
  const pf = env.PROGRAMFILES || ''
  const pf86 = env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'] || ''
  const add = (list, name, path) => {
    if (path) list.push({ name, path })
  }

  if (platform === 'win32') {
    const list = []
    for (const exe of WIN_EXES) {
      const fromRegistry = lookup(exe)
      if (fromRegistry) add(list, exe.replace(/\.exe$/i, ''), fromRegistry)
    }
    add(list, 'Chrome', join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add(list, 'Chrome', join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add(list, 'Chrome', join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add(list, 'Chromium', join(local, 'Chromium', 'Application', 'chrome.exe'))
    add(list, 'Chromium', join(pf, 'Chromium', 'Application', 'chrome.exe'))
    add(list, '360极速浏览器X', join(local, '360ChromeX', 'Chrome', 'Application', '360ChromeX.exe'))
    add(list, '360浏览器', join(local, '360Chrome', 'Chrome', 'Application', '360chrome.exe'))
    add(list, '360安全浏览器', join(roaming, 'secoresdk', '360se6', 'Application', '360se.exe'))
    add(list, 'QQ浏览器', join(local, 'Tencent', 'QQBrowser', 'Application', 'QQBrowser.exe'))
    add(list, 'Brave', join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'))
    add(list, 'Brave', join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'))
    add(list, 'Vivaldi', join(local, 'Vivaldi', 'Application', 'vivaldi.exe'))
    add(list, 'Opera', join(local, 'Programs', 'Opera', 'opera.exe'))
    add(list, 'Opera', join(roaming, 'Opera Software', 'Opera Stable', 'opera.exe'))
    add(list, '搜狗浏览器', join(local, 'SogouExplorer', 'SogouExplorer.exe'))
    add(list, '2345浏览器', join(local, '2345Explorer', '2345Explorer.exe'))
    add(list, '猎豹浏览器', join(local, 'liebao', 'liebao.exe'))
    add(list, 'Maxthon', join(roaming, 'Maxthon3', 'Bin', 'Maxthon.exe'))
    add(list, 'UC浏览器', join(local, 'UCBrowser', 'Application', 'UCBrowser.exe'))
    add(list, '夸克浏览器', join(local, 'Quark', 'Quark.exe'))
    add(list, 'Edge', join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    add(list, 'Edge', join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    return dedupe(list)
  }

  if (platform === 'darwin') {
    return [
      ['Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      ['Chromium', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
      ['Brave', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
      ['Vivaldi', '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
      ['Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    ].map(([name, path]) => ({ name, path }))
  }

  return [
    ['Chrome', join(h, '.config/google-chrome/chrome')],
    ['Chromium', join(h, '.config/chromium/chrome')],
    ['Brave', join(h, '.config/BraveSoftware/Brave-Browser/brave')],
    ['Vivaldi', join(h, '.config/vivaldi/vivaldi')],
    ['Edge', join(h, '.config/microsoft-edge/msedge')],
  ].map(([name, path]) => ({ name, path }))
}

function dedupe(list) {
  const seen = new Set()
  return list.filter((x) => {
    const key = x.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 缓存：注册表查询要跑十几次 `reg query`，每次登录都重查会让 UI 卡 1.4 秒 */
let browserCache = null
let browserCached = false

/** 第一个真实存在的候选；没有返回 null（结果进程内缓存） */
function findBrowser({ platform = process.platform, env = process.env, exists = existsSync, lookup = registryAppPath } = {}) {
  if (browserCached) return browserCache
  browserCache = browserCandidates({ platform, env, lookup }).find((b) => exists(b.path)) ?? null
  browserCached = true
  return browserCache
}

/** 测试用：清掉浏览器缓存 */
function resetBrowserCache() {
  browserCache = null
  browserCached = false
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function getJson(url, timeoutMs = 3000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * 打开受控浏览器，在**请求阶段**拦下登录回调，返回那个回调地址。
 * 返回值的 `body` 恒为空串（兼容兜底除外）：回调请求根本没发出去。
 *
 * @returns {Promise<{url:string, body:string, browser:string, intercepted:boolean}>}
 *   `intercepted: true` = 请求在发出前被拦下（code 未被消费，正常路径）。
 */
async function openIsolatedLogin({
  browser,
  url,
  match,
  pattern = CALLBACK_PATTERN,
  extraHeaders,
  timeoutMs = 5 * 60_000,
  settleMs = 700,
  signal,
}) {
  if (!browser?.path) {
    throw new Error('没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）')
  }
  // 去掉 g/y 标志：带 lastIndex 的正则在循环里 .test() 会时真时假
  const matcher = match instanceof RegExp ? new RegExp(match.source, match.flags.replace(/[gy]/g, '')) : null

  const profile = mkdtempSync(join(tmpdir(), 'magpie-marvis-login-'))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      // ⚠ 不用 --disable-blink-features=AutomationControlled（会挂警告条），
      //   navigator.webdriver 用 CDP 脚本抹掉
      '--exclude-switches=enable-automation',
      `--user-agent=${BROWSER_UA}`,
      '--lang=zh-CN',
      // ⚠ 必须先开 about:blank：钩子要在导航**之前**装好
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: false },
  )

  const cleanup = () => {
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响主流程 */
    }
  }

  const deadline = Date.now() + timeoutMs
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  try {
    let pageWs = ''
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('登录已取消')
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageWs = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ''
        if (pageWs) break
      } catch {
        /* 浏览器还没起好 */
      }
      await sleep(300)
    }
    if (!pageWs) {
      throw new Error(
        '受控浏览器没有打开调试端口（可能是浏览器吞掉了 --remote-debugging-port，或安全软件拦截）。' +
          '请换一个 Chromium 内核浏览器。',
      )
    }

    const ws = new WebSocket(pageWs)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连不上')), { once: true })
    })

    // ── CDP 收发：一个监听器收全部「事件 + 命令回包」────────────────────
    // ⚠ 监听器必须在 Page.navigate 之前挂上：建立拦截全在事件里
    let nextId = 0
    const pending = new Map()

    /** 发一条 CDP 命令并等结果（带超时，避免连接断了把流程吊死） */
    const send = (method, params = {}, cmdTimeout = 10_000) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, cmdTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err)
        }
      })

    /** @type {{url:string, via:'fetch'|'network', resourceType:string} | null} */
    let hit = null
    let fetchArmed = false
    let fallbackRequestId = ''

    /** 用静态完成页满足被暂停的请求（body 必须 base64 —— CDP 只收这个形状） */
    const fulfill = (requestId) =>
      send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responsePhrase: 'OK',
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: Buffer.from(COMPLETE_PAGE, 'utf8').toString('base64'),
      })

    const onMessage = (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg.id !== undefined) {
        const waiting = pending.get(msg.id)
        if (!waiting) return
        pending.delete(msg.id)
        clearTimeout(waiting.timer)
        if (msg.error) waiting.reject(new Error(msg.error.message || 'CDP error'))
        else waiting.resolve(msg.result)
        return
      }

      // ① 主路径：请求**发出去之前**被拦下
      if (msg.method === 'Fetch.requestPaused') {
        const params = msg.params ?? {}
        const requestId = String(params.requestId ?? '')
        const u = String(params.request?.url ?? '')
        if (!requestId) return
        if (!isCallbackUrl(u, matcher)) {
          // 不是回调（授权页地址里也带 marvis_oauth 字样但路径是编码的）—— 放行
          send('Fetch.continueRequest', { requestId }).catch(() => {})
          return
        }
        // ⚠ 命中后绝不 continueRequest：请求一出去 code 就被消费
        if (hit) {
          // 同一回调被拦第二次（重载 / self_redirect）：同样喂静态页，只认第一个
          fulfill(requestId).catch(() => {})
          return
        }
        fulfill(requestId)
          .catch(() => {})
          .finally(() => {
            hit ??= { url: u, via: 'fetch', resourceType: String(params.resourceType ?? '') }
          })
        return
      }

      // ② 兼容路径：Fetch 没装上时只能看响应（code 多半已被消费）
      if (msg.method === 'Network.responseReceived' && !hit) {
        const params = msg.params ?? {}
        // ⚠ 资源类型在 params.type，不在 response.type
        const kind = String(params.type ?? '')
        const u = String(params.response?.url ?? '')
        if (u && isCallbackUrl(u, matcher) && (kind === 'Document' || kind === 'Fetch' || kind === 'XHR')) {
          fallbackRequestId = String(params.requestId ?? '')
          hit = { url: u, via: 'network', resourceType: kind }
        }
      }
    }

    const failPending = () => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('CDP 连接已关闭'))
        pending.delete(id)
      }
    }

    ws.addEventListener('message', onMessage)
    ws.addEventListener('close', failPending)

    try {
      // ── 钩子：全部在 Page.navigate 之前 ─────────────────────────────
      await send('Network.enable').catch(() => {})
      await send('Network.setUserAgentOverride', {
        userAgent: BROWSER_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        platform: 'Win32',
      }).catch(() => {})
      // 服务端对 yybadaccess 的每个请求都校验 Ual-Access-MarvisExt（uskey 指纹），
      // 登录流用不到（拦截后换取在 Node 里做），保留注入能力给其它流程
      if (extraHeaders && Object.keys(extraHeaders).length > 0) {
        await send('Network.setExtraHTTPHeaders', { headers: extraHeaders }).catch(() => {})
      }
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})

      // ⚠⚠ 核心：Request 阶段拦下回调，code 保持未消费，由 Node 带 guid 换唯一那一次
      fetchArmed = await send('Fetch.enable', {
        patterns: [{ urlPattern: pattern, requestStage: 'Request' }],
      })
        .then(() => true)
        .catch(() => false)

      await send('Page.navigate', { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error('登录已取消')

        if (hit) {
          let body = ''
          if (hit.via === 'network' && fallbackRequestId) {
            for (let i = 0; i < 10 && !body; i++) {
              try {
                const r = await send('Network.getResponseBody', { requestId: fallbackRequestId }, 5000)
                const raw = String(r?.body ?? '')
                body = r?.base64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw
              } catch {
                /* body 还没就绪 */
              }
              if (!body) await sleep(200)
            }
          }
          // 让合成的完成页有机会画出来再关窗
          if (settleMs > 0) await sleep(settleMs)
          return { url: hit.url, body, browser: browser.name, intercepted: hit.via === 'fetch' }
        }

        await sleep(120)
      }

      throw new Error(
        `等了 ${Math.round(timeoutMs / 1000)} 秒还没完成扫码授权。` +
          (fetchArmed ? '' : '（提示：这个浏览器不接受 CDP 请求拦截，换一个 Chromium 内核浏览器再试）') +
          '可以重新点一次登录。',
      )
    } finally {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('close', failPending)
      failPending()
      try {
        ws.close()
      } catch {
        /* 已关闭 */
      }
    }
  } finally {
    cleanup()
  }
}

// ── 昵称 / 头像（profile.mjs 压平）────────────────────────────────────────
//
// ⚠ 实测：`marvis_get_user_info` 只认**签名 POST**（businessHeaders 形状），
//   且身份放 body 的 userInfo 里，不带 Ual-Access-Access-Token（带了反而 500）。
//   拿不到就返回 null —— 绝不编造账号名（QQ 号拿不到，Marvis 只用 openid）。

const USER_INFO_URL = `${BASE}/marvis_client/marvis_get_user_info`

/** `1` / `2` / `QC` / `WX` → 接口 body 里的 `loginType` */
function rawLoginType(v) {
  const s = String(v ?? '').toUpperCase()
  return s === '2' || s === 'WX' || s === 'WXAPP' ? 'WX' : 'QC'
}

/** `1` / `QC` → QQ；`2` / `WX` → 微信 */
function platformLabel(loginType) {
  const s = String(loginType ?? '').toUpperCase()
  return s === '2' || s === 'WX' || s === 'WXAPP' ? '微信' : 'QQ'
}

/** 卡片上显示的账号名：`QQ·昵称` / `微信·昵称`；没有昵称返回空串（宿主回退供应商名） */
function accountLabel(nickname, loginType) {
  const name = String(nickname ?? '').trim()
  return name ? `${platformLabel(loginType)}·${name}` : ''
}

/** 取当前账号的昵称和头像；拿不到返回 null，绝不阻塞登录 */
async function fetchUserProfile(acct, opts = {}) {
  const openid = String(acct?.openid ?? '')
  const accessToken = String(acct?.accessToken ?? '')
  const guid = String(acct?.guid ?? '')
  if (!openid || !accessToken || !guid) return null

  const body = JSON.stringify({
    userInfo: {
      openId: openid,
      accessToken,
      refreshToken: String(acct?.refreshToken ?? ''),
      loginType: rawLoginType(opts.loginType ?? acct?.loginType),
      guid,
    },
  })
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  const signature = ualSignature(body, timestamp, nonce)

  /** @type {Response} */
  let res
  try {
    res = await fetch(USER_INFO_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Accept: 'application/json',
        'Ual-Access-Businessid': BUSINESS_ID,
        'Ual-Access-Timestamp': timestamp,
        'Ual-Access-Nonce': nonce,
        'Ual-Access-Signature': signature,
      },
      body,
      signal: opts.signal ?? AbortSignal.timeout(10_000),
    })
  } catch {
    return null
  }

  /** @type {any} */
  let json
  try {
    json = await res.json()
  } catch {
    return null
  }
  if (json?.ret !== 0 || !json?.nick_name) return null
  const nickname = safeDecode(json.nick_name).trim()
  if (!nickname) return null
  const avatar = json.head_img_url ? safeDecode(json.head_img_url) : ''
  return { nickname, ...(avatar ? { avatar } : {}) }
}

/** 补昵称/头像：拿不到就用原值，绝不阻塞登录 */
async function withProfile(acct, loginType, deps) {
  try {
    const profile = await deps.fetchUserProfile(acct, { loginType })
    if (!profile) return acct
    return { ...acct, nickname: profile.nickname || acct.nickname, avatar: profile.avatar || acct.avatar }
  } catch {
    return acct
  }
}

// ── 续期（refresh.mjs 压平）────────────────────────────────────────────────
//
// ⚠⚠ 上游有两个长得像续期的端点，只有一个能用（2026-11-07 实测）：
//   ✅ `POST /marvis_client_login/marvis_refresh_token` —— 官方客户端走的就是它，
//      `code:0` 时 **access_token 不变、只重置有效期**。
//   ❌ `GET /v3/marvis_refresh_token?refresh_token=…` —— 恒 -109，0.2.13 及以前
//      调的是它，续期从来没成功过（「微信被踢」的根因）。
// ⚠ body 的 loginType 恒为字符串 `"Marvis"` —— **不是** `Ual-Access-Login-Type` 的 1/2！
// ⚠ `refresh_token` 可能回**空串**（微信实测）：「这次没给新值」不是「清空」——
//   必须回退旧值，否则下次短路永不续期。
// ⚠ 只有 -107 / -101 才算「登录态真的不能用了」；-109（参数）/-7（签名）/-5（缺头）
//   是插件自身的问题 —— 标成登录失效会把好账号打成「需要重新登录」，比不续期更糟。
// ⚠ 并发串行由 aggregate 的 `gatedRenew`（凭据身份键控去重闸，AGENTS §6）提供，
//   同账号共享一次在途请求 —— 本层不再重复加锁（参考的 refresh-lock 在 hub 里由载体承担）。

/** 续期端点（官方客户端同款；❌ /v3/marvis_refresh_token 那个恒 -109） */
const REFRESH_URL = `${BASE}/marvis_client_login/marvis_refresh_token`
/** 「登录态真的不能用了」的业务码；其余错误是插件自身的问题，不摘号 */
const FATAL_REFRESH_CODES = new Set([-107, -101])

/**
 * 到期判定（与 autoclaw 同款语义）：
 *   过期 → true（renewSoft 用 refresh 自愈）；无到期字段 → 未知当可用，
 *   交给 chat 的 401 硬续期自愈（无到期字段时）。
 */
function credentialExpired(credential) {
  let acct = acctOf(credential)
  if (acct === undefined && typeof credential?.key === 'string') {
    try {
      acct = parseCredential(credential.key)
    } catch {
      acct = undefined
    }
  }
  if (acct === undefined) return true
  const raw = credential?.expires_at ?? credential?.expires
  const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN
  if (!Number.isFinite(ms)) return false
  return ms <= Date.now()
}

/**
 * 续期（gatedRenew 契约）：`refresh(credential, persist)` → **合并后的完整凭据**。
 *
 * ⚠⚠ 轮换出的新 refresh_token 只有落槽才算活 —— 返回值经 aggregate 的 saveAuth
 *   落回账号槽（autoclaw 真机教训：只在本地续期不落槽 =「续期成功、账号照样死」）。
 *   `persist` 只更新内存缓存。
 */
async function refreshMarvis(credential, persist) {
  const acct = acctOf(credential)
  if (acct === undefined) throw new Error('未登录：Marvis 凭据不完整')
  const refreshToken = String(credential?.refreshToken ?? credential?.refresh ?? '')
  if (!refreshToken) {
    throw new Error('Marvis refresh_token 为空，无法续期（请重新登录一次）')
  }

  const body = JSON.stringify({
    userInfo: {
      openId: acct.openid,
      refreshToken,
      accessToken: acct.accessToken,
      // ⚠ 恒为 "Marvis" —— 不是 Ual-Access-Login-Type 的 "1"/"2"（写错就续不上）
      loginType: 'Marvis',
    },
  })

  /** @type {Response} */
  let res
  try {
    res = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: businessHeaders(acct, { query: body, method: 'POST' }),
      body,
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    throw new Error(`续期请求发不出去：${err?.message ?? err}`)
  }

  const text = await res.text()
  /** @type {any} */
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`续期接口返回的不是 JSON（${res.status}）：${text.slice(0, 200)}`)
  }

  const info = json?.user_info ?? json?.data ?? null
  const biz = Number(json?.code ?? 0)
  const access = String(info?.access_token ?? info?.accessToken ?? '')
  if (!access || biz !== 0) {
    const err = new Error(`续期失败（code=${json?.code ?? '?'}）：${json?.msg ?? text.slice(0, 200)}`)
    // ⚠ 只有「参数过了、会话/token 校验失败」才算登录失效
    if (FATAL_REFRESH_CODES.has(biz)) err.signIn = 'expired'
    throw err
  }

  // ⚠ 空串是「这次没给新值」—— 回退旧值，否则下次短路永不续期
  const nextRefresh = String(info?.refresh_token ?? info?.refreshToken ?? '') || refreshToken
  // 实测 access_token 不变、只重置有效期 —— expires 走 expiresAtOf 三分支
  const expiresAt = expiresAtOf(info, { fallbackMs: ttlFor(credential?.loginType) })

  // 顺手补昵称：老账号升级后卡片上还是一串 key，续期就能变成 QQ/微信昵称。拿不到不阻塞。
  let profile = null
  try {
    profile = await fetchUserProfile({ ...acct, accessToken: access, refreshToken: nextRefresh }, {})
  } catch {
    /* 昵称拿不到不影响续期 */
  }

  const merged = {
    ...credential,
    accessToken: access,
    refreshToken: nextRefresh,
    expires_at: expiresAt,
    ...(profile?.nickname ? { nickname: accountLabel(profile.nickname, credential?.loginType) } : {}),
    ...(profile?.avatar ? { avatar: profile.avatar } : {}),
  }
  persist?.({ accessToken: access, refreshToken: nextRefresh, expires_at: expiresAt })
  return merged
}

// ── 登录载体（beginLogin）────────────────────────────────────────────────
//
// hub 契约：beginLogin(openBrowser, { arg }) 立刻返回
//   `{ url, opened: true, instructions, result }`。
// `arg` 来自 loginMethods 条目（'QC' | 'WX'）—— aggregate 的
// buildOne 把它传进来，多入口才能区分点了哪个。
// 重活全部在 `result` 里（deferred 起步：连 findBrowser 的注册表扫描都不挡返回）。
// ⚠ `opened: true` 是必须的：没它宿主会拿 `url` 再开一个系统默认浏览器窗口。

/** 两条登录路（oauth 入口） */
const LOGIN_METHODS = [
  { label: 'QQ 登录（隔离浏览器窗口）', arg: 'QC' },
  { label: '微信登录（隔离浏览器窗口）', arg: 'WX' },
]

const LOGIN_INSTRUCTIONS = {
  QC:
    '1) 会打开一个**独立的**浏览器窗口（不碰你日常浏览器）\n' +
    '2) 用你的 QQ 登录并确认授权\n' +
    '3) 授权完成后窗口会自己关掉，回到 magpie 即可',
  WX:
    '1) 会打开一个**独立的**浏览器窗口（不碰你日常浏览器）\n' +
    '2) 用微信扫码并确认\n' +
    '3) 授权完成后窗口会自己关掉，回到 magpie 即可',
}

/** deferred：fn 的重活推到宏任务里跑，beginLogin 不等它 */
function deferred(fn) {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      fn().then(resolve, reject)
    }, 0)
  })
}

/**
 * 内部账号 → hub 凭据（**扁平**形状）：
 * aggregate 会把它 spread 进账号槽，chat/usage 的 acctOf 直接读
 * openid/accessToken/guid/loginType 四件套；`expires_at`（毫秒数字）由
 * aggregate 的 expiresMsOf 认，转成槽上的 `expires`。
 * ⚠ nickname 带登录方式前缀（`QQ·昵称`）—— accountId 用它，卡片名自解释。
 */
function loginCredential(acct, loginTypeKey) {
  const label = accountLabel(acct.nickname, loginTypeKey)
  const accessToken = String(acct.accessToken)
  const refreshToken = acct.refreshToken ? String(acct.refreshToken) : ''
  return {
    // ⚠️ 宿主契约：登录结果必须是 { type:'success', access, refresh }。
    //    magpie 的 keptAs() 只认带 refresh（或 key）的成功结果，否则报
    //    「sign-in gave nothing to keep」；没有 access 字符串也一样被丢。
    type: 'success',
    access: accessToken,
    refresh: refreshToken,
    // 渠道自己读的四件套：magpie 存 oauth 时把 access/refresh 之外的字段
    // 原样留下（save 的 ...extra），所以这些字段能回到 chat/usage。
    openid: String(acct.openid),
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    guid: String(acct.guid ?? ''),
    loginType: String(acct.loginType ?? '1'),
    ...(label ? { nickname: label } : {}),
    ...(acct.avatar ? { avatar: acct.avatar } : {}),
    expires_at: Number(acct.expiresAt) || Date.now() + ttlFor(acct.loginType),
  }
}

/** QQ / 微信 OAuth 流（隔离浏览器 + CDP 拦回调 + guid 绑定换取） */
function oauthLoginFlow(loginType, deps) {
  // ⚠ 每个账号一个独立虚拟 guid，而不是共用同一台本机设备 —— 否则新号登录会把旧号顶掉
  const guid = newDeviceGuid()
  const url = authorizeUrl(loginType, guid)
  // 用 QQ/微信 回传的 state 关联这次登录与 guid（WX 的 state 本身就是 guid）
  const state = stateOfUrl(url) || guid
  pendingDevices.remember(state, guid)

  const result = deferred(async () => {
    try {
      const browser = deps.findBrowser()
      if (!browser) {
        throw new Error(
          '没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。' +
            '请装一个再试。',
        )
      }

      // 起隔离浏览器 → 在**请求阶段**拦下回调（请求不出网，code 不会被消费）
      const { url: callbackUrl, body, intercepted } = await deps.openIsolatedLogin({
        browser,
        url,
        match: CALLBACK,
        pattern: CALLBACK_PATTERN,
        timeoutMs: 5 * 60_000,
      })

      // 取回这次登录专属的虚拟 guid
      const callbackState = stateOfUrl(callbackUrl)
      const virtualGuid = pendingDevices.take(callbackState) || (loginType === 'WX' ? callbackState : '')
      if (!virtualGuid) {
        throw new Error(
          '登录流程已失效（找不到这次登录的设备标识）。请重新点一次登录。',
        )
      }

      /** @type {any} */
      let acct
      try {
        // ⚠ guid 必须是**这次登录生成的那个**：token 会绑定到它
        acct = await deps.parseCallback(callbackUrl, body, { loginType, guid: virtualGuid })
        acct = await withProfile({ ...acct, guid: virtualGuid }, loginType, deps)
      } catch (err) {
        const msg = String(err?.message ?? err)
        // -109 = 参数检查没过（不该再出现；出现就是真 bug，别让用户误判成 code 过期）
        const paramHint = /-109|RC_PARAMS_INVALID/.test(msg) ? PARAM_HINT : ''
        throw new Error(msg + paramHint + (intercepted ? '' : NOT_INTERCEPTED_HINT))
      }
      return loginCredential(
        { ...acct, guid: virtualGuid, loginType: acct.loginType ?? LOGIN_TYPE[loginType] ?? '1' },
        loginType,
      )
    } finally {
      // 失败回滚：清掉这次登录的临时映射（成功路径上面已 take，二次 take 是空操作）
      pendingDevices.take(state)
    }
  })

  return { url, opened: true, instructions: LOGIN_INSTRUCTIONS[loginType], result }
}

/**
 * 渠道登录入口。
 * @param {{ arg?: 'QC'|'WX', _deps?: object }} [opts]
 *   `_deps` 是离线测试的注入缝（stub 掉浏览器/换取），生产不传。
 */
function beginLogin(opts = {}) {
  const arg = opts.arg ?? 'QC'
  const deps = {
    openIsolatedLogin,
    findBrowser,
    parseCallback,
    fetchUserProfile,
    ...opts._deps,
  }
  return oauthLoginFlow(arg === 'WX' ? 'WX' : 'QC', deps)
}

// ── 渠道对象 ───────────────────────────────────────────────────────────────

export const marvisChannel = {
  id: 'marvis',
  displayName: DISPLAY_NAME,

  // ⚠️ 没有 apiAuth 粘贴入口：按 deepseek-harness-codearts 的 marvis 形态，
  //    登录只走 QQ / 微信 OAuth，不留手工粘贴兜底。
  //    凭据由 beginLogin 换回后写进账号槽，chat/usage 直接读槽上的四件套。

  fallbackModels: fallbackModels(),
  /**
   * 到期判定：过期 → true（renewSoft 用 refresh 自愈）；无到期字段 →
   * 未知当可用，交给 chat 的 401 硬续期。
   */
  expired: credentialExpired,

  /** 续期（gatedRenew 契约）：refresh(credential, persist) → 合并后的完整凭据 */
  refresh: refreshMarvis,
  catalog,

  /**
   * 浏览器 OAuth（QQ / 微信）—— 两条登录路，
   * `loginMethods` 的 `arg` 区分入口（aggregate 的 buildOne 透传）。
   * 没有粘贴入口：凭据只能由这些登录路换取。
   */
  beginLogin: (openBrowser, opts = {}) => beginLogin(opts),
  loginMethods: LOGIN_METHODS,

  /**
   * chat 的凭据就是账号槽对象（beginLogin 换回的四件套 + refreshToken）。
   * 没有粘贴入口，所以这里不再读 `credential.key`。
   *
   * ⚠ 契约：**返回 Response，不抛**（抛错会让 magpie 拿不到 headers → 502 undefined）。
   */
  chat: async (credential, request) => {
    let acct
    try {
      acct = acctOf(credential) ?? parseCredentialRaw(credential)
    } catch (err) {
      return errorResponse(401, 'sign_in_expired', `Marvis 凭据不可用：${err?.message ?? err}`, {
        'X-Magpie-Sign-In': 'expired',
      })
    }
    // ⚠ 契约：chat() **绝不抛**。抛了 magpie 拿不到 headers → 502 `undefined is not an object`。
    try {
      return await chat(acct, request, {
        // 401 硬续期按完整凭据走 renew（键控去重闸认 refreshToken）
        renewTarget: credential !== null && typeof credential === 'object' ? credential : acct,
      })
    } catch (err) {
      return errorResponse(400, 'bad_request', `Marvis 请求被拒：${err?.message ?? err}`)
    }
  },

  usage: async (credential) => {
    try {
      const acct = acctOf(credential) ?? parseCredentialRaw(credential)
      return await walletWindows(acct)
    } catch (err) {
      return [{ name: '令牌用量', display: `Marvis 凭据不可用：${err?.message ?? err}` }]
    }
  },

  /** Marvis 没有签到端点 → inactive（绝不用 failed，会把卡片涂红） */
  checkin: () => ({ outcome: 'inactive' }),
}

/** 兜底：调用方给的已经是对象形态（内部测试用） */
function parseCredentialRaw(value) {
  const acct = acctOf(value)
  if (acct === undefined) throw new Error('未登录：Marvis 凭据不完整')
  return acct
}

// 供单测使用（非渠道契约的一部分）
export {
  TABLE as MARVIS_TABLE,
  DEFAULT_OUTPUT as MARVIS_DEFAULT_OUTPUT,
  canonicalModelId as marvisCanonicalModelId,
  fallbackModels as marvisFallbackModels,
  llmHeaders as marvisLlmHeaders,
  businessHeaders as marvisBusinessHeaders,
  ualSignature as marvisUalSignature,
  normalizeTools as marvisNormalizeTools,
  withObjectType as marvisWithObjectType,
  sanitizeChatBody as marvisSanitizeChatBody,
  rewriteIdentityMessages as marvisRewriteIdentityMessages,
  dropEmptyTools as marvisDropEmptyTools,
  mintUskey as marvisMintUskey,
  marvisErrorBodyOf as marvisErrorBodyOf,
  marvisBusinessCode as marvisBusinessCode,
  isTransientMarvisInvalidParameter as marvisIsTransientInvalidParameter,
  CHAT_URL as MARVIS_CHAT_URL,
  WALLET_URL as MARVIS_WALLET_URL,
  BASE as MARVIS_BASE,
  // 登录栈（供单测；非渠道契约）
  LOGIN_METHODS as MARVIS_LOGIN_METHODS,
  loginCredential as marvisLoginCredential,
  acctOf as marvisAcctOf,
  authorizeUrl as marvisAuthorizeUrl,
  extractCode as marvisExtractCode,
  parseCallback as marvisParseCallback,
  parseSetCookies as marvisParseSetCookies,
  accountFromCookies as marvisAccountFromCookies,
  expiresAtOf as marvisExpiresAtOf,
  ttlFor as marvisTtlFor,
  newDeviceGuid as marvisNewDeviceGuid,
  createDeviceRegistry as marvisDeviceRegistry,
  stateOfUrl as marvisStateOfUrl,
  isCallbackUrl as marvisIsCallbackUrl,
  browserCandidates as marvisBrowserCandidates,
  accountLabel as marvisAccountLabel,
  pendingDevices as marvisPendingDevices,
  refreshMarvis as marvisRefresh,
  credentialExpired as marvisCredentialExpired,
}
