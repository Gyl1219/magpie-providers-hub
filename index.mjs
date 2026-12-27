// magpie / OpenCode 插件 — DSH Providers Hub 渠道的独立实现。
//
// 原项目：https://github.com/iJetLi/dsh-providers-hub ｜ 作者：JetLi（https://github.com/iJetLi）
// 本仓库是它的**第三方 Magpie 适配版本**，不是原项目官方发布。
//   来自原项目：账号渠道、EAC 授权流程、本地服务与管理界面。
//   本仓库新增：Magpie 供应商接口、浏览器管理入口、兼容测试。
//
// **一个插件，十七条随包供应商**：每个渠道是 magpie 里一条独立供应商
// （`hub-astudio`、`hub-accio`…），各自登录 / 额度 / 开关 / 故障转移。
// 模型 id 由 magpie 拼成 `hub-astudio/glm-5.3`（渠道前缀不再出现在我们返回的目录里）。
//
// ## 为什么是这些渠道
//
// 选型判据是「社区 / ofm 没有的，或者有实现但真机协议坑没修对的」，不是「社区没做过」。
// v0.5.0 曾按旧判据删掉 OfficeAce / AutoClaw 国内+国际 / Loomy / MiniMax 国际版
// （PR #502 审核结论：一个订阅两个入口 + 各自带着与本插件无关的敏感能力）；
// v0.7.0 起 AutoClaw 与 Loomy 按 #614 新标准回来，OfficeAce 与 MiniMax 国际版没有回来
// —— 需要请用社区插件（officeace-auth / opencode-minimax-auth）。
//
// ## 入口模块的铁律
//
// ⚠️ 入口模块里**每个函数导出都是一个插件**（社区包同款：`opencode-trae-auth`
//    一个模块导出两个插件函数 = 两个供应商）。所以：
//    · 只能导出 `makeHubPlugin()` 造出来的成品函数；
//    · 工厂/工具函数不要从本文件导出（放 src/，或塞进 `HUB_PLUGINS` 这类对象里）。
//
// 全部**独立实现**：登录、续期、转发都在本插件里，不依赖 DSH，不依赖 DSH 桌面版。
//
// 加渠道 = 在 `src/aggregate.mjs` 的 `CHANNELS` 里加一项（渠道文件导出渠道对象），
//          再在下面补一个具名导出 + `HUB_PLUGINS` 条目。
//
// ⚠️ hub 的 `aggregate` / `jet-hub-auto` 是**池路由**（hub 内部把请求分给其它渠道），
//    不是真实渠道，无法独立实现 —— 那部分只能走依赖 hub 网关的桥接插件。

import { makeHubPlugin } from './src/aggregate.mjs'
import { astudioChannel } from './src/astudio.mjs'
import { accioChannel } from './src/accio.mjs'
import { lobsteraiChannel } from './src/lobsterai.mjs'
import { magicrewChannel, magicrewIntlChannel } from './src/magicrew.mjs'
import { autoclawChannel, autoclawCnChannel } from './src/autoclaw.mjs'
import { todayChannel } from './src/today.mjs'
import { todayIntlChannel } from './src/today-intl.mjs'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/**
 * ⚠️ 这张按需加载表**不决定是否随包**；是否进 npm 包只看 package.json 的 files。
 * 当前 qiniu / loomy / monkeycode / marvis / qwenwork-intl 随包；baizhi / lingxi / doubaowork / dola
 * 不在 files 中。Marvis 虽随包，但新域名与 QQ/微信 app id 待 maintainer 确认，
 * 所以它的社区 registry 登记单独走一条 PR。
 *
 * 本机源码里有对应文件就正常加载；发布包里没有（package.json 的 files 未列），
 * 这里静默跳过 —— magpie 把每个函数导出都当供应商，未过审的渠道混进发布包
 * 就是「装一次出现十条」。
 */
const here = dirname(fileURLToPath(import.meta.url))
const lazy = {}
for (const name of ['lingxi', 'marvis', 'marvis-private', 'doubaowork', 'dola', 'qiniu', 'loomy', 'monkeycode', 'baizhi', 'qwenwork-intl', 'coze', 'quwork', 'doubao', 'modelscope', 'codely']) {
  const file = join(here, 'src', `${name}.mjs`)
  if (existsSync(file)) {
    try {
      lazy[name] = await import(`./src/${name}.mjs`)
    } catch { /* 加载失败按不存在处理 */ }
  }
}

export const HubAStudioPlugin = makeHubPlugin(astudioChannel)
export const HubAccioPlugin = makeHubPlugin(accioChannel)
export const HubLobsterAIPlugin = makeHubPlugin(lobsteraiChannel)
export const HubMagicrewPlugin = makeHubPlugin(magicrewChannel)
export const HubMagicrewIntlPlugin = makeHubPlugin(magicrewIntlChannel)
// 按需渠道：有才导出
export const HubLingxiPlugin = lazy.lingxi ? makeHubPlugin(lazy.lingxi.lingxiChannel) : undefined
// 公开 marvis：随包发售；新域名与 QQ/微信 app id 待 maintainer 确认，
// 因此 registry 登记单独一条 PR（文件不在时导出 undefined）。
export const HubMarvisPlugin = lazy.marvis ? makeHubPlugin(lazy.marvis.marvisChannel) : undefined
// 私有 marvis：本机薄壳，不随包；同一份实现，只换 id 与显示名
export const HubMarvisPrivatePlugin = lazy['marvis-private'] ? makeHubPlugin(lazy['marvis-private'].marvisPrivateChannel) : undefined
export const HubDoubaoWorkPlugin = lazy.doubaowork ? makeHubPlugin(lazy.doubaowork.doubaoworkChannel) : undefined
export const HubDolaPlugin = lazy.dola ? makeHubPlugin(lazy.dola.dolaChannel) : undefined
export const HubQiniuPlugin = lazy.qiniu ? makeHubPlugin(lazy.qiniu.qiniuChannel) : undefined
export const HubLoomyPlugin = lazy.loomy ? makeHubPlugin(lazy.loomy.loomyChannel) : undefined
export const HubMonkeycodePlugin = lazy.monkeycode ? makeHubPlugin(lazy.monkeycode.monkeycodeChannel) : undefined
export const HubMonkeycodeIntlPlugin = lazy.monkeycode ? makeHubPlugin(lazy.monkeycode.monkeycodeIntlChannel) : undefined
// 同一渠道的两个站点（国际 / 国内），命名跟 registry 的 opencode-autoclaw-auth 对齐
export const HubAutoclawPlugin = makeHubPlugin(autoclawChannel)
export const HubAutoclawCnPlugin = makeHubPlugin(autoclawCnChannel)
export const HubBaizhiPlugin = lazy.baizhi ? makeHubPlugin(lazy.baizhi.baizhiChannel) : undefined
export const HubQwenworkIntlPlugin = lazy['qwenwork-intl'] ? makeHubPlugin(lazy['qwenwork-intl'].qwenworkIntlChannel) : undefined
// 上面这条是千问办公（国际版），随包发售；文件不在时导出 undefined。
// QuWork（quwork.cn）：浏览器登录读会话、sk- token 推理、积分查询；provider id hub-quwork
export const HubQuworkPlugin = lazy.quwork ? makeHubPlugin(lazy.quwork.quworkChannel) : undefined
// 豆包（Doubao，字节跳动）：粘贴会话 Cookie；目录/对话/额度/签到；provider id hub-doubao
export const HubDoubaoPlugin = lazy.doubao ? makeHubPlugin(lazy.doubao.doubaoChannel) : undefined
// ModelScope（魔搭，阿里）：粘贴 ms- Key；OpenAI 兼容推理、魔粒余额；provider id hub-modelscope
export const HubModelscopePlugin = lazy.modelscope ? makeHubPlugin(lazy.modelscope.modelscopeChannel) : undefined
// Codely（团结引擎）：设备码登录；积分按桶；换发 sk- 键签名推理；provider id hub-codely
export const HubCodelyPlugin = lazy.codely ? makeHubPlugin(lazy.codely.codelyChannel) : undefined
// Today 国内 / 国际（cookie 型，随包发布）：两站账号/Cookie/配额独立，两条供应商
export const HubTodayPlugin = makeHubPlugin(todayChannel)
export const HubTodayIntlPlugin = makeHubPlugin(todayIntlChannel)
// 扣子 Coze（设备码登录 + 官方 CLI clientId）；providerId 裸写 `coze`（渠道自己声明）
export const HubCozePlugin = lazy.coze ? makeHubPlugin(lazy.coze.cozeChannel) : undefined
/** provider id → 插件函数（测试用；**对象**导出不会被 magpie 当插件）。 */
export const HUB_PLUGINS = {
  HubAStudioPlugin,
  HubAccioPlugin,
  HubLobsterAIPlugin,
  HubMagicrewPlugin,
  HubMagicrewIntlPlugin,
  ...(HubLingxiPlugin === undefined ? {} : { HubLingxiPlugin }),
  ...(HubMarvisPlugin === undefined ? {} : { HubMarvisPlugin }),
  ...(HubMarvisPrivatePlugin === undefined ? {} : { HubMarvisPrivatePlugin }),
  ...(HubDoubaoWorkPlugin === undefined ? {} : { HubDoubaoWorkPlugin }),
  ...(HubDolaPlugin === undefined ? {} : { HubDolaPlugin }),
  ...(HubQiniuPlugin === undefined ? {} : { HubQiniuPlugin }),
  ...(HubLoomyPlugin === undefined ? {} : { HubLoomyPlugin }),
  ...(HubMonkeycodePlugin === undefined ? {} : { HubMonkeycodePlugin }),
  ...(HubMonkeycodeIntlPlugin === undefined ? {} : { HubMonkeycodeIntlPlugin }),
  HubAutoclawPlugin,
  HubAutoclawCnPlugin,
  HubTodayPlugin,
  HubTodayIntlPlugin,
  ...(HubBaizhiPlugin === undefined ? {} : { HubBaizhiPlugin }),
  ...(HubQwenworkIntlPlugin === undefined ? {} : { HubQwenworkIntlPlugin }),
  ...(HubCozePlugin === undefined ? {} : { HubCozePlugin }),
  ...(HubQuworkPlugin === undefined ? {} : { HubQuworkPlugin }),
  ...(HubDoubaoPlugin === undefined ? {} : { HubDoubaoPlugin }),
  ...(HubModelscopePlugin === undefined ? {} : { HubModelscopePlugin }),
  ...(HubCodelyPlugin === undefined ? {} : { HubCodelyPlugin }),
}

// ⚠️ 只导出**数组/对象**这类非函数值（测试用）。函数导出 = 一个供应商，别乱加。
export { REGISTERED_CHANNELS, PROVIDER_IDS, DEFAULT_PROVIDER_IDS } from './src/aggregate.mjs'
