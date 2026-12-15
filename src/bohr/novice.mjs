import { PLATFORM_PATHS, platformUrl } from "./config.mjs"
import { dataOf, platformRequest, readJson } from "./http.mjs"

export const NOVICE_SCENE = "novice_task_membership"

export async function noviceTasks(token, { signal } = {}) {
  const response = await platformRequest(platformUrl(`${PLATFORM_PATHS.noviceList}?scene=${NOVICE_SCENE}`), {
    token,
    signal,
  })
  const { text, payload } = await readJson(response)
  const data = dataOf(response, text, payload, "新手任务读取失败")
  return {
    tasks: Array.isArray(data?.tasks) ? data.tasks : [],
    stages: Array.isArray(data?.stageStatus) ? data.stageStatus : [],
    taskDays: Number(data?.taskDays) || 0,
  }
}

export async function notifyNoviceTaskDone(token, task, { signal } = {}) {
  const response = await platformRequest(platformUrl(PLATFORM_PATHS.noviceDone), {
    token,
    method: "POST",
    body: task,
    signal,
  })
  const { text, payload } = await readJson(response)
  return dataOf(response, text, payload, "新手任务上报失败")
}
