# 第二个渠道选型与移植计划：魔搭 ModelScope（候选评估 + 落地步骤）

> 背景：codearts（gitee `iJetLi/deepseek-harness-codearts`）共 36 条渠道路由，减去本仓已同源的 15 条，
> 剩 21 条未搬；其中 15 条社区已有对应 provider 包（不碰）。真正的候选 6 条：
> doubao（已派龙娘，进行中）、modelscope、codely、gemini、opencode、baizhi（本仓已有本机按需版）。
> 本文只解决一件事：**doubao 之后第二个该移植谁**，以及谁的移植步骤已经写清、可以直接开工。

## 1. 候选排名（2026-12-26 实测证据）

| 渠道 | 社区是否已有同服务 provider | 登录方式 | 上游规模 | 判断 |
|---|---|---|---|---|
| **modelscope（魔搭）** | **无**（`packages/free-tokens/page/brand/modelscope-color.svg` 只有一个品牌图标；`/api/v1/quota/status` 是任务奖励不是余额） | 长期静态 API Key `ms-…`（凭据弹药类，无 refresh） | 8 文件 ~161 KB | **首选**：与 qiniu / baizhi 同款「粘贴 Key」形态，零登录流程 |
| gemini（Code Assist） | 无直连 provider（`packages/agy-cli` 是 Antigravity CLI 包装，另一条路） | Google OAuth + 身份头 + sessionId 派生 + sigstore | 10 文件 ~236 KB | 复杂度最高，暂缓 |
| codely（Unity 团结） | 无（`packages/cowork` 只是把 codely.exe 当 agent 用 magpie 的模型，不是 codely 订阅 provider） | 设备码轮询登录 | 7 文件 ~196 KB | 需要新做设备码登录流，工作量大 |
| opencode（Zen） | **已有** `packages/zen-free`（同一 `opencode.ai/inference` 服务） | API Key | 12 文件 ~211 KB | **跳过**，重复实现 |
| baizhi（百智云） | 无 | 长期静态 Key（另需控制台 cookie 才能查积分） | 8 文件 ~184 KB | 本仓已有 `src/baizhi.mjs`（本机按需未随包），如要随包只需登记，不是移植 |

## 2. 为什么 modelscope 最划算（协议事实，均可复现）

来自上游 `src/modelscope.ts` / `modelscope-product.ts` / `modelscope-credits.ts`：

- 双站点：国内 `https://api-inference.modelscope.cn/v1`、国际 `https://api-inference.modelscope.ai/v1`；
  站点主页分别是 `https://www.modelscope.cn` / `https://www.modelscope.ai`。
- 对话 `POST {baseUrl}/chat/completions`，目录 `GET {baseUrl}/models` —— **标准 OpenAI 形状**，
  一个 `Authorization: Bearer <ms-key>` 头即可，没有自定义签名、没有反爬头。
- 余额 `GET {siteBase}/openapi/v1/magicubes/balance`，**Bearer Key 直接 200**（实测三种认证：
  Bearer 200 真值 / 网页 cookie 200 同值 / 无凭据 401）。返回
  `{"success":true,"data":{"total_balance":281,"available_balance":281,"frozen_amount":0}}`，
  实测每跑 2 次推理 -4（每次 2 魔粒），是**真余额**。
- 里程/签到看 `/openapi/v1/magicubes/transactions`（魔粒流水），签到类条目在那里。
- 目录的坑：`/v1/models` **会继续列出已下线的模型**，调用时报错；要按「已下线名单」兜底
  （上游 `tests/unit/modelscope-fallback.spec.ts` 有这组用例）。
- 站点判定：modelscope 的 `.cn` 与 `.ai` 是**两个账号体系**，Key 不通用，必须按账号记站点。

## 3. 移植到本仓的映射（按 AGENTS.md 契约）

1. `src/modelscope.mjs`：`id: 'hub-modelscope'`、`channel id 'modelscope'`、导出 `modelscopeChannel`。
2. `apiAuth: { label: '粘贴魔搭访问令牌', placeholder: 'ms-…', keyField: 'token' }`
   （与 qiniu 同款；账号额外记 `region: 'cn'|'ai'` 决定 baseUrl）。
3. `chat(credential, { body, signal })`：直接透传 OpenAI body 到 `{baseUrl}/chat/completions`，
   **原样返回上游 Response**（保留 stream / usage / 逐请求语义，和 quwork 的 chat 契约一致）；
   只补 `Authorization` 与 UA，不重写 body。
4. `catalog(credential)`：`GET {baseUrl}/models`，把 `data[].id` 映射成 magpie 模型对象；
   已下线名单写成一个常量集合，命中就退回内置 `MODELSCOPE_FALLBACK_MODELS`（照抄上游 15 条里可用的部分）。
5. `usage(credential)`：`GET {siteBase}/openapi/v1/magicubes/balance` →
   单窗 `[{ name: '魔粒余额', used: total-available, total: total, display: '剩余 N 魔粒' }]`；
   失败返回说明条，不抛。走 `expiryBandedWindows` 只在有到期桶时用，魔粒是**永久桶**（无到期）。
6. `checkin(credential)`：读 `/openapi/v1/magicubes/transactions` 判定今日是否已有签到条目；
   有 → `{outcome:'claimed'}`（AGENTS.md §2：今天已领过报 claimed 不报 done）；
   无签到入口/无活动 → `{outcome:'inactive'}`；请求失败 → `failed` 并把原因写进 message。
   ⚠️ 上游 `modelscope-checkin.ts` 有更完整的签到动作，移植时以它为准；若它需要网页 cookie
   才能触发签到，则本仓只做「读流水判状态」，签到动作交用户在自己站点完成（在 README 里写明）。
7. 注册点四处：`index.mjs`（lazy 名单 + `HubModelscopePlugin` 导出 + HUB_PLUGINS）、
   `src/aggregate.mjs`（lazyChannels + CHANNELS）、`package.json` files、`tools/registry-entry.mjs`
   （SHIPPED_IDS / CHANNEL_FILES / SUMMARY / ZH_HEAD / OVERVIEW_NAMES），文档 18→19。
8. `tests/modelscope.test.mjs`：cookie/key 归一、站点选择、目录解析+下线兜底、余额映射、
   签到状态判定、chat 透传（mock fetch 断言 URL/头/body 原样）、401 带 `x-magpie-sign-in: expired`。

## 4. 开工前必须先做的真机探针

`tools/probe-modelscope.mjs` 已写好（只读，不落盘，不回声 Key）：

```powershell
$env:MS_KEY = 'ms-…'          # https://modelscope.cn/my/myaccesstoken 生成
node tools/probe-modelscope.mjs              # 国内站
node tools/probe-modelscope.mjs --region ai  # 国际站
```

四条链路（目录 / 对话 / 余额 / 流水）全绿再动手；任何一条红先看状态码与正文，
不要按「没额度」下结论（上游档案里记着：`/api/v1/*` 前缀会落到 SPA catch-all 返回 200 HTML，
真端点在 `/openapi/v1/*`）。

## 5. 风险

- 已下线模型仍在目录里 → 必须有 fallback，否则用户一选就 400。
- `.cn` / `.ai` Key 不通用 → 账号必须带 region，不能靠自动探测（探测会拿到另一个站的 401）。
- 签到若需网页 cookie → 不伪造，降级为「只读状态」，README 写清。
