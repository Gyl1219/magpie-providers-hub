// local-uskey.mjs — Marvis uskey 纯 JS 实现（与 uskey_local.py 逐字节一致）
//
// 算法来自 MiraiHub（MIT, Copyright (c) 2026 HanHan666666）。
// 逐字节对拍：同一组 (qimei36, bus_info, dev18, rnd8, blob, head8, nowMs, anchorSec)
// 下与 `uskey_local.mint_uskey()` 输出完全相同（504 字符），已验证。
//
// 为什么要有它：原先每个请求都要 POST 到本机出票桥现算，一次往返 3~5ms；
// 本地签只要 <1ms。qimei36 按账号缓存后就不必再问服务了。
import { createCipheriv } from "node:crypto";
import { createHash, randomBytes } from "node:crypto";

const K_AES = Buffer.from("b3641ea93bf54cf4338bcd6c20121641", "hex");
const K_TEA = Buffer.from("b3641ea93bf54cf4338bcd6c20164178", "hex");
const C_CONST = Buffer.from("b3641e533bf54534358bcd6520111645", "hex");

const ALPHA = "CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/";
const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const REV = {};
for (let i = 0; i < 64; i++) REV[STD[i]] = ALPHA[i];

const DELTA = 0x9e3779b9;

const TLV_HEX =
  "013e0000045900103057494e3036593036444b5631495551000a312e36302e33342e313000073738303032353500120123456789abcdef012345673000deadbeef001050ff06148d833a5e72813bad5ee9ba8200000003000001a1e9f0847c000f179492450109739ef1cc1bc86f31d0000867a9ff9fb81ae1170007352e312e342e320000000f4d61727669734167656e742e65786500120123456789abcdef012345673000deadbeef0000000954582047616d696e670000000200717b2231223a31392c223130223a302c223131223a302c223132223a302c223133223a302c223134223a22222c223135223a302c2232223a313739343932343530312c2233223a332c2234223a312c2235223a302c2236223a302c2237223a302c2238223a224d61727669732e657865227d0010d41d8cd98f00b204e9800998ecf8427e";

const TLV_TEMPLATE = Buffer.from(TLV_HEX, "hex");

const OFF_LEN = 0;
const OFF_BUSID = 8;
const OFF_QIMEI1 = 47;
const OFF_MD5 = 67;
const OFF_MS = 87;
const OFF_BLOB = 97;
const OFF_RND = 114;
const OFF_QIMEI2 = 152;
const OFF_JSON = 189;
const JSON_BYTES = 113;

const BUSID = "0WIN06Y06DKV1IUQ";
const WEEK_EXE = "Marvis.exe";
const STREAM_FLAG = 0x5a;

// ---------- TEA ----------
function teaEncryptBlock(w0, w1, k) {
  let s = DELTA >>> 0;
  for (let i = 0; i < 16; i++) {
    w0 = (w0 + ((((w1 << 4) >>> 0) + k[0]) ^ ((w1 + s) >>> 0) ^ (((w1 >>> 5) + k[1]) >>> 0))) >>> 0;
    w1 = (w1 + ((((w0 << 4) >>> 0) + k[2]) ^ ((w0 + s) >>> 0) ^ (((w0 >>> 5) + k[3]) >>> 0))) >>> 0;
    s = (s + DELTA) >>> 0;
  }
  return [w0 >>> 0, w1 >>> 0];
}

function teaBlock(block8, key) {
  const k = [key.readUInt32BE(0), key.readUInt32BE(4), key.readUInt32BE(8), key.readUInt32BE(12)];
  const [w0, w1] = teaEncryptBlock(block8.readUInt32BE(0), block8.readUInt32BE(4), k);
  const out = Buffer.alloc(8);
  out.writeUInt32BE(w0 >>> 0, 0);
  out.writeUInt32BE(w1 >>> 0, 4);
  return out;
}

function xorBuf(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i % b.length];
  return out;
}

function teaDualfeedback(data, key = K_TEA) {
  if (data.length % 8) throw new Error(`tea_dualfeedback 需 8 字节对齐: ${data.length}`);
  const out = Buffer.alloc(data.length);
  let sPrev = Buffer.alloc(8);
  let cPrev = Buffer.alloc(8);
  for (let i = 0; i < data.length; i += 8) {
    const chunk = data.subarray(i, i + 8);
    const s = xorBuf(chunk, cPrev);
    const c = xorBuf(teaBlock(s, key), sPrev);
    c.copy(out, i);
    sPrev = s;
    cPrev = c;
  }
  return out;
}

// ---------- 工具 ----------
function bcdSeconds(sec) {
  const s = String(Math.trunc(sec)).padStart(10, "0");
  if (s.length !== 10) throw new Error(`秒数必须是 10 位: ${sec}`);
  const out = Buffer.alloc(5);
  for (let i = 0; i < 10; i += 2) out[i / 2] = (parseInt(s[i], 10) << 4) | parseInt(s[i + 1], 10);
  return out;
}

function buildWeekJson(sec, count = 19, exe = WEEK_EXE) {
  const text = `{"1":${String(count).padStart(2, "0")},"10":0,"11":0,"12":0,"13":0,"14":"","15":0,` +
               `"2":${Math.trunc(sec)},"3":3,"4":1,"5":0,"6":0,"7":0,"8":"${exe}"}`;
  const out = Buffer.from(text, "utf8");
  if (out.length !== JSON_BYTES) throw new Error(`周计数 JSON 必须 ${JSON_BYTES} 字节，实际 ${out.length}`);
  return out;
}

function b64CustomEncode(raw) {
  const std = raw.toString("base64");
  let out = "";
  for (const ch of std) out += REV[ch] ?? ch;
  return out;
}

// ---------- 构造 ----------
export function buildTlv(busInfo, qimei36, { nowMs, rnd8, blob, weekCount = 19, anchorSec } = {}) {
  const qb = Buffer.from(qimei36, "hex");
  if (qb.length !== 18) throw new Error(`qimei36 必须是 36 个 hex 字符: ${qimei36}`);
  const ts = nowMs ?? Date.now();
  const sec = anchorSec ?? Math.floor(ts / 1000);

  const tlv = Buffer.from(TLV_TEMPLATE); // 320
  tlv.writeUInt16BE(320 - 2, OFF_LEN);
  Buffer.from(BUSID, "ascii").copy(tlv, OFF_BUSID, 0, 16);
  qb.copy(tlv, OFF_QIMEI1);
  qb.copy(tlv, OFF_QIMEI2);
  createHash("md5").update(String(busInfo), "utf8").digest().copy(tlv, OFF_MD5);
  tlv.writeBigUInt64BE(BigInt(ts), OFF_MS);
  const bl = blob ?? Buffer.concat([bcdSeconds(sec), randomBytes(10)]);
  bl.copy(tlv, OFF_BLOB, 0, 15);
  (rnd8 ?? randomBytes(8)).copy(tlv, OFF_RND, 0, 8);
  buildWeekJson(sec, weekCount).copy(tlv, OFF_JSON);
  return tlv;
}

export function buildStream(tlv, { head8, flag } = {}) {
  if (tlv.length !== 320) throw new Error(`TLV 必须 320 字节，收到 ${tlv.length}`);
  const head = Buffer.from(head8 ?? randomBytes(8));
  head[0] = (head[0] & 0xf8) | 0x06;
  return Buffer.concat([head, Buffer.from([flag ?? STREAM_FLAG]), tlv, Buffer.alloc(7)]);
}

export function buildPayload(stream, dev18) {
  if (dev18.length !== 18) throw new Error(`dev18 必须 18 字节，收到 ${dev18.length}`);
  const raw = teaDualfeedback(stream);
  const ks = xorBuf(dev18.subarray(2, 18), C_CONST);
  const out = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ ks[i % 16];
  return out;
}

export function mintUskey(qimei36, busInfo, opts = {}) {
  const dev18 = opts.dev18 ?? randomBytes(18);
  if (dev18.length !== 18) throw new Error("dev18 必须 18 字节");
  const tlv = buildTlv(busInfo, qimei36, opts);
  const stream = buildStream(tlv, { head8: opts.head8 ?? opts.rnd8, flag: opts.flag });
  const payload = buildPayload(stream, dev18);
  const cipher = createCipheriv("aes-128-cbc", K_AES, K_AES);
  const enc = Buffer.concat([cipher.update(payload), cipher.final()]);
  const header = Buffer.concat([Buffer.from("030057040111", "hex"), dev18]);
  const out = b64CustomEncode(Buffer.concat([header, enc]));
  if (out.length !== 504) throw new Error(`uskey 必须 504 字符，实际 ${out.length}`);
  return out;
}

// ---------- 自检：固定输入，应与 Python 完全一致 ----------
export function selftest() {
  const qimei = "ae4d11adae8bf584ed1aed8730001911ac06";
  const busInfo = "marvisAgentTag=main&marvisConversationID=11111111-1111-1111-1111-111111111111&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222&marvisScene=agent_chat&model=main-auto&nonce=33333333-3333-3333-3333-333333333333&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1";
  const dev18 = Buffer.from("00112233445566778899aabbccddeeff0011", "hex");
  const rnd8 = Buffer.from("0102030405060708", "hex");
  const blob = Buffer.from("179492450109739ef1cc1bc86f3100", "hex").subarray(0, 15);
  return mintUskey(qimei, busInfo, { nowMs: 1794924501000, dev18, rnd8, blob, anchorSec: 1794924501 });
}
