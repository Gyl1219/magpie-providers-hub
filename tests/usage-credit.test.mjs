// 逐请求积分（usage.credit）保真回归。
//
// 契约：magpie 内核只认响应 body 里 `usage.credit`（单数、数值）并写进该请求的
// credits（internal/gateway/chat.go 的 `Credit *float64 \`json:"credit"\``）。
// 本仓这些渠道原本会挑几个 token 键**手拼**新 usage，顺手把上游的 credit 丢掉；
// 这里锁死「重建 usage 时保留 credit」，同时锁死「上游没有 credit 就不许编」。
//
// 只做形状保真：没有任何一条真机响应给过 credit，所以不按余额差估算、不造数。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { withUsageCredit } = await import('../src/shared.mjs')
const { astudioResponsesJsonToChat } = await import('../src/astudio.mjs')
const { accioSseToOpenAi } = await import('../src/accio.mjs')
const anthropicBridge = await import('../src/anthropic-bridge.mjs')
const monkeycodeBridge = await import('../src/monkeycode-bridge.mjs')
const { cosyChunksToChatCompletion } = await import('../src/qwenwork-intl.mjs')
const { usageOf } = await import('../src/coze/project-chat.mjs')

const sseBody = (text) => new Response(text, { headers: { 'content-type': 'text/event-stream' } }).body

/** 把桥产出的 `data: {...}` 帧解析成对象。 */
const framesOf = async (generator) => {
  const out = []
  for await (const frame of generator) {
    const data = String(frame).replace(/^data: /, '').trim()
    if (data === '' || data === '[DONE]') continue
    out.push(JSON.parse(data))
  }
  return out
}

const usageFrames = (frames) => frames.filter((f) => f.usage !== undefined).map((f) => f.usage)

// ── shared ──────────────────────────────────────────────────────────────

test('withUsageCredit：上游给 credit 就并进 usage，不给就原样返回同一个对象', () => {
  const usage = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
  assert.deepEqual(withUsageCredit(usage, { credit: 1.25 }), { ...usage, credit: 1.25 })
  assert.equal(withUsageCredit(usage, {}), usage, '没有 credit 时不该产新对象')
  assert.equal(withUsageCredit(usage, { credit: -1 }), usage, '负数不是消耗，丢掉')
  assert.equal(withUsageCredit(usage, { credit: '1.25' }), usage, '字符串不猜，丢掉')
  assert.equal(withUsageCredit(usage, { credit: Number.NaN }), usage, 'NaN 丢掉')
  assert.deepEqual(withUsageCredit(undefined, { credit: 0 }), { credit: 0 }, '0 是合法值（本次不扣积分）')
  assert.deepEqual(withUsageCredit(undefined, { credit: 2 }), { credit: 2 }, '上游只给 credit 时也要带出去')
})

// ── AStudio（Responses 协议）────────────────────────────────────────────

test('AStudio：Responses 非流式 usage 带 credit → 转成 chat.completion 后仍在', () => {
  const out = astudioResponsesJsonToChat({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }],
    usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15, credit: 0.35 },
  })
  assert.equal(out.usage.credit, 0.35)
  assert.equal(out.usage.prompt_tokens, 11)
})

test('AStudio：上游没给 credit → 不许凭空写一条', () => {
  const out = astudioResponsesJsonToChat({
    status: 'completed',
    output: [],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })
  assert.equal(Object.hasOwn(out.usage, 'credit'), false)
})

// ── Accio（Gemini 风格的 usage_metadata）────────────────────────────────

test('Accio：usage_metadata 带 credit → 收尾 usage 帧带上，缺省不写', async () => {
  const withCredit = await framesOf(accioSseToOpenAi(sseBody(
    'data: {"content":{"parts":[{"text":"你好"}]},"usage_metadata":{"prompt_token_count":7,"candidates_token_count":2,"credit":0.8}}\n'
    + 'data: {"finish_reason":"STOP"}\n',
  ), { model: 'qwen3-max' }))
  const usages = usageFrames(withCredit)
  assert.equal(usages.length, 1)
  assert.equal(usages[0].credit, 0.8)
  assert.equal(usages[0].prompt_tokens, 7)

  const withoutCredit = await framesOf(accioSseToOpenAi(sseBody(
    'data: {"content":{"parts":[{"text":"你好"}]},"usage_metadata":{"prompt_token_count":7,"candidates_token_count":2}}\n'
    + 'data: {"finish_reason":"STOP"}\n',
  ), { model: 'qwen3-max' }))
  const plain = usageFrames(withoutCredit)
  assert.equal(plain.length, 1)
  assert.equal(Object.hasOwn(plain[0], 'credit'), false)
})

// ── Anthropic 桥（monkeycode / monkeycode-intl / baizhi 共用）────────────

for (const [label, bridge] of [
  ['anthropic-bridge（baizhi）', anthropicBridge],
  ['monkeycode-bridge（monkeycode / -intl）', monkeycodeBridge],
]) {
  test(`${label}：message_start 的 usage.credit 合并后仍出现在收尾 usage 帧`, async () => {
    const frames = await framesOf(bridge.anthropicSseToOpenAi(sseBody([
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"credit":1.4}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')), { model: 'claude-sonnet-4' }))
    const usages = usageFrames(frames)
    assert.equal(usages.length, 1)
    assert.equal(usages[0].credit, 1.4)
    assert.equal(usages[0].completion_tokens, 3)
  })

  test(`${label}：非流式 JSON 的 usage.credit 不被翻译层丢掉`, () => {
    const out = bridge.anthropicJsonToOpenAi({
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'text', text: '你好' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 2, credit: 0.6 },
    }, { model: 'claude-sonnet-4' })
    assert.equal(out.usage.credit, 0.6)
  })
}

// ── 千问办公国际版（COSY 信封内层 chunk）────────────────────────────────

test('千问办公国际版：内层 usage.credit 聚合后仍带出，缺省不写', () => {
  const chunks = [{ delta: { content: '你好' }, finishReason: 'stop' }]
  const withCredit = cosyChunksToChatCompletion({
    chunks,
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, credit: 0.12 },
  })
  assert.equal(withCredit.usage.credit, 0.12)

  const withoutCredit = cosyChunksToChatCompletion({
    chunks,
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  })
  assert.equal(Object.hasOwn(withoutCredit.usage, 'credit'), false)
})

// ── 扣子 Coze 项目对话（message_end.token_cost）─────────────────────────

test('扣子：message_end.token_cost 带 credit → usage 带上；没有 token_cost 就整条不发', () => {
  const withCredit = usageOf({
    type: 'message_end',
    content: { message_end: { token_cost: { input_tokens: 30, output_tokens: 12, total_tokens: 42, credit: 0.2 } } },
  })
  assert.equal(withCredit.credit, 0.2)
  assert.equal(withCredit.total_tokens, 42)

  const plain = usageOf({
    type: 'message_end',
    content: { message_end: { token_cost: { input_tokens: 30, output_tokens: 12, total_tokens: 42 } } },
  })
  assert.equal(Object.hasOwn(plain, 'credit'), false)

  assert.equal(usageOf({ type: 'message_end', content: {} }), undefined)
})
