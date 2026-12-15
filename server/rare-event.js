'use strict';
// 加密稀有道具事件(13 文档):可验证的稀有刷新 + 跨缸复算承认
// 核心:seed = sha256(salt|tankId|epoch|count|trajDigest) —— 确定性派生,
// 任何持有同一组输入(经签名广播)的鱼缸可独立复算 → 复算一致+签名对才承认加分。
const crypto = require('crypto');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// 轨迹摘要:在线玩家量化位置(64px 格)按地址排序拼接 → sha256
// 量化保证不同缸/不同时刻的浮点噪声不影响摘要;排序保证集合语义
function trajDigest(players) {
  const cells = players.map((p) => `${Math.floor(p.x / 64)},${Math.floor(p.y / 64)}@${p.addr}`).sort();
  return sha(cells.join('|'));
}

// epoch 种子:任何缸拿同输入可复算
function computeEpoch(salt, tankId, epoch, count, digest) {
  return sha(`${salt}|${tankId}|${epoch}|${count}|${digest}`);
}

// 种子→25% 判定(前 8 hex 取模 100,与刷新概率解耦于平台数值精度)
function rollRare(seed, chancePct) {
  return parseInt(seed.slice(0, 8), 16) % 100 < chancePct;
}

// 种子→刷新位置(确定性,世界坐标)
function spawnPos(seed, width, height) {
  const a = parseInt(seed.slice(8, 16), 16);
  const b = parseInt(seed.slice(16, 24), 16);
  const m = 60;
  return {
    x: m + (a % Math.max(1, width - m * 2)),
    y: m + (b % Math.max(1, height - m * 2)),
  };
}

// 事件签名/验签(HMAC,与联邦认证同根:salt 即 FED_SECRET 派生)
function signEvent(secret, ev) {
  const { sig, ...rest } = ev;
  return crypto.createHmac('sha256', secret).update(canonical(rest)).digest('hex');
}
function verifyEvent(secret, ev) {
  if (!ev || typeof ev.sig !== 'string') return false;
  const want = signEvent(secret, ev);
  if (want.length !== ev.sig.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ ev.sig.charCodeAt(i);
  return d === 0;
}
// 规范序列化:键排序,验签与签名共用同一字节序
function canonical(obj) {
  return JSON.stringify(obj, Object.keys(obj).sort());
}

// 跨缸承认:复算种子→roll 与声称一致 + 验签,才承认
function acknowledge(secret, salts, ev) {
  if (!verifyEvent(secret, ev)) return { ok: false, reason: 'bad_sig' };
  return checkSeed(salts, ev);
}
// 种子/roll 一致性校验(不含验签):psig 与 HMAC 两条验签路径共用
function checkSeed(salts, ev) {
  const list = Array.isArray(salts) ? salts : [salts];
  for (const salt of list) {
    const seed = computeEpoch(salt, ev.tankId, ev.epoch, ev.count, ev.digest);
    if (seed !== ev.seed) continue;
    if (rollRare(seed, ev.chancePct) !== !!ev.spawned) return { ok: false, reason: 'roll_mismatch' };
    return { ok: true };
  }
  return { ok: false, reason: 'seed_mismatch' };
}

module.exports = { trajDigest, computeEpoch, rollRare, spawnPos, signEvent, verifyEvent, acknowledge, checkSeed, canonical };