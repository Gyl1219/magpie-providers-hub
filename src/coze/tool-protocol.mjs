import { randomBytes } from "node:crypto";
import { CozeError } from "./cli.mjs";

// MCP tool names carry a namespace and can be longer than a plain function
// name, so the check stays permissive.
const FUNCTION_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

function definitionOf(entry) {
  // The current OpenAI shape nests the definition under `function`; the legacy
  // `functions` array carries it at the top level.
  return entry?.function && typeof entry.function === "object" ? entry.function : entry;
}

function normalizeChoice(value, tools) {
  if (value == null) return "auto";
  if (typeof value === "string") {
    if (!["none", "auto", "required"].includes(value)) {
      throw new CozeError(`tool_choice 只支持 none、auto、required，收到 ${value}。`, 400);
    }
    return value;
  }
  if (typeof value === "object") {
    const name = value?.function?.name ?? value?.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new CozeError("tool_choice 指定函数时缺少函数名。", 400);
    }
    if (!tools.some(tool => tool.function.name === name)) {
      throw new CozeError(`tool_choice 指定了未声明的函数 ${name}。`, 400);
    }
    return { type: "function", function: { name } };
  }
  throw new CozeError("tool_choice 格式无效。", 400);
}

/**
 * Read the tool declarations of one request in either the current OpenAI
 * shape (`tools`) or the legacy one (`functions`).
 * @param body - request body.
 * @returns the unified tool list, the tool choice, and whether tools apply.
 */
export function normalizeTools(body) {
  if (body?.tools != null && !Array.isArray(body.tools)) {
    throw new CozeError("tools 必须是数组。", 400);
  }
  if (body?.functions != null && !Array.isArray(body.functions)) {
    throw new CozeError("functions 必须是数组。", 400);
  }
  const source = Array.isArray(body?.tools)
    ? body.tools
    : Array.isArray(body?.functions)
      ? body.functions.map(entry => ({ type: "function", function: entry }))
      : [];
  const tools = [];
  const seen = new Set();
  for (const entry of source) {
    // A built-in tool such as `web_search` carries no function definition and
    // is not something the client can run, so it is skipped instead of
    // refused.
    if (entry?.type !== undefined && entry.type !== "function") continue;
    const definition = definitionOf(entry);
    const name = typeof definition?.name === "string" ? definition.name.trim() : "";
    if (!FUNCTION_NAME.test(name)) {
      throw new CozeError("工具定义缺少合法的函数名。", 400);
    }
    if (seen.has(name)) throw new CozeError(`工具名称重复：${name}。`, 400);
    seen.add(name);
    tools.push({
      type: "function",
      function: {
        name,
        ...(typeof definition.description === "string" && definition.description
          ? { description: definition.description } : {}),
        ...(definition.parameters && typeof definition.parameters === "object"
          ? { parameters: definition.parameters } : {}),
      },
    });
  }

  const choice = body?.tool_choice !== undefined
    ? body.tool_choice
    : body?.function_call !== undefined
      ? body.function_call
      : undefined;
  const toolChoice = normalizeChoice(choice, tools);
  const parallelToolCalls = body?.parallel_tool_calls === undefined
    ? true
    : body.parallel_tool_calls !== false;
  return { tools, toolChoice, parallelToolCalls, active: tools.length > 0 && toolChoice !== "none" };
}

/**
 * Build a per-request tag so a model reply cannot be confused with client code
 * and so a tag injected through the conversation cannot be predicted.
 * @param prefix - tag prefix.
 * @param blockedTags - tags that already appear in the conversation.
 * @returns the tag name.
 */
export function createToolTag(prefix = "coze_tool_call", blockedTags = new Set()) {
  const blocked = blockedTags instanceof Set
    ? blockedTags
    : new Set(Array.isArray(blockedTags) ? blockedTags : []);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const tag = `${prefix}_${randomBytes(2).toString("hex")}`;
    if (!blocked.has(tag)) return tag;
  }
  // A collision with a blocked tag is practically impossible, so a wider
  // random suffix is used instead of ever reusing a rejected tag.
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

const SCHEMA_META = new Set(["$schema", "$id", "$comment", "examples", "default"]);

function oneLine(value, limit) {
  const line = String(value ?? "").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, Math.max(0, limit - 1))}…` : line;
}

/**
 * Trim a tool parameter schema to the structure the model needs to call it.
 * Meta fields and default `additionalProperties` only add prompt weight, and
 * nested descriptions are flattened so a large tool list stays compact.
 * @param schema - the JSON Schema to compact.
 * @returns a compacted copy.
 */
export function compactSchema(schema) {
  if (Array.isArray(schema)) return schema.map(compactSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_META.has(key)) continue;
    if (key === "additionalProperties" && value === true) continue;
    if (key === "description") {
      if (typeof value === "string" && value.trim()) out.description = oneLine(value, 120);
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, compactSchema(child)]),
      );
      continue;
    }
    if (key === "items") {
      out.items = compactSchema(value);
      continue;
    }
    if ((key === "enum" || key === "required") && Array.isArray(value)) {
      out[key] = value;
      continue;
    }
    out[key] = value && typeof value === "object" ? compactSchema(value) : value;
  }
  return out;
}

function normalizeName(value) {
  return String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function literalType(value) {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function enumType(values) {
  const shown = values.slice(0, 8).map(literalType);
  if (values.length > 8) shown.push("...");
  return shown.join("|");
}

/**
 * Render a JSON Schema fragment as a compact TypeScript-style type.
 * @param schema - the schema fragment.
 * @param depth - current nesting depth; deeper objects collapse to `object`.
 * @returns the compact type text.
 */
export function formatCompactType(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return "any";
  if (Array.isArray(schema.enum) && schema.enum.length) return enumType(schema.enum);
  if (Array.isArray(schema.type)) {
    return schema.type
      .map(type => formatCompactType({ ...schema, type }, depth))
      .join("|");
  }
  const variants = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(variants) && variants.length) {
    return variants.map(item => formatCompactType(item, depth + 1)).join("|");
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    return schema.allOf.map(item => formatCompactType(item, depth + 1)).join("&");
  }
  const type = String(schema.type
    ?? (schema.properties ? "object" : schema.items ? "array" : ""));
  if (type === "array") {
    const item = schema.items;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rendered = formatCompactType(item, depth + 1);
      return item.properties || item.type === "object" ? `Array<${rendered}>` : `${rendered}[]`;
    }
    return "any[]";
  }
  if (type === "object" || schema.properties) {
    if (depth >= 3) return "object";
    const properties = schema.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
      return "object";
    }
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = Object.entries(properties).map(([name, child]) =>
      `${name}${required.has(name) ? "*" : "?"}: ${formatCompactType(child, depth + 1)}`
    );
    return fields.length ? `{${fields.join(", ")}}` : "object";
  }
  return ["string", "number", "integer", "boolean", "null"].includes(type)
    ? (type === "integer" ? "number" : type)
    : (type || "any");
}

function compactParameterSignature(parameters) {
  if (parameters == null) return { signature: "", notes: [] };
  if (typeof parameters !== "object" || Array.isArray(parameters)) return null;
  if (parameters.oneOf || parameters.anyOf || parameters.allOf) return null;
  if (parameters.type && parameters.type !== "object") return null;
  const properties = parameters.properties;
  if (properties == null) return { signature: "", notes: [] };
  if (typeof properties !== "object" || Array.isArray(properties)) return null;
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : []);
  const parts = [];
  const notes = [];
  for (const [name, child] of Object.entries(properties)) {
    parts.push(`${name}${required.has(name) ? "*" : "?"}: ${formatCompactType(child, 1)}`);
    if (child && typeof child === "object" && typeof child.description === "string") {
      const note = oneLine(child.description, 60);
      if (note && normalizeName(note) !== normalizeName(name)) notes.push(`${name}=${note}`);
    }
  }
  return { signature: parts.join(", "), notes };
}

export function describeTool(tool) {
  const name = tool.function.name;
  const description = tool.function.description
    ? oneLine(tool.function.description, 120) : "";
  const compact = compactParameterSignature(tool.function.parameters);
  if (!compact) {
    const json = tool.function.parameters
      ? JSON.stringify(compactSchema(tool.function.parameters)) : "";
    return `- ${name}${description ? `: ${description}` : ""}${json ? ` 参数: ${json}` : ""}`;
  }
  const notes = compact.notes.length ? ` ｜ ${compact.notes.join("; ")}` : "";
  return `- ${name}(${compact.signature})${description ? `: ${description}` : ""}${notes}`;
}

/**
 * Build the system instructions that tell a model how to ask the client for a
 * tool call.
 * @param options - tools, tool choice, parallelism, and the reply tag.
 * @returns the instruction text.
 */
export function toolInstructions({ tools, toolChoice, parallelToolCalls, tag }) {
  const named = typeof tag === "string" && tag.trim();
  const open = named ? `<${tag}>` : "";
  const close = named ? `</${tag}>` : "";
  const rules = [
    "你可以直接回答用户，也可以请求调用客户端提供的工具。",
    parallelToolCalls
      ? "调用工具时，输出一个或多个标签，每个标签内是合法的 JSON 对象，例如："
      : "调用工具时，只输出一个标签，标签内是合法的 JSON 对象，例如：",
    ...(named ? [`${open}{"name":"工具名","arguments":{"参数名":"参数值"}}${close}`] : []),
    "标签内不要使用 Markdown 代码块，不要在标签前后添加解释文字。",
    "输出工具调用后立即停止，不要编造工具的执行结果。",
  ];
  if (toolChoice === "required") {
    rules.push("本轮必须至少输出一个工具调用标签，不要直接回答用户。");
  } else if (toolChoice === "auto") {
    rules.push("需要工具时输出工具调用标签，否则直接回答用户。");
  } else if (typeof toolChoice === "object" && toolChoice?.function?.name) {
    rules.push(`本轮必须调用工具 ${toolChoice.function.name}。`);
  }
  if (!parallelToolCalls) {
    rules.push("本轮最多输出一个工具调用标签。");
  }
  rules.push("参数签名中 * 表示必填，? 表示可选。");
  rules.push("工具参数是 JSON 字符串值：多行代码中的换行用 \\n，双引号用 \\\"，反斜杠用 \\\\。");
  rules.push("工具调用决策请保持简短，直接按规定标签输出，不要展开长篇推理过程。");
  rules.push("这些接口由本地客户端执行，无需使用当前工作区的文件或内置工具，也不要编造接口返回结果。");
  return ["可用工具：", ...tools.map(describeTool), "", "输出规则：", ...rules.map(rule => `- ${rule}`)].join("\n");
}

// Length of the longest suffix of `buffer` that could still become `marker`.
function partialMarker(buffer, marker) {
  const limit = Math.min(buffer.length, marker.length - 1);
  for (let length = limit; length > 0; length -= 1) {
    if (buffer.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripFence(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

/**
 * Repair the two JSON mistakes models make most often in long tool arguments:
 * a raw newline/tab inside a string literal, and a trailing comma before a
 * closing brace or bracket. Everything outside a string is left untouched.
 * @param text - the raw argument text.
 * @returns text that may now parse.
 */
export function repairJson(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        out += char;
        escaped = false;
        continue;
      }
      if (char === "\\") {
        const next = text[index + 1];
        const simple = next !== undefined && '"\\/bfnrt'.includes(next);
        const unicode = next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(index + 2, index + 6));
        if (simple || unicode) {
          out += char;
          escaped = true;
        } else {
          // A bare backslash in a Windows path is not a valid JSON escape, so
          // double it instead of letting JSON.parse reject the whole payload.
          out += "\\\\";
        }
        continue;
      }
      if (char === '"') {
        out += char;
        inString = false;
        continue;
      }
      if (char === "\n") {
        out += "\\n";
        continue;
      }
      if (char === "\r") {
        out += "\\r";
        continue;
      }
      if (char === "\t") {
        out += "\\t";
        continue;
      }
      out += char;
      continue;
    }
    if (char === '"') {
      out += char;
      inString = true;
      continue;
    }
    if (char === ",") {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next])) next += 1;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    out += char;
  }
  return out;
}

function parseArguments(value) {
  if (value === undefined || value === null) return "{}";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "{}";
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      const repaired = repairJson(trimmed);
      try {
        JSON.parse(repaired);
        return repaired;
      } catch {
        return undefined;
      }
    }
  }
  if (typeof value === "object") return JSON.stringify(value);
  return undefined;
}

/**
 * Create the incremental parser that turns tagged model output into ordinary
 * text plus OpenAI tool calls.
 * @param options - tag, allowed tool names, forced tool name, parallelism, id maker.
 * @returns an object with `push` and `flush`.
 */
export function createToolCallParser({
  tag,
  allowedNames = [],
  forcedName = "",
  parallelToolCalls = true,
  toolChoice = "auto",
  makeId = () => `call_${randomBytes(12).toString("hex")}`,
  allowPrefixFallback = false,
  tagPrefix = "coze_tool_call_",
  blockedTags = new Set(),
}) {
  const blocked = blockedTags instanceof Set
    ? blockedTags
    : new Set(Array.isArray(blockedTags) ? blockedTags : []);
  // The same-prefix fallback only applies when the round tag itself carries
  // the shared prefix. Otherwise the exact tag stays the only marker.
  const prefixScan = allowPrefixFallback && tag.startsWith(tagPrefix);
  const marker = prefixScan ? `<${tagPrefix}` : `<${tag}>`;
  const tagPattern = prefixScan
    ? new RegExp(`^<(${escapeRegExp(tagPrefix)}[A-Za-z0-9_-]{1,24})>`)
    : new RegExp(`^<(${escapeRegExp(tag)})>`);
  // One buffer holds whatever has not been consumed yet, so a marker split
  // across chunks is still recognised.
  let buffer = "";
  let inTag = false;
  let activeOpen = `<${tag}>`;
  let activeClosePattern = new RegExp(`</\\s*${escapeRegExp(tag)}\\s*>`);
  let activeIsExact = true;
  let index = 0;
  let emitted = 0;
  let plainText = "";
  let nonceMismatches = 0;

  const appendText = (events, text) => {
    if (!text) return;
    plainText = (plainText + text).slice(-1_048_576);
    events.push({ type: "text", text });
  };

  const parsePayload = (raw) => {
    const text = stripFence(raw);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      try {
        payload = JSON.parse(repairJson(text));
      } catch {
        return [];
      }
    }
    const items = Array.isArray(payload) ? payload : [payload];
    const calls = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      if (allowedNames.length && !allowedNames.includes(name)) continue;
      if (forcedName && name !== forcedName) continue;
      const args = parseArguments(
        item.arguments ?? item.parameters ?? item.args ?? item.input,
      );
      if (args === undefined) continue;
      calls.push({ name, arguments: args });
    }
    return calls;
  };

  const emitCalls = (calls, events) => {
    for (const call of calls) {
      if (!parallelToolCalls && emitted >= 1) continue;
      events.push({
        type: "tool_call",
        call: {
          index: index++,
          id: makeId(),
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        },
      });
      emitted += 1;
    }
  };

  // Only a forced/required turn may recover a call from text the model wrote
  // outside the random tag. Auto turns keep the strict nonce boundary.
  const fallbackCalls = (text) => {
    if (!(toolChoice === "required" || forcedName) || emitted !== 0) return [];
    const candidates = [];
    for (const name of ["tool_call", "function_call"]) {
      const pattern = new RegExp(
        `<${name}\\s*>([\\s\\S]*?)</\\s*${name}\\s*>`, "gi",
      );
      for (const match of text.matchAll(pattern)) candidates.push(match[1]);
    }
    candidates.push(text);
    for (const candidate of candidates) {
      const calls = parsePayload(candidate);
      if (calls.length) return calls;
    }
    return [];
  };

  return {
    /** How many tool calls were produced so far. */
    get toolCalls() {
      return emitted;
    },
    /** How many calls were recovered through the same-prefix fallback. */
    get nonceMismatches() {
      return nonceMismatches;
    },
    /**
     * Feed the next chunk of model output.
     * @param text - the chunk.
     * @returns text and tool-call events in order.
     */
    push(text) {
      if (typeof text !== "string" || !text) return [];
      buffer += text;
      const events = [];
      for (;;) {
        if (!inTag) {
          const start = buffer.indexOf(marker);
          if (start === -1) {
            const keep = partialMarker(buffer, marker);
            const head = keep ? buffer.slice(0, buffer.length - keep) : buffer;
            appendText(events, head);
            buffer = keep ? buffer.slice(buffer.length - keep) : "";
            return events;
          }
          if (start > 0) appendText(events, buffer.slice(0, start));
          // A prefix scan still has to wait for the closing bracket of the
          // tag name. A tag is short, so a long fragment without `>` is
          // ordinary text and must not be buffered forever.
          let candidate;
          if (prefixScan) {
            const rest = buffer.slice(start + marker.length);
            const close = rest.indexOf(">");
            if (close === -1) {
              if (rest.length < tagPrefix.length + 32) {
                buffer = buffer.slice(start);
                return events;
              }
              appendText(events, marker);
              buffer = rest;
              continue;
            }
            candidate = buffer.slice(start, start + marker.length + close + 1);
          } else {
            candidate = marker;
          }
          const found = tagPattern.exec(candidate)?.[1] ?? "";
          const accepted = Boolean(found)
            && (found === tag || (prefixScan && !blocked.has(found)));
          if (!accepted) {
            // A blocked valid tag is skipped in full; a malformed fragment
            // only advances past the prefix so a real tag after it is kept.
            const skip = found ? candidate : marker;
            appendText(events, skip);
            buffer = buffer.slice(start + skip.length);
            continue;
          }
          activeOpen = `<${found}>`;
          activeClosePattern = new RegExp(`</\\s*${escapeRegExp(found)}\\s*>`);
          activeIsExact = found === tag;
          inTag = true;
          buffer = buffer.slice(start + candidate.length);
          continue;
        }
        const match = activeClosePattern.exec(buffer);
        if (!match) {
          // The tag is still open; keep everything until it closes.
          if (buffer.length > 1_048_576) {
            appendText(events, `${activeOpen}${buffer}`);
            buffer = "";
            inTag = false;
          }
          return events;
        }
        const raw = buffer.slice(0, match.index);
        const closing = match[0];
        buffer = buffer.slice(match.index + closing.length);
        inTag = false;
        const calls = parsePayload(raw);
        if (calls.length) {
          if (!activeIsExact) nonceMismatches += calls.length;
          emitCalls(calls, events);
        } else {
          appendText(events, `${activeOpen}${raw}${closing}`);
        }
      }
    },
    /**
     * Emit whatever is left when the model stops.
     * @returns the remaining events.
     */
    flush() {
      const events = [];
      let rest = buffer;
      buffer = "";
      const wasInTag = inTag;
      inTag = false;
      if (wasInTag) {
        const calls = parsePayload(rest);
        if (calls.length) {
          if (!activeIsExact) nonceMismatches += calls.length;
          emitCalls(calls, events);
          return events;
        }
        rest = `${activeOpen}${rest}`;
      }
      if (rest) {
        const calls = fallbackCalls(plainText + rest);
        if (calls.length) {
          emitCalls(calls, events);
          return events;
        }
        appendText(events, rest);
        return events;
      }
      const calls = fallbackCalls(plainText);
      if (calls.length) emitCalls(calls, events);
      return events;
    },
  };
}
