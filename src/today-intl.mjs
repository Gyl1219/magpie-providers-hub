// Today 国际版渠道（today.ai）→ 供应商 hub-today-intl。
// 协议与实现见 ./today-shared.mjs（账号/Cookie/配额与国内站完全独立，故拆成两条供应商）。
import { TODAY_INTL, makeTodayChannel } from './today-shared.mjs'

export const todayIntlChannel = makeTodayChannel(TODAY_INTL)
