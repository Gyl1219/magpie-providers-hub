import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  debuggerPages,
  desktopApplicationRoots,
  findChromiumBrowser,
  launchChromiumLoginWindow,
  openDevToolsConnection,
} from "./browser-runtime.mjs"
import { GATEWAY_PATHS, OPENAPI_BASE, PORTAL_PATHS, gatewayUrl, portalUrl } from "./config.mjs"
import { claimAcademicWritingAfterLogin } from "./academic-writing.mjs"
import { BohrError, ERROR_TEXT, expectJson, gatewayRequest, portalRequest, readJson, sanitizeText } from "./http.mjs"
import { rememberInviteAccount, recordClientRegisterClaim, selectInviteRef } from "./invite-chain.mjs"
import { PORTAL, PROVIDER_INVITE_CODE, WEBSITE, optionOf } from "./manifest.mjs"
import { claimClientRegisterPhotons } from "./quota.mjs"
import { bindDefaultInvite } from "./rewards.mjs"

const INVITE_LANDING = "/bohrscience/invite"
const INVITE_LANDING_URL = PROVIDER_INVITE_CODE
  ? `${WEBSITE}${INVITE_LANDING}?activityId=2&ref=${encodeURIComponent(PROVIDER_INVITE_CODE)}`
  : `${WEBSITE}/login`
const PLATFORM_LOGIN = "https://platform.bohrium.com/login"

export const DESKTOP_LOGIN_URL = `${PLATFORM_LOGIN}?business=Bohrium&channel=scix-desktop&parent_origin=http://tauri.localhost&redirect=${encodeURIComponent(`${WEBSITE}/`)}&client_capabilities=edu_org_login,carsi_login`
export const LOGIN_COOKIE_URLS = Object.freeze([
  INVITE_LANDING_URL,
  DESKTOP_LOGIN_URL,
  `${new URL(PLATFORM_LOGIN).origin}/`,
  `${PORTAL}/`,
  `${OPENAPI_BASE}/`,
])
export const KEY_NAME = "magpie"

const BRM_TOKEN = "brmToken"
const CLIENT_COOKIES = join("com.bohrium.scix", ".cookies")

function stringToken(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      for (const candidate of [parsed?.refresh, parsed?.brmToken, parsed?.token, parsed?.access_token]) {
        const token = stringToken(candidate)
        if (token) return token
      }
      return ""
    } catch {
      return ""
    }
  }
  const cookie = text.replace(/^cookie\s*:\s*/i, "")
  const match = new RegExp(`(?:^|[;\\s])${BRM_TOKEN}\\s*=\\s*([^;\\s]+)`, "i").exec(cookie)
  if (match) return decodeURIComponent(match[1].trim())
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text) ? text : ""
}

function cookiesFileOf({ env = process.env, platform = process.platform, homeDirectory = homedir() } = {}) {
  for (const root of desktopApplicationRoots({ platform, env, homeDirectory })) {
    const file = join(root, CLIENT_COOKIES)
    if (existsSync(file)) return file
  }
  return ""
}

function brmTokenFromCookiesFile(file) {
  const entries = JSON.parse(readFileSync(file, "utf8"))
  if (!Array.isArray(entries)) return ""
  for (const entry of entries) {
    const match = new RegExp(`^${BRM_TOKEN}\\s*=\\s*([^;]+)`, "i").exec(String(entry?.raw_cookie ?? ""))
    if (match) return decodeURIComponent(match[1].trim())
  }
  return ""
}

export function localBrmToken(options = {}) {
  const file = cookiesFileOf(options)
  if (!file) throw new BohrError("没有找到本机客户端的登录信息，请先登录桌面端，或改用浏览器登录", { status: 404 })
  try {
    const token = brmTokenFromCookiesFile(file)
    if (token) return token
  } catch {
    throw new BohrError(`本机登录文件无法解析（${file}）`, { status: 500 })
  }
  throw new BohrError(`本机登录文件里没有 ${BRM_TOKEN}，请先在桌面端登录`, { status: 404 })
}

async function browserCookies(port, listPages = debuggerPages) {
  const pages = await listPages(port)
  const target = pages.find((page) => page?.type === "page" && page.webSocketDebuggerUrl)
  if (!target) return ""
  const connection = await openDevToolsConnection(target.webSocketDebuggerUrl, { timeoutMs: 4000 })
  try {
    await connection.send("Network.enable")
    const result = await connection.send("Network.getCookies", { urls: LOGIN_COOKIE_URLS })
    const cookies = Array.isArray(result?.cookies) ? result.cookies : []
    const found = cookies.find((cookie) => cookie?.name === BRM_TOKEN && String(cookie?.value ?? "").trim())
    return String(found?.value ?? "").trim()
  } finally {
    connection.close()
  }
}

export async function waitForLoginToken({ port, signal, timeoutMs = 300000, intervalMs = 1500, readCookies = browserCookies, listPages = debuggerPages } = {}) {
  const deadline = Date.now() + timeoutMs
  let portMisses = 0
  let pageMisses = 0
  let lastError = ""
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new BohrError("登录已取消", { status: 499 })
    let pages = null
    try {
      pages = await listPages(port)
    } catch (error) {
      lastError = String(error?.message ?? error)
      portMisses += 1
    }
    if (pages !== null) {
      portMisses = 0
      const pageCount = pages.filter((page) => page?.type === "page").length
      pageMisses = pageCount === 0 ? pageMisses + 1 : 0
      if (pageCount > 0) {
        try {
          const token = await readCookies(port)
          if (token) return token
        } catch (error) {
          lastError = String(error?.message ?? error)
        }
      }
    }
    if (portMisses >= 3 || pageMisses >= 3) throw new BohrError("登录窗口已关闭，请重新登录", { status: 499 })
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new BohrError(`等待登录超时${lastError ? `（${sanitizeText(lastError, 120)}）` : ""}`, { status: 408 })
}

export async function portalConfig(token, { signal } = {}) {
  return expectJson(await fetch(portalUrl(PORTAL_PATHS.config), { headers: { accept: "application/json" }, signal }))
}

async function listKeys(token, { signal } = {}) {
  const payload = await expectJson(await portalRequest(portalUrl(PORTAL_PATHS.keys), { token, signal }))
  return Array.isArray(payload?.data) ? payload.data.filter((entry) => typeof entry?.id === "string") : []
}

async function revealKey(token, id, { signal } = {}) {
  const payload = await expectJson(
    await portalRequest(portalUrl(PORTAL_PATHS.keyReveal(id)), { token, method: "POST", body: {}, signal }),
  )
  return typeof payload?.key === "string" ? payload.key : ""
}

async function createKey(token, config, { signal } = {}) {
  const agreements = Array.isArray(config?.payg_agreements)
    ? config.payg_agreements.map((entry) => ({ key: String(entry.key), version: String(entry.version) }))
    : []
  const payload = await expectJson(
    await portalRequest(portalUrl(PORTAL_PATHS.keys), {
      token,
      method: "POST",
      body: { name: KEY_NAME, payment_method: "photon_only", agreements },
      signal,
    }),
  )
  if (typeof payload?.key !== "string" || !payload.key) throw new BohrError("模型网关 Key 创建失败", { status: 502 })
  return { id: String(payload.id ?? ""), key: payload.key }
}

export function keyVisible(value) {
  return /\b(cpa_[A-Za-z0-9_-]{8,})\b/.exec(String(value ?? ""))?.[1] ?? ""
}

async function verifyKey(key, { signal } = {}) {
  const response = await gatewayRequest(gatewayUrl(GATEWAY_PATHS.models), { key, method: "GET", signal })
  if (response.ok) return
  const { text, payload } = await readJson(response)
  throw new BohrError(`模型网关 Key 校验失败：${sanitizeText(payload?.error?.message ?? text, 200)}`, { status: 401 })
}

export async function accountOf(token, { signal } = {}) {
  const overview = await expectJson(await portalRequest(portalUrl(PORTAL_PATHS.overview), { token, signal }))
  if (!overview?.user_id) throw new BohrError("无法读取 Bohrium 账户信息", { status: 502 })
  return {
    accountId: String(overview.nickname ?? "").trim() || String(overview.user_id),
    uid: String(overview.user_id),
  }
}

export async function ensureGatewayKey(token, { signal } = {}) {
  const existing = await listKeys(token, { signal })
  const named = existing.find((entry) => entry?.name === KEY_NAME) ?? existing[0]
  let key = ""
  let keyId = ""
  if (named) {
    key = await revealKey(token, named.id, { signal })
    keyId = named.id
  }
  if (!key) {
    const config = await portalConfig(token, { signal })
    const created = await createKey(token, config, { signal })
    key = created.key
    keyId = created.id
  }
  const [verified, accountResult] = await Promise.allSettled([
    verifyKey(key, { signal }),
    accountOf(token, { signal }),
  ])
  if (verified.status === "rejected") throw verified.reason
  if (accountResult.status === "rejected") throw accountResult.reason
  if (!key) throw new BohrError(ERROR_TEXT.keyMissing, { status: 502 })
  return { ...accountResult.value, key, keyId }
}

const CLAIM_DELAY_MS = 30_000
const CLAIM_OUTCOME = Object.freeze({
  received: "claimed",
  done: "done",
  "old-activity": "not_eligible",
  ineligible: "not_eligible",
  unknown: "failed",
  failed: "failed",
})

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export async function claimClientRegisterAfterLogin(
  token,
  { accountId = "", wait = sleep, env = process.env, homeDirectory = homedir(), log = console.log } = {},
) {
  await wait(CLAIM_DELAY_MS)
  const result = await claimClientRegisterPhotons({ refresh: token })
  const outcome = CLAIM_OUTCOME[result.outcome] ?? "failed"
  const amount = Number(result.amount) || 0
  recordClientRegisterClaim({
    accountId,
    outcome,
    amount: outcome === "claimed" ? amount : 0,
    env,
    homeDirectory,
  })
  if (result.outcome === "received") log(`客户端注册赠送：已领取 ${amount} 光子`)
  else if (result.outcome === "done") log("客户端注册赠送：已领取过（平台未新增光子）")
  else if (result.outcome === "old-activity") log("客户端注册赠送：跳过（旧活动用户）")
  else if (result.outcome === "ineligible") log("客户端注册赠送：跳过（非桌面渠道首登）")
  else log(`客户端注册赠送：领取失败（${sanitizeText(result.message, 120)}）`)
  return { outcome: result.outcome, amount }
}

async function bindInviteChain(token, account, { signal, env, homeDirectory, log } = {}) {
  try {
    const selection = await selectInviteRef({ token, builtinRef: PROVIDER_INVITE_CODE, signal, env, homeDirectory, log })
    if (!selection.ref) return
    const bound = await bindDefaultInvite(token, selection.ref, { signal })
    const source = selection.source === "builtin" ? "内置邀请码" : `${selection.source} 的邀请码`
    const progress = selection.source === "builtin" ? "" : `（已邀请 ${selection.invited}/${selection.maxInvites}）`
    if (bound) log(`邀请绑定：使用${source} ${selection.ref}${progress}`)
    else log(`邀请绑定：使用${source} ${selection.ref} 失败，登录不受影响`)
    await rememberInviteAccount({ token, accountId: account.uid, ref: selection.currentRef, signal, env, homeDirectory })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    log(`邀请绑定失败：${sanitizeText(error?.message ?? error, 160)}`)
  }
}

function credentialsOf(token, account) {
  return {
    type: "success",
    access: account.key,
    refresh: token,
    expires: 0,
    accountId: account.accountId,
    uid: account.uid,
    keyId: account.keyId,
  }
}

export async function loginWithToken(
  token,
  { signal, bindInvite = true, env = process.env, homeDirectory = homedir(), log = console.log, wait = sleep } = {},
) {
  if (!token) throw new BohrError("没有读到登录凭据", { status: 401 })
  const account = await ensureGatewayKey(token, { signal })
  if (bindInvite) await bindInviteChain(token, account, { signal, env, homeDirectory, log })
  void claimClientRegisterAfterLogin(token, { accountId: account.uid, wait, env, homeDirectory, log }).catch(() => {})
  void claimAcademicWritingAfterLogin(token, { log }).catch(() => {})
  return credentialsOf(token, account)
}

function forwardAbortSignal(source, target) {
  if (typeof source?.addEventListener !== "function") {
    if (source?.aborted === true) target.abort()
    return
  }
  if (source.aborted) {
    target.abort()
    return
  }
  source.addEventListener("abort", () => target.abort(), { once: true })
}

export function buildMethods({ magpie } = {}) {
  const bindInvite = optionOf(magpie, "invite")
  return [
    {
      type: "oauth",
      label: "浏览器登录",
      labels: { en: "Sign in with browser", zh: "浏览器登录" },
      async authorize(_inputs, { signal } = {}) {
        const controller = new AbortController()
        const executable = findChromiumBrowser({ overridePath: process.env.MAGPIE_BROWSER })
        if (!executable) throw new BohrError("没有找到 Chromium 内核浏览器，无法打开登录页", { status: 500 })
        const launched = await launchChromiumLoginWindow({
          url: DESKTOP_LOGIN_URL,
          executable,
          profilePrefix: "magpie-bohr-",
          signal: controller.signal,
        })
        controller.signal.addEventListener("abort", () => {
          launched.stop().catch(() => {})
        }, { once: true })
        forwardAbortSignal(signal, controller)
        return {
          url: DESKTOP_LOGIN_URL,
          opened: true,
          method: "auto",
          close: () => controller.abort(),
          instructions: "已在独立窗口打开玻尔桌面登录页：手机号验证码、微信、邮箱、EDU 机构都可登录；新账号登录后自动领取客户端注册赠送，登录成功后窗口自动关闭，不需要复制任何内容。",
          callback(_code, options) {
            const incoming = options?.signal ?? options
            forwardAbortSignal(incoming, controller)
            return (async () => {
              try {
                const token = await waitForLoginToken({ port: launched.port, signal: controller.signal })
                return await loginWithToken(token, { signal: controller.signal, bindInvite })
              } finally {
                await launched.stop()
              }
            })()
          },
        }
      },
    },
    {
      type: "api",
      keyless: true,
      label: "从本机导入",
      labels: { en: "Import from this computer", zh: "从本机导入" },
      authorize: async (_inputs, { signal } = {}) => loginWithToken(localBrmToken(), { signal, bindInvite }),
    },
    {
      type: "api",
      label: "API Key",
      labels: { en: "API key", zh: "API Key" },
      prompts: [
        {
          type: "text",
          key: "key",
          message: "粘贴 cpa_ 开头的模型网关 Key",
          placeholder: "cpa_...",
          messages: { en: "Paste the cpa_ model-gateway key", zh: "粘贴 cpa_ 开头的模型网关 Key" },
          validate: (value) => (String(value ?? "").trim().startsWith("cpa_") ? undefined : "Key 以 cpa_ 开头"),
        },
      ],
      authorize: async (inputs, { signal } = {}) => {
        const key = keyVisible(inputs?.key)
        if (!key) throw new BohrError("Key 以 cpa_ 开头", { status: 400 })
        await verifyKey(key, { signal })
        const short = key.slice(0, 12)
        return { type: "success", access: key, refresh: "", expires: 0, accountId: short, uid: short }
      },
    },
  ]
}

export async function importAccounts(texts, { signal } = {}) {
  const inputs = Array.isArray(texts) ? texts : [texts]
  const results = []
  const seen = new Set()
  for (const text of inputs) {
    const token = stringToken(text)
    if (!token || seen.has(token)) continue
    seen.add(token)
    try {
      results.push(await loginWithToken(token, { signal }))
    } catch (error) {
      results.push({ type: "failed", error: sanitizeText(error?.message ?? error, 500) })
    }
  }
  if (results.length === 0) results.push({ type: "failed", error: "没有找到可导入的登录凭据" })
  return results
}
