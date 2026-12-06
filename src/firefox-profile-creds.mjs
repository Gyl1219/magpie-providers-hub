// 从用户日常 Firefox profile 的 localStorage 读登录态（handoff 用）。
//
// ═══ 为什么需要它（2026-12-07）══════════════════════════════════════════
// ①′「用上面选定的浏览器走 Google 登录」打开的是用户**日常 profile 的 FF**
// （同一窗口新标签页），登录态存在那个 profile 的 localStorage 里；插件自己
// 拉起的窗口是**另一个临时 profile**，两边 localStorage/cookie 不共享，
// 所以插件永远读不到 —— 用户会看到「已打开登录页…但没反应」。
//
// 这里直接从用户日常 FF profile 的 storage sqlite 读（只读）：
//   <profile>/storage/default/https+++<host>/ls/data.sqlite
// Firefox 的 localStorage 格式：key 为 UTF-16LE BLOB，value 为 UTF-8 BLOB。
// ⚠ 先复制 sqlite(+wal/shm) 到临时目录再读，绝不写原文件、不锁用户浏览器。
//
// 已知 key（新老两套）：
//   旧: MAGIC:user:authorization / MAGIC:user:organizationCode / MAGIC:user:userInfo
//   新: user:authorization / user:organizationCode / user:userInfo（Lighthouse 前端）
// 值可能是裸字符串，也可能是 JSON `{key,value}`（新版是后者）。

import { existsSync, readFileSync, readdirSync, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Firefox 配置根目录（只读用；按平台；兼容宿主环境变量被裁剪的情况）。 */
function firefoxRoot() {
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE
      || (process.env.HOMEDRIVE && process.env.HOMEPATH ? process.env.HOMEDRIVE + process.env.HOMEPATH : '')
      || process.env.HOME
      || ''
    const appData = process.env.APPDATA || (home ? join(home, 'AppData', 'Roaming') : '')
    return join(appData, 'Mozilla', 'Firefox')
  }
  if (process.platform === 'darwin') return join(process.env.HOME || '', 'Library', 'Application Support', 'Firefox')
  return join(process.env.HOME || '', '.mozilla', 'firefox')
}

/** 列出本机 Firefox profile 目录（profiles.ini + Profiles 目录扫描）。 */
export function listFirefoxProfiles() {
  const root = firefoxRoot()
  const out = []
  try {
    const text = readFileSync(join(root, 'profiles.ini'), 'utf8')
    let section = ''
    for (const line of text.split(/\r?\n/)) {
      const sec = line.match(/^\[(.+)\]$/)
      if (sec) { section = sec[1]; continue }
      const kv = line.match(/^([^=]+)=(.*)$/)
      if (!kv) continue
      if (/^Profile/i.test(section) && kv[1].trim() === 'Path') {
        const v = kv[2].trim()
        out.push(/^[A-Za-z]:|^\//.test(v) ? v : join(root, v))
      }
    }
  } catch { /* ignore */ }
  try {
    for (const name of readdirSync(join(root, 'Profiles'))) {
      const p = join(root, 'Profiles', name)
      try { if (statSync(p).isDirectory()) out.push(p) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return [...new Set(out)]
}

/** Firefox 的 origin 目录名：https+++host（端口用 + 分隔）。 */
function originDirNames(hostname) {
  const h = String(hostname).toLowerCase()
  return [`https+++${h}`, `https+++${h.replace(/:/g, '+')}`, `http+++${h}`, `http+++${h.replace(/:/g, '+')}`]
}

/** 用当前运行时打开 sqlite（bun:sqlite 或 node:sqlite）。只读副本。 */
async function queryData(dbPath) {
  if (typeof Bun !== 'undefined') {
    const { Database } = await import('bun:sqlite')
    const db = new Database(dbPath, { readonly: true })
    try { return db.query('SELECT key, value FROM data').all() } finally { try { db.close() } catch { /* ignore */ } }
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare('SELECT key, value FROM data').all() } finally { try { db.close() } catch { /* ignore */ } }
}

function bytesToBuffer(v) {
  if (v == null) return Buffer.alloc(0)
  if (Buffer.isBuffer(v)) return v
  if (v instanceof Uint8Array) return Buffer.from(v)
  return Buffer.from(String(v), 'binary')
}

/** key 列：不同运行时返回 string（已解码）或 UTF-16LE BLOB；value 列是 UTF-8 BLOB。 */
function decodeKey(k) {
  if (typeof k === 'string') return k
  const b = bytesToBuffer(k)
  try { return b.toString('utf16le') } catch { return b.toString('utf8') }
}
function decodeValue(v) {
  return bytesToBuffer(v).toString('utf8')
}

/** value 可能是裸字符串，也可能是 JSON `{key,value}`。 */
function unwrapValue(raw) {
  const s = String(raw ?? '')
  if (!s) return ''
  try {
    const o = JSON.parse(s)
    if (o && typeof o === 'object') return o.value == null ? '' : (typeof o.value === 'string' ? o.value : JSON.stringify(o.value))
  } catch { /* 裸字符串 */ }
  return s
}
function unwrapObject(raw) {
  const s = String(raw ?? '')
  if (!s) return null
  try {
    const o = JSON.parse(s)
    if (o && typeof o === 'object') return (o.value && typeof o.value === 'object') ? o.value : o
  } catch { /* ignore */ }
  return null
}

/**
 * 从用户日常 Firefox profile 读取某个站点的登录凭据。
 * @param {string} hostname  站点主机名（如 www.magicrew.ai）
 * @returns {Promise<{jwt:string, org:string, name:string, profile:string}|null>}
 */
export async function readCredsFromFirefoxProfile(hostname) {
  for (const profile of listFirefoxProfiles()) {
    for (const origin of originDirNames(hostname)) {
      const lsDir = join(profile, 'storage', 'default', origin, 'ls')
      const dbFile = join(lsDir, 'data.sqlite')
      if (!existsSync(dbFile)) continue
      const tmp = mkdtempSync(join(tmpdir(), 'ffls-'))
      try {
        for (const f of ['data.sqlite', 'data.sqlite-wal', 'data.sqlite-shm']) {
          const src = join(lsDir, f)
          if (existsSync(src)) copyFileSync(src, join(tmp, f))
        }
        const rows = await queryData(join(tmp, 'data.sqlite'))
        const map = new Map()
        for (const row of rows) map.set(decodeKey(row.key), decodeValue(row.value))
        const pick = (...keys) => {
          for (const k of keys) {
            if (!map.has(k)) continue
            const v = unwrapValue(map.get(k))
            if (v) return v
          }
          return ''
        }
        const obj = (...keys) => {
          for (const k of keys) {
            if (!map.has(k)) continue
            const o = unwrapObject(map.get(k))
            if (o) return o
          }
          return null
        }
        const jwt = pick('MAGIC:user:authorization', 'user:authorization')
        const org = pick('MAGIC:user:organizationCode', 'user:organizationCode')
        if (jwt.startsWith('eyJ') && org) {
          const ui = obj('MAGIC:user:userInfo', 'user:userInfo') || {}
          const name = String(ui.phone || ui.email || ui.nickname || ui.real_name || '')
          return { jwt, org, name, profile }
        }
      } catch { /* 文件被锁/格式不符 —— 下一轮再试 */ }
      finally { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }
  return null
}