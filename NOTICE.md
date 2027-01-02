# Notice

## 项目归属

**原项目：** [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) ｜ **作者：** [JetLi](https://github.com/iJetLi)

**本仓库是原项目的第三方 Magpie 适配版本，不是原项目官方发布。**

- **来自原项目**：账号渠道、EAC 授权流程、本地服务与管理界面。
  这些功能的主要实现归**原作者及其上游贡献者**所有。
- **本仓库新增**：Magpie 供应商接口、自动服务管理、浏览器管理入口、兼容测试。

## 本仓库做了什么

把原项目（DSH Providers Hub）里的渠道适配为 **Magpie / OpenCode 供应商插件** —— 只挑社区与
Our Free Model（ofm）没有的，或已有实现但真机协议坑没修对的（判据见 README「为什么做这些」）。

**不依赖 DSH**，不依赖 DSH 桌面版是否运行：登录、续期（渠道支持时）、模型目录、请求转发
全部在插件内完成。它不包含原项目的源码，也不读取原项目的凭据库；各渠道凭据由 **magpie 自己
的账号槽**保存（每渠道可登多个账号），本插件**不往 `~/.config/magpie/` 写任何凭据文件**。

## 渠道与协议来源

协议细节来自对**公开 Web 端点**的实测观察（请求路径、参数、响应结构），
不是逆向任何客户端二进制，也不分发任何第三方代码。

随包 20 条渠道的协议来源与推理端点（端点按源码实际，`{…}` 表示运行时拼的基址）：

| 渠道 | 归属 | 登录 | 推理端点 |
|---|---|---|---|
| `astudio` | 讯飞 AstronStudio | 本地载体页（极验 + 短信 / 密码 / 微信） | `astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1/chat/completions`（Bearer） |
| `accio` | Accio Work（阿里） | OAuth PKCE + 本地 loopback 回调（公开客户端无 secret） | `{gateway}/api/adk/llm/generateContent`（Gemini 风格，token 在 body） |
| `lobsterai` | 有道 LobsterAI | 官方门户 OAuth + 本机 loopback 回调 | `{server}/api/proxy/v1/chat/completions`（裸 SSE，不套信封） |
| `magicrew` / `magicrew-intl` | 超级麦吉（国内 / 国际） | 载体页：CDP 浏览器登录 / 手机号密码 / 粘贴 JWT | `{host}/v1/chat/completions`（Bearer `mgw_` api_key） |
| `autoclaw` / `autoclaw-cn` | 智谱 AutoClaw（国际 / 国内） | 桌面端凭据导入 / 粘贴 accessToken+refreshToken | `{gateway}/autoclaw-proxy/proxy/autoclaw/chat/completions` |
| `loomy` | 讯飞 Loomy | 微信扫码 / 手机短信 | `loomyad.xunfei.cn/api/v1/chat/completions`（Bearer + token 双头） |
| `monkeycode` / `monkeycode-intl` | MonkeyCode（国内 / 国际） | CDP 读 HttpOnly cookie / 粘贴 Key + 签名密钥 | `{gateway}/v1/messages`（Anthropic Messages，SSE） |
| `qiniu` | 七牛云 MaaS | 粘贴 `sk-`（可选 AK/SK 读用量） | `{base}/chat/completions`（OpenAI 兼容，Bearer） |
| `marvis` | 腾讯 Marvis | QQ / 微信隔离浏览器 OAuth | `yybadaccess.3g.qq.com/v1/chat/completions`（`Ual-Access-*` 头，无签名） |
| `today` / `today-intl` | Today（国内 / 国际） | 粘贴会话 Cookie | `{apiBase}/v1/messages` + 轮询（**非** OpenAI 兼容，见下） |
| `qwenwork-intl` | 千问办公（国际版，qwenwork.ai） | 包装器设备流：浏览器内完成登录，插件轮询取票（对话已真机跑通；整条登录/续期尚未真机验证） | `{gateway}/algo/api/v2/service/pro/sse/agent_chat_generation`（COSY 信封 SSE，`/algo/*` 需 COSY 签名） |
| `coze` | 扣子 Coze（coze.cn） | 官方 Coze CLI 的 OAuth 客户端 + 设备码（`api.coze.cn/api/permission/oauth2`；设备码授权页需人工确认，目录/对话/额度已真机验证） | `integration.coze.cn/api/v3/chat/completions`（原生工具调用通道，以 `X-Coze-Runtime-Platform: local` / `X-Coze-Project-Env: DEV` 自称本地 DEV 运行时）；project 通道走 `code.coze.cn` 的云端桥接，会把对话发到用户自己的扣子编程项目、尽力删除 |
| `quwork` | QuWork（quwork.cn） | 独立浏览器登录读 `localStorage` 会话（CDP）/ 粘贴模型令牌；未真机验证 | `llm.quwork.cn/v1/chat/completions`（Bearer `llm_token`，`Accept` 流式时写 `text/event-stream`）；积分查询走 `llm.rrzu.com/api/user/self`（Bearer `access_token`） |
| `doubao` | 豆包 Doubao（字节跳动，`www.doubao.com`） | 粘贴会话 Cookie（`sessionid` / `ttwid`）；未真机验证 chat | `www.doubao.com/chat/completion`（cookie 鉴权，ByteDance 三行帧 `id:/event:/data:`）；目录 `/alice/slot/action_bar_v3/brief_list`、额度 `/alice/commerce/sale/subscription/overview/`、签到 `/alice/ug/campaign/landing/{get,checkin}`（query `a_bogus` 由内置 bdms SDK 在 `node:vm` 沙箱签名） |
| `modelscope` | ModelScope 魔搭（阿里） | 粘贴访问令牌 `ms-…`（长期静态，无 refresh） | `api-inference.modelscope.cn|.ai/v1/chat/completions`（OpenAI 兼容，Bearer）；目录 `{base}/v1/models`、余额 `www.modelscope.{cn,ai}/openapi/v1/magicubes/balance`、流水 `/openapi/v1/magicubes/transactions` |
| `codely` | Codely 团结引擎（Unity 中国，`codely.tuanjie.cn`） | 自有设备码登录（浏览器确认，插件轮询取票，access JWT 约 365 天） | `codely-litellm.tuanjie.cn/v1/chat/completions`（OpenAI 兼容；每次先 `/api/api-token/cli-api-key` 换发 sk- 键，附 `X-Codely-Signature` 与 `x-litellm-session-id`）；目录 `/api/model-status`、额度 `/api/user/usage/summary` |

`hub-marvis` 只保留 QQ/微信隔离浏览器 OAuth 与轮换 refresh；
不包含读取其它进程内存或导入本机登录态的实现。新域名与 OAuth app id 待 maintainer 确认，
因此它的社区 registry 登记单独一条 PR（渠道本身自 0.13.12 起随包）。

三条需要知会的行为：请求头 `Marvis-Scene` 固定 `agent_chat`、`Ual-Access-Login-Type` 固定 `6`，
`Ual-Access-MarvisExt.uskey` 用本机 `qimei36` 现签（`src/marvis-uskkey.mjs`，算法来自 MiraiHub，MIT；
无 `qimei36` 时退回随机票），无免额度旁路；
发请求前会把 `system` / `developer` 消息里点名 Claude / Codex / OpenAI 等厂商的**身份句本体**
换成中性的中文身份句（上游把英文身份句判为 `4100406`），句后约束与 `user` 消息保持原样；
AutoClaw（国际 / 国内）发请求前会把**首条 system** 里点名竞品 agent 的**人设整句**
（如「You are Claude Code.」「You are Codex.」「You are an AI agent powered by DeepSeek Harness.」）
换成**语义不变的近义表述**（补冠词 / 换同义词，不插零宽空格）——上游对这类整句做精确指纹拦截，
命中即回 406 空响应体；首条 system 的其余内容与非首条消息一字不动。

本机按需、不随包发布的一条：

- `hub-baizhi`（百智云）：`ai-models.app.baizhi.cloud/api/anthropic/v1/messages`，
  Anthropic 协议（`x-api-key` + `anthropic-version: 2023-06-01`），由 `src/anthropic-bridge.mjs`
  转成 OpenAI 形态。

各渠道的商标与产品名称归各自权利人所有。本插件只是让用户在 Magpie 里使用
**自己的账号**访问这些服务 —— 不绕过任何付费墙、不共享任何账号、不代理他人流量。

## 与 ofm 的关系

ofm（`magpie-our-free-model`）覆盖的渠道（CodeArts、WorkBuddy 国内/国际、Qoder 国内/国际、
TRAE、Cline、Raccoon、MiniMax Code、ZCode、Gemini 等）本插件**不重复实现** —— 重复实现
没有价值。

有重叠但仍在的范围只有三类，理由都写在 README「为什么做这些」：

- **有社区实现、但真机协议坑没修对的**（LobsterAI、超级麦吉、Loomy、AutoClaw 国内/国际）：
  差异是可验证的（凭据导入、三档用量、签到、审计修复项），不是「再写一遍」；
- **社区至今没有的**（AStudio、Accio、Today 双站、Qiniu、MonkeyCode 双站）；
  Marvis 已实现并随包，域名与 OAuth app id 待单独确认（registry 登记另走一条 PR）；
- **v0.5.0 删掉、后来按 #614 新标准回来的**（AutoClaw、Loomy）—— 删掉的那两条
  （OfficeAce、MiniMax 国际版）**没有回来**，请用社区插件。

## 无法独立实现的部分

原项目的 `aggregate` / `jet-hub-auto` 是**池路由**（hub 内部把请求分派给其它渠道），
不是真实渠道。独立实现它等于重写整个调度层，故不在本插件范围内；
那部分仍需依赖原项目 Hub 网关的桥接插件。

## 第三方组件

- 极验（Geetest）：登录页加载**官方** `https://static.geetest.com/static/tools/gt.js`。
  本插件**不破解、不模拟**滑块，只把官方回调给出的 `challenge` / `validate` / `seccode`
  原样提交给账号后端。

### 腾讯 Marvis 渠道（`hub-marvis`）— uskey 本地签名

- **来源**：`src/marvis-uskkey.mjs` 的 uskey 本地签名算法来自 MiraiHub（MIT，
  Copyright (c) 2026 HanHan666666、Copyright (c) 2026 Chris）的
  `admin/platform/marvis/core/uskey_local.py`，经 `facron2004/magpie-marvis-fix`（MIT）
  的 `src/marvis/local-uskey.mjs` 移植（该文件与本仓库副本 SHA-256 相同，逐字节同源；
  上游另注明 JS 版参考了 `try2223/magpie-marvis-2api`（MIT））。许可原文随包发布：
  [LICENSES/marvis-uskkey-MIT.txt](./LICENSES/marvis-uskkey-MIT.txt)（照录
  [xiaofan6ya/MiraiHub](https://github.com/xiaofan6ya/MiraiHub) 的 LICENSE）。
- **范围**：只包含纯 JS 的本地签票实现（TEA + AES-128-CBC），不含任何客户端二进制或凭据。
- **商标**：Marvis / 腾讯及其模型名归腾讯及其各自权利人所有。本插件只让用户用
  **自己的账号**访问腾讯已开通的服务。

### 七牛云渠道（`hub-qiniu`）— 移植自 lakegan/opencode-qiniu-auth

- **来源**：[lakegan/opencode-qiniu-auth](https://github.com/lakegan/opencode-qiniu-auth)（MIT），
  即 magpie-community/plugins 的 PR #374「Add Qiniu MaaS (Conatus Free) provider plugin」。
- **授权**：该 PR 于 2026-11-01 由作者 lakegan 本人以「Superseded by
  magpie-providers-hub (hub-qiniu)」关闭，并明确授权按 MIT 复用、署名引用
  `lakegan/opencode-qiniu-auth`、保留 LICENSE 原文（原文见
  [LICENSES/opencode-qiniu-auth-MIT.txt](./LICENSES/opencode-qiniu-auth-MIT.txt)，
  该文件随包发布 —— qiniu 自 0.12.0 起随包）。
- **移植范围**：模型命名 / 能力位启发式 / 排序（上游 `lib/models.mjs`）、目录快照
  （`lib/catalog.mjs`）、AK/SK 签名（`lib/sign.mjs`）、今日用量口径（`lib/usage.mjs`）。
- **本仓库新增**：magpie「一渠道一供应商」形态下的粘贴型登录（`apiAuth` + 可选 AK/SK 问项）、
  `chat` 代理（目录短名 → 完整模型 id）、用量窗口组装。
- **商标**：七牛云 / Qiniu / Conatus 及其模型名归七牛云及其各自权利人所有。本插件只让用户
  用**自己的账号**访问七牛云已开通的服务。

### 扣子 Coze 渠道（`coze`）— 移植自 magpie-coze-home

- **来源**：npm 包 `magpie-coze-home@0.9.2`（作者 jinghong993，MIT）。它不在
  magpie-community/plugins 的 registry 里，是独立发布的第三方插件包。
- **授权**：上游为 MIT，允许复用与再分发，条件是**保留版权声明与许可全文**。原文随包发布：
  [LICENSES/magpie-coze-home-MIT.txt](./LICENSES/magpie-coze-home-MIT.txt)。
- **移植范围**：`src/coze/` 下 8 个文件整体 vendor（auth / cli / home / inference / models /
  project-chat / tool-protocol / usage），保留原实现而不是重写 —— 上游
  `project-chat.mjs` 有 1400+ 行云端桥接逻辑，重写等于换一个渠道。
  上游的 `provider.mjs` 是它自己的 magpie 插件形态（provider id `coze-home`），本仓库不 vendor。
  本仓库新增的是**渠道适配层** `src/coze.mjs`（magpie 的 `{id, displayName, login, refresh,
  expired, catalog, chat, usage, checkin}` 契约）与 `providerId` 裸写 `coze` 的账号槽隔离。
- **provider id 冲突**：上游包自己占用的 provider id 是 `coze-home`，与本渠道的 `coze`
  不同，可以同时安装。本仓库的账号槽识别对裸 `coze` 做**精确匹配**，不会读到 `coze-home`
  的凭据；反过来，升级到本插件也不会继承 `coze-home` 的登录态，需要在 `coze` 下重登一次。
- **运行时依赖**：官方 Coze CLI 以 vendor 方式随包（`vendor/coze-cli/`，MIT，ByteDance），
  取客户端标识（`coze config get clientId`）与列 project 都要用它。它只用到
  `chalk`/`commander`/`form-data`/`lodash`/`mitt`/`omelette`/`proxy-agent`/`undici`/`ws`；不再依赖 npm 的
  `@coze/cli`（避免未锁版本的 `skills@latest` 与 postinstall 脚本）。CLI 的 MIT 许可与第三方
  许可见 `vendor/coze-cli/LICENSE.md`、`vendor/coze-cli/THIRD-PARTY-LICENSES.md`。
- **商标**：扣子 / Coze 及其模型名归其各自权利人所有。本插件只让用户用**自己的账号**
  访问其已开通的服务。

### Today 渠道（`hub-today` / `hub-today-intl`）— 协议移植自 iJetLi/dsh-providers-hub

- **来源**：[iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub)（原项目，
  见 [UPSTREAM.md](./UPSTREAM.md)）的 `src/today-product.ts` / `today.ts` / `today-adapter.ts` /
  `today-rpc.ts` / `today-auth.ts`（提交 `1559b54e`，已修复 PR #185 审计指出的 6 项缺陷）。
- **协议事实**：来自对公开 Web 端点（`todayai.cn` / `today.ai`）的实测观察 —— Cookie 换短命 JWT、
  `/v1/pricing/*`、`/v1/messages` 单条消息 + `/v1/conversations/messages` 轮询。**本仓库是重新实现，
  不含上游源码**。
- **与上游的差异**：
  - 上游 `provider-registry` 要求 id 纯小写字母（国际版叫 `todayintl`）；本仓库 id 允许连字符，
    国际版用 `today-intl`（→ 供应商 `hub-today-intl`）。
  - 上游提供邮箱 OTP 登录（仅国际版）；本仓库统一走**粘贴会话 Cookie**（与本仓 qiniu 的
    `sk-`、baizhi 的 `x-api-key` 同为「粘贴一段凭据」形态），没有起浏览器或 OTP 流程。
- **能力边界（务必知悉）**：
  - **不支持工具调用**：渠道通过 `PUT /v1/pricing/model-option` + 单条 `/v1/messages` 承载文本，
    请求里的 `tools` / `tool_calls` / `role:'tool'` 一律丢弃，目录中每个模型都声明
    `tool_call: false`（声明 `true` 会让宿主任发工具，而工具永远到不了上游，结果被静默吞掉）。
  - **请求会出现在你的 Today 主对话里**：发消息用 `channel:'main'`、读回复用
    `isMainChat=true`，即 agent 的每次请求（含 system prompt、代码、文件内容）都以**你自己的身份**
    写进你的 Today 主对话，并可能进入 Today 的「记忆」。请勿把不愿留痕的内容发到这条渠道。
  - **同一账号同一时刻只有一个当前模型**：本插件对同一账号的「切模型 → 发消息 → 收回复」串行化，
    避免并发请求互相改模型；代价是同账号并发请求需排队。
- **商标**：Today 及其模型名归其各自权利人所有。本插件只让用户用**自己的账号**访问其已开通的服务。
