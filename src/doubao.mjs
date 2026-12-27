/**
 * 豆包（Doubao，字节跳动）渠道 —— 移植自 codearts `src/doubao*.ts`，
 * 按 magpie-providers-hub 的 hub 渠道契约重写。
 *
 * ## 鉴权
 * cookie 鉴权（`sessionid` / `sid_tt` / `ttwid`…），无 Bearer。粘贴会话 Cookie 登录；
 * 无法程序化续期，Cookie 过期只能重新粘贴。
 *
 * ## 设备身份
 * 签到/对话 query 带 `device_id` / `web_id` / `tea_uuid`（19 位数字），由 `accountKey`
 * （= sessionid）**确定性派生**（每账号一套，规避「同设备每天一次」配额）。
 *
 * ## 四条腿
 * - 对话 `POST /chat/completion`：ByteDance 三行帧（`id:` / `event:` / `data:`），非标准 SSE；
 *   正文在 `block_type===10000`，思考挂在 `10040` 父块下。
 * - 目录 `POST /alice/slot/action_bar_v3/brief_list`（`bot_id`）。
 * - 额度 `POST /alice/commerce/sale/subscription/overview/`（`product_line: membership`）。
 * - 签到 `POST /alice/ug/campaign/landing/{get,checkin}`（query 带 `a_bogus`，签名在
 *   `node:vm` 沙箱里跑随包内置官方 SDK）。
 *
 * 工具调用走**提示词模拟**（见 `src/doubao-tools.mjs`）——豆包无 function-calling 通道。
 *
 * @module src/doubao.mjs
 */

import { createHash } from 'node:crypto'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expiryBandedWindows } from './shared.mjs'
import {
  buildDoubaoToolContract,
  doubaoFlattenContent,
  parseDoubaoToolReply,
} from './doubao-tools.mjs'

const CHANNEL_ID = 'doubao'
const DISPLAY_NAME = '豆包（Doubao）'

const DOUBAO_BASE_URL = 'https://www.doubao.com'
const CHAT_PATH = '/chat/completion'
const BRIEF_LIST_PATH = '/alice/slot/action_bar_v3/brief_list'
const OVERVIEW_PATH = '/alice/commerce/sale/subscription/overview/'
const CHECKIN_PATH = '/alice/ug/campaign/landing/checkin'
const CHECKIN_STATUS_PATH = '/alice/ug/campaign/landing/get'

const DOUBAO_BOT_ID = '7338286299411103781'
const DOUBAO_CLIENT_VERSION = '2.31.4'
const DOUBAO_RUNTIME_VERSION = '3.39.0'
const DOUBAO_CHROMIUM_VERSION = '147.0.7727.149'
const DOUBAO_CAMPAIGN_GROUP_CODE = 'pc_incentive_task_mvp_v3'

const DOUBAO_WEB_USER_AGENT
  = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const REQUEST_TIMEOUT_MS = 20_000
const CATALOG_TTL_MS = 300_000
const SESSION_EXPIRED_CODE = 710012001
const CHECKIN_INACTIVE_CODE = 710010702
const CONTEXT_WINDOW_FALLBACK = 128_000

/** 内置 bdms SDK（sha256 钉扎；升级 SDK 时同步改文件名与常量）。 */
const SDK_FILE = 'doubao-bdms-sdk.173db50026.js'
const DOUBAO_BDMS_SDK_SHA256 = '4be42e52f0b691d74b14dac00d305e95aadd4f4dba5f305dcbf14ed8ec33b32d'
const SDK_URL = new URL(`./assets/${SDK_FILE}`, import.meta.url)
const SDK_INIT_TIMEOUT_MS = 20_000

const fail = (message, status = 502) =>
  Response.json({ error: { type: 'provider_error', message } }, { status })

// ── 凭据 ────────────────────────────────────────────────────────────────

/** 从 cURL 命令里抽 cookie 串（`-H 'cookie: …'` 或 `-b '…'` / `--cookie '…'`）。 */
function cookieFromCurl(text) {
  const header = text.match(/-H\s*(['"])cookie:\s*([^'"]+)\1/i)
  if (header?.[2] !== undefined) return header[2]
  const flag = text.match(/(?:-b|--cookie)\s*(['"])([^'"]+)\1/i)
  if (flag?.[2] !== undefined) return flag[2]
  const bare = text.match(/-H\s*cookie:\s*([^'"]+?)(?:\s+-H|\s*$)/i)
  return bare?.[1]
}

/** 把任意形态的粘贴内容归一成 `a=1; b=2`（取不出任何 pair / 超 8KB 时返回空串）。 */
export function normalizePastedCookie(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if (text.length === 0) return ''
  if (/curl|wget/i.test(text.slice(0, 40)) && /-H|--cookie|-b\s/.test(text)) {
    text = cookieFromCurl(text) ?? text
  }
  text = text.replace(/^\s*cookie\s*:\s*/i, '').replace(/\r?\n/g, ' ')
  const pairs = text.split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.length > 0 && pair.indexOf('=') > 0 && !/^(curl|wget)$/i.test(pair))
  const joined = pairs.join('; ')
  if (joined.length > 8_192) return ''
  return joined
}

/** 从 cookie 头里取 `sessionid` 的值（账号稳定标识）。 */
export function sessionIdFromCookie(cookie) {
  if (typeof cookie !== 'string' || cookie.length === 0) return undefined
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    if (pair.slice(0, eq).trim() !== 'sessionid') continue
    const value = pair.slice(eq + 1).trim()
    return value.length > 0 ? value : undefined
  }
  return undefined
}

/** SHA-256 确定性伪随机流；输入 (seed, salt) 永远产生相同输出序列。 */
function seededStream(seed, salt, nbytes) {
  const prefix = `${salt}:${seed}`
  const result = []
  let counter = 0
  while (result.length < nbytes) {
    const counterBuf = new Uint8Array(4)
    counterBuf[0] = (counter >> 24) & 0xFF
    counterBuf[1] = (counter >> 16) & 0xFF
    counterBuf[2] = (counter >> 8) & 0xFF
    counterBuf[3] = counter & 0xFF
    const h = createHash('sha256')
    h.update(prefix, 'utf8')
    h.update(counterBuf)
    for (const b of h.digest()) {
      result.push(b)
      if (result.length >= nbytes) break
    }
    counter++
  }
  return result.slice(0, nbytes)
}

function seededDigits(n, seed, salt) {
  return seededStream(seed, salt, n).map((b) => (b % 10).toString()).join('')
}

/** 账号的设备身份（19 位数字，每账号一套，确定性派生）。 */
export function doubaoDerivedDeviceIdentity(accountKey) {
  return {
    deviceId: seededDigits(19, accountKey, 'dbdev'),
    webId: seededDigits(19, accountKey, 'dbweb'),
    teaUuid: seededDigits(19, accountKey, 'dbtea'),
  }
}

function isRegisteredDeviceShape(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  return /^\d{15,21}$/.test(value)
}

export function doubaoDeviceIdentityOf(credential) {
  const seed = typeof credential?.accountKey === 'string' && credential.accountKey.length > 0
    ? credential.accountKey
    : (sessionIdFromCookie(credential?.cookie) ?? 'doubao-anon')
  const derived = doubaoDerivedDeviceIdentity(seed)
  return {
    deviceId: isRegisteredDeviceShape(credential?.deviceId) ? credential.deviceId : derived.deviceId,
    webId: isRegisteredDeviceShape(credential?.webId) ? credential.webId : derived.webId,
    teaUuid: derived.teaUuid,
  }
}

function cookieOf(credential) {
  if (typeof credential?.cookie === 'string') return credential.cookie.trim()
  if (typeof credential?.key === 'string') return credential.key.trim()
  return ''
}

// ── query / headers ─────────────────────────────────────────────────────

/** 签到公共 query（`a_bogus` 由签名另算）。aid=497858。 */
export function doubaoCheckinQuery(credential) {
  const { deviceId, webId, teaUuid } = doubaoDeviceIdentityOf(credential)
  return [
    'version_code=20800',
    'language=zh',
    'device_platform=web',
    'doubao_device_platform=web',
    'aid=497858',
    'real_aid=497858',
    'pkg_type=release_version',
    `device_id=${encodeURIComponent(deviceId)}`,
    `web_id=${encodeURIComponent(webId)}`,
    `tea_uuid=${encodeURIComponent(teaUuid)}`,
    'region=CN',
    'sys_region=CN',
    'samantha_web=1',
    'web_platform=desktop',
    'use-olympus-account=1',
  ].filter((s) => s.length > 0).join('&')
}

/** 对话/目录公共 query。aid=582478，`fp` 恒 `verify_<device_id>`。 */
export function doubaoQuery(credential) {
  const { deviceId, webId, teaUuid } = doubaoDeviceIdentityOf(credential)
  const params = {
    aid: '582478',
    real_aid: '582478',
    version_code: '20800',
    pc_version: DOUBAO_CLIENT_VERSION,
    device_id: deviceId,
    tea_uuid: teaUuid,
    web_id: webId,
    fp: 'verify_' + deviceId,
    chromium_version: DOUBAO_CHROMIUM_VERSION,
    runtime_version: DOUBAO_RUNTIME_VERSION,
    channel: 'win',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    tz_name: 'Asia/Shanghai',
    pkg_type: 'release_version',
    client_platform: 'pc_client',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    web_platform: 'desktop',
    samantha_web: '1',
    'use-olympus-account': '1',
    web_tab_id: '00000000-0000-4000-8000-000000000000',
  }
  return new URLSearchParams(params).toString()
}

/** 客户端形态请求头：Referer `chrome://doubao-chat/`、UA 带 `SamanthaDoubao/<ver>`、`agw-js-conv: str`。 */
export function doubaoHeaders(cookie, extra = {}) {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'
      + DOUBAO_CHROMIUM_VERSION + ' Safari/537.36 SamanthaDoubao/' + DOUBAO_CLIENT_VERSION,
    Referer: 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'agw-js-conv': 'str',
    cookie,
    ...extra,
  }
}

// ── ByteDance 三行帧解析 ────────────────────────────────────────────────

/** 逐帧解析 `id:` / `event:` / `data:` + 空行的变体流（纯函数）。 */
export function parseDoubaoFrames(raw) {
  const out = []
  let event = ''
  let dataLines = []
  const flush = () => {
    if (event.length === 0 && dataLines.length === 0) return
    out.push({ event, data: dataLines.join('\n') })
    event = ''
    dataLines = []
  }
  for (const rawLine of String(raw ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') { flush(); continue }
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  flush()
  return out
}

/** 从一帧里抽业务错误码（流内错误也在 200 响应里）。也认 `error_code` / `error_msg`。 */
export function doubaoStreamErrorOf(data) {
  let parsed
  try { parsed = JSON.parse(data) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const code = typeof parsed.code === 'number' ? parsed.code
    : typeof parsed.error_code === 'number' ? parsed.error_code : 0
  if (code === 0) return undefined
  const message = typeof parsed.message === 'string' ? parsed.message
    : typeof parsed.msg === 'string' ? parsed.msg
      : typeof parsed.error_msg === 'string' ? parsed.error_msg : ''
  return { code, message: message.length > 0 ? message : 'code ' + code }
}

/**
 * 上游把业务错误放在 **HTTP 200 的裸 JSON** 里，而不是三行帧，例如：
 *
 *   {"code":710012023,"msg":"系统错误","error":{"code":710012023,...}}
 *   {"data":null,"code":710010202,"msg":"系统错误","message":"common invalid param",...}
 *
 * 这种响应里没有 `data:` / `event:` 行，`parseDoubaoFrames` 会切成 0 帧，
 * chat 于是当成「空回答」返回 200 —— 用户看到空回复而不是错误（真机用过期 Cookie 实测踩到）。
 *
 * 只在「整段正文是单个 JSON 对象、且没有任何帧行」时才认，避免把正常 SSE 误判。
 */
export function doubaoBareErrorOf(raw) {
  const text = String(raw ?? '').trim()
  if (text === '' || !text.startsWith('{')) return undefined
  if (/^(?:event|data)\s*:/m.test(text)) return undefined
  let parsed
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const nested = typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined
  const code = typeof parsed.code === 'number' ? parsed.code
    : typeof nested?.code === 'number' ? nested.code : 0
  if (code === 0) return undefined
  const message = [parsed.message, parsed.msg, nested?.message]
    .find((value) => typeof value === 'string' && value.length > 0) ?? ''
  return { code, message }
}

function contentBlocksOf(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) contentBlocksOf(item, out)
    return out
  }
  if (typeof value !== 'object' || value === null) return out
  if (value.block_type === 10000 || value.block_type === 10040) {
    out.push(value)
    return out
  }
  for (const child of Object.values(value)) contentBlocksOf(child, out)
  return out
}

function blockIdOf(value) {
  if ((typeof value === 'string' || typeof value === 'number') && String(value) !== '' && String(value) !== '0') return String(value)
  return undefined
}

/**
 * 逐帧累积正文/思考（owner-aware）。移植自 codearts `DoubaoTextTracker` 的核心语义：
 * `10000` 是正文，挂在 `10040` 父块下的 `10000` 是思考；ID 块按前缀去重，快照重复不翻倍。
 */
export class DoubaoTextTracker {
  constructor() {
    this.modelChoice = undefined
    this.thinkingHeaders = new Set()
    this.owners = new Map()
    this.upstreamText = new Map()
    this.answer = ''
    this.reasoning = ''
    this.hasAnswer = false
    this.hasReasoning = false
    this.currentKind = 'text'
    this.currentId = undefined
  }

  pushBlocks(blocks, snapshot) {
    for (const block of blocks) {
      if (block.block_type === 10040) {
        const id = blockIdOf(block.block_id)
        if (id !== undefined) this.thinkingHeaders.add(id)
      }
    }
    for (const block of blocks) {
      if (block.block_type !== 10000) continue
      const id = blockIdOf(block.block_id)
      const parentId = blockIdOf(block.parent_id)
      const previousOwner = id === undefined ? undefined : this.owners.get(id)
      const kind = parentId !== undefined && this.thinkingHeaders.has(parentId)
        ? 'reasoning'
        : (previousOwner ?? 'text')
      if (id !== undefined) this.owners.set(id, kind)
      const text = block.content?.text_block?.text
      if (typeof text !== 'string') continue
      if (text.length === 0) {
        if (id !== undefined && previousOwner === undefined) {
          this.currentKind = kind
          this.currentId = id
        }
        continue
      }
      let delta = text
      if (id !== undefined) {
        const previous = this.upstreamText.get(id) ?? ''
        if (text.startsWith(previous)) delta = text.slice(previous.length)
        else if (snapshot || previous.startsWith(text)) continue
      }
      if (delta.length === 0) continue
      this.currentKind = kind
      this.currentId = id
      this.append(kind, delta, id)
    }
  }

  append(kind, text, id) {
    if (text.length === 0) return
    if (kind === 'text') { this.answer += text; this.hasAnswer = true } else { this.reasoning += text; this.hasReasoning = true }
    if (id !== undefined) this.upstreamText.set(id, (this.upstreamText.get(id) ?? '') + text)
  }

  push(frame) {
    if (frame.event !== 'STREAM_MSG_NOTIFY' && frame.event !== 'FULL_MSG_NOTIFY'
      && frame.event !== 'STREAM_CHUNK' && frame.event !== 'CHUNK_DELTA') return
    let payload
    try { payload = JSON.parse(frame.data) } catch { return }
    if (typeof payload !== 'object' || payload === null) return
    if (frame.event === 'STREAM_MSG_NOTIFY' || frame.event === 'FULL_MSG_NOTIFY') {
      const message = typeof payload.message === 'object' && payload.message !== null ? payload.message : payload
      if (String(message.user_type) === '1' || message.role === 'user') return
      this.pushBlocks(contentBlocksOf(message.content ?? payload.content), true)
    } else if (frame.event === 'STREAM_CHUNK') {
      const operations = Array.isArray(payload.patch_op) ? payload.patch_op : []
      for (const op of operations) {
        if (typeof op !== 'object' || op === null) continue
        const choice = op.patch_value?.ext?.model_choice
        if (typeof choice === 'string' && choice.length > 0) this.modelChoice = choice
        if (String(op.patch_object) === '111') continue
        this.pushBlocks(contentBlocksOf(op.patch_value), false)
      }
    } else if (typeof payload.text === 'string' && payload.text.length > 0) {
      this.append(this.currentKind, payload.text, this.currentId)
    }
  }
}

// ── 兜底模型表（2026-11-22 真机抓包 15 条；仅远端目录失败时用）──────────────
export const DOUBAO_FALLBACK_MODELS = Object.freeze([
  { key: '0', name: '豆包 快速', modeId: '1', tags: [] },
  { key: '3', name: '豆包 专家', modeId: '1', tags: [] },
  { key: '9', name: '豆包 2.1 Auto', modeId: '3', tags: ['小额免费'] },
  { key: 'seed-lite-7b', name: '豆包 2.1 Lite', modeId: '3', tags: ['限时优惠 0.01x'] },
  { key: '5', name: '豆包 2.1 Pro', modeId: '3', tags: ['0.65x'] },
  { key: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', modeId: '3', tags: ['限时优惠 0.01x'], reasoning: { efforts: [{ id: '3', name: '低' }, { id: '4', name: '中' }, { id: '5', name: '高' }, { id: '6', name: '极高' }, { id: '7', name: '最高' }] } },
  { key: 'person-qwen4-max', name: 'Qwen 4 Max', modeId: '3', tags: ['新上线 0.47x'] },
  { key: 'person-kimi-k3-1-pro-261111', name: 'Kimi K3.1 Pro', modeId: '3', tags: ['0.95x'] },
  { key: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速', modeId: '3', tags: ['1.44x'] },
  { key: 'person-kimi-k3-261111', name: 'Kimi K3', modeId: '3', tags: ['1.48x'] },
  { key: 'person-glm-5-3-261111', name: 'GLM 5.3', modeId: '3', tags: ['0.80x'] },
  { key: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash', modeId: '3', tags: ['0.08x'] },
  { key: 'person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro', modeId: '3', tags: ['0.46x'] },
  { key: 'person-qwen3-8-max', name: 'Qwen 3.8 Max', modeId: '3', tags: ['0.74x'] },
  { key: 'person-qwen3-8-flash', name: 'Qwen 3.8 Flash', modeId: '3', tags: ['0.05x'] },
])

// ── 目录 ────────────────────────────────────────────────────────────────

function doubaoModeId(value) {
  return value === 1 || value === '1' ? '1' : value === 3 || value === '3' ? '3' : undefined
}

function doubaoTagList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = typeof item === 'string' ? item : (typeof item?.text === 'string' ? item.text : '')
    const trimmed = text.trim()
    if (trimmed.length > 0) out.push(trimmed)
  }
  return out
}

function doubaoReasoningEfforts(value) {
  const options = value?.option_list
  if (!Array.isArray(options)) return undefined
  const efforts = []
  const seen = new Set()
  for (const option of options) {
    if (typeof option !== 'object' || option === null) continue
    if ((typeof option.level !== 'number' && typeof option.level !== 'string') || typeof option.name !== 'string') continue
    const id = String(option.level)
    const name = option.name.trim()
    if (!/^\d+$/.test(id) || name.length === 0 || seen.has(id)) continue
    seen.add(id)
    efforts.push({ id, name })
  }
  return efforts.length === 0 ? undefined : { efforts }
}

function doubaoTotalWindowSize(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value.total_window_size
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.floor(parsed)
}

/**
 * 解析 `brief_list` 响应（嵌套树）→ 模型数组，按 `model_item_key` 去重。
 * 保留远端窗口、思考档位；模式号取菜单模式，冲突回落到对话模式。
 */
export function doubaoRemoteModels(payload) {
  const found = new Map()
  const visit = (node, menuMode, reasoningEnabled = false) => {
    if (Array.isArray(node)) { for (const item of node) visit(item, menuMode, reasoningEnabled); return }
    if (typeof node !== 'object' || node === null) return
    const mode = doubaoModeId(node.mode_id) ?? menuMode
    const enabled = typeof node.show_reasoning_effort === 'boolean' ? node.show_reasoning_effort : reasoningEnabled
    const key = node.model_item_key
    if ((typeof key === 'string' || typeof key === 'number') && key !== '') {
      const id = String(key)
      const rows = found.get(id) ?? []
      const itemId = typeof node.item_id === 'number' || typeof node.item_id === 'string' ? String(node.item_id) : ''
      rows.push({
        referenceOnly: Object.keys(node).every((f) => f === 'model_item_key' || f === 'item_id'),
        itemId: /^\d+$/.test(itemId) && Number.isSafeInteger(Number(itemId)) ? Number(itemId) : undefined,
        name: typeof node.name === 'string' ? node.name.trim() : '',
        tags: doubaoTagList(node.tag_list),
        menuMode: mode,
        defaultMode: doubaoModeId(node.default_mode),
        reasoning: enabled ? doubaoReasoningEfforts(node.reasoning_effort_config) : undefined,
        contextWindow: doubaoTotalWindowSize(node.model_extra_params),
      })
      found.set(id, rows)
    }
    for (const value of Object.values(node)) visit(value, mode, enabled)
  }
  visit(payload)
  return [...found].map(([key, rows]) => {
    const contextWindow = rows.find((row) => row.contextWindow !== undefined)?.contextWindow
    const menu = rows.filter((row) => row.menuMode !== undefined)
    const candidates = menu.length > 0 ? menu : rows
    const modeOf = (row) => row.menuMode ?? row.defaultMode ?? '1'
    const modes = new Set(candidates.filter((row) => row.menuMode !== undefined || row.defaultMode !== undefined).map(modeOf))
    const defaults = new Set(candidates.flatMap((row) => row.defaultMode === undefined ? [] : [row.defaultMode]))
    const preferred = defaults.size === 1 ? [...defaults][0] : undefined
    const modeId = preferred !== undefined && modes.has(preferred) ? preferred : modes.has('1') || !modes.has('3') ? '1' : '3'
    const chosen = candidates.filter((row) => modeOf(row) === modeId)
    const ids = new Set(chosen.flatMap((row) => row.itemId === undefined ? [] : [row.itemId]))
    const itemId = ids.size === 1 ? [...ids][0] : undefined
    const declarations = chosen.filter((row) => !row.referenceOnly)
    const reasoning = declarations[0]?.reasoning
    const sameEfforts = reasoning !== undefined && declarations.every((row) => JSON.stringify(row.reasoning) === JSON.stringify(reasoning))
    const display = [...chosen, ...rows]
    return {
      key,
      name: display.find((row) => row.name.length > 0)?.name ?? key,
      modeId,
      ...(itemId === undefined ? {} : { itemId }),
      tags: display.find((row) => row.tags.length > 0)?.tags ?? [],
      ...(sameEfforts ? { reasoning } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  })
}

/** 倍率标签归一：`0.65x` → `x0.65`，`限时优惠 0.01x` → `限时优惠 · x0.01`。 */
export function doubaoTagSuffix(tags) {
  const normalized = (Array.isArray(tags) ? tags : []).map((tag) => {
    const trimmed = String(tag).trim()
    const m = /^(.*?)\s*(\d+(?:\.\d+)?)\s*[×x]$/i.exec(trimmed)
    if (m === null) return trimmed
    const prefix = m[1].trim()
    const rate = `x${m[2]}`
    return prefix.length > 0 ? `${prefix} · ${rate}` : rate
  }).filter((tag) => tag.length > 0)
  return normalized.length > 0 ? normalized.join(' · ') : undefined
}

function variantsOfReasoning(reasoning) {
  if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return undefined
  const variants = {}
  for (const effort of reasoning.efforts) variants[effort.id] = { reasoning_effort: effort.id }
  return variants
}

function defaultEffortOf(reasoning) {
  if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return undefined
  const ids = reasoning.efforts.map((e) => e.id)
  if (ids.includes('4')) return '4'
  return ids[0]
}

/** 上游模型 → magpie 模型对象（key 不含斜杠）。 */
export function doubaoModelEntry(remote) {
  const suffix = doubaoTagSuffix(remote.tags)
  const variants = variantsOfReasoning(remote.reasoning)
  const context = remote.contextWindow ?? CONTEXT_WINDOW_FALLBACK
  return {
    name: remote.name + (suffix === undefined ? '' : ' · ' + suffix),
    limit: { context },
    tool_call: true,
    ...(variants === undefined
      ? { variants: {} }
      : { reasoning: true, variants, defaultEffort: defaultEffortOf(remote.reasoning) }),
    modalities: { input: ['text'] },
    options: {},
    headers: {},
    status: 'active',
    release_date: '',
  }
}

export const fallbackModels = Object.fromEntries(
  DOUBAO_FALLBACK_MODELS.map((remote) => [remote.key, doubaoModelEntry(remote)]),
)

let remoteModelsCache = { cookie: null, at: 0, models: [] }
/** 仅测试：重置目录缓存。 */
export function resetDoubaoCatalogCache() { remoteModelsCache = { cookie: null, at: 0, models: [] } }

function remoteCatalog() {
  return remoteModelsCache.models.length > 0 ? remoteModelsCache.models : DOUBAO_FALLBACK_MODELS
}

async function catalog(credential) {
  const cookie = cookieOf(credential)
  if (cookie === '') return { ...fallbackModels }
  if (remoteModelsCache.models.length > 0 && remoteModelsCache.cookie === cookie
    && Date.now() - remoteModelsCache.at < CATALOG_TTL_MS) {
    return Object.fromEntries(remoteModelsCache.models.map((m) => [m.key, doubaoModelEntry(m)]))
  }
  try {
    const response = await fetch(`${DOUBAO_BASE_URL}${BRIEF_LIST_PATH}?${doubaoQuery(credential)}`, {
      method: 'POST',
      headers: doubaoHeaders(cookie, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ bot_id: DOUBAO_BOT_ID, language_code: 'zh' }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) return { ...fallbackModels }
    let envelope
    try { envelope = JSON.parse(await response.text()) } catch { return { ...fallbackModels } }
    if (envelope === undefined || (typeof envelope.code === 'number' && envelope.code !== 0)) return { ...fallbackModels }
    const models = doubaoRemoteModels(envelope.data)
    if (models.length === 0) return { ...fallbackModels }
    remoteModelsCache = { cookie, at: Date.now(), models }
    return Object.fromEntries(models.map((m) => [m.key, doubaoModelEntry(m)]))
  } catch {
    return { ...fallbackModels }
  }
}

// ── chat ────────────────────────────────────────────────────────────────

function messageTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return doubaoFlattenContent(content)
}

/** OpenAI messages → 上游 prompt（system、user/assistant、tool 全显式序列化）。 */
export function buildDoubaoPrompt(messages, tools) {
  const list = Array.isArray(messages) ? messages : []
  const parts = []
  const callNames = new Map()
  for (const message of list) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system') {
      const text = messageTextOf(message.content)
      if (text.length > 0) parts.push(text)
      continue
    }
    if (role === 'assistant') {
      const text = messageTextOf(message.content)
      if (text.length > 0) parts.push(' assistant: ' + text)
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const id = typeof call?.id === 'string' ? call.id : ''
          const name = typeof call?.function?.name === 'string' ? call.function.name : ''
          if (id.length > 0 && name.length > 0) callNames.set(id, name)
          const args = typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {})
          parts.push(` assistant: [tool call] ${name || '(unknown tool)'} ${args}`)
        }
      }
      continue
    }
    if (role === 'tool') {
      const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
      const name = callNames.get(id) ?? ''
      const body = messageTextOf(message.content)
      parts.push(` user: [tool result] ${name.length > 0 ? `${name}: ` : ''}${body}`)
      continue
    }
    const text = messageTextOf(message.content)
    if (text.length > 0) parts.push(' user: ' + text)
  }
  const contract = buildDoubaoToolContract(tools)
  if (contract.length > 0) parts.push(contract)
  return parts.join('\n').trim()
}

function resolveRemoteModel(model, catalogModels) {
  const found = catalogModels.find((m) => m.key === model)
  if (found !== undefined) return { ...found, synthesized: false }
  return { key: model, name: model, modeId: '1', tags: [], synthesized: true }
}

/** 构造上游对话请求体（v1：每请求新建会话）。 */
export function buildDoubaoChatBody(body, remote) {
  const prompt = buildDoubaoPrompt(body?.messages, body?.tools)
  const isTask = remote.modeId === '3'
  const modeId = isTask ? '3' : '1'
  const agentMode = isTask ? 1 : 2
  const conversationMode = isTask ? 2 : 1
  const requested = body?.reasoning_effort ?? body?.reasoning?.effort
  let reasoningEffort = '4'
  if (typeof requested === 'string' && requested.length > 0) {
    const efforts = remote.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.some((e) => e.id === requested)) reasoningEffort = requested
    else if (Array.isArray(efforts)) {
      const error = new Error('豆包：该模型未声明所选思考档位 ' + requested)
      error.status = 400
      throw error
    }
  }
  const fallbackItemId = isTask
    ? (remote.key === '5' || remote.key === '9' ? Number(remote.key) : 10001)
    : (remote.key === '3' || typeof requested === 'string' ? 3 : 0)
  const needDeepThink = remote.itemId ?? fallbackItemId
  const textBlock = {
    block_type: 10000,
    content: { text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
    block_id: 'blk_0',
    parent_id: '',
    meta_info: [],
    extra_info: {},
    append_fields: [],
  }
  return JSON.stringify({
    client_meta: {
      local_conversation_id: 'local_' + randomId(),
      conversation_id: '',
      bot_id: DOUBAO_BOT_ID,
      last_section_id: '',
      last_message_index: null,
    },
    messages: [{ local_message_id: 'msg_' + randomId(), content_block: [textBlock], message_status: 0 }],
    option: {
      agent_mode: agentMode,
      need_deep_think: needDeepThink,
      scene_type: 0,
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: { model_item_key: remote.key, reasoning_effort: reasoningEffort, mode_id: modeId },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_old_user: true,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      model_config: { model_item_key: remote.key, model_extra_params: {}, reasoning_effort: reasoningEffort },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: String(conversationMode),
        mode_id: modeId,
        model_item_key: remote.key,
        agent_mode: String(agentMode),
        reasoning_effort: reasoningEffort,
        provider_id: '',
      },
      conversation_mode: conversationMode,
      unique_key: 'uk_' + randomId(),
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      collection_id: '',
      is_finish: '1',
      conversation_init_option: '{"need_ack_conversation":true}',
      commerce_credit_config_enable: '0',
    },
  })
}

function randomId() {
  return createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 32)
}

function openAiSse(deltas, finishReason) {
  const frame = (payload) => `data: ${JSON.stringify(payload)}\n\n`
  let out = ''
  const created = Math.floor(Date.now() / 1000)
  for (const delta of deltas) {
    out += frame({ id: 'chatcmpl-doubao', object: 'chat.completion.chunk', created, model: CHANNEL_ID, choices: [{ index: 0, delta, finish_reason: null }] })
  }
  out += frame({ id: 'chatcmpl-doubao', object: 'chat.completion.chunk', created, model: CHANNEL_ID, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
  out += 'data: [DONE]\n\n'
  return out
}

async function chat(credential, { body, signal } = {}) {
  const cookie = cookieOf(credential)
  if (cookie === '') return fail('未登录：缺少豆包会话 Cookie（请粘贴 sessionid 等 Cookie）', 401)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  if (model === '') return fail('请求缺少 model', 400)

  const remote = resolveRemoteModel(model, remoteCatalog())
  let upstreamBody
  try {
    upstreamBody = buildDoubaoChatBody(body, remote)
  } catch (error) {
    return fail(error?.message ?? String(error), error?.status ?? 400)
  }

  let response
  try {
    response = await fetch(`${DOUBAO_BASE_URL}${CHAT_PATH}?${doubaoQuery(credential)}`, {
      method: 'POST',
      headers: doubaoHeaders(cookie, { 'Content-Type': 'application/json' }),
      body: upstreamBody,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    return fail(`连接豆包失败：${error?.message ?? error}`)
  }

  if (response.status === 401 || response.status === 403) {
    const headers = new Headers(response.headers)
    headers.set('x-magpie-sign-in', 'expired')
    return new Response(await response.text().catch(() => ''), { status: response.status, headers })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let reason = ''
    try {
      const parsed = JSON.parse(text)
      reason = typeof parsed?.msg === 'string' ? parsed.msg : typeof parsed?.message === 'string' ? parsed.message : ''
    } catch { /* 非 JSON */ }
    return fail(`豆包：上游返回 HTTP ${response.status}${reason.length > 0 ? `：${reason}` : ''}`, response.status === 429 ? 429 : 502)
  }

  const raw = await response.text()
  // 上游有时把业务错误直接放在 200 的裸 JSON 里（没有 data:/event: 帧）。不拦就会当成空回答。
  const bareError = doubaoBareErrorOf(raw)
  if (bareError !== undefined) {
    if (bareError.code === SESSION_EXPIRED_CODE) {
      return new Response(JSON.stringify({ error: { type: 'provider_error', message: '豆包登录已过期，请重新粘贴 Cookie' } }), {
        status: 401,
        headers: { 'content-type': 'application/json', 'x-magpie-sign-in': 'expired' },
      })
    }
    const detail = bareError.message.length > 0 ? `：${bareError.message}` : ''
    return fail(`豆包：上游错误 ${bareError.code}${detail}`)
  }
  const frames = parseDoubaoFrames(raw)
  const tracker = new DoubaoTextTracker()
  for (const frame of frames) {
    const streamError = doubaoStreamErrorOf(frame.data)
    if (streamError !== undefined) {
      const detail = streamError.message.length > 0 ? `：${streamError.message}` : ''
      return fail(`豆包：上游错误 ${streamError.code}${detail}`, 502)
    }
    tracker.push(frame)
  }

  const tools = Array.isArray(body?.tools) ? body.tools : []
  const hasTools = tools.length > 0
  let visibleText = tracker.answer
  let toolCalls = []
  if (hasTools) {
    const parsed = parseDoubaoToolReply(tracker.answer, tools)
    visibleText = parsed.text
    toolCalls = parsed.calls
    if (parsed.rejectedCalls) {
      visibleText = [visibleText, '工具调用未执行：调用未在本次 DSH 工具列表中，或参数格式无效。']
        .filter((part) => part.length > 0).join('\n\n')
    }
  }
  const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop'
  const reasoning = tracker.reasoning

  if (body?.stream === false) {
    const message = { role: 'assistant', content: visibleText }
    if (reasoning.length > 0) message.reasoning_content = reasoning
    if (toolCalls.length > 0) message.tool_calls = toolCalls
    return Response.json({
      id: 'chatcmpl-doubao',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: CHANNEL_ID,
      choices: [{ index: 0, message, finish_reason: finishReason }],
    })
  }

  const deltas = []
  if (reasoning.length > 0) deltas.push({ reasoning_content: reasoning })
  if (visibleText.length > 0) deltas.push({ content: visibleText })
  if (toolCalls.length > 0) deltas.push({ tool_calls: toolCalls })
  return new Response(openAiSse(deltas, finishReason), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

// ── usage（额度卡片）──────────────────────────────────────────────────

/** 解析上游金额：`"4,003"` / `"<1"` / `4003` → number；认不出 → NaN。 */
export function parseDoubaoAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN
  if (typeof value !== 'string') return Number.NaN
  const trimmed = value.trim()
  if (trimmed.startsWith('<')) {
    const inner = Number(trimmed.slice(1).replace(/[,\s_，]/g, ''))
    return Number.isFinite(inner) ? inner : Number.NaN
  }
  const cleaned = trimmed.replace(/[,\s_，]/g, '')
  if (cleaned.length === 0) return Number.NaN
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

/**
 * 额度总览响应 → expiryBandedWindows 的 buckets。
 * 优先 `window_limit_section` / `incentive_quota_section` 的 window_limits（分类聚合）；
 * 缺时回落 `quota_balance_overview.summaries`（category 1 套餐 / 3 赠送，到期未知）。
 */
export function doubaoBalanceBuckets(payload) {
  const data = payload?.data ?? payload
  if (data === null || typeof data !== 'object') return []
  const buckets = []
  const sections = [data.window_limit_section, data.incentive_quota_section]
  for (const section of sections) {
    const groups = section?.window_limit_groups
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      const limits = group?.window_limits
      if (!Array.isArray(limits)) continue
      let total = 0
      let used = 0
      const endTimes = []
      let any = false
      for (const limit of limits) {
        const t = parseDoubaoAmount(limit?.total_amount)
        const u = parseDoubaoAmount(limit?.used_amount)
        if (!Number.isFinite(t) && !Number.isFinite(u)) continue
        any = true
        total += Number.isFinite(t) ? t : 0
        used += Number.isFinite(u) ? u : 0
        if (typeof limit?.end_time === 'number' && Number.isFinite(limit.end_time) && limit.end_time > 0) {
          endTimes.push(limit.end_time)
        }
      }
      if (!any) continue
      const remaining = Math.max(0, total - used)
      const label = String(group?.feature_group_name || group?.feature_group || '豆包额度')
      const uniqueEnd = [...new Set(endTimes)]
      const bucket = { label, remaining, ...(total > 0 ? { poolTotal: total } : {}) }
      if (uniqueEnd.length === 1) {
        bucket.expireMs = uniqueEnd[0]
        bucket.expireRaw = new Date(uniqueEnd[0]).toISOString()
      } else {
        bucket.label = `${label}（到期未知）`
      }
      buckets.push(bucket)
    }
  }
  if (buckets.length > 0) return buckets
  const summaries = data.quota_balance_overview?.summaries
  if (Array.isArray(summaries)) {
    for (const summary of summaries) {
      const remaining = parseDoubaoAmount(summary?.remaining_amount)
      if (!Number.isFinite(remaining)) continue
      const title = typeof summary?.title === 'string' && summary.title.trim().length > 0
        ? summary.title.trim()
        : summary?.category === 3 ? '赠送额度' : '套餐额度'
      buckets.push({ label: `${title}（到期未知）`, remaining })
    }
  }
  return buckets
}

async function usage(credential, { signal } = {}) {
  const cookie = cookieOf(credential)
  if (cookie === '') {
    return [{ name: '豆包额度', used: 0, display: '未登录（请粘贴豆包会话 Cookie）' }]
  }
  let response
  try {
    response = await fetch(`${DOUBAO_BASE_URL}${OVERVIEW_PATH}?${doubaoCheckinQuery(credential)}`, {
      method: 'POST',
      headers: {
        cookie,
        'user-agent': DOUBAO_WEB_USER_AGENT,
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        'agw-js-conv': 'str',
        referer: `${DOUBAO_BASE_URL}/member/quota-management?quota_tab=personal&theme=light&is_setting_iframe=1`,
      },
      body: JSON.stringify({ product_line: 'membership' }),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    return [{ name: '豆包额度', used: 0, display: `额度查询失败：${error?.message ?? error}` }]
  }
  if (response.status !== 200) {
    return [{ name: '豆包额度', used: 0, display: `额度查询失败（HTTP ${response.status}）` }]
  }
  let wire
  try { wire = JSON.parse(await response.text()) } catch {
    return [{ name: '豆包额度', used: 0, display: '额度查询失败（响应不是 JSON）' }]
  }
  if (typeof wire?.code === 'number' && wire.code !== 0) {
    if (wire.code === SESSION_EXPIRED_CODE) {
      return [{ name: '豆包额度', used: 0, display: '豆包登录已过期（710012001），请重新粘贴 Cookie' }]
    }
    return [{ name: '豆包额度', used: 0, display: `额度查询失败（${wire.code} ${wire.message ?? wire.msg ?? ''}）`.trim() }]
  }
  const buckets = doubaoBalanceBuckets(wire?.data ?? wire)
  if (buckets.length === 0) {
    return [{ name: '豆包额度', used: 0, display: '额度接口没有返回任何额度分类（账号可能不在额度体系内）' }]
  }
  return expiryBandedWindows(buckets)
}

// ── 签到（node:vm 沙箱跑内置 SDK 取 a_bogus）────────────────────────────

function verifyBdmsSdkSource(source) {
  const actual = createHash('sha256').update(source, 'utf8').digest('hex')
  if (actual !== DOUBAO_BDMS_SDK_SHA256) {
    throw new Error(`bdms SDK 校验失败：内置文件 sha256=${actual}，期望 ${DOUBAO_BDMS_SDK_SHA256}`)
  }
}

function loadBdmsSdk() {
  let source
  try {
    source = readFileSync(fileURLToPath(SDK_URL), 'utf8')
  } catch (error) {
    throw new Error(`读不到内置 bdms SDK（${SDK_FILE}）：${error?.message ?? error}`)
  }
  verifyBdmsSdkSource(source)
  return source
}

const SANDBOX_PRELUDE = `
(function () {
  var CHAT = 'https://www.doubao.com/chat/';
  function noop() {}
  function makeEl() {
    return { addEventListener: noop, removeEventListener: noop, appendChild: noop, setAttribute: noop,
      getContext: function () { return null; }, style: {}, children: [] };
  }
  var documentStub = {
    cookie: 'ttwid=1; s_v_web_id=verify_doubao_sandbox',
    referrer: CHAT,
    title: '\\u8c46\\u5305',
    readyState: 'complete',
    createElement: function () { return makeEl(); },
    getElementsByTagName: function () { return [makeEl()]; },
    querySelector: function () { return makeEl(); },
    querySelectorAll: function () { return []; },
    addEventListener: noop,
    removeEventListener: noop,
    documentElement: makeEl(),
    head: makeEl(),
    body: makeEl(),
    location: { href: CHAT }
  };
  var g = this;
  g.document = documentStub;
  g.location = { href: CHAT, host: 'www.doubao.com', hostname: 'www.doubao.com',
    origin: 'https://www.doubao.com', protocol: 'https:', pathname: '/chat/', search: '' };
  g.navigator = { userAgent: __UA__, language: 'zh-CN', languages: ['zh-CN'], platform: 'Win32',
    webdriver: false, hardwareConcurrency: 8, deviceMemory: 8 };
  g.screen = { width: 1536, height: 864, availWidth: 1536, availHeight: 824, colorDepth: 24, pixelDepth: 24 };
  g.performance = { now: function () { return Date.now(); }, timeOrigin: Date.now() - 1000 };
  g.XMLHttpRequest = function XhrStub() {
    return { open: noop, send: noop, setRequestHeader: noop, addEventListener: noop, status: 0, responseText: '' };
  };
  g.addEventListener = noop; g.removeEventListener = noop; g.dispatchEvent = noop;
  g.innerWidth = 1536; g.innerHeight = 864; g.devicePixelRatio = 1;
  g.fetch = function () { return new Promise(function () {}); };
  g.setTimeout = function (fn) { Promise.resolve().then(function () { try { fn() } catch (e) {} }); return 0; };
  g.clearTimeout = noop; g.setInterval = noop; g.clearInterval = noop;
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var B64_LOOKUP = null;
  function lookup() {
    if (B64_LOOKUP !== null) return B64_LOOKUP;
    B64_LOOKUP = {};
    for (var i = 0; i < B64.length; i += 1) B64_LOOKUP[B64.charAt(i)] = i;
    return B64_LOOKUP;
  }
  function bytesOf(input) {
    var bytes = [], i, code;
    for (i = 0; i < input.length; i += 1) { code = input.charCodeAt(i); bytes.push(code > 255 ? code & 0xff : code); }
    return bytes;
  }
  g.btoa = function (input) {
    var bytes = bytesOf(String(input)), out = '', i, b0, b1, b2;
    for (i = 0; i < bytes.length; i += 3) {
      b0 = bytes[i]; b1 = i + 1 < bytes.length ? bytes[i + 1] : 0; b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64.charAt(b0 >> 2) + B64.charAt(((b0 & 3) << 4) | (b1 >> 4))
        + (i + 1 < bytes.length ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=')
        + (i + 2 < bytes.length ? B64.charAt(b2 & 63) : '=');
    }
    return out;
  };
  g.atob = function (input) {
    var s = String(input).replace(/[\\s]/g, '').replace(/=+$/, '');
    var table = lookup(), bytes = [], buf = 0, bits = 0, i, value;
    for (i = 0; i < s.length; i += 1) {
      value = table[s.charAt(i)];
      if (typeof value !== 'number') continue;
      buf = (buf << 6) | value; bits += 6;
      if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 0xff); }
    }
    var out = '';
    for (i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
  };
  var processShim = { env: { NODE_ENV: 'production' }, platform: 'linux', versions: {}, browser: true,
    argv: [], cwd: function () { return '/'; } };
  g.require = function (name) {
    if (name === 'SE') return processShim;
    throw new Error('bdms SDK 不允许 require(' + String(name) + ')');
  };
  g.window = g; g.self = g; g.globalThis = g; g.top = g; g.parent = g;
  documentStub.defaultView = g;
}).call(this);
`

function createBdmsSigner(script) {
  const context = vm.createContext(Object.create(null))
  const prelude = SANDBOX_PRELUDE.replace('__UA__', JSON.stringify(DOUBAO_WEB_USER_AGENT))
  vm.runInContext(prelude, context, { timeout: SDK_INIT_TIMEOUT_MS, filename: 'bdms-sandbox-prelude.js' })
  vm.runInContext('var self = this;', context, { timeout: SDK_INIT_TIMEOUT_MS })
  vm.runInContext(script, context, { timeout: SDK_INIT_TIMEOUT_MS, filename: SDK_FILE })
  vm.runInContext(
    `(function () {
      var pushed = this.rspackChunkapp_flow_chat;
      var modules = pushed && pushed[0] && pushed[0][1];
      if (!modules) throw new Error('bdms SDK 结构不认识（chunk 没有 push 出模块表）');
      var factory = modules.Cc2;
      if (typeof factory === 'function') { factory({}, {}, this.require); return; }
      var names = Object.keys(modules);
      for (var i = 0; i < names.length; i += 1) {
        var candidate = modules[names[i]];
        if (typeof candidate !== 'function') continue;
        try { candidate({}, {}, this.require); } catch (e) { /* 不是这个模块 */ }
        if (this.bdms !== undefined) break;
      }
    }).call(this);`,
    context, { timeout: SDK_INIT_TIMEOUT_MS, filename: 'bdms-bootstrap.js' },
  )
  const status = vm.runInContext(
    `(function () {
      if (typeof this.bdms === 'undefined') return null;
      return typeof this.bdms.frontierSign === 'function' ? 'ok' : 'no-frontierSign';
    }).call(this)`,
    context, { timeout: SDK_INIT_TIMEOUT_MS },
  )
  if (status === null) throw new Error('bdms SDK 初始化后没有 window.bdms（上游改了导出结构）')
  if (status === 'no-frontierSign') throw new Error('bdms SDK 初始化后没有 frontierSign（上游改了导出结构）')
  return () => {
    const bogus = vm.runInContext(
      `(function () {
        var signed = this.bdms.frontierSign({ 'X-MS-STUB': '' });
        return signed && typeof signed['X-Bogus'] === 'string' ? signed['X-Bogus'] : '';
      }).call(this)`,
      context, { timeout: SDK_INIT_TIMEOUT_MS },
    )
    if (typeof bogus !== 'string' || bogus.length === 0) throw new Error('bdms 签名返回空串')
    return bogus
  }
}

let cachedSigner
/** 产出一枚 `a_bogus`。失败抛带原因的 Error（不静默）。 */
export async function signDoubaoBogus() {
  if (cachedSigner === undefined) cachedSigner = createBdmsSigner(loadBdmsSdk())
  return cachedSigner()
}
/** 仅测试：清缓存。 */
export function resetDoubaoBdmsSigner() { cachedSigner = undefined }

/** 把签到响应映射成 magpie 词汇（见 AGENTS.md §2）。 */
export function mapDoubaoCheckinWire(wire, httpStatus) {
  if (wire === undefined || wire === null) {
    return { outcome: 'failed', message: `签到响应不是 JSON（HTTP ${httpStatus}）` }
  }
  const code = typeof wire.code === 'number' ? wire.code : -1
  const data = wire.data
  if (code === 0 && data?.checked_in === true) {
    const amount = typeof data.reward_amount === 'number' ? data.reward_amount : 0
    const days = typeof data.continuous_days === 'number' ? data.continuous_days : 0
    const message = days > 0 ? `签到成功 +${amount}（连续 ${days} 天）` : `签到成功 +${amount}`
    return { outcome: 'claimed', ...(amount > 0 ? { credit: amount } : {}), message }
  }
  if (data?.idempotent === true && data?.checked_in === false) {
    const amount = typeof data.reward_amount === 'number' ? data.reward_amount : 0
    return { outcome: 'claimed', ...(amount > 0 ? { credit: amount } : {}), message: '今天已签到' }
  }
  if (code === CHECKIN_INACTIVE_CODE) {
    return { outcome: 'inactive', message: '当前没有可领取的豆包签到活动（可能今日已领完、或活动未对当前账号/时段投放）' }
  }
  if (code === SESSION_EXPIRED_CODE) {
    return { outcome: 'failed', message: '豆包登录已过期（710012001），请重新粘贴 Cookie' }
  }
  return { outcome: 'failed', message: wire.msg ?? wire.message ?? `签到失败（code=${code}）` }
}

async function checkin(credential) {
  const cookie = cookieOf(credential)
  if (cookie === '') return { outcome: 'inactive', message: '没有可用的豆包登录会话（请先粘贴 Cookie）' }
  let bogus
  try {
    bogus = await signDoubaoBogus()
  } catch (error) {
    return { outcome: 'failed', message: `豆包签到签名环境不可用（问题在 bdms SDK 这一侧）：${error?.message ?? error}` }
  }
  const query = `${doubaoCheckinQuery(credential)}&a_bogus=${encodeURIComponent(bogus)}`
  const call = async (path) => {
    const response = await fetch(`${DOUBAO_BASE_URL}${path}?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'agw-js-conv': 'str',
        cookie,
        'user-agent': DOUBAO_WEB_USER_AGENT,
        referer: `${DOUBAO_BASE_URL}/chat/`,
      },
      body: JSON.stringify({ scene: DOUBAO_CAMPAIGN_GROUP_CODE }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    return { status: response.status, body: await response.text() }
  }
  try {
    await call(CHECKIN_STATUS_PATH)
    const claim = await call(CHECKIN_PATH)
    let wire
    try { wire = JSON.parse(claim.body) } catch { wire = undefined }
    return mapDoubaoCheckinWire(wire, claim.status)
  } catch (error) {
    return { outcome: 'failed', message: `豆包签到请求失败：${error?.message ?? error}` }
  }
}

// ── 渠道对象 ────────────────────────────────────────────────────────────

export const doubaoChannel = {
  id: CHANNEL_ID,
  displayName: DISPLAY_NAME,
  apiAuth: {
    label: '粘贴豆包会话 Cookie',
    placeholder: 'sessionid=…; ttwid=…',
    keyField: 'cookie',
  },
  fallbackModels,
  catalog,
  chat,
  usage,
  checkin,
  /** 无程序化续期：Cookie 过期只能重新粘贴。 */
  async refresh() {
    throw new Error('豆包无程序化续期：会话 Cookie 过期后请重新粘贴登录')
  },
  /** sessionid 缺失即视为「未登录/已过期」；有 Cookie 时不预判。 */
  expired: (credential) => sessionIdFromCookie(cookieOf(credential)) === undefined,
}

// 供单测使用（非渠道契约）
export {
  CHAT_PATH as DOUBAO_CHAT_PATH,
  BRIEF_LIST_PATH as DOUBAO_BRIEF_LIST_PATH,
  OVERVIEW_PATH as DOUBAO_OVERVIEW_PATH,
  CHECKIN_PATH as DOUBAO_CHECKIN_PATH,
  CHECKIN_STATUS_PATH as DOUBAO_CHECKIN_STATUS_PATH,
  DOUBAO_BOT_ID,
  DOUBAO_WEB_USER_AGENT,
  DOUBAO_BDMS_SDK_SHA256,
}
