import { WEBSITE_PATHS, websiteUrl } from "./config.mjs"
import { ERROR_TEXT, failureCode, failureText, portalTokenOf, readJson, sanitizeText, websiteRequest } from "./http.mjs"
import { WEBSITE } from "./manifest.mjs"

export const ACADEMIC_WRITING_REWARD_PHOTONS = 20000
const REWARD_NAME = "学术写作升级赠送"
const ALREADY_RECEIVED_PATTERN = /已经领取|已领取|已发放|重复领取|already[ _-]?(?:received|claimed|granted)/i
const INELIGIBLE_PATTERN = /无资格|不符合|不可领取|not[ _-]?(?:eligible|claimable)|ineligible/i
const ALREADY_RECEIVED_CODES = new Set(["100001"])

function receivedOf(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  if (typeof payload.received === "boolean") return payload.received
  if (typeof payload.data?.received === "boolean") return payload.data.received
  return null
}

function newlyGrantedOf(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const value = payload.newlyGranted ?? payload.data?.newlyGranted
  return typeof value === "boolean" ? value : null
}

function detailOf(payload, text) {
  return failureText(payload) || sanitizeText(text, 200)
}

function failureSuffix(detail, status) {
  if (detail) return `：${detail}`
  return status ? `（HTTP ${status}）` : ""
}

function unavailableMessage(status, detail) {
  const reason = detail ? `：${detail}` : status ? `（HTTP ${status}）` : ""
  return `${REWARD_NAME}暂不可用${reason}，请稍后重试`
}

function failedResult(error, prefix) {
  if (error?.name === "AbortError") throw error
  const detail = sanitizeText(error?.message ?? error, 200)
  const retry = error?.code === "network_error" ? "，请稍后重试" : ""
  return { outcome: "failed", message: `${prefix}：${detail}${retry}` }
}

async function requestReward(token, method, { signal } = {}) {
  const url = websiteUrl(WEBSITE_PATHS.academicWritingUpgradeReward)
  const response = await websiteRequest(url, {
    token,
    method,
    signal,
    headers: { origin: WEBSITE, referer: websiteUrl("/academic-writing") },
  })
  const { text, payload } = await readJson(response)
  return { response, text, payload }
}

async function runAcademicWritingClaim(token, { signal } = {}) {
  let status
  try {
    status = await requestReward(token, "GET", { signal })
  } catch (error) {
    return failedResult(error, `${REWARD_NAME}读取失败`)
  }
  if (!status.response.ok) {
    const httpStatus = Number(status.response.status) || 0
    if (httpStatus === 401) return { outcome: "failed", message: "登录已失效，请重新登录" }
    const detail = detailOf(status.payload, status.text)
    if (httpStatus === 502 || detail.includes("writing_reward_unavailable")) {
      return { outcome: "failed", message: unavailableMessage(httpStatus, detail) }
    }
    return { outcome: "failed", message: `${REWARD_NAME}读取失败${failureSuffix(detail, httpStatus)}` }
  }
  const received = receivedOf(status.payload)
  if (received === null) return { outcome: "failed", message: `${REWARD_NAME}状态格式无法识别` }
  if (received) return { outcome: "done", message: `${REWARD_NAME}已领取` }

  let claimed
  try {
    claimed = await requestReward(token, "POST", { signal })
  } catch (error) {
    return failedResult(error, `${REWARD_NAME}领取失败`)
  }
  const postReceived = receivedOf(claimed.payload)
  const code = failureCode(claimed.payload)
  const httpStatus = Number(claimed.response.status) || 0
  const detail = detailOf(claimed.payload, claimed.text)
  if (postReceived === true || (claimed.response.ok && code === "0")) {
    if (newlyGrantedOf(claimed.payload) === false) return { outcome: "done", message: `${REWARD_NAME}已领取` }
    return {
      outcome: "received",
      amount: ACADEMIC_WRITING_REWARD_PHOTONS,
      message: `已领取${REWARD_NAME} ${ACADEMIC_WRITING_REWARD_PHOTONS} 光子`,
    }
  }
  if (ALREADY_RECEIVED_CODES.has(code) || ALREADY_RECEIVED_PATTERN.test(detail)) {
    return { outcome: "done", message: `${REWARD_NAME}已领取` }
  }
  if (claimed.response.ok) {
    if (postReceived === false) return { outcome: "ineligible", message: `${REWARD_NAME}暂不可领取${detail ? `：${detail}` : ""}` }
    return { outcome: "failed", message: `${REWARD_NAME}领取结果无法确认` }
  }
  if (httpStatus === 401) return { outcome: "failed", message: "登录已失效，请重新登录" }
  if (httpStatus === 502 || detail.includes("writing_reward_unavailable")) {
    return { outcome: "failed", message: unavailableMessage(httpStatus, detail) }
  }
  if (httpStatus === 403 || INELIGIBLE_PATTERN.test(detail)) {
    return { outcome: "ineligible", message: `${REWARD_NAME}暂不可领取${failureSuffix(detail, httpStatus)}` }
  }
  return { outcome: "failed", message: `${REWARD_NAME}领取失败${failureSuffix(detail, httpStatus)}` }
}

const IN_FLIGHT = new Map()

export async function claimAcademicWritingPhotons(auth, { signal } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { outcome: "ineligible", message: ERROR_TEXT.keyOnlyTasks }
  const pending = IN_FLIGHT.get(token)
  if (pending) return pending
  const promise = runAcademicWritingClaim(token, { signal })
  IN_FLIGHT.set(token, promise)
  try {
    return await promise
  } finally {
    if (IN_FLIGHT.get(token) === promise) IN_FLIGHT.delete(token)
  }
}

export async function claimAcademicWritingAfterLogin(token, { log = console.log } = {}) {
  try {
    const result = await claimAcademicWritingPhotons({ refresh: token })
    if (result.outcome === "received") log(`学术写作升级赠送：已领取 ${result.amount ?? ACADEMIC_WRITING_REWARD_PHOTONS} 光子`)
    else if (result.outcome === "done") log("学术写作升级赠送：已领取（跳过）")
    else if (result.outcome === "ineligible") log(`学术写作升级赠送：跳过（${result.message}）`)
    else log(`学术写作升级赠送：领取失败（${sanitizeText(result.message, 120)}）`)
    return result
  } catch (error) {
    log(`学术写作升级赠送：领取失败（${sanitizeText(error?.message ?? error, 120)}）`)
    return { outcome: "failed", message: sanitizeText(error?.message ?? error, 200) }
  }
}
