// 扣子 Coze 渠道适配层（src/coze.mjs）的单测。
//
// 原则：**不打网络、不依赖本机 @coze/cli**。凡是要出网的入口都留了注入位
// （beginLogin 的 flow、catalog 的 loader、usage 的 loader），这里全部用假的。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CHANNEL_ID,
  cozeChannel,
  beginLogin,
  catalog,
  chat,
  expired,
  refresh,
  usage,
} from '../src/coze.mjs'
import { CozeError } from '../src/coze/cli.mjs'
import { resolveChatMode } from '../src/coze/project-chat.mjs'

const CHAT_BODY = { model: 'glm-5.3-flash', messages: [{ role: 'user', content: '你好' }] }

test('渠道身份：渠道 id 与 providerId 都是裸 coze，显示名是中文', () => {
  assert.equal(cozeChannel.id, 'coze')
  assert.equal(cozeChannel.providerId, 'coze')
  assert.equal(CHANNEL_ID, 'coze')
  assert.equal(cozeChannel.displayName, '扣子 Coze')
  // 契约字段一个都不能少（aggregate 会按名取）
  for (const key of ['beginLogin', 'refresh', 'expired', 'catalog', 'chat', 'usage', 'checkin']) {
    assert.equal(typeof cozeChannel[key], 'function', `缺 ${key}`)
  }
  assert.equal(cozeChannel.login, cozeChannel.beginLogin)
})

test('兜底目录：14 条，每条都有 name 与 tool_call', () => {
  const models = cozeChannel.fallbackModels
  assert.equal(Object.keys(models).length, 14)
  for (const [id, entry] of Object.entries(models)) {
    assert.equal(typeof entry.name, 'string')
    assert.ok(entry.name.length > 0, `${id} 没有显示名`)
    assert.equal(entry.tool_call, true)
    // 没有实测值就不写假分母
    assert.deepEqual(entry.limit, {})
    assert.equal(entry.status, 'active')
  }
  assert.ok(Object.hasOwn(models, 'glm-5.3-flash'))
  assert.ok(Object.hasOwn(models, 'doubao-seed-2-0-mini-260215'))
})

test('兜底目录每次返回新对象：调用方改不坏共享常量', () => {
  const first = cozeChannel.fallbackModels
  const second = cozeChannel.fallbackModels
  assert.notEqual(first, second)
  first['glm-5.3-flash'].name = '被改了'
  assert.notEqual(cozeChannel.fallbackModels['glm-5.3-flash'].name, '被改了')
})

test('catalog：没有凭据直接退兜底表，不打上游', async () => {
  let called = false
  const models = await catalog({}, { loader: async () => { called = true; return new Map() } })
  assert.equal(called, false)
  assert.equal(Object.keys(models).length, 14)
})

test('catalog：远端目录映射成渠道条目（保留 description，limit 留空）', async () => {
  const live = new Map([
    ['glm-5.3-flash', {
      id: 'glm-5.3-flash',
      name: 'GLM-5.3-Flash',
      tool_call: true,
      description: '原生多模态',
      capabilities: { temperature: false, reasoning: true, toolcall: true },
    }],
    ['seed-2.1-pro', { id: 'seed-2.1-pro', name: 'Doubao-Seed-2.1-pro' }],
  ])
  const models = await catalog({ access: 'tok' }, { loader: async () => live })
  assert.deepEqual(Object.keys(models).sort(), ['glm-5.3-flash', 'seed-2.1-pro'])
  assert.equal(models['glm-5.3-flash'].description, '原生多模态')
  assert.equal(models['glm-5.3-flash'].capabilities.reasoning, true)
  assert.equal(models['seed-2.1-pro'].tool_call, true, '未声明 tool_call 时默认可用工具')
  assert.deepEqual(models['glm-5.3-flash'].limit, {})
})

test('catalog：远端空目录 / 全是不认识的行 → 退兜底表', async () => {
  assert.equal(Object.keys(await catalog({ access: 'tok' }, { loader: async () => new Map() })).length, 14)
  const junk = new Map([['x', { name: '没有 id 的行' }]])
  assert.equal(Object.keys(await catalog({ access: 'tok' }, { loader: async () => junk })).length, 14)
})

test('catalog：401 必须上抛（登录态失效要让宿主看见），其它错误吞掉退兜底', async () => {
  await assert.rejects(
    () => catalog({ access: 'tok' }, { loader: async () => { throw new CozeError('登录已失效', 401) } }),
    (error) => error.status === 401,
  )
  const models = await catalog({ access: 'tok' }, { loader: async () => { throw new CozeError('上游 500', 500) } })
  assert.equal(Object.keys(models).length, 14)
})

test('chat：没有凭据 → 401 且带 X-Magpie-Sign-In: expired', async () => {
  const response = await chat({}, { body: CHAT_BODY })
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('X-Magpie-Sign-In'), 'expired')
  const payload = await response.json()
  assert.match(payload.error.message, /未登录/)
})

test('chat：凭据用 access_token 也认（老槽位兼容）', async () => {
  // 没有 body → 走到 400 分支，说明 access_token 已被认作已登录
  const response = await chat({ access_token: 'tok' }, {})
  assert.equal(response.status, 400)
})

test('chat：缺 body / body 不是对象 / body 是坏 JSON → 400，且不打上游', async () => {
  for (const body of [undefined, null, 42, [1, 2], '{不是 JSON']) {
    const response = await chat({ access: 'tok' }, { body })
    assert.equal(response.status, 400, `body=${String(body)} 应该是 400`)
    const payload = await response.json()
    assert.equal(payload.error.type, 'invalid_request')
  }
})

test('chat：body 是 JSON 串也能解（宿主透传场景）', async () => {
  // 解出来是合法对象就交给 reply；注入假 reply，绝不打网络、不 spawn CLI
  let seen
  const response = await chat({ access: 'tok' }, {
    body: JSON.stringify(CHAT_BODY),
    reply: async ({ body }) => { seen = body; return Response.json({ ok: true }) },
  })
  assert.equal(response.status, 200)
  assert.equal(seen.model, CHAT_BODY.model)
  assert.equal(seen.messages[0].content, '你好')
})

test('expired：没有到期字段按「未知」当可用，过去的时刻才算过期', () => {
  assert.equal(expired({}), false)
  assert.equal(expired({ expires: null }), false)
  assert.equal(expired({ expires: 0 }), false)
  assert.equal(expired({ expires: Date.now() - 1000 }), true)
  assert.equal(expired({ expires: Date.now() + 60_000 }), false)
})

test('refresh：没有 refresh token 直接报错，不打上游', async () => {
  await assert.rejects(() => refresh({ access: 'tok' }), /没有 refresh token/)
})

test('usage：没有凭据返回空数组', async () => {
  assert.deepEqual(await usage({}), [])
})

test('usage：窗口映射成数组，积分批次用 runsOutAt（作废语义）', async () => {
  const windows = await usage({ access: 'tok' }, {
    loader: async () => ({
      plan: '个人免费版',
      windows: [
        { name: '每日登录', used: 100, runsOutAt: '2026-12-11T16:00:00Z', display: '剩余 0' },
        { name: '注册奖励', used: 0, display: '剩余 60' },
      ],
    }),
  })
  assert.equal(windows.length, 2)
  assert.deepEqual(windows[0], { name: '每日登录', display: '剩余 0', used: 100, runsOutAt: '2026-12-11T16:00:00Z' })
  assert.equal(windows[1].runsOutAt, undefined, '没有到期时刻就不要编一个')
})

test('usage：上游回 error / 抛异常 → 空数组（不把卡片涂红）', async () => {
  assert.deepEqual(await usage({ access: 'tok' }, { loader: async () => ({ error: '未登录扣子' }) }), [])
  assert.deepEqual(await usage({ access: 'tok' }, { loader: async () => { throw new Error('boom') } }), [])
})

test('checkin：没有签到端点，报 inactive（不是 failed）', () => {
  assert.deepEqual(cozeChannel.checkin(), { outcome: 'inactive' })
})

test('beginLogin：契约形状（url/result/cancel/instructions），并把网址交给 openBrowser', async () => {
  const opened = []
  const credential = { type: 'success', access: 'a', refresh: 'r', expires: Date.now() + 60_000 }
  const flow = {
    url: 'https://www.coze.cn/open/oauth/device?user_code=ABCD',
    instructions: '请在扣子官网确认',
    callback: async () => credential,
  }
  const login = await beginLogin((url) => opened.push(url), { flow: async () => flow })
  assert.equal(login.url, flow.url)
  assert.equal(login.instructions, flow.instructions)
  assert.deepEqual(opened, [flow.url])
  assert.equal(typeof login.cancel, 'function')
  assert.deepEqual(await login.result, { ...credential, channel: 'coze' })
})

test('beginLogin：起不动流程也返回契约形状，result 立刻拒绝（绝不抛）', async () => {
  const login = await beginLogin(() => {}, {
    flow: async () => { throw new CozeError('无法读取官方扣子 CLI 的 OAuth 客户端标识。') },
  })
  assert.equal(login.url, '')
  assert.match(login.instructions, /无法启动/)
  assert.match(login.instructions, /OAuth 客户端标识/)
  await assert.rejects(() => login.result, /OAuth 客户端标识/)
  assert.doesNotThrow(() => login.cancel())
})

test('beginLogin：openBrowser 抛异常不影响登录', async () => {
  const flow = {
    url: 'https://www.coze.cn/x',
    instructions: 'i',
    callback: async () => ({ type: 'success', access: 'a', refresh: 'r', expires: Date.now() + 1000 }),
  }
  const login = await beginLogin(() => { throw new Error('没有默认浏览器') }, { flow: async () => flow })
  assert.equal(login.url, 'https://www.coze.cn/x')
  assert.equal((await login.result).access, 'a')
})

test('catalog 与 usage 把插件 options 透传给 loader（设置页写 options 后能生效）', async () => {
  // 评审第 5 条：project id 等只能靠环境变量/文件、magpie 里无入口。现在走 options。
  let seenCatalog
  await catalog({ access: 'tok' }, {
    options: { cozeProjectId: '123456' },
    loader: async (_access, _signal, opts) => { seenCatalog = opts; return new Map() },
  })
  assert.equal(seenCatalog.cozeProjectId, '123456', 'catalog 没把 options 传给 loader')

  let seenUsage
  await usage({ access: 'tok' }, {
    options: { cozeProjectId: '123456' },
    loader: async (_getAuth, _provider, opts) => { seenUsage = opts; return { windows: [] } },
  })
  assert.equal(seenUsage.cozeProjectId, '123456', 'usage 没把 options 传给 loader')
})

test('chat 模式：默认 ask；auto+工具用 agent，绝不自行升到 dangerous_confirm', () => {
  // 评审要求：默认 cozeChatMode = ask；带工具也不许自动选 dangerous_confirm，只有用户显式选才用。
  assert.equal(resolveChatMode(undefined, { toolsActive: false }).name, 'ask')
  assert.equal(resolveChatMode(undefined, { toolsActive: true }).name, 'ask', '未设置时默认就是 ask')
  assert.equal(resolveChatMode('auto', { toolsActive: true }).name, 'agent')
  assert.equal(resolveChatMode('auto', { toolsActive: false }).name, 'ask')
  assert.equal(resolveChatMode('dangerous_confirm', {}).name, 'dangerous_confirm')
  assert.equal(resolveChatMode('ask', { toolsActive: true }).name, 'ask')
})

test('vendor CLI：设了 HTTPS_PROXY 也能跑 config get clientId（proxy-agent 必须随包）', () => {
  // 代理存在时 CLI 在加载阶段就 import("proxy-agent")，缺它则每条命令都报 E5000。
  const bin = fileURLToPath(new URL('../vendor/coze-cli/bin/main', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'coze-proxy-'))
  const out = execFileSync(process.execPath, [bin, 'config', 'get', 'clientId', '--format', 'json', '--no-color'], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: 'coze.cn,.coze.cn',
      COZE_CONFIG_FILE: join(dir, 'config.json'),
      CI: '1',
      COZE_DISABLE_TELEMETRY: 'true',
      COZE_CLI_NO_UPDATE_NOTIFIER: '1',
    },
  })
  assert.match(out, /app\.coze/, '死代理下也应能打印 clientId')
})

test('package.json 精确声明 proxy-agent（vendor CLI 设代理时加载它，缺了所有命令 E5000）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(String(pkg.dependencies?.['proxy-agent'] ?? ''), /^\d+\.\d+\.\d+$/, 'proxy-agent 必须精确钉版本')
})
