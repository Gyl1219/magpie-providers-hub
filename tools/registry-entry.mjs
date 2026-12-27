#!/usr/bin/env node
// registry 条目材料生成器（不进发布包：package.json 的 files 未列 tools/）。
//
// 用途：从 package.json 的 files 取「真正打进包的二十条渠道 id」，
//       生成 registry.json 条目片段 + 摘要字数自检，避免手抄 id 漂移。
//
// 用法：
//   node tools/registry-entry.mjs            # 打印条目片段（可直接粘进 PR）
//   node tools/registry-entry.mjs --check    # 只做校验：条数、本地渠道缺位、摘要字数
//
// 为何单独抽出来：0.12.2 之前 summary.zh 有一千多字，magpie 的卡片只露出一句话，
// 用户看到的是尾部「为七牛唯一入口……」，读起来像个七牛专用插件。这里把
// 「13 条渠道列全的一句话总览」钉在最前，中文硬卡 700 字以内。

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

/** 中文摘要上限（字符数，含标点）。改这里等于改门禁。 */
export const ZH_LIMIT = 700

/**
 * 随包发售的二十条渠道 —— 顺序即展示顺序，跟 index.mjs 的加载顺序一致。
 * 这张表是「发布包 files 列出的 src/*.mjs」的函数，不是手抄清单：
 * 一旦 files 里多/少一个渠道文件，assertShippedIds() 会报错。
 */
export const SHIPPED_IDS = Object.freeze([
  'hub-astudio',
  'hub-accio',
  'hub-lobsterai',
  'hub-magicrew',
  'hub-magicrew-intl',
  'hub-autoclaw',
  'hub-autoclaw-cn',
  'hub-loomy',
  'hub-monkeycode',
  'hub-monkeycode-intl',
  'hub-qiniu',
  'hub-marvis',
  'hub-today',
  'hub-today-intl',
  'hub-qwenwork-intl',
  // 扣子：provider id 是**裸** `coze`（渠道自己声明 providerId，不加 hub- 前缀）
  'coze',
  'hub-quwork',
  'hub-doubao',
  'hub-modelscope',
  'hub-codely',
])

/** 永不出包的私有渠道（当前没有；机制留着，将来加私有渠道就往这里放）。 */
export const PRIVATE_IDS = Object.freeze([])

/** 源码里有、本机注册（PROVIDER_IDS 里有）但不进包也不登记的渠道。 */
export const UNREGISTERED_IDS = Object.freeze(['hub-baizhi'])

/** 源码里有、连注册点都没接回的渠道（PROVIDER_IDS 里没有，magpie 看不到）。 */
export const NOT_WIRED_IDS = Object.freeze([])

export const SUMMARY = Object.freeze({
  zh: "二十条供应商一起装：AStudio（讯飞）、Accio（阿里）、LobsterAI、超级麦吉 MagiCrew（国内+国际）、AutoClaw（国内+国际）、Loomy（讯飞）、MonkeyCode（国内+国际）、七牛云 MaaS、腾讯 Marvis、Today（国内+国际）、千问办公 QwenWork、扣子 Coze、QuWork、豆包 Doubao、ModelScope（魔搭）、Codely（团结引擎）。各自登录与额度。AStudio：星火/DeepSeek，签到送积分。Accio：15 模型倍率。LobsterAI：DeepSeek/GLM/Kimi，可看图。MagiCrew：积分按到期分档。AutoClaw：读桌面态或贴 token；导入需重登；无网页 OAuth 与短信；同一积分。Loomy：微信扫码或短信。MonkeyCode：登录换 Key，三档额度。七牛云：sk- Key 调模型，AK/SK 读量。Marvis：QQ/微信隔离浏览器 OAuth；无签到。Today：贴 Cookie；留主对话、可能进记忆；不支持工具；同账号串行；国际站验证码缺。千问办公：设备流登录，三档模型。扣子 Coze：CLI 设备码登录；原生工具与云桥两通道；积分过期作废。QuWork：浏览器登录读会话，sk- token 推理。豆包：贴 Cookie，目录/对话/额度/签到，工具走提示词。ModelScope：贴 ms- Key，OpenAI 兼容，魔粒额。Codely：设备码登录；积分按桶；换发 sk- 键签名推理。适配自 iJetLi/dsh-providers-hub（MIT）。",
  en: "Twenty providers in one install: AStudio, Accio, LobsterAI, MagiCrew (CN + Intl), AutoClaw (Intl + CN), Loomy, MonkeyCode (CN + Intl), Qiniu MaaS, Tencent Marvis, Today (CN + Intl), QwenWork (Intl), Coze, QuWork, Doubao, ModelScope, Codely. Per channel: own sign-in, metering, failover. AStudio: Spark + DeepSeek, daily points. Accio: 15 models by multiplier. LobsterAI: DeepSeek/GLM/Kimi, image input. MagiCrew: points banded by expiry. AutoClaw: desktop login or pasted token; import rotates refresh token, signs out desktop; no web OAuth/SMS; one balance. Loomy: WeChat QR or SMS. MonkeyCode: sign-in swaps key, three quota tiers. Qiniu MaaS: sk- key for inference; AK/SK for usage. Marvis: QQ/WeChat OAuth in an isolated profile; no memory/sign-in import, no check-in. Today: paste a session cookie; requests stay in your chat, may enter memory; no tool calls, one account at a time; Intl OTP missing. QwenWork: device-flow sign-in, three tiers. Coze: device-code sign-in via the CLI; native tool and cloud-bridge channels; credits expire. QuWork: browser sign-in reads session, sk- token for inference. Doubao: paste a Cookie; catalog/chat/quota/check-in; tools by prompt. ModelScope: paste an ms- key; OpenAI-compatible; Magicube balance. Codely: device-code sign-in; points per bucket; minted sk- key, signed inference. Third-party adapter of iJetLi/dsh-providers-hub (MIT).",
})

/** 按 package.json 的 files 推出「实际会进包的渠道 id」（含多站点渠道的拆分）。 */
export function shippedIdsFromPackage(pkg = readPackage()) {
  const multi = {
    magicrew: ['magicrew', 'magicrew-intl'],
    autoclaw: ['autoclaw', 'autoclaw-cn'],
    monkeycode: ['monkeycode', 'monkeycode-intl'],
    today: ['today', 'today-intl'],
  }
  const ids = new Set()
  for (const entry of pkg.files ?? []) {
    const m = /^src\/(.+)\.mjs$/.exec(entry)
    if (m === null) continue
    const base = m[1]
    // 只有导出渠道对象的文件才算渠道（shared/icons/aggregate/bridge 等不算）
    if (!existsSync(join(root, 'src', `${base}.mjs`))) continue
    const channelFile = CHANNEL_FILES.has(base)
    if (!channelFile) continue
    if (BARE_CHANNEL_FILES.has(base)) {
      ids.add(base)
      continue
    }
    for (const id of multi[base] ?? [base]) ids.add(`hub-${id}`)
  }
  return [...ids].sort()
}

/** src/ 下**导出渠道对象**的文件名（多站点渠道按一个文件两渠道处理）。 */
const CHANNEL_FILES = new Set([
  'astudio', 'accio', 'lobsterai', 'magicrew', 'autoclaw', 'loomy', 'monkeycode', 'qiniu',
  'today', 'marvis', 'baizhi', 'qwenwork-intl', 'coze',
  'quwork',
  'doubao',
  'modelscope',
  'codely',
])

/**
 * 这些渠道文件的 provider id **不带** `hub-` 前缀（渠道自己声明 providerId）。
 * 目前只有扣子：用户拍板裸写 `coze`，账号槽由 shared.mjs 的
 * OWN_BARE_PROVIDER_IDS 精确匹配（不吞第三方包 magpie-coze-home 的 `coze-home`）。
 */
const BARE_CHANNEL_FILES = new Set(['coze'])

function readPackage() {
  const path = join(root, 'package.json')
  if (!existsSync(path)) throw new Error(`找不到 package.json：${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** 数量断言：发布包必须是 20 条，且私有/本地渠道不在其中。 */
export function assertShippedIds(ids = shippedIdsFromPackage()) {
  const problems = []
  if (ids.length !== SHIPPED_IDS.length) {
    problems.push(`发布包渠道数 ${ids.length}，期望 ${SHIPPED_IDS.length}`)
  }
  const missing = SHIPPED_IDS.filter((id) => !ids.includes(id))
  if (missing.length > 0) problems.push(`缺少：${missing.join(' ')}`)
  const extra = ids.filter((id) => !SHIPPED_IDS.includes(id))
  if (extra.length > 0) problems.push(`多出：${extra.join(' ')}`)
  for (const id of PRIVATE_IDS) {
    if (ids.includes(id)) problems.push(`私有渠道进包了：${id}`)
  }
  return problems
}

/** 摘要字数检查（中文按 ZH_LIMIT；英文按 1400 字符预算 —— 两者都要容下逐渠道差异说明）。 */
export function assertSummary(summary = SUMMARY) {
  const problems = []
  const zhLen = [...summary.zh].length
  if (zhLen > ZH_LIMIT) problems.push(`summary.zh ${zhLen} 字，超过上限 ${ZH_LIMIT}`)
  // 第一句必须是渠道总览：卡片只露出前两行，不能让说明或免责声明占掉这一行。
  if (!summary.zh.startsWith(ZH_HEAD)) {
    problems.push(`summary.zh 开头必须是一句话总览（「${ZH_HEAD}…」），否则卡片截断后又只剩尾部`)
  }
  // 总览句 = 第一个句号之前；随包渠道名必须在这句里出现，否则「读起来像单渠道插件」的病会复发
  const overview = summary.zh.split('。')[0]
  const missing = OVERVIEW_NAMES.filter((name) => !overview.includes(name))
  if (missing.length > 0) problems.push(`总览句漏了渠道：${missing.join('、')}`)
  if (/绿标|Our Free Model|同名包/.test(summary.zh)) {
    problems.push('summary.zh 不要写徽标/防冒名说明：绿标由 registry 的 community:true 决定，摘要位置应留给渠道说明')
  }
  // 尾部必须不是单渠道收尾（0.12.2 的病灶：卡片只露尾部「为七牛唯一入口……」）
  if (/七牛[^。]*$/.test(summary.zh)) problems.push('summary.zh 不应以七牛收尾，卡片截断后会显得像七牛专用插件')
  if (summary.en.length > 1400) problems.push(`summary.en ${summary.en.length} 字符，超过 1400`)
  return problems
}

/** 摘要第一句的固定开头（REGISTRY_PR.md 的检查从这里取，不再各写一份）。 */
export const ZH_HEAD = '二十条供应商一起装'
/** 总览句里必须出现的渠道名（多站点渠道按显示名检查一次）。 */
const OVERVIEW_NAMES = Object.freeze([
  'AStudio', 'Accio', 'LobsterAI', 'MagiCrew', 'AutoClaw', 'Loomy', 'MonkeyCode', '七牛云', 'Marvis', 'Today', 'QwenWork', 'Coze', 'QuWork', 'Doubao', 'ModelScope', 'Codely',
])

/** registry.json 条目（可直接粘）。 */
export function registryEntry(ids = SHIPPED_IDS, summary = SUMMARY) {
  return {
    package: 'magpie-providers-hub',
    name: 'Providers Hub',
    providers: [...ids],
    community: true,
    summary: { en: summary.en, zh: summary.zh },
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check')
  const shipped = shippedIdsFromPackage()
  const problems = [...assertShippedIds(shipped), ...assertSummary()]
  if (check) {
    if (problems.length > 0) {
      console.error(`registry 条目校验失败：\n- ${problems.join('\n- ')}`)
      process.exit(1)
    }
    console.log(`registry 条目校验通过：${shipped.length} 条渠道，summary.zh ${[...SUMMARY.zh].length} 字，summary.en ${SUMMARY.en.length} 字符`)
  } else {
    if (problems.length > 0) {
      console.error(`⚠️ 校验未过（片段仍会打印，方便对照）：\n- ${problems.join('\n- ')}`)
    }
    console.log(JSON.stringify(registryEntry(shipped), null, 2))
  }
}
