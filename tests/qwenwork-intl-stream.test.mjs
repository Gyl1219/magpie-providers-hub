// 千问办公国际版 chat 的 COSY 信封解包回归（真机实测协议，2026-12-05）。
//
// 上游 `/algo/.../agent_chat_generation` 回的是 COSY 信封 SSE，不是 OpenAI SSE：
//   data: {"headers":{…},"body":"<内层 OpenAI chunk 的 JSON>","statusCodeValue":200,"statusCode":"OK"}
// 末帧 data: [DONE]。无论 stream 真假上游都回 text/event-stream；模型不可用时是
// **HTTP 200 + 信封内 statusCodeValue:403**（不能当成功）。本文件锁死 chat() 的解包。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-qw-stream-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')

const { chat, FALLBACK_MODEL_IDS } = await import('../src/qwenwork-intl.mjs')

test.after(() => { rmSync(sandbox, { recursive: true, force: true }) })

const CRED = { access_token: 'AT-1', uid: 'u-1', machineId: 'mid-1' }
const MODEL = FALLBACK_MODEL_IDS[0]

/** 造一条 COSY 信封 SSE 帧（body 内层是 OpenAI chunk）。 */
const envFrame = (inner, statusCodeValue = 200) =>
  `data: ${JSON.stringify({
    headers: {},
    body: typeof inner === 'string' ? inner : JSON.stringify(inner),
    statusCodeValue,
    statusCode: statusCodeValue === 200 ? 'OK' : 'ERROR',
  })}\n\n`

const deltaFrame = (delta, finishReason = null) =>
  envFrame({ object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finishReason }] })

const stubSse = (text) => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === 'string' ? input : input.url, init })
    return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const readSse = (text) => text.split(/\r?\n/)
  .filter((l) => l.startsWith('data:'))
  .map((l) => l.slice(5).trim())

test('流式：COSY 信封 → chat.completion.chunk，content 拼成完整回答，末帧 [DONE]', async () => {
  const body = deltaFrame({ content: '你' }) + deltaFrame({ content: '好' }) + deltaFrame({}, 'stop') + 'data: [DONE]\n\n'
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const frames = readSse(await res.text())
    assert.equal(frames.at(-1), '[DONE]', '末帧必须是 [DONE]')
    const objs = frames.filter((f) => f !== '[DONE]').map((f) => JSON.parse(f))
    for (const o of objs) assert.equal(o.object, 'chat.completion.chunk', '宿主只认 chat.completion.chunk')
    assert.equal(objs.map((o) => o.choices[0].delta.content ?? '').join(''), '你好', 'content 必须拼得回来')
    assert.equal(objs.at(-1).choices[0].finish_reason, 'stop')
  } finally { stub.restore() }
})

test('流式：reasoning_content 与 content 分别落到 delta 两个字段', async () => {
  const body = deltaFrame({ reasoning_content: '先想' }) + deltaFrame({ content: '再答' }) + 'data: [DONE]\n\n'
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, stream: true, messages: [] } })
    const objs = readSse(await res.text()).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f))
    const deltas = objs.map((o) => o.choices[0].delta)
    assert.ok(deltas.some((d) => d.reasoning_content === '先想'), 'reasoning_content 要单列')
    assert.ok(deltas.some((d) => d.content === '再答'), 'content 要单列')
    // 不得把 reasoning 混进 content
    assert.equal(deltas.filter((d) => d.content === '先想').length, 0)
  } finally { stub.restore() }
})

test('非流式：上游仍回 SSE，chat() 聚合成一个 chat.completion（message.content 完整）', async () => {
  const body = deltaFrame({ content: '你' }) + deltaFrame({ content: '好' }) + deltaFrame({}, 'stop') + 'data: [DONE]\n\n'
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, messages: [] } })
    assert.equal(res.status, 200)
    const payload = await res.json()
    assert.equal(payload.object, 'chat.completion')
    assert.equal(payload.choices[0].message.role, 'assistant')
    assert.equal(payload.choices[0].message.content, '你好')
    assert.equal(payload.choices[0].finish_reason, 'stop')
  } finally { stub.restore() }
})

test('信封内 403 模型不可用 → 400 invalid_request，且不带摘号头（不是登录态问题）', async () => {
  const body = envFrame({ error: { message: 'Model is not available for this user' } }, 403)
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, stream: true, messages: [] } })
    assert.equal(res.status, 400, '不能是 200 空答案，也不是 401')
    assert.equal(res.headers.get('x-magpie-sign-in'), null, '模型不可用不该摘号（摘号会让宿主白换号/白重登）')
    const payload = await res.json()
    assert.equal(payload.error.type, 'invalid_request')
    assert.match(payload.error.message, /not available for this user/)
  } finally { stub.restore() }
})

test('信封内 401（登录态）→ 401 + 摘号；与模型不可用区分', async () => {
  const body = envFrame({ error: { message: 'User not authenticated' } }, 401)
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, stream: true, messages: [] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  } finally { stub.restore() }
})

test('正常 200 多帧：逐帧翻译，不丢帧、不串帧', async () => {
  const body = deltaFrame({ content: 'A' }) + deltaFrame({ content: 'B' }) + deltaFrame({ content: 'C' }) + 'data: [DONE]\n\n'
  const stub = stubSse(body)
  try {
    const res = await chat(CRED, { body: { model: MODEL, stream: true, messages: [] } })
    const objs = readSse(await res.text()).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f))
    assert.deepEqual(objs.map((o) => o.choices[0].delta.content).filter(Boolean), ['A', 'B', 'C'])
  } finally { stub.restore() }
})
