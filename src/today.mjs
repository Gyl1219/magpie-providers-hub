// Today 国内版渠道（todayai.cn）→ 供应商 hub-today。
// 协议与实现见 ./today-shared.mjs（国内/国际共用，仅站点常量不同）。
import { TODAY, makeTodayChannel } from './today-shared.mjs'

export const todayChannel = makeTodayChannel(TODAY)
