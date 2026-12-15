import { CLUB_PATHS, PLATFORM_PATHS, SIGMA_PATHS, clubUrl, platformUrl, sigmaUrl } from "./config.mjs"
import { ERROR_TEXT, clubRequest, dataOf, platformRequest, portalTokenOf, readJson, sanitizeText } from "./http.mjs"
import { INVITE_ACTIVITY_ID, completeInviteActivity, inviteDetail, queryEventIdentity, sendQueryEvent } from "./invite-activity.mjs"
import { WEBSITE } from "./manifest.mjs"
import { notifyNoviceTaskDone, noviceTasks } from "./novice.mjs"

export { INVITE_ACTIVITY_ID, completeInviteActivity }
export const INVITE_PATH = "/bohrscience/invite"

const INVITE_CACHE = new Map()
const INVITE_TTL_MS = 60_000

export function clearInviteCache() {
  INVITE_CACHE.clear()
}

export async function bindDefaultInvite(token, ref, { signal } = {}) {
  const value = String(ref ?? "").trim()
  if (!token || !value) return false
  try {
    const response = await platformRequest(platformUrl(PLATFORM_PATHS.inviteBind), {
      token,
      method: "POST",
      body: { ref: value },
      signal,
    })
    const { payload } = await readJson(response)
    if (!response.ok) return false
    return Number(payload?.code) === 0
  } catch {
    return false
  }
}

export async function noviceSummary(auth, { signal, claim = true } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { message: ERROR_TEXT.keyOnlyTasks }
  const before = await noviceTasks(token, { signal })
  if (before.tasks.length === 0) return { message: "当前账号没有新手任务" }
  let claimed = 0
  for (const task of before.tasks) {
    if (!claim || Number(task.taskStatus) !== 2) continue
    try {
      await notifyNoviceTaskDone(token, task, { signal })
      claimed += 1
    } catch {}
  }
  const after = claimed > 0 ? await noviceTasks(token, { signal }) : before
  const done = after.tasks.filter((task) => Number(task.taskStatus) >= 2).length
  const stagesDone = after.stages.filter((stage) => stage.completed === true || stage.received === true).length
  const stageText = after.stages.map((stage) => stage.rewardDescZh ?? "").filter(Boolean).join(" / ")
  const parts = [`新手任务 ${done}/${after.tasks.length} 已完成`, `会员进度 ${stagesDone}/${after.stages.length}`]
  if (stageText) parts.push(`奖励 ${stageText}`)
  if (claimed > 0) parts.push(`本次领取 ${claimed} 个奖励`)
  return { message: parts.join("；") }
}

export async function dailyTasks(token, { signal } = {}) {
  const response = await clubRequest(clubUrl(CLUB_PATHS.tasks), { token, signal })
  const { text, payload } = await readJson(response)
  const data = dataOf(response, text, payload, "每日任务读取失败")
  const list = Array.isArray(data?.list) ? data.list : []
  return { taskDate: String(data?.taskDate ?? ""), list }
}

async function postClaim(token, { taskKey = "", signal } = {}) {
  const body = { publisher: "bohrium-user-community" }
  if (taskKey) body.taskKey = taskKey
  const response = await clubRequest(clubUrl(CLUB_PATHS.claim), { token, method: "POST", body, signal })
  const { text, payload } = await readJson(response)
  dataOf(response, text, payload, "每日任务领取失败")
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function runClientTaskTurn(token, { signal } = {}) {
  try {
    const response = await fetch(sigmaUrl(SIGMA_PATHS.desktopChat), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
        "X-SciX-Runtime": "client",
      },
      body: JSON.stringify({
        model: "dsflash-high",
        messages: [{ role: "user", content: "你好，请用一句话介绍你自己。" }],
        max_tokens: 16,
        stream: true,
        queryTaskKey: "bohrium_science_space_client",
      }),
      signal,
    })
    if (!response.ok) return { ok: false, reason: `客户端通道 ${response.status}` }
    await response.text().catch(() => "")
    return { ok: true }
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return { ok: false, reason: sanitizeText(`客户端通道 ${error?.message ?? error}`, 120) }
  }
}

const DAILY_TASK_LABELS = Object.freeze({
  bohrium_science_space_web: "Web 端对话",
  bohrium_science_space_client: "客户端",
  bohrium_literature_reading: "文献阅读",
  bohrium_academic_writing: "学术写作",
  bohrium_science_space_app: "App 端",
})

const MANUAL_TASK_NOTE = "需要客户端/IDE 人工完成"

function statusOf(task) {
  const raw = task?.status
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw)
  return null
}

function taskLabelOf(task) {
  const key = String(task?.taskKey ?? "")
  return DAILY_TASK_LABELS[key] ?? (String(task?.titleZh ?? "").trim() || key)
}

function dailyTaskMessage({ before, after, outcomes }) {
  const parts = [before.list.every((task) => statusOf(task) !== -1) ? "今日任务此前已领取" : "已领取今日任务"]
  const manual = []
  for (const task of after.list) {
    const key = String(task.taskKey ?? "")
    const status = statusOf(task)
    const label = taskLabelOf(task)
    if (status === null) {
      parts.push(`${label} 状态未知`)
      continue
    }
    if (status === 1) parts.push(`${label} 已完成`)
    else if (status === -1) parts.push(`${label} 未领取`)
    else if (status === 2) parts.push(`${label} 已完成待领奖`)
    else if (outcomes.has(key)) {
      const outcome = outcomes.get(key)
      parts.push(`${label} ${outcome.ok ? "待平台确认（已提交）" : `未完成（${sanitizeText(outcome.reason, 80)}）`}`)
    } else manual.push(label)
  }
  if (manual.length > 0) parts.push(`${manual.join("、")} ${MANUAL_TASK_NOTE}`)
  const done = after.list.filter((task) => statusOf(task) === 1).length
  parts.push(`平台确认完成 ${done}/${after.list.length}`)
  return parts.join("；")
}

export async function completeDailyTasks(auth, { signal, wait = sleep } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { message: ERROR_TEXT.keyOnlyTasks, claimed: false, credit: 0 }
  const before = await dailyTasks(token, { signal })
  if (before.list.length > 0 && before.list.every((task) => statusOf(task) === 1)) {
    return { message: dailyTaskMessage({ before, after: before, outcomes: new Map() }), claimed: false, credit: 0 }
  }
  const claimed = before.list.some((task) => statusOf(task) === -1)
  const credit = claimed ? claimableCreditOf(before.list) : 0
  const outcomes = new Map()
  const pending = before.list.filter((task) => {
    const status = statusOf(task)
    return status === -1 || status === 0
  })
  if (pending.length > 0) {
    const [identity] = await Promise.all([queryEventIdentity(token, { signal }), postClaim(token, { signal })])
    const entries = await Promise.all(
      pending.map(async (task) => {
        const key = String(task.taskKey ?? "")
        let outcome = await sendQueryEvent({ token, identity, taskKey: key, signal })
        if (!outcome.ok && key === "bohrium_science_space_client") {
          const fallback = await runClientTaskTurn(token, { signal })
          if (fallback.ok) outcome = { ok: true }
          else outcome = { ok: false, reason: `${outcome.reason}；${fallback.reason}` }
        }
        return [key, outcome]
      }),
    )
    for (const [key, outcome] of entries) outcomes.set(key, outcome)
    await wait(5000)
  } else {
    await postClaim(token, { signal })
  }
  const after = await dailyTasks(token, { signal })
  return { message: dailyTaskMessage({ before, after, outcomes }), claimed, credit }
}

function claimableCreditOf(list) {
  return list
    .filter((task) => statusOf(task) === -1)
    .reduce((total, task) => total + (Number(task.rewardAmount) || 0), 0)
}

export async function checkin(auth, { signal } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { outcome: "ineligible", message: ERROR_TEXT.keyOnlyTasks }
  const before = await dailyTasks(token, { signal })
  const claimable = before.list.filter((task) => statusOf(task) === -1)
  if (claimable.length === 0) return { outcome: "done", message: "今日任务已全部领取" }
  const credit = claimableCreditOf(before.list)
  await postClaim(token, { signal })
  return {
    outcome: "claimed",
    credit,
    message: `已领取 ${claimable.length} 个每日任务，完成后发放 ${credit} 光子`,
  }
}

function inviteeProgressText(invitee) {
  const completed = invitee.completedCount
  const need = invitee.needCount
  const trialTarget = invitee.milestones[0]?.count > 0 ? invitee.milestones[0].count : 1
  const trialDone = Math.min(completed, trialTarget)
  const activeTarget = Number.isFinite(need) && need > 0 ? need : 0
  const activeDone = activeTarget > 0 ? Math.min(completed, activeTarget) : completed
  const progress =
    activeTarget > 0
      ? `受邀进度 体验 ${trialDone}/${trialTarget}、活跃 ${activeDone}/${activeTarget}`
      : `受邀进度 已完成 ${completed} 次`
  const parts = [progress]
  if (invitee.expired) parts.push("奖励窗口已过期")
  else if (Number.isFinite(invitee.remainingDays) && invitee.remainingDays > 0) parts.push(`剩余 ${invitee.remainingDays} 天`)
  parts.push(`受邀已得 ${invitee.rewardNum} 光子`)
  return parts.join("，")
}

export async function inviteProgress(auth, { signal } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return null
  const cached = INVITE_CACHE.get(token)
  if (cached && Date.now() - cached.at < INVITE_TTL_MS) return cached.value
  try {
    const detail = await inviteDetail(token, { signal })
    const invited = detail.invitedCount
    const limit = detail.maxInvites
    if (!Number.isFinite(invited) || !Number.isFinite(limit) || limit <= 0) return null
    const value = { invited, limit }
    INVITE_CACHE.set(token, { at: Date.now(), value })
    return value
  } catch {
    return null
  }
}

export async function inviteSummary(auth, { signal } = {}) {
  const token = portalTokenOf(auth)
  if (!token) return { message: ERROR_TEXT.keyOnlyTasks }
  const refResponse = await platformRequest(platformUrl(`${PLATFORM_PATHS.inviteRef}?activityId=${INVITE_ACTIVITY_ID}`), {
    token,
    signal,
  })
  const refPayload = await readJson(refResponse)
  const ref = String(dataOf(refResponse, refPayload.text, refPayload.payload, "邀请码读取失败")?.ref ?? "")
  const detail = await inviteDetail(token, { signal })
  const invited = detail.invitedCount
  const maxInvites = detail.maxInvites
  const reward = detail.totalInviteReward
  const milestones = Array.isArray(detail.tasks?.[0]?.rewardMilestones) ? detail.tasks[0].rewardMilestones : []
  const milestoneText = milestones
    .map((entry) => `${entry.count} 人 ${entry.inviterRewardNum} 光子`)
    .join("、")
  const link = `${WEBSITE}${INVITE_PATH}?ref=${encodeURIComponent(ref)}`
  const parts = [`邀请码 ${ref || "（未获取）"}`, `已邀请 ${invited}${maxInvites ? `/${maxInvites}` : ""} 人`, `已得 ${reward} 光子`]
  if (milestoneText) parts.push(`里程碑 ${milestoneText}`)
  if (detail.invitee?.status === "bound") parts.push(inviteeProgressText(detail.invitee))
  parts.push(`链接 ${link}`)
  return {
    message: parts.join("；"),
    url: link,
    invitee: detail.invitee,
    invitedCount: detail.invitedCount,
    maxInvites: detail.maxInvites,
    totalInviteReward: detail.totalInviteReward,
  }
}
