import { randomUUID } from "node:crypto"
import { PLATFORM_PATHS, platformUrl, sbCloudUrl } from "./config.mjs"
import { BohrError, dataOf, platformRequest, readJson } from "./http.mjs"
import { WEBSITE } from "./manifest.mjs"

const PAPER_API = "https://security.aisi.ac.cn"
const PRO_TEAM_ID = "AgK4D5B8Fdju"
const PRO_MODEL_OPTION = "sigma/dspro-high"
const NOVICE_SCENE = "novice_task_membership"
const NOVICE_PATH = Object.freeze({
  tags: "/bohrapi/v1/paper/user_tags_v3",
  taxonomy: "/bohrapi/v1/paper/interest_tags_v2",
  saveTags: "/bohrapi/v1/paper/save_tag_v2",
  folders: "/bohrapi/v1/literature-sage/api/v1/folder/directory?folderId=0",
  createFolder: "/bohrapi/v1/literature-sage/api/v1/folder/create",
  favoriteSet: "/bohrapi/v1/literature-sage/api/v1/favorite/paper/set",
  favoriteCheck: "/bohrapi/v1/literature-sage/api/v1/favorite/check",
  favoriteFolders: "/bohrapi/v1/literature-sage/api/v1/favorite/paper/folders",
  shareActive: "/api/v1/share-snapshots/active",
  sharePrepare: "/api/v1/share-snapshots/prepare",
  shareComplete: "/api/v1/share-snapshots/complete",
})

export const NOVICE_SCENES = Object.freeze(["", NOVICE_SCENE])
export const NOVICE_ASK_TEXT = "用一句话解释什么是质谱分析"

const UNSUPPORTED = Object.freeze({
  ai_tutor_asking: "AI 小导师需要 science_navigator 会话目标，当前 web 聊天入口无法构造",
  save_to_note: "对话记笔记入口未渲染，笔记创建接口未核实",
  subscribe: "订阅对象（学者/内容）未确定，subscribe 接口 body 未核实",
  base_info_set: "个人信息保存接口 body 未核实，且不得改昵称与手机号",
  document_upload: "知识库上传需 multipart 与解析 token，接口顺序未复现",
})

const WORKFLOW_TERMINAL = new Set(["completed", "failed", "cancelled", "stopped", "expired"])
const ACTIVE_WORKFLOW = /already has an active workflow ([0-9a-f-]{8,})/i

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error("aborted"))
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

function siteRequest(path, { token, method = "GET", body, signal } = {}) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" }
  const init = { method, headers, signal }
  if (body !== undefined) {
    headers["content-type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  return fetch(`${WEBSITE}${path}`, init)
}

function paperRequest(path, { token, body, signal } = {}) {
  return fetch(`${PAPER_API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  })
}

async function siteJson(path, options, fallback) {
  const response = await siteRequest(path, options)
  const { text, payload } = await readJson(response)
  return dataOf(response, text, payload, fallback)
}

async function sbJson(path, { token, method = "GET", body, signal } = {}, fallback = "分享接口失败") {
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" }
  const init = { method, headers, signal }
  if (body !== undefined) {
    headers["content-type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const response = await fetch(sbCloudUrl(path), init)
  const { text, payload } = await readJson(response)
  if (!response.ok || payload?.error) {
    throw new BohrError(String(payload?.error ?? text ?? fallback).slice(0, 200), { status: response.status })
  }
  return payload
}

export async function listNoviceTasks({ token, scene = "", signal } = {}) {
  const query = scene ? `?scene=${encodeURIComponent(scene)}` : ""
  const response = await platformRequest(platformUrl(`${PLATFORM_PATHS.noviceList}${query}`), { token, signal })
  const { text, payload } = await readJson(response)
  const data = dataOf(response, text, payload, "新手任务读取失败")
  return {
    tasks: Array.isArray(data?.tasks) ? data.tasks : [],
    stages: Array.isArray(data?.stageStatus) ? data.stageStatus : [],
    taskDays: Number(data?.taskDays) || 0,
  }
}

export async function reportNoviceTaskDone({ token, taskKey, scene = "", signal } = {}) {
  const body = scene ? { taskKey, scene } : { taskKey }
  const response = await platformRequest(platformUrl(PLATFORM_PATHS.noviceDone), { token, method: "POST", body, signal })
  const { text, payload } = await readJson(response)
  return dataOf(response, text, payload, "新手任务上报失败")
}

export async function saveInterestTags(token, { signal } = {}) {
  const current = await siteJson(NOVICE_PATH.tags, { token, signal }, "兴趣标签读取失败")
  if (current?.hasSelection) return { changed: false, message: "已有兴趣标签" }
  const taxonomy = await siteJson(NOVICE_PATH.taxonomy, { token, signal }, "兴趣标签目录读取失败")
  const interestIds = []
  for (const group of Array.isArray(taxonomy?.list) ? taxonomy.list : []) {
    for (const child of Array.isArray(group?.children) ? group.children : []) {
      if (child?.selectable === true && interestIds.length < 3) interestIds.push(child.id)
    }
  }
  if (interestIds.length === 0) throw new BohrError("兴趣标签目录为空，无法保存")
  const saved = await siteJson(NOVICE_PATH.saveTags, { token, method: "POST", body: { interestIds, customNames: [] }, signal }, "兴趣标签保存失败")
  if (saved?.saved !== true) throw new BohrError("兴趣标签保存未生效")
  return { changed: true, message: `已保存兴趣标签 ${interestIds.join(",")}` }
}

async function recommendPapers(token, { signal } = {}) {
  const overview = await siteJson("/bohrapi/v1/account/user/info", { token, signal }, "账号信息读取失败")
  const userId = String(overview?.userId ?? overview?.user_id ?? "")
  const data = await siteJson("/bohrapi/v1/paper/homepage/recommend", {
    token,
    method: "POST",
    body: { random: 0, page: 1, pageSize: 30, ...(userId ? { userId } : {}) },
    signal,
  }, "推荐论文读取失败")
  const list = Array.isArray(data?.papers) ? data.papers : Array.isArray(data?.list) ? data.list : []
  return list
    .map((item) => ({ paperId: String(item?.paperId ?? ""), publicationId: Number(item?.publicationId ?? 0), paperType: Number(item?.paperType ?? 0) || 0 }))
    .filter((item) => item.paperId && item.publicationId > 0)
}

async function pickUncollectedPaper(token, { signal } = {}) {
  const papers = await recommendPapers(token, { signal })
  if (papers.length === 0) throw new BohrError("推荐列表为空，无法挑选论文")
  const check = await siteJson(NOVICE_PATH.favoriteCheck, { token, method: "POST", body: { paperList: papers.slice(0, 20) }, signal }, "收藏状态读取失败")
  const collected = Array.isArray(check) ? check : []
  for (let index = 0; index < papers.length; index += 1) {
    if (collected[index]?.collected === false) return papers[index]
  }
  return papers[0]
}

async function favoriteParentIds(token, item, { signal } = {}) {
  const data = await siteJson(NOVICE_PATH.favoriteFolders, { token, method: "POST", body: item, signal }, "默认收藏夹读取失败")
  const ids = Array.isArray(data?.parentIds) ? data.parentIds.map(Number).filter((id) => Number.isInteger(id) && id > 0) : []
  return ids
}

export async function collectPaper(token, paper, { signal, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const item = paper && paper.paperId ? { paperId: String(paper.paperId), publicationId: Number(paper.publicationId), paperType: Number(paper.paperType ?? 0) || 0 } : await pickUncollectedPaper(token, { signal })
  const parentIds = await favoriteParentIds(token, item, { signal })
  const body = { ...item, ...(parentIds.length > 0 ? { parentIds } : {}) }
  const result = await siteJson(NOVICE_PATH.favoriteSet, { token, method: "POST", body, signal }, "收藏论文失败")
  const added = Array.isArray(result?.addedParentIds) && result.addedParentIds.length > 0
  const unchanged = Array.isArray(result?.unchangedParentIds) && result.unchangedParentIds.length > 0
  if (!added && !unchanged) throw new BohrError("收藏未生效")
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await wait(6000)
    const snapshot = await listNoviceTasks({ token, scene: NOVICE_SCENE, signal })
    const task = snapshot.tasks.find((entry) => entry.taskKey === "collect_paper")
    if (task && Number(task.taskStatus) >= 2) return { changed: true, message: `收藏 ${item.paperId} 已记入新手任务` }
  }
  return { changed: added, message: added ? `已收藏 ${item.paperId}，平台尚未确认任务` : `论文已收藏过，平台未确认任务` }
}

export async function readPaperDetail(token, paper, { signal } = {}) {
  const body = { paperId: paper.paperId, publicationId: paper.publicationId }
  const response = await paperRequest("/paper/auth/id", { token, body, signal })
  const { text, payload } = await readJson(response)
  if (!response.ok || !payload?.data?.paperId) {
    throw new BohrError(String(payload?.error?.msg ?? text ?? "文献详情读取失败").slice(0, 200), { status: response.status })
  }
  return { changed: true, message: `已读取文献详情 ${payload.data.paperId}` }
}

export async function createConversationShare(token, sessionId, { signal } = {}) {
  const query = `?source=cloud&sessionId=${encodeURIComponent(sessionId)}&surface=web`
  const active = await sbJson(NOVICE_PATH.shareActive + query, { token, signal })
  if (active?.share?.token) return { changed: false, message: "分享已存在", token: active.share.token }
  const history = await sbJson(`/api/v1/sessions/${encodeURIComponent(sessionId)}/workflows?limit=50&includeTitle=false`, { token, signal })
  const workflowIds = Array.isArray(history?.workflows) ? history.workflows.map((workflow) => workflow.id) : []
  if (workflowIds.length === 0) throw new BohrError("会话没有可分享的对话")
  const requestId = randomUUID()
  const prepared = await sbJson(NOVICE_PATH.sharePrepare + query, {
    token,
    method: "POST",
    body: { revision: active?.revision, requestId, requestedAt: Date.now(), workflowIds, documents: [] },
    signal,
  })
  const completed = await sbJson(NOVICE_PATH.shareComplete + query, { token, method: "POST", body: { requestId, resources: [] }, signal })
  const shareToken = completed?.token ?? prepared?.token
  if (!shareToken) throw new BohrError("分享创建未返回 token")
  return { changed: true, message: "已创建对话分享", token: shareToken }
}

export async function waitForWorkflow(token, workflowId, { signal, timeoutMs = 180000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const payload = await sbJson(`/api/v1/workflows/${encodeURIComponent(workflowId)}/status`, { token, signal }, "工作流状态读取失败")
    const status = String(payload?.status ?? "")
    if (WORKFLOW_TERMINAL.has(status)) return status
    await sleep(intervalMs, signal)
  }
  return "timeout"
}

export async function askProModel(token, { sessionId = "", text = NOVICE_ASK_TEXT, signal } = {}) {
  const send = async () => {
    const body = {
      text,
      clientTimeZone: "Asia/Shanghai",
      distributionAppId: "web",
      queryId: randomUUID(),
      invocationRequestId: randomUUID(),
      target: { kind: "team", teamId: PRO_TEAM_ID },
      modelSelectionOptionId: PRO_MODEL_OPTION,
      reasoningEffort: "high",
    }
    if (sessionId) body.sessionId = sessionId
    const response = await fetch(sbCloudUrl("/api/v1/chat?historyCapabilities=sessionForkHistoryV1"), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    })
    const { text: raw, payload } = await readJson(response)
    if (!response.ok || payload?.error) {
      throw new BohrError(String(payload?.error?.msg ?? payload?.error ?? raw ?? "提问失败").slice(0, 200), { status: response.status })
    }
    const nextSession = String(payload?.sessionId ?? sessionId ?? "")
    return { sessionId: nextSession, workflowId: String(payload?.workflowId ?? "") }
  }
  try {
    return await send()
  } catch (error) {
    const active = ACTIVE_WORKFLOW.exec(String(error?.message ?? ""))
    if (!active) throw error
    await waitForWorkflow(token, active[1], { signal })
    return send()
  }
}

async function attempt(task, context, state) {
  switch (task.taskKey) {
    case "interest_tag_selection":
      return saveInterestTags(context.token, context)
    case "open_paper_detail":
      return context.paper ? readPaperDetail(context.token, context.paper, context) : { skipped: "缺少目标论文（paper.paperId/publicationId）" }
    case "collect_paper":
      return context.paper ? collectPaper(context.token, context.paper, context) : { skipped: "缺少目标论文（paper.paperId/publicationId）" }
    case "share_conversation": {
      const sessionId = context.sessionId || state.sessionId
      return sessionId ? createConversationShare(context.token, sessionId, context) : { skipped: "缺少可分享的会话 sessionId" }
    }
    case "gpt_pro_asking":
    case "gpt_pro_asking_v2": {
      if (state.asked) return { changed: false, message: "本轮已用专业版提问，复用同一请求" }
      const answer = await askProModel(context.token, context)
      state.asked = true
      state.sessionId = answer.sessionId || state.sessionId
      state.workflowId = answer.workflowId || state.workflowId
      return { changed: true, message: `已用专业版提问，sessionId ${answer.sessionId || "未知"}` }
    }
    case "follow_up_guide": {
      if (!state.sessionId) return { skipped: "没有可用于追问的会话" }
      const answer = await askProModel(context.token, { ...context, sessionId: state.sessionId, text: "请再补充一句关键结论" })
      state.workflowId = answer.workflowId || state.workflowId
      return { changed: true, message: `已在会话 ${state.sessionId} 追问` }
    }
    default:
      return { skipped: UNSUPPORTED[task.taskKey] ?? "没有可复刻的接口" }
  }
}

export async function completeNoviceTasks({ token, signal, paper, sessionId = "" } = {}) {
  if (!String(token ?? "").trim()) throw new BohrError("新手任务需要 brmToken，请改用浏览器登录或从本机导入", { status: 401, signIn: "expired" })
  const context = { token, signal, paper, sessionId }
  const state = { asked: false, sessionId }
  const rows = []
  for (const scene of NOVICE_SCENES) {
    const before = await listNoviceTasks({ token, scene, signal })
    for (const task of before.tasks) {
      const row = { scene: scene || "novice_task", taskKey: task.taskKey, name: task.taskNameZh ?? task.taskKey, statusBefore: Number(task.taskStatus) || 0, statusAfter: Number(task.taskStatus) || 0 }
      rows.push(row)
      if (row.statusBefore >= 3) {
        row.action = "skip"
        row.message = "奖励已领取"
        continue
      }
      let outcome = { skipped: "" }
      try {
        outcome = row.statusBefore === 2 ? { changed: false, message: "已完成，待领取" } : await attempt(task, context, state)
      } catch (error) {
        if (error?.name === "AbortError") throw error
        row.action = "error"
        row.message = String(error?.message ?? error).slice(0, 200)
      }
      if (outcome.skipped) {
        row.action = "skip"
        row.message = outcome.skipped
      } else if (row.action !== "error") {
        row.action = row.statusBefore === 2 ? "claim" : "run"
        row.message = outcome.message ?? ""
      }
      try {
        const result = await reportNoviceTaskDone({ token, taskKey: task.taskKey, scene, signal })
        row.done = result ?? null
      } catch (error) {
        if (error?.name === "AbortError") throw error
        row.doneError = String(error?.message ?? error).slice(0, 120)
      }
    }
    const after = await listNoviceTasks({ token, scene, signal })
    const statuses = new Map(after.tasks.map((task) => [task.taskKey, Number(task.taskStatus) || 0]))
    for (const row of rows) {
      if (row.scene !== (scene || "novice_task")) continue
      row.statusAfter = statuses.get(row.taskKey) ?? row.statusBefore
    }
  }
  const total = rows.length
  const completed = rows.filter((row) => row.statusAfter >= 2).length
  const claimed = rows.filter((row) => row.statusBefore === 2 && row.statusAfter >= 3).length
  const changed = rows.filter((row) => row.statusAfter !== row.statusBefore).length
  const pending = rows.filter((row) => row.statusAfter < 2 && row.message).map((row) => `${row.name} ${row.message}`)
  const parts = [`新手任务 ${completed}/${total} 已完成`]
  if (pending.length > 0) parts.push(...pending)
  if (claimed > 0) parts.push(`本次领取 ${claimed} 个奖励`)
  return { tasks: rows, changed, claimed, completed, total, message: parts.join("；") }
}
