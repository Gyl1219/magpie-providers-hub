# REGISTRY_PR.md — 上架 magpie 社区（registry.json）的 PR 材料

> 目标：让插件在 magpie 的「发现」页带**绿标「magpie 社区」**（现在是 GitHub 话题
> 巡检器搜到的黄色「未审阅」卡）。
>
> **现状（2026-12-04 实测线上 `registry.json`）**：`magpie-providers-hub` 条目是
> **11 条 providers**（`hub-astudio` … `hub-qiniu`），**没有** marvis、没有 Today 两条，
> `summary.zh` 1346 字。本仓发布包实为 **14 条** —— 本文件里的条目就是补齐后的最终形态。
>
> 证据链：社区仓库里每一张绿标卡都对应 `registry.json` 里的一条，且都是**外部作者提
> PR 合进来的** —— `git log` 实测：
> ```
> 47cda88 2026-10-28 MYCF711  registry: add OfficeAce (officeace-auth) (#399)
> 6a9c528 2026-10-29          loomy: add the iFlytek Loomy plugin (#175)
> eeb344f 2026-10-29          catpaw: add the Meituan CatPaw plugin (#174)
> 3104d00 2026-10-29          registry: add ComfyUI local model bridge (#497)
> ```

## 〇、审核红线（先自查，否则会被 block）

MYCF711 的 #399 在 2026-10-27 被卡住的原话：

> The 10-27 review blocked it on `src/self-register.mjs` in officeace-auth 0.1.8,
> which rewrote magpie's `~/.cache/magpie/plugin-market.json` on every load. …
> grep over index.mjs and src/: **no fs writes, child_process, eval or HOME/cache paths**.

本仓库已按这条标准整改（2026-10-30，有回归网 `tests/no-host-writes.test.mjs`）：

| 项 | 状态 |
|---|---|
| 自注册（写 magpie 市场缓存） | **已移出发布包** → `tools/self-register.mjs`（仓库内手工工具，不进 npm） |
| 加载探针：市场缓存 mtime/内容零变化 | 通过（审核同款探针，见测试红线③） |
| 登录用 Chromium 一次性 profile | 从 `~/.cache/magpie` 挪到系统临时目录 |
| `child_process` 用途 | ① AutoClaw 桌面端凭据探测（execFileSync）② MagiCrew / MonkeyCode 浏览器登录（spawn Chrome）—— **仅在登录时，加载时不跑** |
| 凭据落点 | **只在两处**：magpie 账号槽（`client.auth.set` / `getAuth`）+ 本进程内存。v0.5.0 起不再写 `~/.config/magpie/<channel>-credential.json`（#502 审核第 2 条：那里默认 0644） |
| 只读引用 | magpie 的模型缓存（只读，作目录兜底） |

## 一、提交方式（不用手动 fork）

1. 打开 https://github.com/magpie-community/plugins/blob/main/registry.json
2. 右上角铅笔 **Edit**
3. 把 `plugins` 数组里 `magpie-providers-hub` 那条**整条替换**成下面这段
4. **Propose changes** → GitHub 会提示「你没有写权限，已为你创建 fork」→ 这就是自动 fork
5. 填标题/正文（下面有草稿）→ **Create pull request**

## 二、registry.json 的条目（14 条随包渠道）

> ⚠️ 这段**不要手抄**。它是 `package.json` 的 `files` 的函数：
>
> ```bash
> node tools/registry-entry.mjs          # 打条目片段（id 从 files 实推）
> node tools/registry-entry.mjs --check  # 校验：条数=14 / 随包渠道与 files 一致 / 摘要字数
> ```
>
> 当前实跑结果：**14 条渠道，`summary.zh` 700 字，`summary.en` 1394 字符**。

```json
{
    "package": "magpie-providers-hub",
    "name": "Providers Hub",
    "providers": [
      "hub-accio",
      "hub-astudio",
      "hub-autoclaw",
      "hub-autoclaw-cn",
      "hub-lobsterai",
      "hub-loomy",
      "hub-magicrew",
      "hub-magicrew-intl",
      "hub-marvis",
      "hub-monkeycode",
      "hub-monkeycode-intl",
      "hub-qiniu",
      "hub-today",
      "hub-today-intl"
    ],
    "community": true,
    "summary": {
      "en": "Badge must read “magpie community”: any other badge on a same-name package is not ours (Gyl1219/magpie-providers-hub). Fourteen providers in one install: AStudio, Accio, LobsterAI, MagiCrew (CN + Intl), AutoClaw (Intl + CN), Loomy, MonkeyCode (CN + Intl), Qiniu MaaS, Tencent Marvis and Today (CN + Intl). One provider per channel (hub-<channel>): each has its own sign-in, metering, on/off switch and failover. AStudio: Spark + DeepSeek with daily check-in credits; the standalone astudio plugin uses Responses; both draw on one points pool. Accio: 15 models priced by multiplier. LobsterAI: DeepSeek/GLM/Kimi, image input. MagiCrew: credit packs banded by expiry. AutoClaw: reads the desktop app login or takes a pasted token; importing rotates the one-time refresh token and signs the AutoClaw desktop app out; web OAuth and SMS are not supported here (use opencode-autoclaw-auth), and both read one account's balance. Loomy: WeChat QR or SMS; opencode-loomy-auth has SMS and pasted session only; both read one balance. MonkeyCode: sign-in swaps the key, three quota tiers. Qiniu MaaS: pay-as-you-go with check-in credits. Marvis: QQ / WeChat OAuth or importing the local sign-in. Today: paste a session cookie; requests land in your own Today main conversation, no tool calls, one model per account at a time. Third-party adapter of iJetLi/dsh-providers-hub (MIT); no DSH needed at runtime.",
      "zh": "绿标必须是「magpie 社区」，其它徽标（含 Our Free Model）的同名包非本仓发布；本仓 Gyl1219/magpie-providers-hub；十四家供应商一起装：AStudio（讯飞）、Accio（阿里）、LobsterAI（有道龙虾）、超级麦吉 MagiCrew（国内+国际）、AutoClaw（国内+国际）、Loomy（讯飞）、MonkeyCode（国内+国际）、七牛云 MaaS、腾讯 Marvis、Today（国内+国际）。一渠道一供应商（hub-渠道），各自登录、额度、开关与故障转移。AStudio：星火与 DeepSeek，签到送积分；独立 astudio 插件走 Responses，共用积分池。Accio：15 模型按倍率计费。LobsterAI：DeepSeek/GLM/Kimi，可看图。MagiCrew：积分按到期日分档。AutoClaw：读桌面登录态或贴 token；导入会轮换一次性 refresh_token，桌面客户端会被登出、需重登；不支持网页 OAuth 与短信（用 opencode-autoclaw-auth）；共用同一积分。Loomy：微信扫码或短信；opencode-loomy-auth 只有短信与粘贴 session；共用同一积分。MonkeyCode：登录换 Key，三档额度。七牛云：按量计费 + 签到。Marvis：QQ/微信 OAuth 或导入本机登录态。Today：贴会话 Cookie；请求写进你的 Today 主对话，不支持工具调用，同账号串行。第三方适配 iJetLi/dsh-providers-hub（MIT）。"
    }
  }
```

### 摘要为什么这么写

旧版 `summary.zh` 有一千多字，magpie 的卡片只露出**一句话**（尾部）。用户看到的
是七牛那一段的结尾「为七牛唯一入口……」，读起来像「这是个七牛专用插件」——
清单本身没错，是**摘要写法**把人误导了。

现在的规则（门禁在 `tools/registry-entry.mjs` 的 `assertSummary()`）：

1. **第一句是防冒名判据**（绿标必须是「magpie 社区」）+ 总览，**14 个渠道名全部点名**
   （`OVERVIEW_NAMES` 逐项检查），截断也不会误读成单渠道插件；
2. 之后每渠道一句要点（登录方式 / 额度形态 / 能力边界）；
3. `summary.zh` ≤ **700 字**、`summary.en` ≤ **1400 字符**（`ZH_LIMIT` 常量）；
4. 不以七牛收尾。

### 只登记随包发售的渠道

`package.json` 的 `files` 里有的渠道文件才登记。#652 评审定的口径：registry 条目的
`providers` 与用户装到的插件必须一一对应，多登记的 id 在 magpie 里点开会是空供应商。

- **不登记**：`hub-lingxi`（私有）、`hub-doubaowork` / `hub-dola` / `hub-baizhi`
  （源码在仓库、本机按需、不随包）；
- **`hub-qwenwork-intl`（千问国际站）同样不登记**：它的源码目前不在 `files` 里。
  要登记得先把 `src/qwenwork-intl*.mjs` 接回注册点并发版，那是一条独立的 PR。

## 三、PR 标题与正文（直接复制）

> ⚠️ **本次是「补登 3 个 provider + 换摘要」。**
> 线上条目现在 11 条，本次补 **`hub-marvis`**（腾讯 Marvis）与 **`hub-today` /
> `hub-today-intl`**（Today 国内/国际），共 14 条，并把 summary 换成以判据开头的短版
> （zh 1346 → 700 字，en 2782 → 1394 字符）。
> **顺序前提**：npm 上必须有带这三个渠道的版本（**0.13.9 起**），否则用户点安装装不到。

**Title**

```
registry: magpie-providers-hub 补登 Marvis 与 Today 双渠道（14 providers）
```

**Body**

```markdown
在 `magpie-providers-hub` 条目里补登 3 个随包渠道，并把 summary 换成以「绿标判据」开头的短版 —— 逐渠道差异说明照旧保留，长度从 1346 字降到 700 字。

**新增渠道**

- `hub-marvis`（腾讯 Marvis）：登录走 QQ / 微信 OAuth（隔离浏览器窗口），或直接导入本机已有的 Marvis 登录态；没有粘贴 token 的入口。模型用 Marvis 自己的槽位 —— 它没有远端目录端点（9 个候选端点实测全 404），所以只列确知可用的槽位。
- `hub-today` / `hub-today-intl`（Today 国内站 / 国际站）：粘贴会话 Cookie，插件用 Cookie 换短命 JWT 再发消息。**能力边界写进了摘要**：不支持工具调用（请求里的 `tools` 一律丢弃，目录里每个模型声明 `tool_call: false`）；每次请求都以用户自己的身份写进他的 Today 主对话、可能进「记忆」；同一账号同一时刻只有一个当前模型，故插件对「切模型 → 发消息 → 收回复」串行化。

**摘要**：中文 700 字 / 英文 1394 字符（原来 1346 / 2782）。第一句改成「绿标必须是「magpie 社区」，其它徽标（含 Our Free Model）的同名包非本仓发布」，把防冒名判据从署名附注提到最前；之后是 14 个渠道名一句话总览。

**不登记的两类**：`hub-lingxi` 是私有渠道；`hub-doubaowork` / `hub-dola` / `hub-baizhi` / `hub-qwenwork-intl` 的源码不在发布包的 `files` 里（本机按需），按 #652 口径不登记。

**真机验证**（Windows / Node 24）：14 条渠道在包内 `npm test` 全绿；Today 两条的 Cookie→JWT→`/v1/messages`→`/v1/conversations/messages` 轮询、Marvis 的 OAuth 与导入路径均有测试覆盖（`tests/today.test.mjs`、`tests/marvis.test.mjs`）。

其余不变：`package` / `name` / `community` 未动，`registry.json` 其它条目逐字节一致，不写宿主文件（`tests/no-host-writes.test.mjs` 仍覆盖）。

来源：[magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)，是 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的第三方适配（MIT；署名见 README、UPSTREAM.md、NOTICE.md）。

十四条渠道 —— 一渠道一个 id（`hub-<渠道>`），各自登录、额度、开关与故障转移：

`hub-astudio` `hub-accio` `hub-lobsterai` `hub-magicrew` `hub-magicrew-intl`
`hub-marvis` `hub-autoclaw` `hub-autoclaw-cn` `hub-loomy` `hub-monkeycode`
`hub-monkeycode-intl` `hub-qiniu` `hub-today` `hub-today-intl`
```

### 在途 PR 的收敛（本仓内部记录，不进 PR 正文）

同一时间有三条 PR 改同一个 `providers` 数组，互相冲突，需收敛成上面这一条：

| PR | 内容 | 处理 |
|---|---|---|
| #1112 | 只加 `hub-marvis`（11 → 12） | 被本条吸收，关闭并说明 |
| #1448 | 加防冒名判据 + 登记 `hub-qwenwork-intl` | 判据部分被本条吸收；`qwenwork-intl` 未随包，**不登记** |
| #1758 | 加 `hub-today` / `hub-today-intl`（11 → 13） | 被本条吸收（本条另含 marvis） |

## 四、PR 之后的验证

```bash
magpie plugin add magpie-providers-hub     # 按包名装得上
# 发现页搜 Providers Hub → 绿标「magpie 社区」+ 十四条 provider 的「承载 …」
# 卡片摘要是「绿标必须是「magpie 社区」…十四家供应商一起装：…」
```

⚠️ `scripts/new-to-npm.sh` 会把「npm 上还没有的包」标出来，但 `pr.yml` 的注释写明
**不阻断合并**（`@magpie-community/*` 从 dist 分支装）。我们是非 scope 包名，
所以 npm 发布仍要尽快落地 —— 否则用户点了「安装」会装不到最新版。

## 五、本文件自带的自检

```bash
cd magpie-providers-hub

# ① 条目取材：id 从 package.json 的 files 实推，不手抄
node tools/registry-entry.mjs --check
# 期望输出：registry 条目校验通过：14 条渠道，summary.zh 700 字，summary.en 1394 字符

# ② 文档与代码一致：本文件那段 JSON 与 files 实推、与 tools 里的常量逐项相等
node tools/check-registry-doc.mjs
# 期望输出：REGISTRY_PR.md 与代码一致：14 条渠道，summary.zh 700 字，summary.en 1394 字符

# ③ 三条一起跑（npm test 里也挂了同一组断言）
npm test
```

第 ② 段是**文档与代码一致性**的门禁：手改了 `package.json` 的 `files`（或增删了一个
渠道文件）却忘了改本文件，它会以非 0 退出并指出是「少了 / 多了」哪个 id。
`tests/registry-doc.test.mjs` 把 ①② 的断言搬进了 `npm test`，并额外要求
「`files` 实推的渠道集合」== 「`aggregate.mjs` 的 `PROVIDER_IDS` 去掉私有/按需渠道」——
后者才是真正的不变量：`CHANNEL_FILES` 这张手写表漏一项，两边立刻对不上。

两个脚本都在 `tools/` 里，**不进 npm 包**（`files` 未列 `tools/`）；
它们不做任何宿主写入，只是读 `package.json` 与 `src/` 的文件名。
