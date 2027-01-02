# magpie-providers-hub

> **只在 [magpie 社区](https://github.com/magpie-community/plugins) 上架。** 其它 registry
> （含 Our Free Model）里的同名 `magpie-providers-hub` 条目不是本仓库发布 —— 卡片绿标应显示
> 「magpie 社区」，显示别的徽标请核对作者与仓库地址（`Gyl1219/magpie-providers-hub`）。
>
> **原项目：** [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) ｜ **作者：** [JetLi](https://github.com/iJetLi)
>
> **本仓库是原项目的第三方 Magpie 适配版本，不是原项目官方发布。**
> 账号渠道、EAC 授权流程、本地服务与管理界面来自原项目，这些功能的主要实现归
> 原作者及其上游贡献者。本仓库新增 Magpie 供应商接口、自动服务管理、浏览器管理入口和兼容测试。

Magpie / OpenCode 供应商插件 —— 把 **DSH Providers Hub 里的渠道**做成**独立实现**。

> **历史（不是现状）**：v0.5.0 曾只保留 5 条渠道，与社区 registry 已有插件重叠的五条
> （OfficeAce、AutoClaw 国内/国际、Loomy、MiniMax 国际版）**当时从包里删除**（PR #502 审核结论）。
> **v0.7.0 起 AutoClaw 国内/国际按 #614 新标准回归**，Loomy 也回来了；OfficeAce 与 MiniMax
> 国际版没有回来。当前随包 15 条（含 Marvis、千问办公国际版）；`baizhi` 源码保留为本机按需，
> 见「形态」与「当前渠道」。

**不依赖 DSH**，不依赖 DSH 桌面版是否运行：登录、续期（渠道支持时）、模型目录、请求转发
全部在插件内完成。

## 形态：一个插件，二十条随包供应商（+ 本机按需渠道）

**装一次，Magpie 里出现二十条供应商**，一个渠道一条：

```
hub-astudio   hub-accio   hub-lobsterai   hub-magicrew   hub-magicrew-intl
hub-autoclaw   hub-autoclaw-cn   hub-loomy   hub-monkeycode
hub-monkeycode-intl   hub-qiniu   hub-marvis   hub-today   hub-today-intl
hub-qwenwork-intl   coze   hub-quwork
hub-doubao   hub-modelscope   hub-codely
```

扣子是**唯一不戴 `hub-` 前缀的供应商**（id 裸写 `coze`，理由见「coze（扣子 Coze）」一节）：
`hub-` 是本仓为了不与社区独立包抢 provider id 而自定的约定，magpie 核心只要求 id 是
小写字母/数字/连字符。裸 `coze` 的账号槽由 `src/shared.mjs` 的 `OWN_BARE_PROVIDER_IDS`
**精确匹配**，不会读到第三方包 `magpie-coze-home` 的 `coze-home` 槽。

千问办公（国际版）自本条起**接回 5 处注册点并随包发售**：`hub-qwenwork-intl` 会出现在
`PROVIDER_IDS` 里，`files` 同时带上主模块与其 COSY 签名模块 `src/qwenwork-intl-cosy.mjs`。

Marvis 随包，但只有 QQ/微信两条登录：在隔离 Chromium profile 里走 OAuth，
不读取其它进程内存，也没有「导入本机登录态」入口；无签到端点。
新域名与 QQ/微信 OAuth app id 仍在等 maintainer 确认，因此它的 registry 登记单独走一条 PR，
渠道本身已随包发售。

另有一条**本机按需渠道**：`hub-baizhi`（百智云）。源码在仓库里、本机文件存在时才加载，
**不随 npm 包发布、也不登记进社区 registry**（按 #652 评审口径留在包外）。

```
本机按需：hub-baizhi
```

- 一个 git 仓库 / 一个 npm 包 / 一条安装命令 —— provider id 不是包，插件包可以注册任意多个
  （社区 `opencode-trae-auth` 一个包两个供应商、`opencode-qoder-auth` 一个包四个，同理）；
- 每个供应商有自己的登录按钮、额度卡、rpm 与开关，**可以单独关掉**；
- magpie 的故障转移是 provider 粒度 ⇒ **能跨渠道切**（`hub-astudio` 被限流时可以换到
  `hub-accio` 的账号）；
- 模型 id 由 magpie 拼成 `hub-astudio/spark-x`（目录里我们返回的是裸模型名 `spark-x`）。

> **从 0.4.x 升级到 0.5.0（历史）**：包里删掉了 OfficeAce / Loomy /
> MiniMax 国际版 三条渠道的代码（原因见下节）。这些供应商会从 Magpie 里消失，
> **改装对应的社区插件即可**：
> - OfficeAce → `officeace-auth`
> - Loomy → `opencode-loomy-auth`（**本插件后续版本已重新提供 Loomy**）
> - MiniMax Code 国际版 → `opencode-minimax-auth`
> - AutoClaw（国内/国际）→ **v0.7.0 起本插件重新提供**（新实现，见「AutoClaw」一节），
>   也可继续用社区 `opencode-autoclaw-auth`，两者差别见下。
>
> 当时剩下的五条（astudio / accio / lobsterai / magicrew×2）**登录态不受影响**。
> 另外：插件已不再往 `~/.config/magpie/` 写任何凭据文件，旧的
> `<渠道>-credential.json` 可以手工删掉。

## 为什么 v0.5.0 删掉那五条（历史）

PR #502 的一轮审核（magpie-community/plugins）指出两件事，都成立：

1. **一个订阅两个入口**：registry 里已经有 OfficeAce / AutoClaw / Loomy / MiniMax 国际版
   的社区插件，再出一个同名能力的供应商，用户会搞不清该装哪个；
2. **它们各自带着与本插件无关的敏感能力**：AutoClaw 那套要**解密本机桌面端凭据**
   （DPAPI masterKey + AES-256-GCM），MiniMax 国际版带着**伪造 XFF 绕地区分流**。
   这两样只服务那两条渠道，留着就是白送风险面。

删代码而不是「默认不注册」，是因为审核在意的是**包里有什么**，不是默认开没开。

> **AutoClaw 为什么在 v0.7.0 回来**：#614 定了新标准——同一渠道说得出与现有入口的
> 差别就能加。本插件的 AutoClaw 与 `opencode-autoclaw-auth` 的差别是实打实的：
> **① 支持粘贴 accessToken + refreshToken 直接使用；② 能读取已登录 AutoClaw 桌面端
> 的凭据免重新登录**——两者绿标包都没有。当年删掉的两样敏感能力这次也重新审视过：
> DPAPI 读取只做**当前 Windows 用户**、默认不执行、有粘贴替代；XFF 伪造仍然没有。

## 当前渠道

**随包 20 条**（下表前 20 行）+ 1 条本机按需（`baizhi`，末行，不随包）。

| 渠道 id | 供应商 id | 归属 | 登录方式 | 模型 | 续期 |
|---|---|---|---|---|---|
| `astudio` | `hub-astudio` | 讯飞 AstronStudio | 本地载体页（极验 + 短信 / 密码 / 微信） | `/api/v1/model-manager/models` | ❌ 不支持（会话一年，不滑动） |
| `accio` | `hub-accio` | Accio Work（阿里） | OAuth PKCE + 本地 loopback 回调 | `POST /api/llm/config/v2` | ✅ refresh（⚠️ 轮换 refresh_token，已串行化） |
| `lobsterai` | `hub-lobsterai` | 有道 LobsterAI（龙虾） | 官方门户 OAuth + 本机 loopback 回调 | `/api/models/available` | ✅ 标准 refresh_token 轮换 |
| 超级麦吉（国内） | `hub-magicrew` | 超级麦吉（letsmagic.cn） | 载体页：CDP 浏览器登录 / 手机号密码 / 粘贴 JWT | `/api/v1/flows/models` | ✅ refresh_token（⚠️ PUT 一次轮换一次）+ `mgw_` api_key 2h 自续 |
| MagiCrew（国际） | `hub-magicrew-intl` | MagiCrew 国际版（magicrew.ai） | 同上（国际站同协议） | 同上 | ✅ 同左 |
| `autoclaw` | `hub-autoclaw` | AutoClaw（智谱澳龙，国际版） | 读取桌面端登录态 / 粘贴 accessToken+refreshToken | `/agent-assetmgr` + 内置快照 | ✅ refresh_token（⚠️ 一次性轮换，续期落槽） |
| `autoclaw-cn` | `hub-autoclaw-cn` | AutoClaw（智谱澳龙，国内版） | 同上（国内站同协议） | 同上 | ✅ 同左 |
| `loomy` | `hub-loomy` | Loomy（讯飞） | **微信扫码**（独有）/ 短信验证码 | `/api/v1/models` + 内置快照 | ❌ 无 token 续期（会话 14 天） |
| `monkeycode` | `hub-monkeycode` | MonkeyCode 国内站 | 浏览器登录（CDP 读 HttpOnly cookie）/ 粘贴 Key + 签名密钥 | 内置常量（`GET /v1/models` 实测 405） | ❌ 无 refresh（网关 Key 长期静态） |
| `monkeycode-intl` | `hub-monkeycode-intl` | MonkeyCode 国际站 | 同上（国际站同构，上游未真机验证） | 同上 | ❌ 同左 |
| `qiniu` | `hub-qiniu` | 七牛云 MaaS（Modelink） | 粘贴 API Key（`sk-`）+ 可选 AK/SK（读用量） | `{base}/models`（可匿名读） | ❌ 静态 Key 无续期 |
| `marvis` | `hub-marvis` | 腾讯 Marvis | QQ / 微信 OAuth（隔离浏览器窗口；不读进程内存、不导入本机态） | 内置槽位（**无**远端目录端点） | ✅ `marvis_refresh_token`（⚠️ 轮换，落槽才算活） |
| `today` | `hub-today` | Today 国内站（todayai.cn） | 粘贴会话 Cookie | `/v1/pricing/status`（+ `PUT /v1/pricing/model-option`） | ❌ 无 refresh 端点（Cookie 换短命 JWT，到期重贴） |
| `today-intl` | `hub-today-intl` | Today 国际站（today.ai） | 同上（账号与 Cookie 完全独立） | 同上 | ❌ 同左 |
| `qwenwork-intl` | `hub-qwenwork-intl` | 千问办公（国际版，qwenwork.ai） | 包装器设备流（浏览器内完成登录，插件轮询取票；**对话已真机跑通，整条登录/续期尚未真机验证**） | `/algo/api/v2/model/list`（COSY 签名） | ✅ `deviceToken/refresh`（包装器 client，轮换落槽；⚠️ 续期仅过 mock） |
| `coze` | `coze`（裸 id） | 扣子 Coze（coze.cn） | 官方 Coze CLI 的 OAuth 客户端 + 设备码（浏览器确认后插件轮询取票；**设备码授权页需人工确认；目录/对话/额度已真机验证**） | 远端目录（失败退 14 条兜底表） | ✅ `/api/permission/oauth2/token`（refresh_token 轮换，落槽） |
| `quwork` | `hub-quwork` | QuWork（quwork.cn） | 独立浏览器登录读 `localStorage` 会话（CDP）/ 粘贴模型令牌；**未真机验证** | `GET /v1/models`（仅下发 id，窗口/输出/识图从 13 条兜底表补） | ❌ 模型令牌无换发端点（网页 access_token 可刷新，只影响积分） |
| `doubao` | `hub-doubao` | 豆包 Doubao（字节跳动） | 粘贴会话 Cookie（`sessionid` / `ttwid`）；**未真机验证** | `POST /alice/slot/action_bar_v3/brief_list`（失败退 15 条兜底表） | ❌ 无程序化续期（Cookie 过期重贴） |
| `modelscope` | `hub-modelscope` | ModelScope 魔搭（阿里） | 粘贴访问令牌（`ms-…`，长期静态） | `GET /v1/models`（仅 id，窗口/模态从 36 条兜底表补） | ❌ 静态 Key 无续期 |
| `codely` | `hub-codely` | Codely 团结引擎（Unity 中国） | 自有设备码登录（浏览器确认，插件轮询取票） | `GET /api/model-status`（`modelGroup` 当 id） | ✅ `/auth/refresh`（access JWT 约 365 天） |
| `baizhi` | `hub-baizhi` | 百智云（BaiZhiCloud，本机按需） | 粘贴 API Key（sk-…）| `/api/anthropic/v1/models`（Anthropic 协议） | ❌ 静态 Key 无续期（长期有效） |

### baizhi（百智云，**本机按需、不随包**）

**Anthropic Messages 协议**渠道（`ai-models.app.baizhi.cloud/api/anthropic`，
`x-api-key` + `anthropic-version: 2023-06-01`），经共享翻译桥出 OpenAI 响应。
两套凭据：`sk-` 静态 Key 发消息（长期有效、无 refresh 端点，401 = Key 错/吊销）；
控制台 cookie（`sl-session` + `baizhi_session`，两枚都要、domain 精确 `baizhi.cloud`）
读积分与领每日临时积分（Cap PoW 本地求解，`claimed:false` 靠钱包复核定语义）。
粘贴格式 `sk-…`，高级用法 `sk-…|cookie串` 直通积分面板。已知 15 个模型
（deepseek-v4 系全 1M 窗口；未知模型不编能力），服务级上下文硬上限 1,048,576。

### coze（扣子 Coze）

**唯一不带 `hub-` 前缀的供应商**：渠道 id `coze`、provider id 裸写 `coze`、显示名「扣子 Coze」。

- **为什么裸写**：`hub-` 是本仓自定约定（`src/aggregate.mjs` 的 `HUB_PREFIX`），目的是
  不与社区独立包抢 provider id。magpie 核心只硬校验 `id == Slug(id)`（小写字母/数字/连字符），
  裸 `coze` 合法。npm 上的第三方包 `magpie-coze-home` 占用的是 `coze-home`，不冲突。
- **账号槽隔离**：`src/shared.mjs` 的 `OWN_BARE_PROVIDER_IDS = ['coze']` 是**精确匹配**
  （`coze` 或 `coze#…`），绝不 `startsWith('coze')` —— 否则会把 `coze-home` 的槽读进来，
  那是别人的凭据（PR #502 审核第 3 条）。因此**第三方包的登录态不会继承**，需要在
  `coze` 下重新登一次，属预期。
- **登录**：扣子只给官方 CLI 发了 OAuth 授权（自造 client_id 一律 `invalid_client`），
  所以这里调用官方 `@coze/cli` 拿客户端标识（`coze config get clientId`，必须以
  `.app.coze` 结尾），再走 `https://api.coze.cn/api/permission/oauth2` 的设备码：
  插件给出确认链接 → 用户在浏览器确认 → 插件轮询 token。
- **续期**：`oauth2/token` 的 `refresh_token` grant；refresh_token 会轮换，换完立刻落槽。
- **两条通道**：`integration`（`https://integration.coze.cn`，原生工具调用）与 `project`
  （`code.coze.cn` 云端桥接），按模型目录登记的通道分流。
  - `project` 通道会把整段对话发到**用户自己的扣子编程项目**里（尽力事后删除）；
  - `integration` 通道以 `X-Coze-Runtime-Platform: local` / `X-Coze-Project-Env: DEV`
    自称本地 DEV 运行时 —— 扣子这块 web 内部接口没有公开端点，只能这样走。
- **模型**：远端目录（`code.coze.cn` 的 model_list）拉不到时退 14 条兜底表
  （GLM / Kimi / DeepSeek / Doubao / Qwen / MiniMax），**绝不返回空目录**。
- **额度**：`www.coze.cn/api/marketplace/trade/credit/*` 读积分余额与批次，批次按过期
  时间作废（窗口用 `runsOutAt`，不是 `resetsAt`）；无签到端点，`checkin()` 恒 `inactive`。
- **项目与设置**：project id / 自动建项目 / 对话模式在插件配置页的「扣子 Coze」一栏填，
  存在 `plugins.json` 的 options（`cozeProjectId` / `cozeAutoCreateProject` / `cozeChatMode`），
  不写快照、不进页面快照文件；环境变量 `COZE_PROJECT_ID` / `COZE_AUTO_CREATE_PROJECT`
  仍作兜底。没有项目 ID 时默认只报 409、不自动建（建项目会消耗账号资源）。
  **project 通道会在你的扣子编程项目里建一个对话（标题「Magpie 临时推理」），尽力事后删除。**
- **缓存文件**：`~/.magpie-coze-hub/models.json`（目录 `0700`，按账号分桶）。插件卸载时不会
  自动删除，确认不需要可直接删，下次运行自动重建。
- **运行时依赖**：官方 Coze CLI 以 **vendor** 方式随包（`vendor/coze-cli/`，MIT，ByteDance），
  既用于登录取 clientId，也用于列 project（云端桥接通道要 project_id）。它只 require
  `chalk` / `commander` / `form-data` / `lodash` / `mitt` / `omelette` / `proxy-agent` / `undici` / `ws` 这几个
  runtime 依赖；**不再依赖 npm 上的 `@coze/cli`**（那会带未锁版本的 `skills@latest`），也没有 postinstall。
  `proxy-agent` 钉在 `8.0.3`：设了 `HTTP(S)_PROXY` / `ALL_PROXY` 时，CLI 会在**加载时** `import("proxy-agent")`，
  缺了它每条命令（含登录 `config get clientId`）都会直接失败。
- **来源与许可**：移植自 npm 包 `magpie-coze-home@0.9.2`（作者 jinghong993，MIT），
  原包 LICENSE 全文随包（`LICENSES/magpie-coze-home-MIT.txt`），署名见 NOTICE.md。
- **真机验证（2026-12-12，本机已有扣子账号）**：目录拉到 14 条（project 10 / integration 4）、
   额度读到「扣子积分 剩余 180」、integration 与 project 两条路由各发一条消息均 200（回「在的」）、
   登录取 clientId（`config get clientId` → `….app.coze`）跑通。**唯一没走的是设备码授权页的人工
   确认**（需要人在浏览器点「允许」，脚本无法代点）；`@coze/cli` 缺失时登录会直接报错而不是静默失败。

### quwork（QuWork）

QuWork（`quwork.cn`）—— 移植自 codearts 的 `qurwork` 系列实现，本仓统一用 id `quwork`
（上游源码里拼作 `qurwork`，多一个 r，按用户拍板纠正）。

- **两条凭据、两个域**：模型推理走 `https://llm.quwork.cn/v1`，Bearer `llm_token`（`sk-…`，
  登录时下发一次，无换发端点）；积分查询走 `https://llm.rrzu.com`，Bearer `access_token`
  （网页登录态，约 2h 过期，可 `/api/user/refresh` 换新，只影响积分展示）。
- **登录**：独立可见 Chromium 打开 `quwork.cn/chat/login`，CDP 读
  `localStorage['quwork-chat-auth'].session` 取 `accessToken` / `llmToken` / `user`；
  `llmToken` 空白（未激活账号）不算登录成功。也支持粘贴 `llm_token` 仅做推理。
- **请求头**：`qurworkHeaders(token, accept)` 的第二参是 **Accept**：`Content-Type` 恒
  `application/json`，只有流式时 `Accept` 写 `text/event-stream`（旧实现把 event-stream
  写进 Content-Type，上游 400 `Model name not specified`）。
- **模型**：远端 `/v1/models` 只下发 id / name / ability_tags，**不含上下文字段**；
  窗口、输出上限、识图能力从 13 条兜底表按 id 补，查不到就留空、绝不编造。对话模型过滤
  image/video/audio/embedding 标签与 embedding/tts/image/seedream 等 id 模式。
- **额度**：`GET /api/user/self` 的 `points_entitlement` 读三桶（订阅 / 永久 / 限时积分），
  订阅桶带 `expires_at` 分档；上游只给限时积分聚合标量、不给到期时刻，label 标明「到期未知」。
  self 返回 401 时用旧 access_token 换票重试一次；积分失败不影响推理。无签到端点，
  `checkin()` 恒 `inactive`。
- **逐请求积分**：chat 原样透传上游 Response（不重建 body），上游若带 `usage.credit` 自动落盘。
- **真机验证**：未做。本机无 QuWork 账号，登录 / 目录 / 对话 / 额度只按上游协议与 mock 核过形状。

### doubao（豆包 Doubao）

豆包（`www.doubao.com`，字节跳动）—— 移植自 codearts 的 `src/doubao*.ts`。

- **鉴权**：cookie 会话（`sessionid` / `sid_tt` / `ttwid`…），无 Bearer。**粘贴会话 Cookie** 登录
  （`a=1; b=2`、`Cookie:` 前缀、整段 cURL 都能自动抽出；超 8KB 判为误贴整页而拒绝）；
  无程序化续期，Cookie 过期只能重新粘贴。
- **设备身份**：签到/对话 query 的 `device_id` / `web_id` / `tea_uuid` 由 `sessionid` 确定性派生
  19 位数字（每账号一套，规避「同设备每天一次」配额）。
- **对话**：`POST /chat/completion`（`aid=582478`）回 ByteDance 三行帧（`id:` / `event:` / `data:`，
  非标准 SSE）；插件抽 `block_type===10000` 正文与 `10040` 父块下的思考，重编成 OpenAI 兼容的
  `chat.completion` / `data:` 流；流内 `error_code` 转错误、401/403 打 `x-magpie-sign-in: expired`。
- **目录**：`POST /alice/slot/action_bar_v3/brief_list`（`bot_id=7338286299411103781`），按
  `model_item_key` 去重，保留远端窗口 `total_window_size` 与思考档位；失败退 15 条兜底表。
- **额度**：`POST /alice/commerce/sale/subscription/overview/`（`product_line=membership`），
  窗口走 `expiryBandedWindows` 分档；`window_limits` 缺失时回落 `quota_balance_overview.summaries`
  （到期未知）。金额是千分位字符串、`end_time` 是毫秒。
- **签到**：`node:vm` 沙箱跑随包内置官方 bdms SDK（sha256 钉扎 `4be42e52…`）产 `a_bogus`，
  先 `landing/get` 再 `landing/checkin`；映射 claimed / 已签 claimed / 无活动 inactive / 过期 failed。
- **工具**：豆包无 function-calling 通道，工具走**提示词模拟**（`doubao-tool` 围栏 → OpenAI `tool_calls`）。
- **真机验证**：未做 chat（本机无豆包 Cookie），登录 / 目录 / 对话 / 额度 / 签到按上游协议与 mock 核过形状，
  内置 SDK 沙箱已实测能签出 16 字符 `a_bogus`。

### modelscope（ModelScope 魔搭）

魔搭社区（`api-inference.modelscope.cn/v1`，国际站 `.ai`）—— 移植自 codearts 的 `src/modelscope*.ts`。

- **鉴权**：**粘贴访问令牌**（`ms-` 开头的长期 API Key，`^ms-[A-Za-z0-9_-]{16,}$`），无 refresh、
  无浏览器登录；`.cn` 与 `.ai` 是两个账号体系、Key 不通用，站点用插件选项 `modelscopeRegion`
  （`cn` 默认 / `intl`）显式指定，不自动探测。
- **对话**：`POST {baseUrl}/chat/completions`，标准 OpenAI 兼容，请求体原样透传（保留 `stream` 与
  `usage`），只补 `Authorization: Bearer <ms-key>` 与 UA；`Accept` 按用途区分（目录 JSON、对话 SSE）。
- **目录**：`GET {baseUrl}/models` 只下发 id/object/owned_by，窗口与模态从内置 **36 条兜底表**补；
  已下线模型仍会出现在目录里，按「精确 → 剥日期快照 → 同族前缀」四级匹配回落兜底，避免选到已停服模型。
- **额度**：`GET {siteBase}/openapi/v1/magicubes/balance`（Bearer Key 直接 200，返回 total/available/
  frozen 魔粒），单窗「魔粒余额」——永久桶、无到期、不走分档；流水 `…/openapi/v1/magicubes/transactions`
  用于只读判定签到状态，不伪造。
- **错误分级**：上下文超限文本判据优先于 429/402，避免把「超长」误记成额度冷却封号。
- **真机验证**：未做 chat（本机无 ms- Key）；目录 / 余额 / 流水 / 对话按上游协议与 mock 核过形状。

### codely（Codely 团结引擎）

团结引擎 Codely（`codely.tuanjie.cn`）—— 移植自 codearts 的 `src/codely*.ts`。

- **鉴权**：自有设备码轮询登录：`POST /auth/device/initiate`（`provider=unity`）→ 浏览器打开
  `verification_uri_complete` 确认 → `GET /auth/device/poll` 轮询到 `authorized/completed` →
  `POST /auth/device/exchange` 换 `access_token` / `refresh_token`（均 JWT，access 约 365 天）。
- **对话**：`POST https://codely-litellm.tuanjie.cn/v1/chat/completions`（OpenAI 兼容）；每次先用
  `access_token` 打 `GET /api/api-token/cli-api-key` 换发 `sk-` 键，再带 `Authorization: Bearer <cli_api_key>`
  + `X-Codely-Signature` + `x-litellm-session-id` 推理。签名 `v1.<ts>.<sig>`：`sig = HMAC-SHA256(signingKey,
  "v1\n<pathname>\n<ts>")`（base64url），`signingKey = HMAC(HMAC(SECRET,"codely-signing-v1"), cli_api_key)`；
  只覆盖 pathname，body/query 不参与，时间窗 ±300s。
- **目录**：`GET /api/model-status` 取 `modelGroup` 当模型 id（不把 status 拼进展示名）。
- **额度**：`GET /api/user/usage/summary`（`X-User-Agent: codely-vscode/4.3.0`），`remaining_points` 是
  **字符串**，逐桶映射，解析不出不回落 0；`is_exhausted` 或单桶 `exhausted` 标已用光。
- **真机验证**：未做（本机无 Codely 账号）；签名 / 目录 / 额度 / 对话按上游源码与 mock 核过形状。

### autoclaw / autoclaw-cn（AutoClaw 国际版 / 国内版）

智谱澳龙（OpenClaw 云端账号体系）的两个站点：国际 `autoglm-api.autoglm.ai`、国内
`autoglm-acceleration-api.zhipuai.cn`。4 个模型（`zai_glm-5.3-flash` 免费、
`zaicoding_glm-5.3`、`zai_auto`、`zai_auto-fast`），上下文 1M，思考档 low/high/max。

**与社区 `opencode-autoclaw-auth` 的差别**（#614 要求写明的，两者读同一账号的积分余额，
一边用掉另一边同步减少）：

- **粘贴 accessToken + refreshToken 直接使用**（JSON 或两行 key=value 均可）——绿标包没有；
- **读取桌面端登录态**：已登录 AutoClaw 桌面客户端的用户一键导入，免重新 OAuth/短信——
  绿标包没有。原理：解密客户端本机凭据文件（DPAPI **仅当前 Windows 用户** +
  AES-256-GCM），默认不执行，只有主动点击才读；读不到时明确报错并指向粘贴方式；
- 网页 OAuth / 手机验证码：绿标包也有，本插件**没有**（国际 OAuth 上游至今未打通，
  有需要请用绿标包）。

三个必须知道的细节：

- **导入会轮换登录态**。refresh_token 一次性，导入时立即换发新 pair 落槽——
  这保证槽里的凭据始终新鲜（magpie 到期前还会自动轮换一次），代价是**桌面客户端
  自己的会话被作废**，客户端之后会要求重新登录（重新登录后两边各自独立可用）；
- **桌面端导入的旧 token 查不了余额**（资产服务返回 410000），插件会自动用
  refresh_token 换发新 token 再查——这一步对用户透明，但首次查询会慢约一秒；
- **对话/目录请求必须带客户端 UA**（0.13.16 起，修 #29）：国际站 WAF 按 `User-Agent` 放行，
  缺它时 bun 宿主默认 UA（`Bun/x.y.z`）会被挡成 **405**，对话与模型目录全废。现在
  `headersFor()` 统一带 `AutoClaw/<版本> (Windows-x64)`（与钱包请求同源），两站一致、国内无副作用；
- **首条 system 里的竞品 agent 人设句会被中性化**（修 #30）：上游对「You are Claude Code.」
  「You are Codex.」「You are an AI agent powered by DeepSeek Harness.」这类**人设整句**
  做精确指纹拦截（加个冠词/换词即放行 ⇒ 是整句匹配，不是品牌词匹配），命中就回
  **406 空响应体**——DSH / Claude Code 的默认人设首句正好命中，等于整条渠道不可用。
  现在只对**这 6 条已知整句**做**语义不变的最小改写**（补冠词 / 换同义词），
  首条 system 的其余内容与非首条消息一字不动；不插零宽空格。

协议参考：对话/续期/模型配置端点来自 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub)
的实测实现；钱包与批次分档端点/头组合来自社区 `opencode-autoclaw-auth` 的公开实现。

### loomy（讯飞）

**v0.10.0 随包回归**（v0.5.0 因与社区插件重叠删除）。与社区 `opencode-loomy-auth` 的差别
（#614 要求写明的，两者读同一账号的积分）：

- **微信扫码登录**：讯飞官方微信 OAuth（长轮询拿 code → 绑定/换 session），
  装了客户端与否都无所谓——绿标包**没有**这条路（只有短信验证码 + 粘贴 session）；
- 短信验证码：绿标包也有；本插件登录页只有微信扫码与短信两条路，**没有粘贴
  session 入口**（要粘贴请用绿标包）；
- **多账号目录取并集**（0.13.14 起）：原来只拉第一个账号的目录，第二个账号独有的模型
  在模型选择器里永远选不到；现在逐账号拉取后按 id 合并（单账号失败不拖垮整体）。
  目录 ≠ 可用性——实测两个账号互调对方独有的模型都是 200，所以并集就够，不做选号过滤；
- **视频/图片生成走同一个加载器**（0.13.20 起）：`POST /videos`、
  `GET /videos/{id}`、`GET /videos/{id}/content`、`POST /images/generations`
  不再被当成 chat 请求吞掉，按 Loomy 桌面端形状转发（单张首帧图、720p/1080p、
  4–15 秒或 -1 由模型定、请求体 3 MiB 上限；取视频文件的跳转只跟随公网 https
  或同源地址，且**不回传会话 token**）。真机只验到「任务查询通路上游返回
  404 not_found」这一步——本机账号目录当前只有两个 chat 模型，**生成本身未真机跑通**；
- 会话 14 天、无 refresh 端点（诚实标记，过期重新登录）；双积分钱包
  （永久 + 每日 5000）分开计算，每日池带北京午夜重置点；签到
  alreadyProcessed 如实报 claimed（不是 done）；
- **429 与网关 5xx 按真实状态码出口**（0.13.31 起，修 #39 的组路由回归）：
  429 先在插件内退避重试（预算 20s），打满按 **429** 出口；网关 5xx 按**真实的
  5xx**（无具体码时 503）出口。两者在 magpie 里都是「可重试 ⇒ 换组内下一候选」，
  不再像旧版压成 400 那样让整轮就地失败、后面的候选一次都不问（#39 实测 85 次
  400 全部 `tries=1 fail:"other"`）。429 正文里不出现任何额度/套餐词，避免被
  magpie 读成 out-of-quota（15 分钟起）而不是分钟级限流；
- **chat 首字超时**（0.13.31 起）：SSE 上游 90s 内不出第一个字节就回 504
  `first_token_timeout` 交给下一个候选，不再只能挂到客户端 10 分钟取消
  （拿到首字后不设任何超时，长对话不会被掐断）。

微信流程细节：二维码内联渲染（data URL）、长轮询状态机
（405 确认 / 404 已扫 / 403 取消 / 402 过期）、redirect_uri 写死官方地址
（微信校验域名白名单，它只用于取 uuid，回调页不参与）。

### monkeycode / monkeycode-intl（MonkeyCode 国内站 / 国际站）

**v0.9.0 新增**，移植自 DSH `monkeycode*.ts`。community registry 没有 MonkeyCode
包（#614 无重叠，无差异声明需求）。协议要点：

- 推理走 **OhMyAgent 网关**（Anthropic Messages 协议）：`x-api-key`（oma_ Key）
  + `X-OhMyAgent-Signature`（v1= hex HMAC-SHA256(signing_secret, **prompt 文本**)
  —— 签名覆盖的是 system/instructions/messages 里的 prompt，不是整个请求体，
  改了 payload 就必须重算）；`max_tokens` 必填；`GET /v1/models` 实测 405，
  目录只有内置常量（`monkeycode-{basic,pro,ultra}/…` 前缀 = 订阅档位走每日额度，
  不带前缀 = 直接扣积分）。
- 登录两路：**浏览器登录**（拉起本机 Chromium 独立一次性 profile，用户在官方页
  登录，插件经 CDP 读 HttpOnly 会话 cookie —— `document.cookie` 读不到 ——
  换网关凭据 + 读稳定用户身份）或**手动粘贴**（API Key + 签名密钥 + 可选 cookie）。
- 额度两池分开：每日额度（订阅档位 implicit 次日 0 点重置，amount/limit +
  北京午夜 resetsAt）与积分（千分之一积分换算，amount/limit 形态）；余额/签到
  接口只认网页 cookie，只有 Key 的账号推理可用但查不到余额（优雅降级）。
- 签到走 **Cap PoW**（challenge → 本地求解 50 题 SHA-256 前缀碰撞 ≈ 0.2s →
  redeem → checkin），奖励金额优先读响应、其次用签到前后余额差实测（真机 +100），
  两条都拿不到如实报 0 + 说明。国际站契约同构但上游未真机验证（只有国内账号）。

### astudio

登录**不走讯飞的授权页**，而是本地起一个 HTTP 服务承载登录页（与 DSH 的
`startAstudioLoginFlow` 同机制）：页面里完成极验 + 短信/密码/微信，拿到会话后去
`bot/models/configs` 换推理凭据。

⚠️ 三个实测坑：
- `/model-gateway/v1/models` 恒 **404**；目录在 `/api/v1/model-manager/models`（两个基址不共用前缀）
- 推理端只认**裸 slug**；发 `builtin/<base64>` 会 502（`builtin/` 是 acode 内核内部别名）
- **推理模型走 `/model-gateway/v1/responses`**（0.13.14 起）：`/chat/completions` 对推理模型
  恒 404，别当「前缀下线」；非推理模型仍走 `/chat/completions`。目录里 `zhipu/*`
  是上游假模型（账本里大量失败），已过滤；`studioVersion` 随上游抬到 `3.7.1`。

### accio

Accio Work（阿里）—— **协议与其它渠道都不同：Gemini 风格信封**
（`contents`/`parts`，键 snake_case），不是 OpenAI 也不是 Anthropic。登录是
PKCE + **本地 loopback 回调**（Accio 对 `return_url` 无白名单校验，故回调端口
由插件自起自管），目录按**计费倍率升序**（跨度 0.013~2.8 倍，是选型最重要的信号，
已拼进展示名）。请求头带 `x-package-region`（`cn` → `CN`、`global` → `GLOBAL`，
无 region 不发）；`x-team-id` 只影响团队链路、不影响额度。

⚠️ 四个实测坑（都来自 DSH 的真机记录）：
- **token 必须放 body 的 `token` 字段** —— 放 `Authorization` 头恒流内 402
  （且错误以 `HTTP 200 + {"error_code":"402"}` 帧下发，不识别会误报「模型不回复」）；
- **`agent` 侧 HTTP 200 也可能是风控拦截页**（缺 utdid 时阿里网关回 200 +
  `text/html` 跳转脚本）⇒ 插件按 content-type 判别并把原文带进错误；
- **上行必须用 `modelCode`**（`1Drift-…` 非人类可读的内部代号），发 slug 会
  请求打空；对外 id 是展示名的 slug（`qwen-3-8-flash`）；
- **工具调用分片到达**（首帧只有 id/name，后续帧重复全量参数）⇒ 按 id 缓冲、
  `mergeToolArgs` 合并成一次调用（重放会重复执行工具）。

另：`system_instruction` 必须是**字符串**（照 Gemini 包成对象恒 400）；思考档位
仅作展示（上游无任何受控字段，实测四类字段全部无效）。

### lobsterai

有道 LobsterAI（龙虾，`lobsterai-server.youdao.com`）。登录是官方门户 OAuth +
**本机 loopback 回调**换 token。三个坑：**信封统一 `{code,msg,data}`**，`code !== 0`
即失败 —— 唯一例外是 chat，它返回**裸 SSE 不套信封**；**refresh 不带
Authorization**（带着会被拒，匿名头只有 Accept/Content-Type/User-Agent 三个）；
**模型列表必须带 `X-LobsterAI-Client-Capabilities` + `X-LobsterAI-Client-Version`**，
否则只回 25 个模型且缺 `kimi-k3`。

**同一渠道可登多个账号**：exchange 响应不带昵称/uid（token 里只有 `accountMode`/`sub`
等字段），而 magpie 的账号槽按 `accountId` 分（昵称缺失就退回渠道显示名）⇒ 不补身份的话
第二个号登录会直接覆盖第一个（2026-11-15 实测）。所以登录后用刚换到的 token 读一次
`profile-summary`，把 `data.id` / `data.nickname` 写进凭据当身份；读不到就退回渠道名，
登录照常成功。

### magicrew / magicrew-intl（超级麦吉）

超级麦吉：**国内 `letsmagic.cn` 与国际 `magicrew.ai` 是两个渠道**（账号体系隔离，
同 autoclaw 的两个站点）。模型网关是 OpenAI 兼容，但要先换 `mgw_` api_key。

凭据是**三段式**：登录 JWT → `POST /api/v1/model-gateway/tokens` 签发 `mgw_` api_key
（**只活 2 小时**，提前 10 分钟自续）→ 续期用 `PUT` 同一个端点，**refresh_token 7 天、
PUT 一次轮换一次（一次性，必须串行 + 立即落盘）**。登录三种方式：CDP 浏览器登录
（复用本机 Edge/Chrome 登录态，一次性 profile 用完即删）、手机号+密码、粘贴 JWT 与
组织码。签到 = 每日登录赠送（+200/+50 积分，幂等）+ 新手福利任务。

**Google 登录提示**：在插件拉起的窗口里点 Google 账号会报「无法登录：此浏览器或应用可能不安全」
（截图里那个 `accounts.google.com/v3/signin/rejected`）。这不归 magicrew 的登录页管：
根因是插件用 `--remote-debugging-port` 启动 Chrome ⇒ `navigator.webdriver === true`，
Google 对这个自动化标记直接拒掉（`--disable-blink-features=AutomationControlled` 靠不住，
不依赖）。载体页多了一个按钮——**「①′ 用我日常的浏览器走 Google 登录」**：先点①开窗，再点①′，
同样一张登录页会被你自己正在用的浏览器打开 Google 那一跳；登录完成 ② 里的 302 会回来，
① 的一次性 profile CDP 读 JWT 判定，日常 profile 不被清、不被标记为自动化。

两步的序：**① → ①′**（顺序错了 ①′ 会明确说「请先点 ①」）。没有装 Google 的浏览器
（`findDefaultBrowser()` 找不到）时 ①′ 明确失败，不会静默用插件窗口走 Google。

⚠️ 上游网关有两条协议债，已在 `chat` 里改写：**`max_tokens` < 512 会被 reasoning
吃光导致返回空 content**（统一抬到 512）；**可用积分不足时上游回 HTTP 400**（改写成
402，否则 magpie 不会换账号重试）。另 `tool` schema 的 `additionalProperties: {}` /
`items: {}` 会被网关拒（分别改成 `true` / 删除）。

### marvis（腾讯 Marvis）

随包发售。新域名 `yybadaccess.3g.qq.com` 与 QQ/微信 OAuth app id 仍在等 maintainer 确认，
所以社区 registry 的登记单独走一条 PR（渠道本身已随 0.13.12 起进包）。推理走 OpenAI 兼容的
`/v1/chat/completions`，业务（钱包 / 额度）走 `/v3/*`。四件事必须同时成立：

- **两套鉴权不能混**。模型网关只认 `Ual-Access-*` 一组头、**不要**签名；`/v3/*` 要
  `md5(query + timestamp + accessKey + nonce)`。把签名头加到模型网关，会从 403 风控变成
  401 登录态过期（实测），看起来像「登录掉了」，实际是头加错了。
- **UA 必须是 `AsyncOpenAI/Python 2.32.0`**（Marvis agent 自己的 UA）。换浏览器 UA 或
  magpie 的 UA 一律被拦，回 `4100404`。
- **模型表是静态的**：Marvis 没有列模型的接口，注册表在客户端加密配置里。`model` 字段填的
  是**槽位名**，服务端再路由到真实模型，响应体的 `model` 回的是真实模型名 —— 所以对外 id
  是槽位、不是你看到的模型名。
- **登录只有 QQ / 微信两条路**：都开隔离浏览器窗口，不用你的日常浏览器；
  **没有粘贴 token 的入口，也不读取或导入其它进程的登录态**。续期走
  `/marvis_client_login/marvis_refresh_token`（轮换，落槽才算活）。
- **请求头里的 `Marvis-Scene` 固定为 `agent_chat`、`Marvis-AgentTag` 固定为 `main`、
  `Ual-Access-Login-Type` 固定为 `6`**（PC Marvis agent）：不吃环境变量、没有「免额度」旁路。
- **模型网关要本地签名的 uskey + 本机真实 `qimei36`**（2026-12-18 起）：`Ual-Access-MarvisExt`
  里的 `uskey` 必须由 `bus_info` + 36 位 hex `qimei36` 现签（504 字符，`src/marvis-uskkey.mjs`，
  算法来自 MiraiHub，MIT），随机 376 字节票必回 `4100404`。`qimei36` 取法优先级：
  环境变量 `MARVIS_QIMEI36` → 插件目录及其 `native/` 下的 `qimei36.txt` / `qimei.txt` →
  本机原生 Marvis 客户端 beacon 库（`%APPDATA%\Tencent\Marvis\db\*.db` 的 `"A153"` 字段）。
  本机没有原生客户端且未配 `MARVIS_QIMEI36` 时会退回旧随机票（会 `4100404`），不阻塞登录/额度。
  文件探测结果在进程内只缓存一次：插件已在跑、之后才装原生客户端时需重启插件（设环境变量不受此限）。
- **`{"code":3000101,"msg":"invalid parameter"}` 是上游瞬时抖动**（0.13.14 起）：同一报文
  重放 11 个账号 11/11 全 200，所以按「可重试」返回 `503 upstream_transient_invalid_parameter`
  让宿主换号重发，不标成额度用尽；`4130001`（无效模型 id）仍一口咬死 `400`。
- **会改写 `system` / `developer` 里的身份句**：Marvis 网关把英文身份句（点名 Claude、
  Codex、OpenAI 等）判成 `4100406` 非法请求，所以发出去之前只把**那一句身份本体**
  换成中性的「你是运行在开发者终端里的编程助手」，句后原有的约束原样保留；
  `user` 消息和你自己写的内容一个字都不动。

### qiniu（七牛云 MaaS）

移植自 [lakegan/opencode-qiniu-auth](https://github.com/lakegan/opencode-qiniu-auth)（MIT，
授权原文见 `LICENSES/opencode-qiniu-auth-MIT.txt`）。

- **两种凭据分工**：控制台 API Key（`sk-`，走 Bearer）只用来调模型；查用量另需
  AK/SK —— 这对密钥权限极高，只送给用量接口，**绝不复用去调模型**。不填 AK/SK 也能用，只是
  读不到用量。
- **用量端点已换代**：`api.qiniu.com/ai/inapi/v3/stat/new` 已下线（HTTP 404），现役是
  `api.qnaigc.com/v3/stat/usage?granularity=day&start=…&end=…`（RFC3339，AK/SK 签名，响应把模型
  包在 `data[].models[]`、单位 `unit:"kToken"`）。
- **额度三级优先**（填了 AK/SK 才有；每级都走同一把 AK/SK 签名）：
  1. **企业订阅** —— `GET /v1/subscription/usage`（`api.qnaigc.com`）。`usage_week` /
     `usage_month` 的 `consumed_credits` / `limit_credits` / `remaining_credits` 与控制台
     同源，**原样透出、零折算**，`window_end` 直接当重置点。出「周度积分」「月度积分」两条带百分比的窗口。
  2. **资源包** —— `GET /billing-api/v1/respack/month-overview`（`api.qiniu.com`，财务对外 API）。
     `item_name` 命中「AI / 大模型 / 推理 / token」的计费项**每条一个窗口**（issue #35：真机见过
     两张 —— 通用 + 全模态，覆盖的模型不同，只列第一张等于谎报另一类没额度），各出
     「本月剩余 X / 共 Y token（已用 Z）」；多张时窗口名带序号（`资源包额度 1/2`）。
     ⚠️ 同账号还有 CDN / 存储资源包，混进来会把 GB 当 token，所以按计费项名过滤；
     资源包**没有作废时间**，窗口只挂「下月 1 号」的重置点。
  3. **按量折算** —— `/v3/stat/usage/apikey/cost?type=day|month` + `/v1/market/models` 价目表，
     `积分 = tokens × 单价(¥/token) / ¥0.000004`。官方扣分含闲时倍率与额外系数，折算对不平，
     所以只作兜底（`qiniuPlanPoints` 手填总额才出百分比）。
  三级都拿不到数字 → 退回 token 档位口径（`今日已用 N token`）。
  **声明了每日额度**（`qiniuDailyQuota` / `qiniuActivityTier`）时，每日窗口与三级给出的窗口**并列**
  显示（issue #35：每日免费额度与订阅 / 自购资源包是两笔额度，谁也不该顶掉谁）；没声明则维持原样，
  三级有数就只出三级的窗口。
- **订阅端点不折算**：早期实现用 cost 的 fee × 250000 反推积分，真机对账是 1815 万 vs 控制台
  1133 万（闲时倍率在服务端算），已废弃。订阅端点有数据时**不再请求** cost 与资源包。
- **配置页可直接填**（issue #31）：侧栏页「七牛云额度」一节有 AccessKey / SecretKey（密码框）/
  月度积分总额三个输入，走 `magpie.options.set`。SecretKey **不回显**（页面与快照都不含凭据），
  留空保存 = 保留原值；清空 AccessKey 才会把 AK/SK 一起删掉（= 关闭额度显示）。
- **要出百分比也可以自己声明月度总额**（订阅端点不可用时的手填兜底）：
  ```bash
  magpie plugin options magpie-providers-hub '{"qiniuAccessKey":"…","qiniuSecretKey":"…","qiniuPlanPoints":20000000,"qiniuPlanKey":"default-plan"}'
  ```
  两个都填了才认「订阅 key」，卡片出「本月已用 X / 共 2000 万 积分（p%），剩余 Y」。
   - `qiniuPlanPoints` = 月度总额。**不填** = 不声明总额，只报已用，不编分母、不画百分比
     —— 按别人的套餐编一个总额，百分比和「剩余」会全是错的。**显式填 0** = 连订阅/资源包/
     cost 三级都不查，直接走 token 档位口径（想自己按 token 管额度时用）。
  - `qiniuPlanKey` = 订阅专用 key 的名字（cost 接口按 `data[].api_keys[].name` 给），
    对不上的 key 只报「本月已用」，不套额度。
  第三级积分数据来自 `/v3/stat/usage/apikey/cost?type=day|month` 与 `/v1/market/models` 的
  `pricing_rules_v2`（价目表缓存 6 小时）。三级都失败、key 没对上、或价目表查不到计费项时，
  卡片退回 token 口径（`今日已用 N token`），并可按 `qiniuDailyQuota` / `qiniuActivityTier` 算剩余
   （声明了每日额度后，即使三级里有数，每日窗口也会一并显示）。
- **带工具的请求不再恒 400**（0.13.14 起）：`tools[].function.parameters` 发出去之前做
  schema 规范化（剥根级 `$schema`/`$id`、裸 schema 补 `type:'object'`、`object` 缺
  `properties` 补 `{}`、`array` 缺 `items`、`pattern` 里 `\0`→`\x00`，递归子 schema）；
  无 `parameters` 的工具仍是整条省略该字段。
- 协议是 OpenAI 兼容的 `{base}/chat/completions`，默认接入点 `https://api.qnaigc.com/v1`；
  目录是 `{base}/models`（可匿名读）。
- ⚠️ **模型 id 带斜杠**（`deepseek/deepseek-v4-pro`），而聚合层的 `resolve()` 只取最后一段
  ⇒ 目录 key 用去前缀的短名，`chat` 收到短名再还原成完整 id 发出去。

### today / today-intl（Today 国内站 / 国际站）

**两条 id 必须分开**（`hub-today` / `hub-today-intl`）：国内 `todayai.cn` 与国际 `today.ai`
的账号体系、Cookie、套餐配额互不通用，合并成一条会让两站模型目录串台（目录在宿主按
provider id 各缓存一份）。

**协议不是 OpenAI 兼容，也没有 SSE**：

```
Cookie → POST {appBase}/api/token {audience: apiBase, expiresIn: 3600} → JWT
切模型   PUT  {apiBase}/v1/pricing/model-option {optionId}
发消息   POST {apiBase}/v1/messages {content, messageType:'text', clientMessageId, channel:'main'}
收回复   GET  {apiBase}/v1/conversations/messages?isMainChat=true&limit=10   轮询到 completed
```

所以 `chat()` 是**轮询式**的：先发消息，再轮询增量文本，最后按宿主需要合成 OpenAI 的
JSON（非流式）或 SSE chunk 流（流式）。JWT 在进程内缓存（key = productId + Cookie 哈希，
到期前 60 秒刷新，401/403 强刷一次），**不落槽**；Cookie 本身失效就只能重新登录。

**三条能力边界**（`NOTICE.md` 有完整版，这里是要点）：

- **不支持工具调用**。请求里的 `tools` / `tool_calls` / `role:'tool'` 一律丢弃，目录里每个
  模型都声明 `tool_call: false` —— 声明 true 会让宿主任发工具，而工具永远到不了上游，结果
  被静默吞掉，比报错更难查。
- **每次请求都写进你自己的 Today 主对话**（`channel:'main'`、`isMainChat=true`），可能进
  Today 的「记忆」。
- **同一账号同一时刻只有一个当前模型**：插件对「切模型 → 发消息 → 收回复」串行化，并发请求
  排队等锁。

登录是**粘贴会话 Cookie**（与 qiniu / baizhi 同为「粘贴一段凭据」，不起浏览器），不做邮箱 OTP
（国际站上游有 OTP，本仓没实现）。没有 refresh 端点：`refresh()` 直接抛，JWT 靠 Cookie 现换。

## 安装与使用

```bash
magpie plugin add <本仓库路径或 github:Gyl1219/magpie-providers-hub>
magpie plugin login hub-astudio       # 登录某个渠道（各登各的）
```

模型在选择器里长这样（magpie 自动补供应商名）：`hub-astudio/spark-x`、
`hub-accio/<模型>`、`hub-magicrew/<模型>`…

改代码后重载（终端每次按文件夹当前内容加载；应用里需关掉再打开）：

```bash
magpie plugin off "<目录>"
magpie plugin on  "<目录>"
```

⚠️ 插件选项是**插件级**（所有实例共享同一个 options 对象）：
`magpie plugin options magpie-providers-hub '{"snapshotRefreshMinutes":10}'`
（名字是**包名** `magpie-providers-hub`；`hub-astudio` 这类 provider id 不是插件名，
`magpie plugin options hub-astudio` 会报 `no plugin "hub-astudio"`）
（`snapshotRefreshMinutes` 控制页面快照的刷新周期，默认 5 分钟，0 = 关闭）

### 签到制渠道：记得打开 magpie 的自动签到

MonkeyCode / MonkeyCode 国际站 / AStudio / 超级麦吉 / LobsterAI / Loomy / 百智云这些渠道的
额度是**靠每日签到发放**的（一次 +100、+200 之类，各家不同）。magpie 的自动签到开关
`pluginCheckins` **默认是关的**，而且只对 magpie 自己接管的四家渠道（WorkBuddy / Trae CN /
MiniMax Code / Qoder）继承旧开关。插件没有账号槽时 magpie 根本不会调 `checkin()`，
有账号槽但不打开开关也一样不会调。

不打开的典型现象：**登录成功、模型列表也有，但一调用就 402 / 积分恒为 0，界面上没有任何
提示**——这条渠道看起来「能登录不能用」。插件这边能做的只有提醒（登录成功的文案里已经
带上了），真正的开关在 magpie 设置页：

```text
magpie 设置 → 插件 → 本渠道 → 自动签到（pluginCheckins）
```

本插件**不会**绕过这个开关偷偷签到（签到会产生真实积分、也算用户的账号行为，该由用户决定）。
想知道某个渠道是否需要签到：对照上面「当前渠道」里各节是否写了签到端点；
`checkin: () => ({ outcome: 'inactive' })` 的渠道（qiniu / marvis / autoclaw / autoclaw-cn /
today / today-intl）没有签到这回事，不用开。Accio 也没有 `checkin` 键 —— 它的每日 200 积分
由登录本身触发，不需要签。

## 为什么做这些

选型原则：**只做社区 / ofm 还没有的，或者已有覆盖但真机协议坑没人修对的**。重复实现本身
没有价值，收进来的每一条都得有「不自己踩一遍就通不了」的东西。

判断标准变过一次：v0.5.0 按「社区已覆盖」删掉过 OfficeAce / MiniMax 国际版，后来又按
「有真机坑、社区跟进慢」把 AutoClaw 国内/国际、Loomy 收了回来 —— 从「有没有人做过」变成
了「做过的人有没有把坑修对」。

- **AStudio 与 Accio**：magpie 社区至今没有的实现。
- **LobsterAI 与 MagiCrew（国内/国际）**：社区包有，但这里保留了各自修过的真机坑（见各渠道小节）。
- **AutoClaw 国内/国际**：上游 DSH 对它做过四轮审计修复（X-Version 硬校验、406 白名单、
  档位本地门禁、JWT exp 权威过期、`display:false` 钱包过滤、流水净额批次），社区插件跟进慢；
  且一键导入桌面端凭据（导入即轮换）、与其它渠道统一的三档用量汇总，只有这里有。
  国际 OAuth 本插件没有实现，需要请用社区插件。
- **Loomy / 超级麦吉**：登录载体页、凭据续期、三档用量、签到四件事是同一套形态 —— 一个供应商里
  一次配齐，不用为每个站点各装一个包、各学一套交互。
- **Today 双站 / Qiniu / MonkeyCode 双站**：协议都不是 OpenAI 兼容的照抄（轮询式对话、
  `sk-` 与 AK/SK 分工、CDP 读 HttpOnly cookie），社区没有可用实现。
- **Marvis**：静态槽位表、`Ual-Access-*` 头与轮换 refresh 均已实现，社区没有可用实现；
  新域名和 QQ/微信 OAuth app id 还要 maintainer 确认，所以它的 registry 登记单独一条 PR。

⚠️ hub 的 `aggregate` / `jet-hub-auto` 是**池路由**（hub 内部把请求分派给其它渠道），不是真实
渠道，独立实现等于重写整个调度层 ⇒ **不在范围内**，那部分仍需依赖 DSH Hub 网关的桥接插件。

## 已知边界

### 为什么从「聚合」改成「一个插件多条供应商」

0.3.x 是一个 provider id 包住十个渠道（ofm 同款）。问题出在 magpie 的粒度
（[#1](https://github.com/Gyl1219/magpie-providers-hub/issues/1) 里由
[@MYCF711](https://github.com/MYCF711) 指出，属实）：

- **故障转移不跨渠道**：failover 按 provider 粒度运作 —— OfficeAce 被限流时不会切到
  AStudio，而是原样返回错误；
- **设置按 provider 粒度**：关掉一个渠道 = 关掉全部；fallback / preset 无法只针对单渠道。

v0.4.0 拆开后这两点都没了（每渠道一条供应商），代价是**模型名一次性变化**
（`providers-hub/<渠道>/x` → `hub-<渠道>/x`）与旧账号槽需要迁移（插件自动做）。

社区仍有独立包可选（如 [@MYCF711/magpie-officeace](https://github.com/MYCF711/magpie-officeace)，
覆盖华为云 OfficeAce —— 本插件 v0.5.0 起不再实现）。我们用 `hub-` 前缀就是为了**不与它们抢
provider id**，两条路线可以同时装、同时用。

- **astudio 无程序化续期**：`refresh()` 直接抛错说明要人工重登，不假装有。
- **极验不破解**：加载官方 `gt.js`，把回调给的 `challenge`/`validate`/`seccode` 原样提交。
- **旁路-only 渠道的签到**：一键导入的 AutoClaw 这类没有 magpie 账号（magpie 不会为它调
  checkin）⇒ 由插件的 5 分钟 sweep **每日补签一次**，结果只进页面快照。
- **没有续期端点的渠道一律诚实抛错**：today / today-intl / loomy / monkeycode / monkeycode-intl /
  qiniu / baizhi 的 `refresh()` 直接抛，不假装续期成功 —— 有测试专门守着这条（「无续期声明」）。

## 加一个新渠道

1. 写 `src/<channel>.mjs`，导出渠道对象：`{ id, displayName, fallbackModels, login, refresh, expired, catalog, chat }`
2. 在 `src/aggregate.mjs` 的 `CHANNELS` 里加一项
3. 在 `index.mjs` 加一个 `export const Hub<名字>Plugin = makeHubPlugin(channel)` + 塞进 `HUB_PLUGINS`

⚠️ 入口模块里**每个函数导出都是一个供应商**：工厂/工具函数不能从 `index.mjs` 导出。
供应商 id 默认是 `hub-<渠道 id>`，显示名默认取渠道的 `displayName`（可在
`PROVIDER_NAME_OVERRIDES` 覆盖）。要裸 id 就在渠道对象上写 `providerId`（如扣子的
`providerId: 'coze'`），并把它登记进 `src/shared.mjs` 的 `OWN_BARE_PROVIDER_IDS`，
否则它的账号槽读不到、`tests/aggregate.test.mjs` 也会红。
如果渠道需要额外的运行时依赖，记得同时改 `package.json` 的 `dependencies` 与 `files`。

## 测试

```bash
npm test
```

`node --test`，`tests/setup.mjs` 先把 `DSH_*` 沙盒化（用例绝不碰你的真实凭据）。覆盖：

- **结构门禁**：随包文件完整性（`package-files`：`files` 里的路径必须存在、`src` 里的相对
  导入必须随包）、registry 文档与代码一致（`registry-doc`）、`checkin` 接线表、聚合层
  provider id 与 `index.mjs` 导出数一致；
- **协议层**：各渠道的登录载体页、凭据续期与轮换、目录口径、错误信封解析、未登录回落；
- **单渠道失败隔离**与**无续期声明**（没有 refresh 端点的渠道必须抛，不许静默成功）；
- **专项坑**：签名三处、工具调用分片合并、额度到期分档（滚动指针门禁）、超级麦吉凭据三段式
  （api_key 自续 / `isoMs` 过期判定 / 内嵌 base64 JWT）、AutoClaw 的 chat body 清洗
  （tidyWire）、Today 的轮询式对话与同账号串行锁、loopback 登录页的同源校验。

## 结构

```
index.mjs                  具名插件导出（每个渠道一个供应商）+ HUB_PLUGINS
src/aggregate.mjs          供应商工厂：makeHubPlugin(channel)、模块级快照/sweep/迁移
src/shared.mjs             凭据存取、信封解析、到期分档
src/login-security.mjs     loopback 登录页的同源校验（token + Origin 双判据）

# 渠道（随包 20 条）
src/astudio.mjs            讯飞 AStudio（极验 + 短信 / 密码 / 微信，本地载体页）
src/accio.mjs              Accio Work（阿里，OAuth PKCE + 工具分片合并）
src/lobsterai.mjs          LobsterAI（有道，信封 + 裸 SSE 对话）
src/lobsterai-import.mjs   LobsterAI 本机登录态导入（被 lobsterai.mjs 静态导入）
src/magicrew.mjs           超级麦吉国内+国际（三段式凭据 / 积分到期分档 / 签到与新手任务）
src/magicrew-browser.mjs   超级麦吉 CDP 浏览器登录（复用本机 Edge/Chrome 登录态）
src/autoclaw.mjs           AutoClaw 国内+国际（MD5 签名 / 406 白名单 / 桌面端凭据导入 / 钱包分档）
src/loomy.mjs              Loomy（微信扫码 / 短信，会话 14 天无续期）
src/monkeycode.mjs         MonkeyCode 国内+国际（CDP 读 HttpOnly cookie / 静态模型表）
src/monkeycode-bridge.mjs  MonkeyCode 网关凭据签名
src/qiniu.mjs              七牛云 MaaS（sk- 调模型，AK/SK 只读用量）
src/marvis.mjs             腾讯 Marvis（QQ/微信隔离浏览器登录；静态槽位 / Ual-Access / 轮换 refresh）
src/today-shared.mjs       Today 国内+国际共享实现（Cookie 归一化 / JWT 换取 / 轮询对话 / 同账号锁）
src/today.mjs              Today 国内版（todayai.cn，粘贴 Cookie）
src/today-intl.mjs         Today 国际版（today.ai，粘贴 Cookie）
src/qwenwork-intl.mjs      千问办公（国际版，设备流登录 / COSY 信封解包）
src/qwenwork-intl-cosy.mjs 千问办公国际站的 COSY 签名（chat/catalog）
src/coze.mjs               扣子 Coze 适配层（渠道契约：login / catalog / chat / usage）
src/coze/*.mjs             扣子上游实现（auth / cli / home / inference / models /
                            project-chat / tool-protocol / usage，共 8 个文件，移植自
                            magpie-coze-home@0.9.2，MIT；上游的 provider.mjs 是它自己的
                            magpie 插件形态，未 vendor）
LICENSES/magpie-coze-home-MIT.txt  扣子上游的 LICENSE 全文
src/quwork.mjs             QuWork（浏览器登录读会话 / sk- token 推理 / 网页登录态查积分）
src/doubao.mjs             豆包 Doubao（粘贴 Cookie / 三行帧对话 / 目录 / 额度 / 沙箱签名签到）
src/doubao-tools.mjs       豆包工具提示词模拟（doubao-tool 围栏 → OpenAI tool_calls）
src/assets/doubao-bdms-sdk.173db50026.js  豆包签到签名用的官方 bdms SDK（163KB，sha256 钉扎）
src/modelscope.mjs         ModelScope 魔搭（粘贴 ms- Key / OpenAI 兼容对话 / 目录+36 条兜底 / 魔粒余额）
src/codely.mjs             Codely 团结引擎（设备码登录 / 换发 sk- 键签名推理 / 积分按桶）
# 本机按需（不在 package.json 的 files 里，装了包也没有）
src/baizhi.mjs             百智云（Anthropic 协议，粘贴 sk-）
src/anthropic-bridge.mjs   Anthropic 协议适配（baizhi 用）

page/                      插件设置页（index.html / app.js / snapshot.js）
tools/                     registry 条目生成与文档一致性校验、prepack 快照
tests/                     node --test（setup.mjs 沙盒 + 按渠道用例）
NOTICE.md                  协议来源与边界声明
```

## 归属

本仓库与原项目的关系详见 [UPSTREAM.md](UPSTREAM.md) 与 [NOTICE.md](NOTICE.md)。

## License

MIT — 见 [LICENSE](LICENSE)。渠道商标与产品名称归各自权利人所有；本插件只是让用户用
**自己的账号**访问这些服务。
