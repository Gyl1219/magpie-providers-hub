/**
 * 豆包（Doubao）工具调用：**提示词模拟**（纯函数，无网络）。
 *
 * 豆包 `/chat/completion` 没有 OpenAI 的 function-calling 通道：把 `tools` 放进请求体
 * 上游会静默忽略。本仓接入豆包的定位是「豆包仅作大模型 API 提供方，DSH 做 agent 循环
 * 与工具执行」，因此唯一的工具调用方式是提示词模拟：把本次请求声明的工具写进提示词，
 * 让模型输出 ```doubao-tool {"name":…,"arguments":{…}} ``` 围栏，再解析回 OpenAI
 * `message.tool_calls`。只接受**本次请求真正声明**的工具名。
 *
 * 移植自 codearts `src/doubao-tools.ts`，按 hub 渠道契约（OpenAI 消息形状）重写。
 *
 * @module src/doubao-tools.mjs
 */

import { randomUUID } from 'node:crypto'

/** 模型应使用的围栏语言标记。 */
export const DOUBAO_TOOL_FENCE_LANGUAGE = 'doubao-tool'

/** 取工具名（兼容 `{name}` 与 `{function:{name}}` 两种声明）。 */
function nameOfTool(tool) {
  if (tool === null || typeof tool !== 'object') return ''
  if (typeof tool.name === 'string') return tool.name
  if (tool.function !== null && typeof tool.function === 'object' && typeof tool.function.name === 'string') {
    return tool.function.name
  }
  return ''
}

/** 取工具描述/参数（兼容 OpenAI `{function:{description,parameters}}` 与扁平的 `{description,parameters}`）。 */
function signatureOf(tool) {
  const src = tool?.function !== null && typeof tool?.function === 'object' ? tool.function : tool
  return {
    description: typeof src?.description === 'string' ? src.description : '',
    parameters: src?.parameters,
  }
}

/**
 * 把本次请求的工具清单写成提示词契约（空清单 → 空串）。
 *
 * 这不是可选的「能力声明」，而是模型唯一能看到的调用格式说明；文字太软会导致
 * 模型直接声称「已完成」而不输出调用。
 */
export function buildDoubaoToolContract(tools) {
  const list = Array.isArray(tools) ? tools : []
  const usable = list.filter((tool) => nameOfTool(tool) !== '')
  if (usable.length === 0) return ''
  const lines = usable.map((tool) => {
    const name = nameOfTool(tool)
    const { description, parameters } = signatureOf(tool)
    const desc = description.length > 0 ? ` — ${description}` : ''
    const schema = parameters === undefined ? '' : ` — 参数: ${JSON.stringify(parameters)}`
    return `- ${name}${desc}${schema}`
  })
  return [
    '',
    '',
    '你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。可用工具：',
    ...lines,
    '',
    '需要调用工具时，先简短说明要做的步骤，然后输出一个代码围栏：第一行是 '
      + '```' + DOUBAO_TOOL_FENCE_LANGUAGE + '，围栏内放恰好一个 JSON 对象：'
      + '{"name":"<工具名>","arguments":{...}}。',
    '只调用上面列出的工具名，不要伪造工具或绕过 DSH 权限。执行结果会以 [tool result] 开头的消息回给你，然后你继续推进。',
    '向用户显示简短进度与操作结果，不输出隐藏的逐步思维链。',
    '',
    '硬性规则：',
    '- 需要文件操作时，先调用工具；不要贴代码让用户手工执行。',
    '- 严禁在回复里声称「已完成」「已修改」——除非真的执行了工具调用并收到 [tool result]。没有结果就等于没做。',
    '- 一次只调用一个工具；JSON 必须严格合法（双引号、无注释、无尾逗号）。',
    '- 不要重复刚刚已经做过的调用。',
    '- 每次修改文件之后，先重新读取该文件，再决定下一步。',
    '- 全部完成后，用中文说明改了哪个文件、具体改了什么、为什么这么改；没有工具结果支撑的内容不要编造。',
  ].join('\n')
}

/** 从围栏文本里抽出一组候选工具调用并校验白名单。 */
function parseCallValue(value, declaredNames, strictKeys) {
  if (value === null || typeof value !== 'object') return { calls: [], rejected: true }
  const items = Array.isArray(value) ? value : [value]
  const calls = []
  let rejected = false
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      rejected = true
      continue
    }
    const outer = item
    const nested = outer.function
    const record = nested !== null && typeof nested === 'object' && !Array.isArray(nested) ? nested : outer
    if (strictKeys && !('name' in record && ('arguments' in record || 'params' in record || 'input' in record))) {
      // 普通 JSON 代码块（不是工具调用）—— 不算 rejected，保持原文。
      continue
    }
    const rawName = record.name ?? record.tool ?? (typeof record.function === 'string' ? record.function : undefined)
    if (typeof rawName !== 'string' || rawName.length === 0) {
      rejected = true
      continue
    }
    if (!declaredNames.has(rawName)) {
      rejected = true
      continue
    }
    const rawArguments = record.arguments ?? record.params ?? record.input ?? {}
    let args = rawArguments
    if (typeof rawArguments === 'string') {
      try {
        args = JSON.parse(rawArguments)
      } catch {
        rejected = true
        continue
      }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      rejected = true
      continue
    }
    calls.push({ name: rawName, arguments: JSON.stringify(args) })
  }
  return { calls, rejected }
}

/** 去掉同一次回复内重复的调用。 */
export function dedupeDoubaoPlannedCalls(calls) {
  const seen = new Set()
  const out = []
  for (const call of calls) {
    const key = `${call.name}\0${call.arguments}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/**
 * 解析模型的最终文本：剥离 `doubao-tool` 围栏 → 可见正文 + OpenAI 工具调用。
 *
 * 返回值 `{ calls, text, rejectedCalls }`，`calls` 元素形如
 * `{ id, type:'function', function:{ name, arguments } }`。
 */
export function parseDoubaoToolReply(rawText, tools, makeId = () => 'call_' + randomUUID().replace(/-/g, '')) {
  const declaredNames = new Set((Array.isArray(tools) ? tools : []).map(nameOfTool).filter((n) => n !== ''))
  const calls = []
  let rejected = false
  const remainderParts = []
  const fence = /```[ \t]*doubao-tool[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?:\r?\n){0,2}/g
  let lastIndex = 0
  for (let match = fence.exec(rawText); match !== null; match = fence.exec(rawText)) {
    remainderParts.push(rawText.slice(lastIndex, match.index))
    lastIndex = fence.lastIndex
    let parsed
    try {
      parsed = JSON.parse((match[1] ?? '').trim())
    } catch {
      rejected = true
      continue
    }
    const outcome = parseCallValue(parsed, declaredNames, false)
    calls.push(...outcome.calls)
    rejected ||= outcome.rejected
  }
  remainderParts.push(rawText.slice(lastIndex))
  let text = remainderParts.join('').trim()

  // 未闭合围栏（流被截断 / 少写收尾）→ 判废并把残留从正文剥掉。
  const unclosedAt = text.search(/```[ \t]*doubao-tool\b/)
  if (unclosedAt >= 0) {
    rejected = true
    text = text.slice(0, unclosedAt).trim()
  }

  // 兜底：模型有时把调用包成 ```json。仅当内容明确像工具调用时才接受。
  if (calls.length === 0 && text.includes('```')) {
    const jsonFence = /```[ \t]*json[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```[ \t]*(?:\r?\n){0,2}/g
    text = text.replace(jsonFence, (whole, body) => {
      let parsed
      try {
        parsed = JSON.parse((body ?? '').trim())
      } catch {
        return whole
      }
      const outcome = parseCallValue(parsed, declaredNames, true)
      if (outcome.calls.length === 0 && !outcome.rejected) return whole
      calls.push(...outcome.calls)
      rejected ||= outcome.rejected
      return ''
    }).trim()
  }

  let idCounter = 0
  const withIds = dedupeDoubaoPlannedCalls(calls).map((call) => ({
    id: makeId(idCounter++),
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }))
  return { calls: withIds, text, rejectedCalls: rejected }
}

/**
 * 把消息内容展平成豆包可读文本。
 *
 * 兼容三类输入：
 * - 字符串（原样）；
 * - 数组块：`{type:'text',text}` / `{type:'tool-call'}` / `{type:'tool-result'}` /
 *   `{type:'image'}` 或 OpenAI `{type:'image_url'}`；
 * - 其它 → 空串。
 */
export function doubaoFlattenContent(content, callNames = new Map(), depth = 0) {
  if (depth > 24) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const type = raw.type
    if (type === 'text') {
      if (typeof raw.text === 'string') parts.push(raw.text)
      else if (typeof raw.text?.value === 'string') parts.push(raw.text.value)
      continue
    }
    if (type === 'input_text' && typeof raw.text === 'string') {
      parts.push(raw.text)
      continue
    }
    if (type === 'tool-call') {
      const id = typeof raw.id === 'string' ? raw.id : ''
      const name = typeof raw.name === 'string' ? raw.name : ''
      if (id.length > 0 && name.length > 0) callNames.set(id, name)
      const args = typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments ?? {})
      parts.push(`[tool call] ${name || '(unknown tool)'} ${args}`)
      continue
    }
    if (type === 'tool-result') {
      const id = typeof raw.toolCallId === 'string' ? raw.toolCallId : ''
      const name = callNames.get(id) ?? ''
      const body = doubaoFlattenContent(raw.content, callNames, depth + 1)
      const error = raw.isError === true ? ' [error]' : ''
      parts.push(`[tool result] ${name.length > 0 ? `${name}: ` : ''}${body}${error}`)
      continue
    }
    if (type === 'image' || type === 'image_url' || type === 'input_image') {
      parts.push('[image omitted]')
      continue
    }
  }
  return parts.join('\n')
}
