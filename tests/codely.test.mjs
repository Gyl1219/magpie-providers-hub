// Codely（团结引擎）渠道测试 —— fetch 全部 mock，零真实网络请求。
//
// 覆盖：签名（LF 分隔、只覆盖 pathname、query/body 不参与、头形态）、签名密钥派生稳定、
// JWT exp 解码、过期判定、凭据归一、目录（兜底/远端映射/401 抛出）、
// 对话（未登录 401/缺 body 400/换发键后带签头透传/换发 401 打标/推理 401 打标）、
// 用量（字符串点数/多桶/exhausted/回落）、渠道契约、续期。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-codely-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')
process.env.DSH_HUB_SWITCH_PATH = join(sandbox, 'providers-hub.json')

const {
  codelyChannel,
  codelySigningKey,
  codelySignatureHeader,
  signedCodelyHeaders,
  decodeCodelyJwtExpMs,
  expired,
  buildUsageWindows,
  CHANNEL_ID,
  CHANNEL_NAME,
} = await import('../src/codely.mjs')

test.after(() => rmSync(sandbox, { recursive: true, force: true }))

const KEY = 'sk-codely-test-key'
const CHAT_URL = 'https://codely-litellm.tuanjie.cn/v1/chat/completions'
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(impl) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => { globalThis.fetch = original }
}

// ── 签名 ──────────────────────────────────────────────────────────────────

test('codelySigningKey：确定性、随 cli_api_key 变、是 32 字节', () => {
  const a = codelySigningKey('sk-a')
  const b = codelySigningKey('sk-a')
  const c = codelySigningKey('sk-b')
  assert.equal(a.length, 32)
  assert.ok(a.equals(b))
  assert.ok(!a.equals(c))
})

test('codelySignatureHeader：形如 v1.<ts>.<sig>，只覆盖 pathname（query 不参与）', () => {
  const ts = 1_700_000_000_000
  const h1 = codelySignatureHeader(KEY, `${CHAT_URL}`, ts)
  const h2 = codelySignatureHeader(KEY, `${CHAT_URL}?foo=bar`, ts)
  assert.match(h1, /^v1\.1700000000\.[A-Za-z0-9_-]+$/)
  assert.equal(h1, h2)
})

test('codelySignatureHeader：不同 path 签名不同、不同时间戳签名不同', () => {
  const ts = 1_700_000_000_000
  assert.notEqual(
    codelySignatureHeader(KEY, 'https://h/v1/chat/completions', ts),
    codelySignatureHeader(KEY, 'https://h/v1/models', ts),
  )
  assert.notEqual(
    codelySignatureHeader(KEY, CHAT_URL, ts),
    codelySignatureHeader(KEY, CHAT_URL, ts + 1000),
  )
})

test('signedCodelyHeaders：带 Bearer cli 键、UA、签名与 x-litellm-session-id', () => {
  const headers = signedCodelyHeaders({ cliApiKey: KEY, target: CHAT_URL, sessionId: 'sess-123' })
  assert.equal(headers.authorization, `Bearer ${KEY}`)
  assert.equal(headers['x-litellm-session-id'], 'sess-123')
  assert.match(headers['x-codely-signature'], /^v1\.\d+\.[A-Za-z0-9_-]+$/)
  assert.match(headers['user-agent'], /codely-cli/)
})

// ── JWT / 过期 ────────────────────────────────────────────────────────────

function jwt(payload) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`
}

test('decodeCodelyJwtExpMs：解出 exp（秒→毫秒），坏值返回 undefined', () => {
  assert.equal(decodeCodelyJwtExpMs(jwt({ exp: 1_700_000_000 })), 1_700_000_000_000)
  assert.equal(decodeCodelyJwtExpMs('not-a-jwt'), undefined)
  assert.equal(decodeCodelyJwtExpMs(jwt({})), undefined)
  assert.equal(decodeCodelyJwtExpMs(undefined), undefined)
})

test('expired：优先 expires_at，其次 JWT exp，缺省视为可用', () => {
  const now = 1_700_000_000_000
  assert.equal(expired({ expires_at: new Date(now - 1000).toISOString() }, now), true)
  assert.equal(expired({ expires_at: new Date(now + 1000).toISOString() }, now), false)
  assert.equal(expired({ access_token: jwt({ exp: 1_699_999_999 }) }, now), true)
  assert.equal(expired({ access_token: jwt({ exp: 1_700_000_001 }) }, now), false)
  assert.equal(expired({}, now), false)
})

// ── 用量映射 ──────────────────────────────────────────────────────────────

test('buildUsageWindows：逐桶映射、字符串点数、未知桶用原样名、exhausted 标已用光', () => {
  const windows = buildUsageWindows({
    remaining_points: '2400',
    is_exhausted: false,
    details: [
      { type: 'gift_credit', remaining_points: '2400', exhausted: false },
      { type: 'recharge_credit', remaining_points: '0', exhausted: true },
    ],
  })
  assert.equal(windows.length, 2)
  assert.equal(windows[0].name, '赠送积分')
  assert.match(windows[0].display, /剩余 2400 积分/)
  assert.equal(windows[1].name, 'recharge_credit')
  assert.match(windows[1].display, /已用光/)
  assert.equal(windows[1].aside, '已用光')
})

test('buildUsageWindows：无 details 时回落顶层；点数解析不出不误报 0', () => {
  const w = buildUsageWindows({ remaining_points: '512', is_exhausted: false })
  assert.equal(w.length, 1)
  assert.match(w[0].display, /剩余 512 积分/)
  // 空串 / 空白 / 非数字都不得被当成 0
  assert.deepEqual(buildUsageWindows({ remaining_points: '   ' }), [])
  assert.deepEqual(buildUsageWindows({ remaining_points: 'abc' }), [])
  assert.deepEqual(buildUsageWindows({}), [])
})

// ── 目录 ──────────────────────────────────────────────────────────────────

test('catalog：无凭据走兜底（codely-basic/core）', async () => {
  const models = await codelyChannel.catalog({}, {})
  assert.ok(models['codely-basic'])
  assert.ok(models['codely-core'])
})

test('catalog：远端 /api/model-status 的 modelGroup 当模型 id，status 不拼进展示名', async () => {
  const restore = stubFetch(async (url) => {
    assert.match(String(url), /\/api\/model-status$/)
    return json({ models: [
      { modelGroup: 'codely-basic', status: 'operational' },
      { modelGroup: 'codely-core', status: 'degraded' },
      { modelGroup: 'codely-max', status: 'operational' },
    ] })
  })
  try {
    const models = await codelyChannel.catalog({ access_token: 'jwt' }, {})
    assert.ok(models['codely-max'])
    // 展示名不含 status 字样
    assert.ok(!/degraded|operational/.test(models['codely-core'].name))
  } finally {
    restore()
  }
})

test('catalog：401 抛出（让宿主看见登录失效），500 回落兜底', async () => {
  const restore = stubFetch(async () => json({}, 401))
  try {
    await assert.rejects(() => codelyChannel.catalog({ access_token: 'jwt' }, {}), /登录态失效/)
  } finally {
    restore()
  }
  const restore2 = stubFetch(async () => json({}, 500))
  try {
    const models = await codelyChannel.catalog({ access_token: 'jwt' }, {})
    assert.ok(models['codely-basic'])
  } finally {
    restore2()
  }
})

// ── 对话 ──────────────────────────────────────────────────────────────────

test('chat：未登录 → 401 带 x-magpie-sign-in expired', async () => {
  const res = await codelyChannel.chat({}, { body: { model: 'codely-core', messages: [] } })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
})

test('chat：缺 body → 400', async () => {
  const res = await codelyChannel.chat({ access_token: 'jwt' }, {})
  assert.equal(res.status, 400)
})

test('chat：先换发 cli_api_key，再带签名头打推理，透传 200 响应', async () => {
  const calls = []
  const restore = stubFetch(async (url, init) => {
    const u = String(url)
    calls.push(u)
    if (u.endsWith('/api/api-token/cli-api-key')) {
      assert.equal(init.headers.authorization, 'Bearer jwt-access')
      return json({ cli_api_key: 'sk-minted', user_id: 'u1', rpm: 100, tpm: 1000 })
    }
    if (u.endsWith('/v1/chat/completions')) {
      assert.equal(init.headers.authorization, 'Bearer sk-minted')
      assert.match(init.headers['x-codely-signature'], /^v1\.\d+\./)
      assert.ok(init.headers['x-litellm-session-id'])
      const body = JSON.parse(init.body)
      assert.equal(body.model, 'codely-core')
      return json({ id: 'cmpl-1', choices: [{ message: { content: 'hi' } }] })
    }
    throw new Error('unexpected url ' + u)
  })
  try {
    const res = await codelyChannel.chat(
      { access_token: 'jwt-access' },
      { body: { model: 'codely-core', messages: [{ role: 'user', content: 'hi' }] } },
    )
    assert.equal(res.status, 200)
    assert.equal((await res.json()).id, 'cmpl-1')
    assert.equal(calls.length, 2)
  } finally {
    restore()
  }
})

test('chat：换发 cli_api_key 被 401 → 401 打标，不记账不换号', async () => {
  const restore = stubFetch(async (url) => {
    assert.match(String(url), /cli-api-key$/)
    return json({}, 401)
  })
  try {
    const res = await codelyChannel.chat({ access_token: 'jwt' }, { body: { model: 'codely-core', messages: [] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  } finally {
    restore()
  }
})

test('chat：推理上游 401 → 401 打标', async () => {
  const restore = stubFetch(async (url) => {
    if (String(url).endsWith('/api/api-token/cli-api-key')) return json({ cli_api_key: 'sk-x' })
    return new Response('{"error":"invalid signature"}', { status: 401, headers: { 'content-type': 'application/json' } })
  })
  try {
    const res = await codelyChannel.chat({ access_token: 'jwt' }, { body: { model: 'codely-core', messages: [] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  } finally {
    restore()
  }
})

// ── 续期 / 契约 ──────────────────────────────────────────────────────────

test('refresh：用 refresh_token 换新 access_token 并回填 expires_at', async () => {
  let persisted
  const restore = stubFetch(async (url, init) => {
    assert.match(String(url), /\/auth\/refresh$/)
    assert.equal(JSON.parse(init.body).refresh_token, 'rt-old')
    return json({ access_token: jwt({ exp: 2_000_000_000 }), refresh_token: 'rt-new' })
  })
  try {
    const merged = await codelyChannel.refresh({ refresh_token: 'rt-old' }, (c) => { persisted = c })
    assert.equal(merged.refresh_token, 'rt-new')
    assert.ok(merged.expires_at)
    assert.equal(persisted.refresh_token, 'rt-new')
  } finally {
    restore()
  }
})

test('refresh：没有 refresh_token 直接抛', async () => {
  await assert.rejects(() => codelyChannel.refresh({}), /没有 refresh token/)
})

test('codelyChannel：契约字段齐全，checkin 为 inactive', async () => {
  assert.equal(CHANNEL_ID, 'codely')
  assert.equal(CHANNEL_NAME, 'Codely (团结引擎)')
  assert.equal(codelyChannel.id, 'codely')
  assert.equal(typeof codelyChannel.beginLogin, 'function')
  assert.equal(typeof codelyChannel.login, 'function')
  assert.equal(typeof codelyChannel.catalog, 'function')
  assert.equal(typeof codelyChannel.chat, 'function')
  assert.equal(typeof codelyChannel.usage, 'function')
  assert.equal(typeof codelyChannel.refresh, 'function')
  assert.equal(typeof codelyChannel.expired, 'function')
  assert.ok(codelyChannel.fallbackModels && typeof codelyChannel.fallbackModels === 'object')
  assert.deepEqual(codelyChannel.checkin(), { outcome: 'inactive' })
})
