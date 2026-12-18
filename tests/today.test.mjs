// Today 国内 / 国际渠道（全部 stub fetch，不发真实请求、不写宿主）。
//
// 覆盖三件最容易回归的事：
//   ① Cookie 归一化：用户会从 DevTools / cURL / JSON 各种形态粘贴；
//   ② 协议链：Cookie→/api/token 换 JWT（内存缓存，401 强刷一次）→ /v1/* 带 Bearer；
//   ③ 轮询式对话：POST /v1/messages 后轮询到 completed，按宿主需要出 JSON 或 SSE。
//
// 真机未验证：本机没有 Today 账号 Cookie，本文件只证明协议拼装正确（单测通过、真机未验证）。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  TODAY,
  TODAY_INTL,
  TODAY_KNOWN_MODELS,
  normalizeTodayCookieInput,
  detectRealmHint,
  parseTodayModelsFromPricingStatus,
  resolveTodayModelEntry,
  optionIdOf,
  buildTodayPrompt,
  textOfTodayMessage,
  classifyTodayStatus,
  fallbackModelsOf,
  makeTodayChannel,
} = await import('../src/today-shared.mjs')
const { todayChannel } = await import('../src/today.mjs')
const { todayIntlChannel } = await import('../src/today-intl.mjs')

// ── fetch 桩 ──────────────────────────────────────────────────────────────

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function installFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', init })
    return handler(String(url), init)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

/** 统一的 successful 路由：token → model-option → messages → conversations。 */
function happyRoutes(overrides = {}) {
  return (url, init) => {
    const method = init.method ?? 'GET'
    if (url.endsWith('/api/token')) return overrides.token ?? json({ token: overrides.jwt ?? 'JWT-1', expiresIn: 3600 })
    if (url.includes('/v1/pricing/model-option')) return overrides.modelOption ?? json({ ok: true })
    if (url.includes('/v1/messages')) return overrides.messages ?? json({ threadId: 'thread-1', messageId: 'mid-1' })
    if (url.includes('/v1/conversations/messages')) {
      return overrides.conversations ?? json({
        items: [{
          threadId: 'thread-1',
          role: 'assistant',
          state: 'completed',
          body: { parts: [{ messageType: 'text', content: { text: '你好，我是 Today' } }] },
        }],
      })
    }
    if (url.includes('/v1/pricing/status')) {
      const v = overrides.status
      return typeof v === 'function' ? v() : (v ?? json({ status: { modelOptions: { options: [] } } }))
    }
    return json({}, 404)
  }
}

// ── Cookie 归一化 ─────────────────────────────────────────────────────────

test('Cookie 归一化：裸串 / 前缀 / 多行 / JSON / PowerShell 形态', () => {
  assert.equal(normalizeTodayCookieInput('session_token=abc.def').text, 'session_token=abc.def')
  assert.equal(
    normalizeTodayCookieInput('Cookie: session_token=abc; other=1').text,
    'session_token=abc; other=1',
  )
  // 属性键剔除
  assert.equal(
    normalizeTodayCookieInput('session_token=abc; Path=/; Domain=todayai.cn; HttpOnly').text,
    'session_token=abc',
  )
  // 多行（tab 分隔）
  assert.equal(
    normalizeTodayCookieInput('session_token=abc\tfoo=2').text,
    'session_token=abc; foo=2',
  )
  // JSON 数组形态
  assert.equal(
    normalizeTodayCookieInput('[{"name":"session_token","value":"x.y"}]').text,
    'session_token=x.y',
  )
  // JSON 对象 cookie_raw 形态
  assert.equal(
    normalizeTodayCookieInput('{"cookie_raw":"session_token=zzz"}').text,
    'session_token=zzz',
  )
  // PowerShell System.Net.Cookie 形态
  assert.equal(
    normalizeTodayCookieInput('new System.Net.Cookie("session_token","p.q")').text,
    'session_token=p.q',
  )
  // 空
  assert.equal(normalizeTodayCookieInput('').text, '')
  assert.equal(normalizeTodayCookieInput(undefined).text, '')
})

test('detectRealmHint 能区分两站（用于误填提示）', () => {
  assert.equal(detectRealmHint('x=1; Domain=todayai.cn'), 'cn')
  assert.equal(detectRealmHint('x=1; Domain=mytoday.cn'), 'cn')
  assert.equal(detectRealmHint('x=1; Domain=today.ai'), 'global')
  assert.equal(detectRealmHint('nothing here'), undefined)
})

// ── 模型解析 ──────────────────────────────────────────────────────────────

test('parseTodayModelsFromPricingStatus：跳过 disabled、剥 model. 前缀、已知才有 limit', () => {
  const models = parseTodayModelsFromPricingStatus({
    status: {
      modelOptions: {
        options: [
          { id: 'model.deepseek-v4.1-flash', display: { title: 'DeepSeek V4.1 Flash' } },
          { id: 'model.glm-5.3', disabled: true },
          { id: 'model.brand-new-model' },
        ],
      },
    },
  })
  assert.deepEqual(Object.keys(models).sort(), ['brand-new-model', 'deepseek-v4.1-flash'])
  assert.deepEqual(models['deepseek-v4.1-flash'].limit, { context: 131_072, output: 8192 })
  // 未知模型不虚构 limit（假分母比没有更糟）
  assert.equal(models['brand-new-model'].limit, undefined)
  assert.equal(models['brand-new-model'].name, 'brand-new-model')
  // Today 不支持工具调用：目录必须声明 tool_call=false
  assert.equal(models['deepseek-v4.1-flash'].tool_call, false)
})

test('resolveTodayModelEntry / optionIdOf：已知映射、未知透传 model.<bare>', () => {
  assert.equal(resolveTodayModelEntry('deepseek-v4.1-flash').name, 'DeepSeek V4.1 Flash')
  assert.equal(resolveTodayModelEntry('model.glm-5.3').id, 'glm-5.3')
  assert.equal(resolveTodayModelEntry('nope'), undefined)
  assert.equal(optionIdOf('glm-5.3'), 'model.glm-5.3')
  assert.equal(optionIdOf('model.glm-5.3'), 'model.glm-5.3')
  assert.equal(optionIdOf('mystery'), 'model.mystery')
})

test('buildTodayPrompt：系统指令 / 历史对话 / 当前消息三段', () => {
  const prompt = buildTodayPrompt([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
  ])
  assert.match(prompt, /\[系统指令\]\n你是助手/)
  assert.match(prompt, /\[历史对话\]\n用户：第一问\n助手：第一答/)
  assert.match(prompt, /\[当前消息\]\n第二问$/)
})

test('textOfTodayMessage：拼接 body.parts 里 text 段', () => {
  assert.equal(
    textOfTodayMessage({ body: { parts: [{ messageType: 'text', content: { text: 'AB' } }, { messageType: 'text', content: { text: 'C' } }] } }),
    'ABC',
  )
  assert.equal(textOfTodayMessage({ content: 'plain' }), 'plain')
  assert.equal(textOfTodayMessage({}), '')
})

test('classifyTodayStatus：401→auth / 429 / 402 / 5xx→server', () => {
  assert.deepEqual(classifyTodayStatus(401), { kind: 'auth', status: 401 })
  assert.deepEqual(classifyTodayStatus(429), { kind: 'rate_limit', status: 429 })
  assert.deepEqual(classifyTodayStatus(402), { kind: 'quota', status: 402 })
  assert.deepEqual(classifyTodayStatus(503), { kind: 'server', status: 502 })
  assert.deepEqual(classifyTodayStatus(422), { kind: 'invalid_request', status: 400 })
})

// ── 渠道对象形状 ─────────────────────────────────────────────────────────

test('两条渠道 id / displayName / fallbackModels 正确且互不相同', () => {
  assert.equal(todayChannel.id, 'today')
  assert.equal(todayIntlChannel.id, 'today-intl')
  assert.equal(todayChannel.displayName, 'Today (国内版)')
  assert.equal(todayIntlChannel.displayName, 'Today (国际版)')
  // fallbackModels 必须是普通对象（聚合层 Object.keys 取数量）
  assert.deepEqual(Object.keys(todayChannel.fallbackModels).sort(), TODAY_KNOWN_MODELS.map((m) => m.id).sort())
  assert.equal(typeof todayChannel.catalog, 'function')
  assert.equal(typeof todayChannel.chat, 'function')
  assert.equal(todayChannel.checkin().outcome, 'inactive')
  // 只在 Cookie 缺失时判过期
  assert.equal(todayChannel.expired({}), true)
  assert.equal(todayChannel.expired({ cookie: 'session_token=x' }), false)
})

// ── 目录：JWT 换取与缓存 ─────────────────────────────────────────────────

test('catalog：Cookie→JWT→/v1/pricing/status，JWT 有缓存只换一次', async () => {
  // ⚠️ 每次调用都要**新建** Response：Response body 只能读一次，复用会让第二次退兜底
  const stub = installFetch(happyRoutes({
    status: () => json({ status: { modelOptions: { options: [{ id: 'model.glm-5.3' }] } } }),
  }))
  try {
    const channel = makeTodayChannel(TODAY)
    const first = await channel.catalog({ cookie: 'session_token=cache-test-1' })
    const second = await channel.catalog({ cookie: 'session_token=cache-test-1' })
    assert.deepEqual(Object.keys(first), ['glm-5.3'])
    assert.deepEqual(Object.keys(second), ['glm-5.3'])
    const tokenCalls = stub.calls.filter((c) => c.url.endsWith('/api/token'))
    assert.equal(tokenCalls.length, 1, 'JWT 应命中缓存，第二次不再换 token')
    // 请求带 Bearer
    const statusCall = stub.calls.find((c) => c.url.includes('/v1/pricing/status'))
    assert.equal(statusCall.init.headers.authorization, 'Bearer JWT-1')
  } finally { stub.restore() }
})

test('catalog：未登录 / 401 一律退兜底目录', async () => {
  const noCookie = makeTodayChannel(TODAY)
  const fallback = await noCookie.catalog({})
  assert.deepEqual(Object.keys(fallback).sort(), TODAY_KNOWN_MODELS.map((m) => m.id).sort())

  const stub = installFetch(() => json({ error: 'denied' }, 401))
  try {
    const channel = makeTodayChannel(TODAY)
    const out = await channel.catalog({ cookie: 'session_token=dead-cookie-401' })
    assert.deepEqual(Object.keys(out).sort(), TODAY_KNOWN_MODELS.map((m) => m.id).sort())
  } finally { stub.restore() }
})

// ── 对话：非流式 ─────────────────────────────────────────────────────────

test('chat 非流式：发消息 + 轮询 completed → OpenAI JSON', async () => {
  const stub = installFetch(happyRoutes())
  try {
    const channel = makeTodayChannel(TODAY)
    const res = await channel.chat(
      { cookie: 'session_token=chat-nonstream-1' },
      { body: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: '在吗' }] } },
    )
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.object, 'chat.completion')
    assert.equal(data.choices[0].message.content, '你好，我是 Today')
    // 切模型打过一次
    assert.ok(stub.calls.some((c) => c.url.includes('/v1/pricing/model-option')))
    // 发消息 body 是 Today 的形态
    const send = stub.calls.find((c) => c.url.includes('/v1/messages'))
    const sentBody = JSON.parse(send.init.body)
    assert.equal(sentBody.channel, 'main')
    assert.equal(sentBody.messageType, 'text')
    assert.match(sentBody.clientMessageId, /^msg_[0-9a-f]+$/)
  } finally { stub.restore() }
})

// ── 对话：流式 ───────────────────────────────────────────────────────────

test('chat 流式：SSE chunk 含 delta 与 [DONE]', async () => {
  const stub = installFetch(happyRoutes())
  try {
    const channel = makeTodayChannel(TODAY)
    const res = await channel.chat(
      { cookie: 'session_token=chat-stream-1' },
      { body: { model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: '在吗' }] } },
    )
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    const text = await res.text()
    assert.match(text, /"object":"chat.completion.chunk"/)
    assert.match(text, /你好，我是 Today/)
    assert.match(text, /data: \[DONE\]/)
  } finally { stub.restore() }
})

/** 回复消息带逐请求积分（测试用上游字段位置：usage.credit 或顶层 credit）。 */
function routesWithCredit(credit, { nested = true } = {}) {
  const item = {
    threadId: 'thread-1',
    role: 'assistant',
    state: 'completed',
    body: { parts: [{ messageType: 'text', content: { text: '你好，我是 Today' } }] },
  }
  if (nested) item.usage = { credit }
  else item.credit = credit
  return happyRoutes({ conversations: json({ items: [item] }) })
}

const parseSseFrames = (text) => text.split('\n\n')
  .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
  .map((block) => JSON.parse(block.slice('data: '.length)))

test('chat 非流式：上游 usage.credit / 顶层 credit 原样落到 OpenAI usage', async () => {
  for (const [credit, nested] of [[1.25, true], [0.5, false]]) {
    const stub = installFetch(routesWithCredit(credit, { nested }))
    try {
      const channel = makeTodayChannel(TODAY)
      const res = await channel.chat(
        { cookie: `session_token=credit-${credit}-${nested ? 'n' : 't'}` },
        { body: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: '在吗' }] } },
      )
      const data = await res.json()
      assert.equal(data.choices[0].message.content, '你好，我是 Today')
      assert.deepEqual(data.usage, { credit })
    } finally { stub.restore() }
  }
})

test('chat 非流式：上游没有 credit 不写 usage，字符串/负数也不认', async () => {
  for (const [label, credit] of [['none', undefined], ['string', '1.5'], ['negative', -1]]) {
    const stub = installFetch(routesWithCredit(credit, { nested: credit !== undefined }))
    try {
      const channel = makeTodayChannel(TODAY)
      const res = await channel.chat(
        { cookie: `session_token=credit-${label}` },
        { body: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: '在吗' }] } },
      )
      const data = await res.json()
      assert.equal('usage' in data, false, `${label}: 不应凭空生成 usage`)
    } finally { stub.restore() }
  }
})

test('chat 流式：带 credit 时只在终帧附 usage，没有时不写', async () => {
  for (const [label, credit] of [['with-credit', 2.5], ['no-credit', undefined]]) {
    const stub = installFetch(credit === undefined ? happyRoutes() : routesWithCredit(credit))
    try {
      const channel = makeTodayChannel(TODAY)
      const res = await channel.chat(
        { cookie: `session_token=stream-credit-${label}` },
        { body: { model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: '在吗' }] } },
      )
      const text = await res.text()
      const frames = parseSseFrames(text)
      const terminal = frames.at(-1)
      assert.equal(terminal.choices[0].finish_reason, 'stop')
      if (credit === undefined) {
        assert.equal(frames.some((frame) => 'usage' in frame), false)
      } else {
        assert.deepEqual(terminal.usage, { credit })
        assert.equal(frames.slice(0, -1).some((frame) => 'usage' in frame), false, 'usage 只放终帧')
      }
    } finally { stub.restore() }
  }
})

// ── 错误分流 ─────────────────────────────────────────────────────────────

test('chat：无 Cookie → 401 且带 X-Magpie-Sign-In', async () => {
  const channel = makeTodayChannel(TODAY)
  const res = await channel.chat({}, { body: { messages: [{ role: 'user', content: 'x' }] } })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get('X-Magpie-Sign-In'), 'expired')
  assert.equal((await res.json()).error.type, 'auth_error')
})

test('chat：发消息 429 → 429（让 magpie 换号）', async () => {
  const stub = installFetch(happyRoutes({ messages: json({ error: 'rate limited' }, 429) }))
  try {
    const channel = makeTodayChannel(TODAY)
    const res = await channel.chat(
      { cookie: 'session_token=chat-429-1' },
      { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'x' }] } },
    )
    assert.equal(res.status, 429)
  } finally { stub.restore() }
})

test('chat：发消息 402 → 402（额度不足）', async () => {
  const stub = installFetch(happyRoutes({ messages: json({ error: 'no quota' }, 402) }))
  try {
    const channel = makeTodayChannel(TODAY)
    const res = await channel.chat(
      { cookie: 'session_token=chat-402-1' },
      { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'x' }] } },
    )
    assert.equal(res.status, 402)
  } finally { stub.restore() }
})

test('chat：轮询中途 401 → 401 + 摘号（会话过期）', async () => {
  let tokenCalls = 0
  const stub = installFetch((url, init) => {
    if (url.endsWith('/api/token')) return json({ token: `JWT-${++tokenCalls}`, expiresIn: 3600 })
    if (url.includes('/v1/pricing/model-option')) return json({ ok: true })
    if (url.includes('/v1/messages')) return json({ threadId: 't', messageId: 'm' })
    if (url.includes('/v1/conversations/messages')) return json({ error: 'expired' }, 401)
    return json({}, 404)
  })
  try {
    const channel = makeTodayChannel(TODAY)
    const res = await channel.chat(
      { cookie: 'session_token=chat-expire-1' },
      { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'x' }] } },
    )
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('X-Magpie-Sign-In'), 'expired')
  } finally { stub.restore() }
})

test('fallbackModelsOf：普通对象、含 limit、tool_call=false', () => {
  const fb = fallbackModelsOf()
  assert.deepEqual(Object.keys(fb).sort(), TODAY_KNOWN_MODELS.map((m) => m.id).sort())
  assert.deepEqual(fb['glm-5.3'].limit, { context: 131_072, output: 8192 })
  assert.equal(fb['glm-5.3'].tool_call, false)
})

// ── 切模型：按账号记「当前 optionId」 + 同账号串行 ───────────────────────

test('切模型：A→B→A 第三次仍会重新 PUT（按账号记当前 optionId，计数 3）', async () => {
  const puts = []
  const stub = installFetch((url, init) => {
    if (url.endsWith('/api/token')) return json({ token: 'JWT-ABA', expiresIn: 3600 })
    if (url.includes('/v1/pricing/model-option')) {
      puts.push(JSON.parse(init.body).optionId)
      return json({ ok: true })
    }
    if (url.includes('/v1/messages')) return json({ threadId: 't-aba', messageId: 'm' })
    if (url.includes('/v1/conversations/messages')) {
      return json({ items: [{ threadId: 't-aba', role: 'assistant', state: 'completed', body: { parts: [{ messageType: 'text', content: { text: 'ok' } }] } }] })
    }
    return json({}, 404)
  })
  try {
    const channel = makeTodayChannel(TODAY)
    const cred = { cookie: 'session_token=aba-cache-eq2' }
    const send = (model) => channel.chat(cred, { body: { model, stream: false, messages: [{ role: 'user', content: 'x' }] } })
    await send('glm-5.3')
    await send('deepseek-v4.1-flash')
    await send('glm-5.3')
    assert.deepEqual(puts, ['model.glm-5.3', 'model.deepseek-v4.1-flash', 'model.glm-5.3'])
    assert.equal(puts.length, 3, 'A→B→A 的第三次必须重新 PUT（旧实现按 optionId 缓存只会 2 次）')
  } finally { stub.restore() }
})

test('切模型：同账号并发不同模型串行执行，PUT 与轮询不交错', async () => {
  const log = []
  const stub = installFetch((url, init) => {
    if (url.endsWith('/api/token')) return json({ token: 'JWT-SER', expiresIn: 3600 })
    if (url.includes('/v1/pricing/model-option')) {
      log.push('PUT:' + JSON.parse(init.body).optionId)
      return json({ ok: true })
    }
    if (url.includes('/v1/messages')) return json({ threadId: 't-ser', messageId: 'm' })
    if (url.includes('/v1/conversations/messages')) {
      log.push('POLL')
      return json({ items: [{ threadId: 't-ser', role: 'assistant', state: 'completed', body: { parts: [{ messageType: 'text', content: { text: 'ok' } }] } }] })
    }
    return json({}, 404)
  })
  try {
    const channel = makeTodayChannel(TODAY)
    const cred = { cookie: 'session_token=ser-eq1' }
    const a = channel.chat(cred, { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'A' }] } })
    const b = channel.chat(cred, { body: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: 'B' }] } })
    await Promise.all([a, b])
    const firstPut = log.indexOf('PUT:model.glm-5.3')
    const firstPoll = log.indexOf('POLL')
    const secondPut = log.indexOf('PUT:model.deepseek-v4.1-flash')
    assert.ok(firstPut >= 0 && firstPut < firstPoll, 'A 应先 PUT 再轮询')
    assert.ok(firstPoll < secondPut, 'B 的 PUT 必须排在 A 的轮询之后（串行、无交错）')
    assert.deepEqual(log.filter((x) => x.startsWith('PUT')).sort(), ['PUT:model.deepseek-v4.1-flash', 'PUT:model.glm-5.3'])
  } finally { stub.restore() }
})

// ── 锁生命周期：任何路径都必须释放；PUT 失败必须失败 ─────────────────────

const sleep2 = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 卡住就报错，避免「锁没释放」把用例挂死到 240s。 */
function withTimeout(promise, ms, label = '操作') {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时 ${ms}ms（疑似锁未释放）`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

test('锁：读 body 前取消 → 释放，同账号下一请求快速完成', async () => {
  const stub = installFetch(happyRoutes())
  try {
    const channel = makeTodayChannel(TODAY)
    const cred = { cookie: 'session_token=cancel-before-body' }
    const res = await channel.chat(cred, { body: { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'x' }] } })
    assert.equal(res.status, 200)
    await res.body.cancel() // 一块都没读就取消
    const t0 = Date.now()
    const res2 = await withTimeout(
      channel.chat(cred, { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'y' }] } }),
      2000, '下一请求',
    )
    assert.equal(res2.status, 200)
    assert.ok(Date.now() - t0 < 1500, '取消后下一请求不应卡在上一把锁上')
  } finally { stub.restore() }
})

test('锁：读第一块后取消 → 释放，同账号下一请求快速完成', async () => {
  const stub = installFetch(happyRoutes())
  try {
    const channel = makeTodayChannel(TODAY)
    const cred = { cookie: 'session_token=cancel-after-first' }
    const res = await channel.chat(cred, { body: { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'x' }] } })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false, '应能读到第一个 chunk')
    await reader.cancel() // 读一块后取消
    const t0 = Date.now()
    const res2 = await withTimeout(
      channel.chat(cred, { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'y' }] } }),
      2000, '下一请求',
    )
    assert.equal(res2.status, 200)
    assert.ok(Date.now() - t0 < 1500, '读一块后取消，锁也必须释放')
  } finally { stub.restore() }
})

test('锁：Response 被直接丢弃（不读不取消）→ 硬上限兜底释放', async () => {
  const stub = installFetch(happyRoutes())
  try {
    // 用小 lockHoldMs 模拟生产里的 fetchTimeoutMs+余量，快速验证「无人回调」也会释放。
    const channel = makeTodayChannel(TODAY, { lockHoldMs: 120 })
    const cred = { cookie: 'session_token=discard-response' }
    const res = await channel.chat(cred, { body: { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'x' }] } })
    assert.equal(res.status, 200)
    void res // 完全不读、不 cancel —— 模拟被直接丢弃
    await sleep2(260)
    const t0 = Date.now()
    const res2 = await withTimeout(
      channel.chat(cred, { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'y' }] } }),
      2000, '下一请求',
    )
    assert.equal(res2.status, 200)
    assert.ok(Date.now() - t0 < 1500, '丢弃 Response 后，硬上限必须释放锁')
  } finally { stub.restore() }
})

test('锁：排队等锁期间取消 → 立即返回、不占锁', async () => {
  const stub = installFetch(happyRoutes({
    conversations: json({ items: [{ threadId: 'thread-1', role: 'assistant', state: 'pending', body: { parts: [] } }] }),
  }))
  try {
    const channel = makeTodayChannel(TODAY, { lockHoldMs: 5000 })
    const cred = { cookie: 'session_token=abort-while-waiting' }
    // 第一个请求持锁（流式，不读完 → 一直占着）
    const first = await channel.chat(cred, { body: { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hold' }] } })
    assert.equal(first.status, 200)
    // 第二个请求排队，然后取消
    const ac = new AbortController()
    const t0 = Date.now()
    const secondP = channel.chat(cred, {
      body: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: 'q' }] },
      signal: ac.signal,
    })
    await sleep2(20)
    ac.abort()
    const second = await withTimeout(secondP, 1500, '取消的排队请求')
    assert.ok(second.status >= 400, '被取消的排队请求应返回错误而非挂起')
    assert.ok(Date.now() - t0 < 1200, '排队取消应立刻返回')
    await first.body.cancel() // 释放第一把锁
  } finally { stub.restore() }
})

test('PUT model-option 500 → 不发 /v1/messages，直接返回错误', async () => {
  let messagesCalled = 0
  const stub = installFetch((url, init = {}) => {
    if (url.endsWith('/api/token')) return json({ token: 'JWT-PUT500', expiresIn: 3600 })
    if (url.includes('/v1/pricing/model-option')) return json({ error: 'boom' }, 500)
    if (url.includes('/v1/messages')) { messagesCalled += 1; return json({ threadId: 't-p5' }) }
    if (url.includes('/v1/conversations/messages')) return json({ items: [] })
    return json({}, 404)
  })
  try {
    const channel = makeTodayChannel(TODAY)
    const cred = { cookie: 'session_token=put-500' }
    const res = await channel.chat(cred, { body: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'x' }] } })
    assert.ok(res.status >= 500, `切模型失败应返回错误状态，实际 ${res.status}`)
    assert.equal(messagesCalled, 0, '切模型失败后绝不能继续发消息（否则回复来自旧模型却被标成请求模型）')
    const payload = await res.json()
    assert.match(String(payload?.error?.message), /model-option/, '错误信息应指明是切模型失败')
  } finally { stub.restore() }
})
