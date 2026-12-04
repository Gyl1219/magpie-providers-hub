// AStudio Responses 协议 / zhipu 过滤 / studioVersion 回归（全部 stub fetch）。
//
// 对应上游三组修复：
//   8d955cc3a3 —— 推理改走 Responses（/chat/completions 恒 404）
//   91adb71b85 —— 剔除目录头副作用产生的假模型 zhipu/*
//   5227afe19e —— studioVersion 3.6.4 → 3.7.1（本仓原 3.5.2，一并抬到 3.7.1）
//
// 关键点：本仓是薄移植，chat 的鉴权/端点是「configs 行内 base_url + api_key」，
// 与上游的「会话 JWT 打 MAAS_BASE」不同形；故这里只验证**分流与形状**，
// 不假装与上游鉴权一致。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-astudio-resp-'))
const originalHome = process.env.USERPROFILE
process.env.USERPROFILE = sandbox
process.env.HOME = sandbox

const {
  astudioChannel,
  buildAstudioResponsesRequest,
  astudioResponsesToChatSse,
  astudioResponsesJsonToChat,
  flattenAstudioToolsForResponses,
  isAstudioUnsupportedModelId,
  isAstudioReasoningModel,
} = await import('../src/astudio.mjs')

test.after(() => {
  process.env.USERPROFILE = originalHome
  if (originalHome === undefined) delete process.env.USERPROFILE
  rmSync(sandbox, { recursive: true, force: true })
})

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

const stubFetch = (routes) => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    calls.push({ url, body: init?.body, headers: init?.headers })
    for (const route of routes) if (url.includes(route.match)) return route.respond({ url, init })
    return json({}, 404)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const catalogBody = (models) => json({ code: 0, message: 'success', data: { models } })

const CRED = {
  accessToken: 'tok-session',
  endpoints: [
    { model: 'spark-x2.6', baseUrl: 'https://cfg.example/v2', apiKey: 'k-spark' },
    { model: 'plain-chat', baseUrl: 'https://cfg.example/v2', apiKey: 'k-plain' },
  ],
}

test('目录：剔除 zhipu/* 假模型，并登记推理能力', async () => {
  const stub = stubFetch([{
    match: '/api/v1/model-manager/models',
    respond: () => catalogBody([
      { slug: 'spark-x2.6', display_name: 'Spark X2.6', supported_reasoning_levels: [{ effort: 'high' }] },
      { slug: 'zhipu/glm-5.3', display_name: 'GLM-5.3' },
      { slug: 'zhipu/glm-5.3-flash', display_name: 'GLM-5.3-Flash' },
      { slug: 'plain-chat', display_name: 'Plain' },
    ]),
  }])
  try {
    const models = await astudioChannel.catalog(CRED)
    const ids = Object.keys(models)
    assert.deepEqual(ids, ['spark-x2.6', 'plain-chat'], `zhipu 未被剔除：${ids.join(',')}`)
    assert.equal(isAstudioUnsupportedModelId('zhipu/glm-5.3'), true)
    assert.equal(isAstudioUnsupportedModelId('zhipuX/glm'), false)
    // 有 supported_reasoning_levels → 推理；无 → 非推理。
    assert.equal(isAstudioReasoningModel('spark-x2.6'), true)
    assert.equal(isAstudioReasoningModel('plain-chat'), false)
  } finally {
    stub.restore()
  }
})

test('推理模型 chat → 打 /responses，body 是 Responses 形状，流被翻译成 chat chunk', async () => {
  const sse = [
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"你好"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}',
    '',
  ].join('\n')
  const stub = stubFetch([
    { match: '/api/v1/model-manager/models', respond: () => catalogBody([{ slug: 'spark-x2.6', supported_reasoning_levels: [{ effort: 'high' }] }]) },
    { match: '/model-gateway/v1/responses', respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
  ])
  try {
    await astudioChannel.catalog(CRED) // 填充推理登记
    const res = await astudioChannel.chat(CRED, {
      body: { model: 'spark-x2.6', stream: true, messages: [{ role: 'system', content: 'be nice' }, { role: 'user', content: 'hi' }] },
      signal: undefined,
    })
    const responsesCall = stub.calls.find((c) => c.url.includes('/responses'))
    assert.ok(responsesCall, '推理模型没走 /responses')
    const sent = JSON.parse(responsesCall.body)
    assert.equal(sent.model, 'spark-x2.6')
    assert.equal(sent.stream, true)
    assert.ok(Array.isArray(sent.input), 'Responses body 缺 input 数组')
    assert.equal(sent.instructions, 'be nice', 'system 应并入 instructions')
    assert.equal('messages' in sent, false, 'Responses body 不该带 messages')
    // 翻译后的流是 chat chunk
    const text = await res.text()
    assert.match(text, /chat\.completion\.chunk/)
    assert.match(text, /"content":"你好"/)
    assert.match(text, /\[DONE\]/)
  } finally {
    stub.restore()
  }
})

test('非推理模型 chat → 仍走 /chat/completions，body 原样透传', async () => {
  const stub = stubFetch([
    { match: '/api/v1/model-manager/models', respond: () => catalogBody([{ slug: 'plain-chat' }]) },
    { match: '/chat/completions', respond: () => json({ choices: [{ message: { content: 'ok' } }] }) },
  ])
  try {
    await astudioChannel.catalog(CRED)
    const reqBody = { model: 'plain-chat', stream: false, messages: [{ role: 'user', content: 'hi' }] }
    const res = await astudioChannel.chat(CRED, { body: reqBody })
    const chatCall = stub.calls.find((c) => c.url.includes('/chat/completions'))
    assert.ok(chatCall, '非推理模型没走 /chat/completions')
    assert.ok(chatCall.url.includes('https://cfg.example/v2/chat/completions'), `端点不对：${chatCall.url}`)
    assert.deepEqual(JSON.parse(chatCall.body), reqBody)
    assert.equal(res.status, 200)
  } finally {
    stub.restore()
  }
})

test('buildAstudioResponsesRequest：tools 扁平、max_tokens→max_output_tokens、reasoning_effort→reasoning.effort', () => {
  const body = buildAstudioResponsesRequest({
    model: 'builtin/YWJj',
    messages: [{ role: 'user', content: 'hi' }],
    tools: flattenAstudioToolsForResponses([{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }]),
    temperature: 0.3,
    maxTokens: 1234,
    reasoningEffort: 'high',
    stream: false,
  })
  assert.equal(body.model, 'abc', 'builtin/ 前缀应剥成裸 slug')
  assert.equal(body.max_output_tokens, 1234)
  assert.deepEqual(body.reasoning, { effort: 'high' })
  assert.deepEqual(body.tools, [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }])
  assert.equal(body.stream, false)
  assert.deepEqual(body.input, [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }])
})

test('astudioResponsesJsonToChat：非流式 Responses JSON → chat.completion', () => {
  const chat = astudioResponsesJsonToChat({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '答案' }] }],
    usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
  })
  assert.equal(chat.object, 'chat.completion')
  assert.equal(chat.choices[0].message.content, '答案')
  assert.equal(chat.choices[0].finish_reason, 'stop')
  assert.equal(chat.usage.prompt_tokens, 3)
  assert.equal(chat.usage.completion_tokens, 4)
})

test('studioVersion 抬到 3.7.1（checkin 请求头）', async () => {
  let captured
  const stub = stubFetch([{
    match: '/client-popups/pending',
    respond: ({ init }) => { captured = init?.headers; return json({ code: 0, data: [] }) },
  }])
  try {
    await astudioChannel.checkin({ accessToken: 'tok', ssoSessionId: 'sso' })
    assert.equal(captured.studioVersion, '3.7.1', `studioVersion 未抬：${captured?.studioVersion}`)
  } finally {
    stub.restore()
  }
})

test('flattenAstudioToolsForResponses：chat 嵌套 → Responses 扁平；astudioResponsesToChatSse 无 body 原样返回', () => {
  assert.deepEqual(
    flattenAstudioToolsForResponses([{ type: 'function', function: { name: 'x' } }]),
    [{ type: 'function', name: 'x' }],
  )
  const res = new Response('x', { status: 200 })
  Object.defineProperty(res, 'body', { value: null })
  assert.equal(astudioResponsesToChatSse(res), res)
})
