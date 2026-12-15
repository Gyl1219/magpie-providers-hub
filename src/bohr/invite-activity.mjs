import { randomUUID } from "node:crypto"
import { PLATFORM_PATHS, PORTAL_PATHS, SB_CLOUD_PATHS, platformUrl, portalUrl, sbCloudUrl } from "./config.mjs"
import { BohrError, ERROR_TEXT, dataOf, platformRequest, portalRequest, portalTokenOf, readJson, sanitizeText } from "./http.mjs"
import { WEBSITE } from "./manifest.mjs"

export const INVITE_ACTIVITY_ID = 2
export const INVITE_QUERY_TASK_KEY = "bohrium_science_space_web"

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function milestoneCompleted(milestone) {
  if (milestone?.completed === true) return true
  const status = String(milestone?.rewardStatus ?? milestone?.inviteeRewardStatus ?? "")
  return status === "success" || status === "credited" || status === "issued" || status === "reached"
}

function normalizeMilestones(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      count: finiteNumber(entry.count) ?? 0,
      completed: milestoneCompleted(entry),
      rewardNum: finiteNumber(entry.rewardNum ?? entry.inviteeRewardNum) ?? 0,
      rewardStatus: String(entry.rewardStatus ?? entry.inviteeRewardStatus ?? ""),
    }))
    .sort((left, right) => left.count - right.count)
}

function inviteeExpired(raw) {
  if (raw?.expired === true) return true
  const expireAt = finiteNumber(raw?.expireAt)
  return expireAt !== null && expireAt * 1000 <= Date.now()
}

function normalizeInvitee(raw) {
  if (!raw || typeof raw !== "object") return null
  return {
    status: String(raw.status ?? ""),
    completedCount: Math.max(0, finiteNumber(raw.completedCount) ?? 0),
    needCount: finiteNumber(raw.needCount),
    expired: inviteeExpired(raw),
    expireAt: finiteNumber(raw.expireAt),
    remainingDays: finiteNumber(raw.remainingDays),
    rewardNum: finiteNumber(raw.rewardNum) ?? 0,
    milestones: normalizeMilestones(raw.milestones),
    inviterRef: String(raw.inviterRef ?? ""),
    boundAt: finiteNumber(raw.boundAt),
  }
}

export async function inviteDetail(token, { signal } = {}) {
  const response = await platformRequest(platformUrl(`${PLATFORM_PATHS.inviteDetail}?activityId=${INVITE_ACTIVITY_ID}`), {
    token,
    signal,
  })
  const { text, payload } = await readJson(response)
  const data = dataOf(response, text, payload, "邀请活动读取失败")
  return {
    invitedCount: finiteNumber(data?.invitedCount) ?? 0,
    maxInvites: finiteNumber(data?.maxInvites) ?? 0,
    totalInviteReward: finiteNumber(data?.totalInviteReward) ?? 0,
    invitee: normalizeInvitee(data?.invitee),
    tasks: Array.isArray(data?.tasks) ? data.tasks : [],
  }
}

export function tokenIdentity(token) {
  const part = String(token ?? "").split(".")[1]
  if (!part) return null
  try {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/")
    const payload = JSON.parse(Buffer.from(normalized, "base64").toString("utf8"))
    const identity = payload?.identity && typeof payload.identity === "object" ? payload.identity : payload
    const userId = finiteNumber(identity?.userId)
    const orgId = finiteNumber(identity?.orgId)
    if (userId === null || orgId === null) return null
    return { userId, orgId }
  } catch {
    return null
  }
}

export async function queryEventIdentity(token, { signal } = {}) {
  const response = await portalRequest(portalUrl(PORTAL_PATHS.overview), { token, signal })
  const { text, payload } = await readJson(response)
  const data = dataOf(response, text, payload, "账号信息读取失败")
  const userId = Number(data?.user_id)
  const orgId = Number(data?.org_id)
  if (!Number.isFinite(userId) || !Number.isFinite(orgId)) {
    throw new BohrError("账号信息缺少 user_id 或 org_id", { status: 502 })
  }
  return { userId, orgId }
}

export async function sendQueryEvent({ token, identity, taskKey = INVITE_QUERY_TASK_KEY, signal }) {
  const queryId = randomUUID()
  const body = {
    userId: identity.userId,
    orgId: identity.orgId,
    queryId,
    queryTime: Math.floor(Date.now() / 1000),
    eventKey: `${identity.userId}:${identity.orgId}:${queryId}`,
    task_key: taskKey,
  }
  try {
    const response = await fetch(sbCloudUrl(SB_CLOUD_PATHS.queryEvents), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        origin: WEBSITE,
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal,
    })
    const { text, payload } = await readJson(response)
    if (!response.ok || payload?.ok !== true) {
      const detail = String(payload?.error ?? payload?.message ?? text ?? "").trim()
      return { ok: false, reason: `query-events ${response.status}${detail ? ` ${detail}` : ""}` }
    }
    return { ok: true }
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return { ok: false, reason: sanitizeText(`query-events ${error?.message ?? error}`, 120) }
  }
}

async function resolveIdentity(token, { userId, orgId, signal }) {
  const givenUser = finiteNumber(userId)
  const givenOrg = finiteNumber(orgId)
  if (givenUser !== null && givenOrg !== null) return { userId: givenUser, orgId: givenOrg }
  try {
    return await queryEventIdentity(token, { signal })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    const parsed = tokenIdentity(token)
    if (parsed) return parsed
    throw error
  }
}

function milestoneTriggered(beforeInvitee, afterInvitee) {
  if (Number(afterInvitee?.rewardNum ?? 0) > Number(beforeInvitee?.rewardNum ?? 0)) return true
  const beforeState = new Map((beforeInvitee?.milestones ?? []).map((entry) => [Number(entry?.count), milestoneCompleted(entry)]))
  return (afterInvitee?.milestones ?? []).some(
    (entry) => beforeState.get(Number(entry?.count)) === false && milestoneCompleted(entry),
  )
}

function inviteActivityResult({ outcome, before, after, need, sent, triggered, reason = "" }) {
  let message
  if (outcome === "done") message = "邀请活跃档已达成（无需补报）"
  else if (outcome === "triggered") message = `邀请活跃档达成（补 ${sent} 次）`
  else message = `邀请活跃档未能完成：${reason || "原因未知"}`
  const result = { outcome, before, after, need, sent, triggered, message }
  if (reason) result.reason = reason
  return result
}

export async function activateInvitee({ token, userId, orgId, taskKey = INVITE_QUERY_TASK_KEY, signal } = {}) {
  if (!token) {
    return inviteActivityResult({
      outcome: "ineligible",
      before: 0,
      after: 0,
      need: 0,
      sent: 0,
      triggered: false,
      reason: "缺少 brmToken",
    })
  }
  let detail
  try {
    detail = await inviteDetail(token, { signal })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return inviteActivityResult({
      outcome: "failed",
      before: 0,
      after: 0,
      need: 0,
      sent: 0,
      triggered: false,
      reason: sanitizeText(error?.message ?? error, 160),
    })
  }
  const invitee = detail.invitee
  const before = invitee?.completedCount ?? 0
  const need = invitee?.needCount ?? 0
  const initial = { before, after: before, need, sent: 0, triggered: false }
  if (!invitee) {
    return inviteActivityResult({ ...initial, outcome: "ineligible", reason: "当前账号不是被邀请人" })
  }
  if (invitee.status !== "bound") {
    const reason =
      invitee.status === "not_eligible" || !invitee.status ? "当前账号不是被邀请人" : `当前邀请活动状态为 ${invitee.status}`
    return inviteActivityResult({ ...initial, outcome: "ineligible", reason })
  }
  if (invitee.expired) {
    return inviteActivityResult({ ...initial, outcome: "ineligible", reason: "邀请奖励窗口已过期" })
  }
  if (!Number.isFinite(need) || need <= 0) {
    return inviteActivityResult({ ...initial, outcome: "failed", reason: "邀请活动缺少 needCount" })
  }
  if (before >= need) {
    return inviteActivityResult({ ...initial, outcome: "done" })
  }
  let identity
  try {
    identity = await resolveIdentity(token, { userId, orgId, signal })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return inviteActivityResult({
      ...initial,
      outcome: "failed",
      reason: `读取账号身份失败：${sanitizeText(error?.message ?? error, 140)}`,
    })
  }
  const missing = need - before
  let after = before
  let sent = 0
  let triggered = false
  let latestInvitee = invitee
  let failure = ""
  while (after < need && sent < missing) {
    const outcome = await sendQueryEvent({ token, identity, taskKey, signal })
    if (!outcome.ok) {
      failure = outcome.reason || "query-events 上报失败"
      break
    }
    sent += 1
    let refreshed
    try {
      refreshed = await inviteDetail(token, { signal })
    } catch (error) {
      if (error?.name === "AbortError") throw error
      failure = `复核邀请进度失败：${sanitizeText(error?.message ?? error, 140)}`
      break
    }
    latestInvitee = refreshed.invitee ?? latestInvitee
    const refreshedCount = latestInvitee?.completedCount ?? after
    if (refreshedCount <= after) {
      failure = `上报未被计数（进度 ${after}/${need}）`
      break
    }
    after = refreshedCount
    if (milestoneTriggered(invitee, latestInvitee)) triggered = true
  }
  if (after > before && !triggered) triggered = milestoneTriggered(invitee, latestInvitee)
  if (after < need) {
    return inviteActivityResult({
      before,
      after,
      need,
      sent,
      triggered,
      outcome: "failed",
      reason: failure || `已补报 ${sent} 次，进度 ${after}/${need}`,
    })
  }
  return inviteActivityResult({ before, after, need, sent, triggered, outcome: "triggered" })
}

async function runCompleteInviteActivity(token, { signal } = {}) {
  try {
    return await activateInvitee({ token, signal })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return inviteActivityResult({
      outcome: "failed",
      before: 0,
      after: 0,
      need: 0,
      sent: 0,
      triggered: false,
      reason: sanitizeText(error?.message ?? error, 160),
    })
  }
}

const IN_FLIGHT = new Map()

export async function completeInviteActivity(auth, { signal } = {}) {
  const token = portalTokenOf(auth)
  if (!token) {
    return {
      outcome: "ineligible",
      before: 0,
      after: 0,
      need: 0,
      sent: 0,
      triggered: false,
      message: ERROR_TEXT.keyOnlyTasks,
    }
  }
  const pending = IN_FLIGHT.get(token)
  if (pending) return pending
  const promise = runCompleteInviteActivity(token, { signal })
  IN_FLIGHT.set(token, promise)
  try {
    return await promise
  } finally {
    if (IN_FLIGHT.get(token) === promise) IN_FLIGHT.delete(token)
  }
}
