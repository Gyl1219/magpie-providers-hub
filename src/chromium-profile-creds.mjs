// 从用户日常 Chromium 系浏览器（Edge/Chrome/Brave/Chromium）的 profile 读登录态。
//
// ═══ 与 Firefox 的差别 ═══════════════════════════════════════════
// Chromium 的 localStorage 存在 LevelDB（`Local Storage/leveldb/`）：
//   · `.log`  WAL（未压缩，最近写入都在这里 —— handoff 刚登录正好落这里）
//   · `.ldb`  SSTable（可能 snappy 压缩；旧数据被压实后在这里）
// key 形如 `_https://www.magicrew.ai\x00\x01MAGIC:user:authorization`
// value 首字节是编码标记：0 = UTF-16LE，1 = Latin-1，其后是内容。
//
// 这里实现：WAL 记录解析（完整）+ `.ldb`/其它文件的**裸字节兜底扫描**
// （对未压缩块有效；压缩块读不到就算了，下一轮/下次登录还会在 WAL 里）。
// 只读：先把文件复制到临时目录再读，绝不写、不锁用户浏览器。
//
// ⚠ 目前 best-effort：最近一次登录一定能读到（WAL），陈年旧数据可能读不到。

import { existsSync, readdirSync, readFileSync, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOSTS = {
  edge: ['Microsoft', 'Edge'],
  chrome: ['Google', 'Chrome'],
  brave: ['BraveSoftware', 'Brave-Browser'],
  chromium: ['Chromium'],
}

function localAppData() {
  const home = process.env.USERPROFILE
    || (process.env.HOMEDRIVE && process.env.HOMEPATH ? process.env.HOMEDRIVE + process.env.HOMEPATH : '')
    || process.env.HOME || ''
  return process.env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : '')
}

/** 本机所有 Chromium 系浏览器的 Local Storage leveldb 目录。 */
export function listChromiumLevelDbDirs() {
  const root = localAppData()
  const out = []
  for (const parts of Object.values(HOSTS)) {
    const userData = join(root, ...parts, 'User Data')
    if (!existsSync(userData)) continue
    let profiles = []
    try { profiles = readdirSync(userData).filter((n) => n === 'Default' || /^Profile \d+$/.test(n)) } catch { continue }
    for (const p of profiles) {
      const d = join(userData, p, 'Local Storage', 'leveldb')
      try { if (statSync(d).isDirectory()) out.push(d) } catch { /* ignore */ }
    }
  }
  return out
}

// ── LevelDB WAL（.log）解析 ─────────────────────────────────────
const BLOCK = 32768

function readVarint(b, st) {
  let res = 0, shift = 0, p = st.p
  for (;;) {
    if (p >= b.length) throw new Error('varint eof')
    const c = b[p++]
    res |= (c & 0x7f) << shift
    if (!(c & 0x80)) break
    shift += 7
    if (shift > 35) throw new Error('varint too long')
  }
  st.p = p
  return res >>> 0
}

/** 把 .log 拆成逻辑记录（跨 block 拼接）。 */
function logRecords(buf) {
  const out = []
  let pending = null
  for (let off = 0; off + 7 <= buf.length;) {
    const inBlock = off % BLOCK
    if (BLOCK - inBlock < 7) { off += BLOCK - inBlock; continue }
    const len = buf.readUInt16LE(off + 4)
    const type = buf[off + 6]
    const data = buf.subarray(off + 7, off + 7 + len)
    if (type === 1) out.push(Buffer.from(data))
    else if (type === 2) pending = Buffer.from(data)
    else if (type === 3) { if (pending) pending = Buffer.concat([pending, data]) }
    else if (type === 4) { if (pending) { out.push(Buffer.concat([pending, data])); pending = null } }
    off += 7 + len
  }
  return out
}

/** WriteBatch → [[key, value], ...] */
function batchEntries(b) {
  const entries = []
  if (b.length < 12) return entries
  const count = b.readUInt32LE(8)
  const st = { p: 12 }
  for (let i = 0; i < count; i++) {
    if (st.p >= b.length) break
    const t = b[st.p++]
    let klen
    try { klen = readVarint(b, st) } catch { break }
    const key = b.subarray(st.p, st.p + klen); st.p += klen
    if (t === 1) {
      let vlen
      try { vlen = readVarint(b, st) } catch { break }
      const val = b.subarray(st.p, st.p + vlen); st.p += vlen
      entries.push([key, val])
    }
  }
  return entries
}

/** 从 key 里解析出「站点 key 名」（`_<origin>\x00[\x00|\x01]<name>`）。 */
function localStorageKeyName(rawKey) {
  const s = rawKey.toString('latin1')
  const i = s.indexOf('\x00')
  if (i < 0) return null
  let rest = s.slice(i + 1)
  if (rest.startsWith('\x01') || rest.startsWith('\x00')) rest = rest.slice(1)
  return { origin: s.slice(0, i), name: rest }
}

/** Chromium 的 localStorage value：首字节 0=UTF-16LE，1=Latin-1。 */
function decodeValue(v) {
  if (!v || !v.length) return ''
  const enc = v[0]
  const body = v.subarray(1)
  if (enc === 0) return body.toString('utf16le')
  return body.toString('latin1')
}

/** 在任意二进制里裸扫 key（用于 .ldb 未压缩块 / 兜底）。 */
function scanRaw(buf) {
  const entries = []
  const needle = Buffer.from([0x00])
  let from = 0
  for (;;) {
    const i = buf.indexOf(needle, from)
    if (i < 0) break
    from = i + 1
    // 从 key 起点回退找 '_'（origin 以 _ 开头）
    let start = i
    while (start > 0 && buf[start] !== 0x5f && i - start < 200) start--
    if (buf[start] !== 0x5f) continue
    const key = buf.subarray(start, i)
    // 值紧跟：varint len + 内容（首字节编码 + 文本）
    const st = { p: i + 1 }
    try {
      const vlen = readVarint(buf, st)
      if (!vlen || vlen > 4096 || st.p + vlen > buf.length) continue
      entries.push([key, buf.subarray(st.p, st.p + vlen)])
    } catch { /* ignore */ }
  }
  return entries
}

/** 读一个 leveldb 目录里的全部键值（WAL 完整解析 + 其余文件裸扫）。 */
async function readLevelDbDir(dir) {
  const tmp = mkdtempSync(join(tmpdir(), 'chrome-ls-'))
  const entries = []
  try {
    let files = []
    try { files = readdirSync(dir) } catch { return entries }
    for (const f of files) {
      if (!/\.(log|ldb)$/.test(f)) continue
      const src = join(dir, f)
      const dst = join(tmp, f)
      try { copyFileSync(src, dst) } catch { continue }
      let buf
      try { buf = readFileSync(dst) } catch { continue }
      if (f.endsWith('.log')) {
        for (const rec of logRecords(buf)) entries.push(...batchEntries(rec))
      }
      entries.push(...scanRaw(buf))
    }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  return entries
}

function pickFromEntries(entries, hostname, keys) {
  const want = String(hostname).toLowerCase()
  const map = new Map()
  for (const [k, v] of entries) {
    const parsed = localStorageKeyName(k)
    if (!parsed) continue
    const origin = parsed.origin.toLowerCase()
    if (!origin.includes(want)) continue
    if (!keys.includes(parsed.name)) continue
    map.set(parsed.name, decodeValue(v))
  }
  return map
}

function unwrap(raw) {
  const s = String(raw ?? '')
  if (!s) return ''
  try {
    const o = JSON.parse(s)
    if (o && typeof o === 'object') return o.value == null ? '' : String(o.value)
  } catch { /* 裸字符串 */ }
  return s
}

function unwrapObj(raw) {
  const s = String(raw ?? '')
  if (!s) return null
  try {
    const o = JSON.parse(s)
    if (o && typeof o === 'object') return (o.value && typeof o.value === 'object') ? o.value : o
  } catch { /* ignore */ }
  return null
}

/**
 * 从用户日常 Chromium 系浏览器的 localStorage 读某个站点的登录凭据。
 * @param {string} hostname
 * @returns {{jwt:string, org:string, name:string, dir:string}|null}
 */
export async function readCredsFromChromiumProfile(hostname) {
  const keys = ['MAGIC:user:authorization', 'user:authorization', 'MAGIC:user:organizationCode', 'user:organizationCode', 'MAGIC:user:userInfo', 'user:userInfo']
  for (const dir of listChromiumLevelDbDirs()) {
    const entries = await readLevelDbDir(dir)
    if (!entries.length) continue
    const map = pickFromEntries(entries, hostname, keys)
    const pick = (...names) => { for (const n of names) { const v = unwrap(map.get(n)); if (v) return v } return '' }
    const jwt = pick('MAGIC:user:authorization', 'user:authorization')
    const org = pick('MAGIC:user:organizationCode', 'user:organizationCode')
    if (jwt.startsWith('eyJ') && org) {
      const uiRaw = map.get('MAGIC:user:userInfo') ?? map.get('user:userInfo')
      const ui = unwrapObj(uiRaw) || {}
      const name = String(ui.phone || ui.email || ui.nickname || ui.real_name || '')
      return { jwt, org, name, dir }
    }
  }
  return null
}