#!/usr/bin/env node
/**
 * probe-doubao.mjs —— doubao 渠道的真机冒烟（只读，不签到、不写盘、不回声 Cookie）。
 *
 * 单测覆盖的是「按抓包 fixture 的形状」，真机上唯一没验过的就是两处：
 *   1) 三行帧流（id:/event:/data:）在真实网络下能否解析出正文；
 *   2) 额度 overview 的 window_limits 真实形状 → expiryBandedWindows 分档。
 * 这个脚本就走这两步 + 目录，不触发签到（签到有副作用，故意不做）。
 *
 * 用法（Cookie 只从环境变量读）：
 *   PowerShell:
 *     $env:DOUBAO_COOKIE = 'sessionid=…; sid_tt=…; ttwid=…'
 *     node tools/probe-doubao.mjs
 *     node tools/probe-doubao.mjs --stream     # 额外走一遍流式，看 SSE 帧是否成对
 *
 * 退出码：0 = 目录/对话/额度三条都拿到；1 = 有失败；2 = 没给 Cookie。
 */

import { doubaoChannel } from '../src/doubao.mjs'

const cookie = (process.env.DOUBAO_COOKIE || '').trim()
if (!cookie) {
  console.error('缺少 DOUBAO_COOKIE 环境变量（浏览器登录 doubao.com 后复制 Cookie）。')
  process.exit(2)
}

const credential = { cookie }
const wantStream = process.argv.includes('--stream')
const results = []
const record = (ok, name, detail) => {
  results.push({ ok, name })
  console.log(`${ok ? '✓' : '✗'} ${name}  ${detail}`)
}

// 1) 目录
let models = {}
try {
  const t0 = Date.now()
  models = await doubaoChannel.catalog(credential)
  const keys = Object.keys(models || {})
  record(keys.length > 0, '目录 catalog', `${keys.length} 个模型，${Date.now() - t0}ms；前 5：${keys.slice(0, 5).join(', ')}`)
} catch (err) {
  record(false, '目录 catalog', `抛错：${err?.message || err}`)
}

// 2) 额度
try {
  const t0 = Date.now()
  const windows = await doubaoChannel.usage(credential, {})
  const shape = (windows || [])
    .map((w) => `${w.name}{used=${w.used ?? '-'},total=${w.total ?? '-'},resetsAt=${w.resetsAt ?? '-'}${w.display ? `,display="${w.display}"` : ''}}`)
    .join('  ')
  record(Array.isArray(windows) && windows.length > 0, '额度 usage', `${Date.now() - t0}ms；${shape || '(空)'}`)
} catch (err) {
  record(false, '额度 usage', `抛错：${err?.message || err}`)
}

// 3) 对话（非流式）
const ids = Object.keys(models || {})
const model = ids.find((id) => /auto|pro|lite/i.test(id)) || ids[0] || 'doubao'
try {
  const t0 = Date.now()
  const res = await doubaoChannel.chat(credential, {
    body: { model, messages: [{ role: 'user', content: '只回两个字：收到' }], stream: false, max_tokens: 32 },
  })
  const text = await res.text()
  let summary = text.slice(0, 200).replace(/\s+/g, ' ')
  try {
    const j = JSON.parse(text)
    summary = `finish=${j?.choices?.[0]?.finish_reason ?? '?'} 正文=${JSON.stringify(j?.choices?.[0]?.message?.content ?? j?.error ?? null).slice(0, 120)}`
  } catch {
    /* 保持原始文本摘要 */
  }
  record(res.ok, `对话 chat（model=${model}）`, `HTTP ${res.status}，${Date.now() - t0}ms；${summary}`)
} catch (err) {
  record(false, '对话 chat', `抛错：${err?.message || err}`)
}

// 4) 可选：流式，看 SSE 帧是否成对且以 [DONE] 结束
if (wantStream) {
  try {
    const t0 = Date.now()
    const res = await doubaoChannel.chat(credential, {
      body: { model, messages: [{ role: 'user', content: '数到三' }], stream: true },
    })
    const text = await res.text()
    const dataLines = (text.match(/^data: /gm) || []).length
    const done = /data: \[DONE\]/.test(text)
    const deltas = (text.match(/"delta"/g) || []).length
    record(
      res.ok && dataLines > 0,
      '流式 chat',
      `HTTP ${res.status}，${Date.now() - t0}ms；data 行 ${dataLines}，delta ${deltas} 处，[DONE]=${done}`,
    )
  } catch (err) {
    record(false, '流式 chat', `抛错：${err?.message || err}`)
  }
}

const ok = results.filter((r) => r.ok).length
console.log(`\n${ok}/${results.length} 项可用（Cookie 长度 ${cookie.length}，未回显）`)
process.exit(ok === results.length ? 0 : 1)
