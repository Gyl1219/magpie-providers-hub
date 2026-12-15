// 玻尔·科学空间（Bohrium）渠道（src/bohr.mjs + src/bohr/*）的单测。
//
// 原则：**不打网络、不起浏览器、不读本机桌面端**。所有出网 / 起进程 / 读本机文件
// 的入口都通过 createBohrChannel({...overrides}) 注入替身（BOHR_DEPS 列出了默认实现）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BOHR_DEPS,
  CHANNEL_NAME,
  bohrChannel,
  createBohrChannel,
  expired,
} from '../src/bohr.mjs'
import {
  CHANNEL_ID,
  GATEWAY,
  PROVIDER_INVITE_CODE,
  provider,
  providerId,
  optionOf,
} from '../src/bohr/manifest.mjs'
import { GATEWAY_PATHS } from '../src/bohr/config.mjs'
import { ERROR_TEXT, BohrError } from '../src/bohr/http.mjs'
import { DESKTOP_LOGIN_URL } from '../src/bohr/login.mjs'
import { inviteChainStateFile } from '../src/bohr/invite-chain.mjs'
import { providerIdOf } from '../src/aggregate.mjs'

const CRED = Object.freeze({
  access: 'cpa_gateway_key_0001',
  refresh: 'brm-portal-token',
  expires: 0,
  accountId: '研究员甲',
  uid: 'uid-1001',
  keyId: 'kid-1',
  channel: 'bohr',
})

function stubLib(overrides = {}) {
  return { ...BOHR_DEPS, ...overrides }
}

// ── 身份与清单 ──────────────────────────────────────────────────────────

test('渠道身份：id=bohr、providerId=hub-bohr、显示名中文、兜底目录为空', () => {
  assert.equal(bohrChannel.id, CHANNEL_ID)
  assert.equal(bohrChannel.id, 'bohr')
  // 不显式声明 providerId：aggregate 的 providerIdOf 默认拼 `hub-<渠道 id>` = hub-bohr，
  // 与 manifest 的 provider.id 一致（显式声明会被 aggregate 守卫当成裸 id 要求登记）。
  assert.equal(bohrChannel.providerId, undefined)
  assert.equal(providerIdOf(bohrChannel), provider.id)
  assert.equal(CHANNEL_ID, 'bohr')
  assert.equal(providerId(), 'hub-bohr')
  assert.equal(bohrChannel.displayName, '玻尔·科学空间')
  assert.equal(CHANNEL_NAME, '玻尔·科学空间')
  assert.deepEqual(bohrChannel.fallbackModels, {})
})

test('渠道契约的方法都在，且是函数', () => {
  for (const key of ['beginLogin', 'refresh', 'expired', 'catalog', 'chat', 'images', 'video', 'usage', 'checkin']) {
    assert.equal(typeof bohrChannel[key], 'function', `缺 ${key}`)
  }
  assert.equal(bohrChannel.loginMethods.length, 2)
  assert.deepEqual(bohrChannel.loginMethods.map((m) => m.arg), ['browser', 'local'])
  assert.equal(bohrChannel.apiAuth.keyField, 'key')
  assert.match(bohrChannel.apiAuth.label, /cpa_/)
})

test('内置邀请码是维护者的码，不是上游默认码；邀请开关默认开', () => {
  assert.equal(PROVIDER_INVITE_CODE, 'BsUGi8tmUJDwcYMkRU48Ej')
  assert.notEqual(PROVIDER_INVITE_CODE, 'C3Ey16xb4X27W6c7AOZkot')
  assert.equal(provider.inviteCode, PROVIDER_INVITE_CODE)
  assert.equal(optionOf(undefined, 'invite'), true)
  assert.equal(optionOf({}, 'invite'), true)
  assert.equal(optionOf({ invite: false }, 'invite'), false)
  assert.equal(optionOf({ invite: true }, 'invite'), true)
  assert.equal(optionOf({ option: () => false }, 'invite'), false)
  assert.equal(optionOf({ option: () => undefined }, 'invite'), true)
})

test('上游地址常量指向 bohrium.com / dp.tech', () => {
  assert.equal(GATEWAY, 'https://open.bohrium.com/openapi/model-gateway/v1')
  assert.equal(provider.portal, 'https://token.bohrium.com')
  assert.equal(provider.platform, 'https://platform-gateway.dp.tech')
  assert.equal(GATEWAY_PATHS.chat, '/chat/completions')
  assert.equal(GATEWAY_PATHS.videos, '/videos')
})

test('expires：0 / 缺省 / 未来不算过期，只有正的过去时间才过期', () => {
  assert.equal(expired({ expires: 0 }), false)
  assert.equal(expired({}), false)
  assert.equal(expired(undefined), false)
  assert.equal(expired({ expires: Date.now() + 60_000 }), false)
  assert.equal(expired({ expires: 1_000 }, 2_000), true)
  assert.equal(expired({ expires: '1000' }, 2000), true)
})

test('邀请码链状态文件落在 ~/.magpie-providers-hub/（不写 magpie 配置目录）', () => {
  const home = join(tmpdir(), 'bohr-home-fake')
  const file = inviteChainStateFile({ homeDirectory: home })
  assert.equal(file, join(home, '.magpie-providers-hub', 'hub-bohr-invite-chain.json'))
  assert.ok(!file.includes(join('.config', 'magpie')))
})

// ── 浏览器登录 ──────────────────────────────────────────────────────────

function browserStubs(overrides = {}) {
  const calls = { find: [], launch: [], wait: [], login: [], stops: 0 }
  const lib = stubLib({
    findChromiumBrowser: (opts) => { calls.find.push(opts); return 'C:/chrome/chrome.exe' },
    launchChromiumLoginWindow: async (opts) => {
      calls.launch.push(opts)
      return { port: 43210, stop: async () => { calls.stops += 1 } }
    },
    waitForLoginToken: async (opts) => { calls.wait.push(opts); return 'brm-token-1' },
    loginWithToken: async (token, opts) => {
      calls.login.push({ token, opts })
      return { type: 'success', access: 'cpa_key', refresh: 'brm-token-1', expires: 0, accountId: '甲', uid: 'u1', keyId: 'k1' }
    },
    ...overrides,
  })
  return { lib, calls }
}

test('浏览器登录：立刻返回 started（url/opened/instructions/result），result 兑现带 channel 的凭据，关窗', async () => {
  const { lib, calls } = browserStubs()
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'browser', options: {} })
  // 立刻返回（不是 Promise）
  assert.equal(typeof started.then, 'undefined')
  assert.equal(started.url, DESKTOP_LOGIN_URL)
  assert.equal(started.opened, true)
  assert.equal(typeof started.instructions, 'string')
  assert.equal(typeof started.cancel, 'function')

  const credential = await started.result
  assert.deepEqual(credential, {
    type: 'success',
    channel: 'bohr',
    access: 'cpa_key',
    refresh: 'brm-token-1',
    expires: 0,
    accountId: '甲',
    uid: 'u1',
    keyId: 'k1',
  })
  assert.equal(calls.find.length, 1)
  assert.equal(calls.launch.length, 1)
  assert.equal(calls.launch[0].url, DESKTOP_LOGIN_URL)
  assert.equal(calls.launch[0].executable, 'C:/chrome/chrome.exe')
  assert.equal(calls.launch[0].profilePrefix, 'magpie-bohr-')
  assert.equal(calls.wait[0].port, 43210)
  assert.equal(calls.login[0].token, 'brm-token-1')
  assert.equal(calls.login[0].opts.bindInvite, true, '默认开启邀请绑定')
  assert.equal(calls.stops, 1, '登录结束必须关窗')
})

test('浏览器登录：options.invite=false 时不绑邀请', async () => {
  const { lib, calls } = browserStubs()
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'browser', options: { invite: false } })
  await started.result
  assert.equal(calls.login[0].opts.bindInvite, false)
})

test('浏览器登录：没有 Chromium 不抛错，result 拒绝并带可读原因', async () => {
  const { lib } = browserStubs({ findChromiumBrowser: () => '' })
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'browser', options: {} })
  assert.equal(typeof started.result.then, 'function')
  await assert.rejects(started.result, /没有找到 Chromium 内核浏览器/)
})

test('浏览器登录：启动浏览器失败 → result 拒绝，不抛同步异常', async () => {
  const { lib } = browserStubs({ launchChromiumLoginWindow: async () => { throw new BohrError('调试端口没起来', { status: 500 }) } })
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'browser', options: {} })
  await assert.rejects(started.result, /调试端口没起来/)
})

test('浏览器登录：等 cookie 失败也要关窗，result 拒绝', async () => {
  const { lib, calls } = browserStubs({ waitForLoginToken: async () => { throw new BohrError('等待登录超时', { status: 408 }) } })
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'browser', options: {} })
  await assert.rejects(started.result, /等待登录超时/)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.stops, 1)
})

// ── 本机导入登录 ────────────────────────────────────────────────────────

test('本机导入：读 localBrmToken → loginWithToken，url 为空、result 兑现凭据', async () => {
  const calls = { local: 0, login: [] }
  const lib = stubLib({
    localBrmToken: () => { calls.local += 1; return 'local-brm' },
    loginWithToken: async (token, opts) => {
      calls.login.push({ token, opts })
      return { type: 'success', access: 'cpa_local', refresh: 'local-brm', expires: 0, accountId: '乙', uid: 'u2', keyId: 'k2' }
    },
  })
  const channel = createBohrChannel(lib)
  const started = channel.beginLogin(() => {}, { arg: 'local', options: {} })
  assert.equal(started.url, '')
  assert.equal(typeof started.instructions, 'string')
  const credential = await started.result
  assert.equal(credential.channel, 'bohr')
  assert.equal(credential.access, 'cpa_local')
  assert.equal(calls.local, 1)
  assert.equal(calls.login[0].token, 'local-brm')
  assert.equal(calls.login[0].opts.bindInvite, true)
})

test('本机导入：没有桌面端登录信息 → result 拒绝，不抛同步异常', async () => {
  const lib = stubLib({ localBrmToken: () => { throw new BohrError('没有找到本机客户端的登录信息', { status: 404 }) } })
  const channel = createBohrChannel(lib)
  let started
  assert.doesNotThrow(() => { started = channel.beginLogin(() => {}, { arg: 'local', options: {} }) })
  await assert.rejects(started.result, /没有找到本机客户端的登录信息/)
})

// ── 续期 ────────────────────────────────────────────────────────────────

test('refresh：有 portal token → ensureGatewayKey 换出 access 并落盘', async () => {
  const seen = { token: null, persisted: null }
  const lib = stubLib({
    ensureGatewayKey: async (token) => { seen.token = token; return { key: 'cpa_rotated', keyId: 'kid-2', accountId: '新名字', uid: 'uid-1001' } },
  })
  const channel = createBohrChannel(lib)
  const next = await channel.refresh({ ...CRED }, async (value) => { seen.persisted = value })
  assert.equal(seen.token, 'brm-portal-token')
  assert.equal(next.access, 'cpa_rotated')
  assert.equal(next.refresh, 'brm-portal-token')
  assert.equal(next.expires, 0)
  assert.equal(next.keyId, 'kid-2')
  assert.equal(next.accountId, '研究员甲', '已有账号名保持不变')
  assert.equal(seen.persisted.access, 'cpa_rotated')
})

test('refresh：只有 API Key 没有 refresh → 抛 401 可读错误，不调 ensureGatewayKey', async () => {
  let called = 0
  const channel = createBohrChannel(stubLib({ ensureGatewayKey: async () => { called += 1; return { key: 'x' } } }))
  await assert.rejects(channel.refresh({ key: 'cpa_only' }), /无法续期/)
  assert.equal(called, 0)
  await assert.rejects(channel.refresh({}), new RegExp(ERROR_TEXT.signInExpired.slice(0, 6)))
  assert.equal(called, 0)
})

test('refresh：persist 失败也不影响返回新凭据', async () => {
  const channel = createBohrChannel(stubLib({ ensureGatewayKey: async () => ({ key: 'cpa_new', keyId: 'k', accountId: 'a', uid: 'u' }) }))
  const next = await channel.refresh({ ...CRED }, async () => { throw new Error('磁盘满') })
  assert.equal(next.access, 'cpa_new')
})

test('refresh：ensureGatewayKey 没给 key → 抛 502', async () => {
  const channel = createBohrChannel(stubLib({ ensureGatewayKey: async () => ({ accountId: 'a', uid: 'u' }) }))
  await assert.rejects(channel.refresh({ ...CRED }), /没有拿到模型网关 API Key/)
})

// ── 目录 ────────────────────────────────────────────────────────────────

const MODEL_ROWS = Object.freeze({
  'deepseek-v3': {
    id: 'deepseek-v3',
    name: 'DeepSeek V3',
    reasoning: true,
    tool_call: true,
    capabilities: { reasoning: true, toolcall: true, attachment: true, input: { text: true, image: true }, output: { text: true } },
    limit: { context: 128000, output: 8192 },
    variants: { low: {}, high: {} },
    rate: 1,
  },
  'img-1': {
    id: 'img-1',
    name: 'Img 1',
    api: { id: 'img-1', url: '/images/generations', npm: '@ai-sdk/openai-compatible' },
    capabilities: { reasoning: false, toolcall: false, input: { text: true }, output: { image: true, text: false } },
    modalities: { output: ['image'] },
  },
})

test('catalog：没有 access 不请求上游，返回空目录', async () => {
  let called = 0
  const channel = createBohrChannel(stubLib({ listModels: async () => { called += 1; return MODEL_ROWS } }))
  assert.deepEqual(await channel.catalog({}), {})
  assert.deepEqual(await channel.catalog(undefined), {})
  assert.deepEqual(await channel.catalog({ key: '' }), {})
  assert.equal(called, 0)
})

test('catalog：API Key 凭据的 key 当作 access 传给 listModels', async () => {
  const seen = []
  const channel = createBohrChannel(stubLib({ listModels: async ({ auth, signal }) => { seen.push({ auth, signal }); return MODEL_ROWS } }))
  const models = await channel.catalog({ key: 'cpa_apikey' })
  assert.equal(seen[0].auth.access, 'cpa_apikey')
  assert.equal(seen[0].auth.refresh, '')
  assert.ok(models['deepseek-v3'])
})

test('catalog：chat 条目补成 hub 形状（capabilities / modalities / limit / variants / rate）', async () => {
  const channel = createBohrChannel(stubLib({ listModels: async () => MODEL_ROWS }))
  const models = await channel.catalog({ ...CRED })
  const chat = models['deepseek-v3']
  assert.equal(chat.id, 'deepseek-v3')
  assert.equal(chat.name, 'DeepSeek V3')
  assert.equal(chat.tool_call, true)
  assert.equal(chat.capabilities.temperature, true)
  assert.equal(chat.capabilities.reasoning, true)
  assert.equal(chat.capabilities.attachment, true)
  assert.deepEqual(chat.capabilities.input, { text: true, image: true, audio: false, video: false, pdf: false })
  assert.deepEqual(chat.capabilities.output, { text: true, image: false, audio: false, video: false })
  assert.deepEqual(chat.modalities.input.sort(), ['image', 'text'])
  assert.deepEqual(chat.modalities.output, ['text'])
  assert.deepEqual(chat.limit, { context: 128000, output: 8192 })
  assert.deepEqual(chat.variants, { low: {}, high: {} })
  assert.equal(chat.rate, 1)
  assert.equal(chat.status, 'active')
  assert.equal(chat.api, undefined, 'chat 条目不带 api 字段')
})

test('catalog：非 chat 条目保留 api 与 image 模态，temperature 为 false，不编 limit', async () => {
  const channel = createBohrChannel(stubLib({ listModels: async () => MODEL_ROWS }))
  const models = await channel.catalog({ ...CRED })
  const image = models['img-1']
  assert.equal(image.id, 'img-1')
  assert.equal(image.tool_call, false)
  assert.equal(image.capabilities.temperature, false)
  assert.deepEqual(image.modalities.output, ['image'])
  assert.equal(image.limit, undefined)
  assert.equal(image.api.url, '/images/generations')
  assert.equal(image.api.npm, '@ai-sdk/openai-compatible')
})

test('catalog：上游失败向上抛（由 aggregate 接成 fallback / 未登录态）', async () => {
  const channel = createBohrChannel(stubLib({ listModels: async () => { throw new BohrError('登录已失效', { status: 401, signIn: 'expired' }) } }))
  await assert.rejects(channel.catalog({ ...CRED }), /登录已失效/)
})

// ── 聊天 / 图片 / 视频 ──────────────────────────────────────────────────

function forwardStub(respond = () => new Response('{"id":"chatcmpl-1"}', { status: 200, headers: { 'content-type': 'application/json' } })) {
  const calls = []
  const forward = async (request, init) => {
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) ? await request.text() : ''
    calls.push({
      url: request.url,
      method: request.method,
      contentType: request.headers.get('content-type'),
      body,
      auth: init?.auth,
      signal: init?.signal,
    })
    return respond(request)
  }
  return { calls, forward }
}

test('chat：把 body 发到 {GATEWAY}/chat/completions，access 来自 key 字段也认', async () => {
  const { calls, forward } = forwardStub()
  const channel = createBohrChannel(stubLib({ forward }))
  const response = await channel.chat({ key: 'cpa_apikey' }, { body: { model: 'deepseek-v3', messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${GATEWAY}${GATEWAY_PATHS.chat}`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].contentType, 'application/json')
  assert.deepEqual(JSON.parse(calls[0].body), { model: 'deepseek-v3', messages: [{ role: 'user', content: '你好' }] })
  assert.equal(calls[0].auth.access, 'cpa_apikey')
})

test('chat：没有 Key → 401 + X-Magpie-Sign-In: expired，不调 forward', async () => {
  const { calls, forward } = forwardStub()
  const channel = createBohrChannel(stubLib({ forward }))
  for (const credential of [undefined, {}, { access: '' }, { key: '   ' }]) {
    const response = await channel.chat(credential, { body: { model: 'x' } })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('X-Magpie-Sign-In'), 'expired')
  }
  assert.equal(calls.length, 0)
})

test('chat：body 缺失 → 400 可读错误（契约：chat(credential, { body, signal })）', async () => {
  const { calls, forward } = forwardStub()
  const channel = createBohrChannel(stubLib({ forward }))
  const response = await channel.chat({ ...CRED })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /请求体缺失/)
  assert.equal(calls.length, 0)
})

test('chat：forward 抛 BohrError → errorResponse 形状；AbortError 原样抛', async () => {
  const channel = createBohrChannel(stubLib({ forward: async () => { throw new BohrError('上游炸了', { status: 502 }) } }))
  const response = await channel.chat({ ...CRED }, { body: { model: 'x' } })
  assert.equal(response.status, 502)
  assert.match((await response.json()).error.message, /上游炸了/)

  const abort = new Error('已取消')
  abort.name = 'AbortError'
  const channel2 = createBohrChannel(stubLib({ forward: async () => { throw abort } }))
  await assert.rejects(channel2.chat({ ...CRED }, { body: { model: 'x' } }), (error) => error === abort)
})

test('images：POST 到 /images/generations，body 原样带过去', async () => {
  const { calls, forward } = forwardStub(() => new Response('{"data":[{"url":"https://x/1.png"}]}', { status: 200, headers: { 'content-type': 'application/json' } }))
  const channel = createBohrChannel(stubLib({ forward }))
  const response = await channel.images({ ...CRED }, { body: { model: 'img-1', prompt: '一只猫' } })
  assert.equal(response.status, 200)
  assert.equal(calls[0].url, `${GATEWAY}${GATEWAY_PATHS.images}`)
  assert.equal(JSON.parse(calls[0].body).prompt, '一只猫')
})

test('video：POST /v1/videos → {GATEWAY}/videos；GET /videos/{id}/content → 同后缀、无 body', async () => {
  const { calls, forward } = forwardStub()
  const channel = createBohrChannel(stubLib({ forward }))
  await channel.video({ ...CRED }, { method: 'POST', pathname: '/v1/videos', body: { model: 'v-1', size: '1080x1920' } })
  assert.equal(calls[0].url, `${GATEWAY}${GATEWAY_PATHS.videos}`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(JSON.parse(calls[0].body).size, '1080x1920')

  await channel.video({ ...CRED }, { method: 'GET', pathname: '/v1/videos/abc/content' })
  assert.equal(calls[1].url, `${GATEWAY}/videos/abc/content`)
  assert.equal(calls[1].method, 'GET')
  assert.equal(calls[1].body, '')
})

test('video：无法识别的 pathname → 400；没有 Key → 401 + expired', async () => {
  const { calls, forward } = forwardStub()
  const channel = createBohrChannel(stubLib({ forward }))
  const bad = await channel.video({ ...CRED }, { method: 'POST', pathname: '/v1/whatever' })
  assert.equal(bad.status, 400)
  assert.equal(calls.length, 0)

  const denied = await channel.video({}, { method: 'GET', pathname: '/v1/videos/abc' })
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('X-Magpie-Sign-In'), 'expired')
})

// ── 额度（窗口） ────────────────────────────────────────────────────────

test('usage：套餐窗口（已用/共/百分比）与余额型窗口都转成 hub 行，并且每行带 display', async () => {
  const seen = []
  const readUsage = async ({ auth, signal }) => {
    seen.push({ auth, signal })
    return {
      windows: [
        { name: '本月套餐额度', unit: '光子', amount: 25, limit: 100, used: 25, marker: 25 },
        { name: '额外光子', unit: '光子', balance: 50, balanceText: '50' },
        { name: '邀请', display: '1 / 3', aside: true },
        { name: '本月套餐额度', unit: '光子', balance: 7, balanceText: '7' },
      ],
    }
  }
  const channel = createBohrChannel(stubLib({ readUsage }))
  const rows = await channel.usage({ ...CRED })
  assert.equal(seen[0].auth.access, CRED.access)
  assert.equal(seen[0].auth.refresh, CRED.refresh)

  assert.equal(rows[0].name, '本月套餐额度')
  assert.equal(rows[0].unit, '光子')
  assert.equal(rows[0].used, 25)
  assert.equal(rows[0].amount, 25)
  assert.equal(rows[0].limit, 100)
  assert.equal(rows[0].display, '已用 25 / 共 100 光子（25%）')

  assert.deepEqual(rows[1], { name: '额外光子', unit: '光子', used: 0, amount: 0, limit: 50, display: '剩余 50 光子' })

  assert.deepEqual(rows[2], { name: '邀请', used: 0, display: '1 / 3', aside: true })

  // 只有余额没有用量：不能写成 limit 但缺 used/amount（否则被反算）
  assert.deepEqual(rows[3], { name: '本月套餐额度', unit: '光子', used: 0, amount: 0, limit: 7, display: '剩余 7 光子' })
})

test('usage：API Key 登录只有「不读取光子」一条旁路说明；无凭据返回 []', async () => {
  const readUsage = async ({ auth }) => {
    if (!auth.refresh) return { windows: [{ name: '额度', display: 'API Key 登录不读取光子', aside: true }] }
    throw new Error('不该有 refresh')
  }
  const channel = createBohrChannel(stubLib({ readUsage }))
  const rows = await channel.usage({ key: 'cpa_only' })
  assert.deepEqual(rows, [{ name: '额度', used: 0, display: 'API Key 登录不读取光子', aside: true }])
  assert.deepEqual(await channel.usage({}), [])
  assert.deepEqual(await channel.usage(undefined), [])
})

test('usage：上游报错向上抛（aggregate 会渲染「额度查询失败：…」）', async () => {
  const channel = createBohrChannel(stubLib({ readUsage: async () => { throw new BohrError('光子接口 500', { status: 502 }) } }))
  await assert.rejects(channel.usage({ ...CRED }), /光子接口 500/)
})

// ── 签到 ────────────────────────────────────────────────────────────────

function checkinLib(overrides = {}) {
  const calls = { daily: [], novice: [], summary: [], desktop: [], writing: [], invite: [] }
  const lib = stubLib({
    completeDailyTasks: async (auth, opts) => { calls.daily.push({ auth, opts }); return { message: '每日任务已领 5 积分', claimed: true, credit: 5 } },
    completeNoviceTasks: async (input) => { calls.novice.push(input); return { message: '新手任务里已领的奖励', claimed: 1 } },
    noviceSummary: async (auth, opts) => { calls.summary.push({ auth, opts }); return { message: '新手任务 2/5 已完成；本次领取 2 个奖励' } },
    claimClientRegisterForCheckin: async (auth, opts) => { calls.desktop.push({ auth, opts }); return { outcome: 'received', amount: 10000, message: '已补领 10000 光子' } },
    claimAcademicWritingPhotons: async (auth, opts) => { calls.writing.push({ auth, opts }); return { outcome: 'received', amount: 20000, message: '学术写作升级赠送：已领取 20000 光子' } },
    completeInviteActivity: async (auth, opts) => { calls.invite.push({ auth, opts }); return { outcome: 'triggered', message: '邀请活跃档已激活' } },
    ...overrides,
  })
  return { lib, calls }
}

test('checkin：5 件事并行汇总，claimed + credit 累加，message 拼全', async () => {
  const { lib, calls } = checkinLib()
  const channel = createBohrChannel(lib)
  const result = await channel.checkin({ ...CRED })
  assert.equal(result.outcome, 'claimed')
  assert.equal(result.credit, 5 + 10000 + 20000)
  assert.equal(typeof result.message, 'string')
  for (const piece of ['每日任务：每日任务已领 5 积分', '新手任务里已领的奖励', '本次领取 2 个奖励', '客户端注册赠送：已补领 10000 光子', '学术写作升级赠送：已领取 20000 光子', '邀请活跃档已激活']) {
    assert.ok(result.message.includes(piece), `message 缺「${piece}」：${result.message}`)
  }
  assert.equal(calls.daily.length, 1)
  assert.equal(calls.daily[0].auth.refresh, 'brm-portal-token')
  assert.equal(calls.daily[0].auth.access, CRED.access)
  assert.equal(calls.daily[0].auth.uid, 'uid-1001')
})

test('checkin：只有 API Key 的凭据 → ineligible（keyOnlyTasks），不调任何上游', async () => {
  const { lib, calls } = checkinLib()
  const channel = createBohrChannel(lib)
  const result = await channel.checkin({ key: 'cpa_only' })
  assert.equal(result.outcome, 'ineligible')
  assert.equal(result.message, ERROR_TEXT.keyOnlyTasks)
  for (const list of Object.values(calls)) assert.equal(list.length, 0)
})

test('checkin：全部 fulfilled 但没领到 → done；有失败且没领到 → failed', async () => {
  const none = checkinLib({
    completeDailyTasks: async () => ({ message: '今日已签到', claimed: false, credit: 0 }),
    completeNoviceTasks: async () => ({ message: '新手任务无新奖励', claimed: 0 }),
    noviceSummary: async () => ({ message: '新手任务 1/1 已完成' }),
    claimClientRegisterForCheckin: async () => ({ outcome: 'done' }),
    claimAcademicWritingPhotons: async () => ({ outcome: 'done', message: '学术写作已领过' }),
    completeInviteActivity: async () => ({ outcome: 'done', message: '邀请档已完成' }),
  })
  const channel = createBohrChannel(none.lib)
  const done = await channel.checkin({ ...CRED })
  assert.equal(done.outcome, 'done')
  assert.equal(done.credit, 0)

  const fail = checkinLib({
    completeDailyTasks: async () => { throw new Error('每日接口 500') },
    completeNoviceTasks: async () => ({ message: '无新奖励', claimed: 0 }),
    noviceSummary: async () => ({ message: '新手任务 1/1' }),
    claimClientRegisterForCheckin: async () => ({ outcome: 'ineligible' }),
    claimAcademicWritingPhotons: async () => ({ outcome: 'done', message: '已领过' }),
    completeInviteActivity: async () => ({ outcome: 'done', message: '已完成' }),
  })
  const failed = await createBohrChannel(fail.lib).checkin({ ...CRED })
  assert.equal(failed.outcome, 'failed')
  assert.match(failed.message, /每日任务：失败（每日接口 500）/)
})

test('checkin：一项失败但其它领到了 → 仍算 claimed', async () => {
  const { lib } = checkinLib({ completeDailyTasks: async () => { throw new Error('每日接口 500') } })
  const result = await createBohrChannel(lib).checkin({ ...CRED })
  assert.equal(result.outcome, 'claimed')
  assert.ok(result.credit > 0)
})

test('checkin：单个 reject（如写作接口抛错）记入 message 且置 failed，但不影响其它项', async () => {
  const { lib } = checkinLib({
    completeDailyTasks: async () => ({ message: '已签到', claimed: false, credit: 0 }),
    claimAcademicWritingPhotons: async () => { throw new Error('写作接口超时') },
  })
  const result = await createBohrChannel(lib).checkin({ ...CRED })
  assert.equal(result.outcome, 'claimed')
  assert.match(result.message, /学术写作升级赠送：失败（写作接口超时）/)
})

// ── 注册进 aggregate ────────────────────────────────────────────────────

test('已注册进 aggregate：PROVIDER_IDS 有 hub-bohr，providerIdOf 得 hub-bohr', async () => {
  const { REGISTERED_CHANNELS, PROVIDER_IDS, providerIdOf } = await import('../src/aggregate.mjs')
  const found = REGISTERED_CHANNELS.find((channel) => channel.id === 'bohr')
  assert.ok(found, 'bohr 未注册进 REGISTERED_CHANNELS')
  assert.equal(providerIdOf(found), 'hub-bohr')
  assert.ok(PROVIDER_IDS.includes('hub-bohr'))
})

test('makeHubPlugin(bohrChannel) 的 config 写出 hub-bohr（api 留给 loader，配置里占位为空）', async () => {
  const { makeHubPlugin } = await import('../src/aggregate.mjs')
  const plugin = await makeHubPlugin(createBohrChannel(stubLib()))({}, { notify: false })
  const cfg = {}
  await plugin.config(cfg)
  const entry = cfg.provider['hub-bohr']
  assert.ok(entry, 'config 里没有 hub-bohr')
  assert.equal(entry.name, '玻尔·科学空间')
  assert.equal(entry.api, '')
  assert.equal(entry.npm, '@ai-sdk/openai-compatible')
})
