#!/usr/bin/env node
/**
 * probe-modelscope.mjs —— 魔搭（ModelScope）渠道移植前的真机探针。
 *
 * 用途：在动手写 src/modelscope.mjs 之前，用真实 ms- API Key 把三条链路各打一次，
 *      把「目录 / 对话 / 余额 / 签到流水」的实际响应形状落成证据。全部只读，不写任何文件。
 *
 * 用法（Key 从环境变量读，不落盘、不回显）：
 *   PowerShell:
 *     $env:MS_KEY = 'ms-xxxxxxxx-...'
 *     node tools/probe-modelscope.mjs            # 默认国内站
 *     node tools/probe-modelscope.mjs --region ai
 *
 * 退出码：0 = 全部探测到的接口可用；1 = 有接口失败（失败原因会打印）；
 *        2 = 没给 MS_KEY。
 *
 * 依赖：只用 node: 内置模块（node >= 20 自带 fetch）。
 */

const REGION = process.argv.includes('--region')
  ? process.argv[process.argv.indexOf('--region') + 1]
  : 'cn'

const SITES = {
  cn: { baseUrl: 'https://api-inference.modelscope.cn/v1', siteBase: 'https://www.modelscope.cn' },
  ai: { baseUrl: 'https://api-inference.modelscope.ai/v1', siteBase: 'https://www.modelscope.ai' },
}

const site = SITES[REGION]
if (!site) {
  console.error(`未知 --region '${REGION}'，只支持 cn / ai`)
  process.exit(1)
}

const KEY = (process.env.MS_KEY || '').trim()
if (!KEY) {
  console.error('缺少 MS_KEY 环境变量（在 https://modelscope.cn/my/myaccesstoken 生成）。')
  process.exit(2)
}

/** 统一的请求封装：超时 + 不抛，返回 {status, ok, json, text, ms}。 */
async function probe(url, init = {}, timeoutMs = 20000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const startedAt = Date.now()
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal })
    const text = await res.text()
    let json = undefined
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON（例如壳页 HTML）保持 undefined，调用方看 text 前缀判断 */
    }
    return { status: res.status, ok: res.ok, json, text, ms: Date.now() - startedAt }
  } catch (err) {
    return { status: 0, ok: false, json: undefined, text: String(err?.message || err), ms: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
  }
}

/** 掩码，保证日志里不出现完整 Key。 */
function mask(key) {
  if (key.length <= 12) return '***'
  return `${key.slice(0, 5)}…${key.slice(-4)}（${key.length} 字符）`
}

const auth = { Authorization: `Bearer ${KEY}`, Accept: 'application/json' }

function report(name, r, summarize) {
  const head = `${r.ok ? '✓' : '✗'} ${name}  HTTP ${r.status}  ${r.ms}ms`
  console.log(head)
  if (r.json !== undefined) {
    console.log(`  ${summarize(r.json)}`)
  } else {
    const hint = /^\s*</.test(r.text) ? '（返回 HTML，疑似落到 SPA catch-all，路径可能不对）' : ''
    console.log(`  非 JSON 响应${hint}：${r.text.slice(0, 200).replace(/\s+/g, ' ')}`)
  }
  return r.ok && r.json !== undefined
}

const results = []

// 1) 模型目录：GET /v1/models（标准 OpenAI 形状）
{
  const r = await probe(`${site.baseUrl}/models`, { headers: auth })
  results.push(
    report('目录 GET /v1/models', r, (j) => {
      const ids = Array.isArray(j?.data) ? j.data.map((m) => m?.id).filter(Boolean) : []
      return `模型 ${ids.length} 个；前 8 个：${ids.slice(0, 8).join(', ') || '(空)'}`
    }),
  )
}

// 2) 对话：POST /v1/chat/completions（非流式，最小请求）
{
  let model = 'Qwen/Qwen3-8B'
  const listRes = await probe(`${site.baseUrl}/models`, { headers: auth })
  const ids = Array.isArray(listRes.json?.data) ? listRes.json.data.map((m) => m?.id).filter(Boolean) : []
  if (ids.length) model = ids[0]
  const r = await probe(`${site.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '只回两个字：收到' }],
      max_tokens: 16,
      stream: false,
    }),
  })
  results.push(
    report(`对话 POST /chat/completions（model=${model}）`, r, (j) => {
      const msg = j?.choices?.[0]?.message
      const content = typeof msg?.content === 'string' ? msg.content : JSON.stringify(msg?.content ?? null)
      return `finish=${j?.choices?.[0]?.finish_reason ?? '?'} usage=${JSON.stringify(j?.usage ?? null)} 正文=${content.slice(0, 80)}`
    }),
  )
}

// 3) 余额：GET {siteBase}/openapi/v1/magicubes/balance（Bearer 即可，无需网页 cookie）
{
  const r = await probe(`${site.siteBase}/openapi/v1/magicubes/balance`, { headers: auth })
  results.push(
    report('余额 GET /openapi/v1/magicubes/balance', r, (j) => {
      const d = j?.data ?? {}
      return `total_balance=${d.total_balance} available=${d.available_balance} frozen=${d.frozen_amount}`
    }),
  )
}

// 4) 签到/魔粒流水：GET {siteBase}/openapi/v1/magicubes/transactions?page_number=1&page_size=50
{
  const url = `${site.siteBase}/openapi/v1/magicubes/transactions?page_number=1&page_size=50`
  const r = await probe(url, { headers: auth })
  results.push(
    report('流水 GET /openapi/v1/magicubes/transactions', r, (j) => {
      const recs = j?.data?.records
      const rows = Array.isArray(recs) ? recs.slice(0, 3) : []
      const shape = rows.map((x) => `${x?.type ?? '?'}/${x?.rule_key ?? '?'}/${x?.total_amount ?? '?'}`).join('  ')
      return `total=${j?.data?.total ?? '?'} 前 3 条(type/rule_key/total_amount)=${shape || '(空)'}`
    }),
  )
}

const okCount = results.filter(Boolean).length
console.log(`\n结果：${okCount}/${results.length} 个接口可用（Key ${mask(KEY)}，站点 ${REGION}）`)
console.log(
  okCount === results.length
    ? '全部通过 → 可以按 docs/port-plan-modelscope.md 的步骤移植。'
    : '有接口未通过：先看上面的状态码/正文，再决定是否移植（不要按「没额度」下结论，先排除路径错误）。',
)
process.exit(okCount === results.length ? 0 : 1)
