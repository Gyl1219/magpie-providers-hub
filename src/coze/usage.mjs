// usage.mjs — magpie-coze-home 的用量卡（auth.usage 钩子）。
//
// 数据来源：全部用插件自己的 OAuth access token，无需 PAT、无需浏览器 cookie。
//   GET https://www.coze.cn/api/marketplace/trade/credit/balance
//       -> total_remain / total_balance：账户积分总余额
//   GET https://www.coze.cn/api/marketplace/trade/credit/balance/detail
//       ?account_type=2&coze_account_id=<user_id>&user_benefit_source_type=24&page_size=20
//       -> items[]：每个积分批次（来源、剩余、过期时刻 expired_at）
//   GET https://www.coze.cn/api/marketplace/trade/credit/usage/summary
//       -> total：本期已消耗积分
//   GET https://www.coze.cn/api/marketplace/trade/subscription_v2
//       -> user_basic_info.user_level：套餐等级
//
// 实测（2026-12-10）：余额 180 积分；批次两条 ——「每日登录」120（当天到期）、
//「新用户首次注册奖励」60（30 天后到期），与官网订阅管理页显示一致。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CozeError } from "./cli.mjs";

const TRADE = "https://www.coze.cn/api/marketplace/trade";
const SOURCE_ACTIVITY = 24; // 活动积分批次
// 见 models.mjs 同名注释：文件在 src/coze/ 下，包根要爬三层。
const packageDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const LEVELS = {
  0: "个人免费版",
  1: "个人进阶版",
  2: "个人高阶版",
  3: "个人旗舰版",
  4: "个人尊享版",
};

function headers(access) {
  return {
    Authorization: "Bearer " + access,
    Accept: "application/json",
    "Content-Type": "application/json",
    Origin: "https://www.coze.cn",
    Referer: "https://www.coze.cn/",
  };
}

async function getJson(access, url, signal) {
  const timeout = AbortSignal.timeout(12_000);
  const res = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: headers(access),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch {
    throw new CozeError("扣子积分接口返回了无法读取的响应。", 502);
  }
  if (body?.code !== 0) {
    // 700012006 是登录失效：插件的既有约定是 signIn=expired，让 magpie 提示重新登录
    const error = new CozeError(String(body?.message ?? "扣子积分接口拒绝了本次请求。"), 502);
    if (Number(body?.code) === 700012006) error.signIn = "expired";
    throw error;
  }
  return body?.data ?? {};
}

// 编程项目 ID：models.mjs 的 pinnedProjectId 把它钉在插件包里
function pinnedProjectId(options = {}) {
  const fromOption = String(options?.cozeProjectId ?? "").trim();
  if (/^\d+$/.test(fromOption)) return fromOption;
  const fromEnv = String(process.env.COZE_PROJECT_ID || "").trim();
  if (fromEnv) return fromEnv;
  try {
    const id = readFileSync(join(packageDir, "coze-project-id.txt"), "utf8").trim();
    return /^\d+$/.test(id) ? id : "";
  } catch {
    return "";
  }
}

// 个人账号 id：积分明细按 coze_account_id 查，它就是编程项目的创建者 id
async function accountId(access, signal, options = {}) {
  const projectId = pinnedProjectId(options);
  if (!projectId) return "";
  try {
    const timeout = AbortSignal.timeout(12_000);
    const res = await fetch("https://code.coze.cn/api/ideserver_api/project/get_vibe_project", {
      method: "POST",
      redirect: "error",
      headers: headers(access),
      body: `{"project_id":${projectId}}`,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body = await res.json();
    const info = body?.data?.project_info ?? body?.data ?? {};
    return String(info?.creator_id ?? info?.creator_info?.user_id ?? "");
  } catch {
    return "";
  }
}

/**
 * auth.usage(getAuth) —— magpie 的用量卡钩子。
 * 返回 plan / user / balance / windows（每个积分批次一个窗口）。
 */
export async function usage(getAuth, _provider, options = {}) {
  const auth = await getAuth();
  const access = auth?.access;
  if (!access) return { error: "未登录扣子" };

  const signal = options?.signal;
  const balance = await getJson(access, `${TRADE}/credit/balance`, signal);
  const remain = Number(balance?.total_remain);
  const total = Number(balance?.total_balance);

  // 批次明细：过期时间在这里（余额接口只给总数）
  const userId = await accountId(access, signal, options);
  let batches = [];
  if (userId) {
    try {
      const url = `${TRADE}/credit/balance/detail`
        + `?account_type=2&coze_account_id=${encodeURIComponent(userId)}`
        + `&user_benefit_source_type=${SOURCE_ACTIVITY}&page_size=20`;
      const detail = await getJson(access, url, signal);
      batches = Array.isArray(detail?.items) ? detail.items : [];
    } catch {
      // 明细读不到不影响余额卡片：批次只是加分项
    }
  }

  const windows = [];
  for (const batch of batches) {
    const batchTotal = Number(batch?.total);
    const batchRemain = Number(batch?.remaining);
    if (!Number.isFinite(batchTotal) || batchTotal <= 0) continue;
    const usedPercent = Math.max(0, Math.min(100,
      Math.round(((batchTotal - (Number.isFinite(batchRemain) ? batchRemain : batchTotal)) / batchTotal) * 100)));
    const expiresAt = Number(batch?.expired_at);
    const expiresIso = Number.isFinite(expiresAt) && expiresAt > 0
      ? new Date(expiresAt * 1000).toISOString() : undefined;
    windows.push({
      name: String(batch?.show_name || batch?.title || "积分"),
      used: usedPercent,
      ...(expiresIso ? { runsOutAt: expiresIso } : {}),
      display: `剩余 ${Number.isFinite(batchRemain) ? batchRemain : 0}`,
    });
  }

  // 没有批次时至少给一个总账窗口
  if (!windows.length && Number.isFinite(total) && total > 0) {
    const usedPercent = Number.isFinite(remain)
      ? Math.max(0, Math.min(100, Math.round(((total - remain) / total) * 100)))
      : 0;
    windows.push({
      name: "扣子积分",
      used: usedPercent,
      display: Number.isFinite(remain) ? `剩余 ${remain}` : undefined,
    });
  }

  const plan = await planOf(access, signal);

  return {
    plan,
    ...(auth?.name ? { user: String(auth.name) } : {}),
    ...(Number.isFinite(remain) ? { balance: `剩余 ${remain} 积分` } : {}),
    windows,
  };
}

// 套餐名：订阅信息里的 user_level 枚举（0=免费）。读不到就不报套餐名。
async function planOf(access, signal) {
  try {
    const data = await getJson(access, `${TRADE}/subscription_v2`, signal);
    const level = Number(data?.user_basic_info?.user_level);
    if (!Number.isFinite(level)) return "";
    return LEVELS[level] ?? "";
  } catch {
    return "";
  }
}
