import { homedir } from "node:os"
import { PLATFORM_PATHS, PORTAL_PATHS, SIGMA_PATHS, platformUrl, portalUrl, sigmaUrl } from "./config.mjs"
import { BohrError, ERROR_TEXT, failureOf, gatewayKeyOf, portalTokenOf, platformRequest, portalRequest, readJson, sanitizeText } from "./http.mjs"
import { readInviteChain, recordClientRegisterClaim } from "./invite-chain.mjs"
import { inviteProgress } from "./rewards.mjs"

const UNIT = "光子"

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function dateText(value) {
  if (!value) return ""
  const date = new Date(String(value).replace(/\./g, "-"))
  return Number.isNaN(date.getTime()) ? "" : date.toISOString()
}

function planOf(membership) {
  const level = String(membership?.level ?? "").trim()
  if (!level) return {}
  const result = { plan: level }
  const until = dateText(membership?.expireDate)
  if (until) result.until = until
  return result
}

function photonWindows(quota) {
  const total = numberOrNull(quota?.total)
  const quotaTotal = numberOrNull(quota?.quotaTotal)
  const available = numberOrNull(quota?.quotaAvailable)
  const extra = numberOrNull(quota?.extraTotal)
  const windows = []
  if (quotaTotal !== null && quotaTotal > 0) {
    if (available !== null) {
      const amount = Math.max(0, quotaTotal - available)
      const percent = Math.round((amount / quotaTotal) * 10000) / 100
      const window = { name: "本月套餐额度", unit: UNIT, amount, limit: quotaTotal, used: percent }
      if (percent > 0) window.marker = percent
      windows.push(window)
    } else {
      windows.push({ name: "本月套餐额度", unit: UNIT, balance: quotaTotal, balanceText: String(quotaTotal) })
    }
  }
  if (extra !== null && extra > 0) {
    windows.push({ name: "额外光子", unit: UNIT, balance: extra, balanceText: String(extra) })
  }
  if (windows.length === 0 && total !== null) {
    windows.push({ name: UNIT, unit: UNIT, balance: total, balanceText: String(total) })
  }
  return windows
}

export async function usage({ auth, signal } = {}) {
  const token = portalTokenOf(auth)
  const key = gatewayKeyOf(auth)
  if (!token && !key) throw new BohrError(ERROR_TEXT.signInExpired, { status: 401, signIn: "expired" })
  if (!token) {
    return { windows: [{ name: "额度", display: "API Key 登录不读取光子", aside: true }] }
  }

  const [quota, membership, invite] = await Promise.allSettled([
    platformRequest(platformUrl(PLATFORM_PATHS.quota), { token, signal }).then(async (response) => {
      const { text, payload } = await readJson(response)
      if (!payload) throw new BohrError("额度接口返回非 JSON", { status: 502 })
      if (!response.ok || (payload.code !== undefined && Number(payload.code) !== 0)) throw failureOf(response, payload, text)
      return payload.data ?? payload
    }),
    platformRequest(platformUrl(PLATFORM_PATHS.membership), { token, signal }).then(async (response) => {
      const { payload } = await readJson(response)
      return payload?.data ?? payload
    }),
    inviteProgress(auth, { signal }),
  ])

  if (quota.status === "rejected") throw quota.reason
  const windows = photonWindows(quota.value)
  if (invite.status === "fulfilled" && invite.value) {
    windows.push({ name: "邀请", display: `${invite.value.invited} / ${invite.value.limit}`, aside: true })
  }
  const plan = membership.status === "fulfilled" ? planOf(membership.value) : {}
  return { ...plan, windows }
}

function desktopFirstLogin(data) {
  if (!data || typeof data !== "object") return null
  if (typeof data.newUserBenefitFirstLogin !== "boolean") return null
  return {
    firstLogin: data.newUserBenefitFirstLogin,
    oldActivityLogin: data.hasOldActivityLogin === true,
  }
}

function settledClientRegister(accountId, { env, homeDirectory } = {}) {
  if (!accountId) return false
  const outcome = readInviteChain({ env, homeDirectory }).state.clientRegister[accountId]?.outcome
  return outcome === "claimed" || outcome === "done"
}

async function photonTotalOf(token, { signal } = {}) {
  try {
    const response = await platformRequest(platformUrl(PLATFORM_PATHS.quota), { token, signal })
    const { payload } = await readJson(response)
    if (!response.ok || Number(payload?.code) !== 0) return null
    return numberOrNull(payload?.data?.total)
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return null
  }
}

async function accountUidOf(auth, { signal } = {}) {
  const direct = String(auth?.uid ?? "").trim()
  if (direct) return direct
  try {
    const response = await portalRequest(portalUrl(PORTAL_PATHS.overview), { token: portalTokenOf(auth), signal })
    const { payload } = await readJson(response)
    return String(payload?.data?.user_id ?? payload?.user_id ?? "").trim()
  } catch {
    return ""
  }
}

export async function claimClientRegisterPhotons(auth, { signal, strict = false } = {}) {
  const token = portalTokenOf(auth)
  if (!token) {
    const message = "仅 API Key 登录，无法领取桌面端光子"
    if (strict) throw new BohrError(message, { status: 400 })
    return { outcome: "ineligible", message }
  }

  let activity = null
  try {
    const response = await platformRequest(sigmaUrl(SIGMA_PATHS.clientActivity), { token, signal })
    const { text, payload } = await readJson(response)
    if (!response.ok || Number(payload?.code) !== 0) {
      throw new BohrError(String(payload?.message ?? text ?? "").slice(0, 200) || "桌面端首登状态读取失败", {
        status: response.status,
      })
    }
    activity = desktopFirstLogin(payload?.data)
    if (!activity) {
      if (strict) throw new BohrError("桌面端首登状态格式无法识别", { status: 502 })
      return { outcome: "unknown", message: "桌面端首登状态格式无法识别" }
    }
  } catch (error) {
    if (error?.name === "AbortError") throw error
    if (strict) throw error instanceof BohrError ? error : new BohrError(sanitizeText(error?.message ?? error, 200), { status: 502 })
    return { outcome: "unknown", message: sanitizeText(error?.message ?? error, 200) }
  }

  if (activity.oldActivityLogin) return { outcome: "old-activity", message: "本账号属于旧活动用户，不能领取客户端注册赠送" }
  if (!activity.firstLogin) {
    return { outcome: "ineligible", message: "本账号尚未在桌面客户端首次登录，客户端注册赠送只能在桌面客户端登录后领取" }
  }

  try {
    const before = await photonTotalOf(token, { signal })
    const response = await platformRequest(platformUrl(PLATFORM_PATHS.receivePhoton), {
      token,
      method: "POST",
      body: { eventSubject: "client_register" },
      signal,
    })
    const { text, payload } = await readJson(response)
    const code = Number(payload?.code)
    if (response.ok && code === 0) {
      const after = await photonTotalOf(token, { signal })
      if (before === null || after === null) {
        return { outcome: "unknown", message: "领取结果无法确认：光子额度接口不可用" }
      }
      const amount = after - before
      if (amount > 0) return { outcome: "received", amount, message: `Bohrium 已发放 ${amount} 光子` }
      return { outcome: "done", message: "平台返回成功但光子余额未增加，按已领取处理" }
    }
    if (code === 100001) return { outcome: "done", message: "receive_photon 返回 100001，视为已领取或不可领" }
    const reason = payload === null
      ? `上游返回非 JSON（HTTP ${response.status}）`
      : String(payload?.error?.msg ?? payload?.message ?? text ?? "").trim()
    throw new BohrError(reason.slice(0, 200) || "领取请求失败", { status: response.status })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    if (strict) throw error instanceof BohrError ? error : new BohrError(sanitizeText(error?.message ?? error, 200), { status: 502 })
    return { outcome: "failed", message: sanitizeText(error?.message ?? error, 200) }
  }
}

export async function claimClientRegisterForCheckin(auth, { signal, env = process.env, homeDirectory = homedir() } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { outcome: "ineligible" }
  const known = String(auth?.uid ?? "").trim()
  if (settledClientRegister(known, { env, homeDirectory })) return { outcome: "skipped" }
  const result = await claimClientRegisterPhotons(auth, { signal })
  if (result.outcome === "received" || result.outcome === "done" || result.outcome === "failed") {
    recordClientRegisterClaim({
      accountId: known || (await accountUidOf(auth, { signal })),
      outcome: result.outcome === "received" ? "claimed" : result.outcome,
      amount: result.outcome === "received" ? Number(result.amount) || 0 : 0,
      env,
      homeDirectory,
    })
  }
  return {
    outcome: result.outcome,
    amount: result.outcome === "received" ? Number(result.amount) || 0 : 0,
    message: result.message,
  }
}

export async function claimDesktopPhotons(auth, { signal } = {}) {
  const { message } = await claimClientRegisterPhotons(auth, { signal, strict: true })
  return { message }
}
