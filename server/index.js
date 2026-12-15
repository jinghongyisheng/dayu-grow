'use strict';
// 服务器入口:HTTP(静态客户端+stats) + ws(游戏协议) + 定时 tick + 持久化。
// 单进程多职责(照 01 文档 §1 分层,Phase 1 不分片)。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const { loadConfig } = require('./config');
const { AuditChain } = require('./audit');
const { Store } = require('./store');
const identity = require('./identity');
const crypto = require('crypto');
const { World } = require('./world');
const { ChainOps } = require('./chain');
const { Fed, loadOrCreateKey, signP256, verifyP256 } = require('./fed');
const rareFx = require('./rare-event');
const { Npc } = require('./npc');
const { Quests } = require('./quests');

const cfg = loadConfig();
// 多实例 dev 覆盖:数据目录/端口/联邦身份(peers 逗号分隔)
const DATA = process.env.DAYU_DATA_DIR || path.join(__dirname, '..', 'data');
const CLIENT = path.join(__dirname, '..', 'client');
const PORT = Number(process.env.DAYU_PORT || cfg.net.port);
const FED_ID = process.env.DAYU_FED_ID || (cfg.fed && cfg.fed.id) || 'tank-1';
const FED_PEERS = (process.env.DAYU_FED_PEERS !== undefined
  ? process.env.DAYU_FED_PEERS
  : (cfg.fed && cfg.fed.peers || []).join(',')
).split(',').map((s) => s.trim()).filter(Boolean);
// 缸间认证与角色(12 文档 §3/§4):secret 空=认证关闭;role mesh/hub/spoke
const FED_SECRET = process.env.DAYU_FED_SECRET || (cfg.fed && cfg.fed.secret) || '';
const FED_ROLE = process.env.DAYU_FED_ROLE || (cfg.fed && cfg.fed.role) || 'mesh';
// 加密稀有(13 文档):种子派生盐(跨缸共享才能复算)与事件签名键(HMAC,与联邦认证同根)
const RARE_SALT = process.env.RARE_SALT || FED_SECRET || 'dayu-rare-salt-dev';
// salt 轮换(13 文档 §6):RARE_SALT_PREV=上一代盐;过渡期承认新旧双盐都认
const RARE_SALT_PREV = process.env.RARE_SALT_PREV || '';
const RARE_SALTS = RARE_SALT_PREV ? [RARE_SALT, RARE_SALT_PREV] : [RARE_SALT];
// 池塘出口:本塘公网地址(状态发布/换塘面板用;空=未发布)
const PUBLIC_URL = process.env.DAYU_PUBLIC_URL || (cfg.fed && cfg.fed.publicUrl) || '';
// 非对称密钥(12 文档 §9.2):每缸 P-256 密钥对持久化;pins 可固定 peer 公钥(防 TOFU 换钥)
const tankKey = loadOrCreateKey(path.join(DATA, 'tank-key.json'));
const FED_PINS = (cfg.fed && cfg.fed.pins) || {};
const keyCache = new Map(); // tankId -> pubB64(TOFU 缓存)
async function resolvePub(tankId) {
  if (tankId === FED_ID) return tankKey.pubB64;
  if (FED_PINS[tankId]) return FED_PINS[tankId];
  if (keyCache.has(tankId)) return keyCache.get(tankId);
  for (const p of fed.peers) {
    try {
      const j = await fetch(p.url + '/fed/status').then((r) => r.json());
      if (!j.id) continue;
      const old = keyCache.get(j.id);
      if (old && old !== (j.pub || null)) console.warn(`[fed] ${j.id} 公钥变更(未 pin 时接受新钥,建议 pin): ${old.slice(0, 8)}… → ${(j.pub || '').slice(0, 8)}…`);
      keyCache.set(j.id, j.pub || null);
      if (j.id === tankId) return j.pub || null;
    } catch {}
  }
  return null;
}
const FED_SIGN_SECRET = FED_SECRET || 'dayu-fed-sign-dev';

const audit = new AuditChain(path.join(DATA, 'value-audit.jsonl'));
// 全局榜(12 文档 §9.3):审计链地址源 + 批量 balanceOf + 60s 缓存;链离线服务陈旧缓存
const GLB_CACHE = { at: 0, stale: true, top: [], total: 0 };
async function refreshGlobalLb() {
  try {
    const lines = fs.readFileSync(path.join(DATA, 'value-audit.jsonl'), 'utf8').split('\n').filter(Boolean);
    const seen = new Map(); // addr -> 最后 seq(取最近活跃地址源)
    for (const l of lines) { try { const e = JSON.parse(l); if (e.addr) seen.set(e.addr, e.seq || 0); } catch {} }
    const addrs = [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 400).map((x) => x[0]);
    const vals = [];
    for (let i = 0; i < addrs.length; i += 25) {
      const chunk = addrs.slice(i, i + 25);
      const rs = await Promise.all(chunk.map((a) => chain.balanceOf(a).catch(() => null)));
      chunk.forEach((a, j) => { if (rs[j] !== null) vals.push({ addr: a, value: rs[j] }); });
    }
    vals.sort((a, b) => b.value - a.value);
    GLB_CACHE.at = Date.now(); GLB_CACHE.stale = false; GLB_CACHE.top = vals.slice(0, 20); GLB_CACHE.total = vals.length;
  } catch { GLB_CACHE.stale = true; }
}
const store = new Store(DATA, 'world');
const donations = new Store(DATA, 'donations'); // 捐赠台账(原子写+备份)
let dLedger = donations.load() || { list: [] };
const donateRate = new Map(); // addr -> last ts(限流)
const chain = new ChainOps(audit);
setInterval(refreshGlobalLb, 60000); // 全局榜 60s 刷新(chain 定义后才能跑)
refreshGlobalLb();
const sessions = new Map(); // ws -> { addr, nonce, authed, nonceExp }

// ws 客户端地址 → 当前连接(重连替换)
const connByAddr = new Map();
const tradeOffers = new Map(); // 发起方 addr → {to, at}(账号交易邀约;2026-12-15)
const giftOffers = new Map(); // 发起方 addr → {to, pct, at}(割肉邀约;2026-12-15)

function sendTo(addr, msg) {
  const ws = connByAddr.get(addr);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function sendRoom(roomId, msg, excludeAddr) {
  const room = world.rooms.get(roomId);
  if (!room) return;
  for (const f of room.fish.values()) {
    if (!f.conn || f.addr === excludeAddr) continue;
    if (f.conn.readyState === 1) f.conn.send(JSON.stringify(msg));
  }
}

const world = new World(cfg, chain, sendRoom, sendTo, null);
const fed = new Fed(FED_ID, FED_PEERS, null, {
  secret: FED_SECRET, role: FED_ROLE, publicUrl: PUBLIC_URL,
  priority: Number(process.env.DAYU_FED_PRIORITY || (cfg.fed && cfg.fed.priority) || 100),
  hubMode: process.env.DAYU_FED_HUBMODE || (cfg.fed && cfg.fed.hubMode) || 'auto',
});
// 加密稀有归档(13 文档 §4):全缸记录——自己的+peer 承认的都进 data/tank-records.jsonl
const RECORDS = path.join(DATA, cfg.rare.recordsFile || 'tank-records.jsonl');
function appendRecord(rec) {
  try {
    // 轮转:>1MB 滚动一代(.1),归档文件不无限增长
    try { if (fs.statSync(RECORDS).size > 1 << 20) fs.renameSync(RECORDS, RECORDS + '.1'); } catch {}
    fs.appendFileSync(RECORDS, JSON.stringify(rec) + '\n');
  } catch (e) { console.warn('[rare] 归档写失败:', e.message); }
}
// 签名事件:广播 peers + 自己归档(事件体不含 sig 字段时补签)
function pushSignedEvent(ev) {
  const signed = { ...ev, sig: rareFx.signEvent(FED_SIGN_SECRET, ev), psig: signP256(tankKey, rareFx.canonical(ev)) };
  fed.pushEvent(signed);
  appendRecord(signed);
  return signed;
}
world.rareHook = (ev) => pushSignedEvent({ tankId: FED_ID, kind: 'rare-eat', spawned: true, chancePct: cfg.rare.chancePct, ...ev }); // 吃事件:钩子自带 rareMeta(epoch/seed/inputs)
const npcSys = new Npc(cfg, world, sendRoom, sendTo);
const quests = new Quests(cfg);
const fedRate = new Map(); // ip -> last announce ts(联邦 HTTP 限流,P2-3)
world.quests = quests; // 注入任务/成就钩子

// ---- 恢复持久化状态 ----
const saved = store.load();
if (saved) {
  world.hydrate(saved);
  console.log(`[boot] 恢复世界状态: ${Object.values(saved.rooms || {}).reduce((s, a) => s + a.length, 0)} 条鱼`);
}

function saveWorld() {
  try { store.save(world.serialize()); } catch (e) { console.error('[save] 失败:', e.message); }
}

// ---- 消息处理 ----
async function handle(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  const sess = sessions.get(ws);
  if (!sess) return;
  const now = Date.now();
  sess.lastMsg = now; // 任何消息刷活性(01 §2)

  switch (msg.t) {
    case 'hello': {
      if (typeof msg.pk !== 'string' || msg.pk.length > 4096) return;
      const addr = identity.addrFromPubkeyB64(msg.pk); // 解析失败会 throw? 不会,返回 hex
      sess.pendingAddr = addr;
      sess.pendingPk = msg.pk;
      sess.nonce = identity.makeNonce();
      sess.nonceExp = now + 30000;
      ws.send(JSON.stringify({ t: 'challenge', nonce: sess.nonce }));
      break;
    }
    case 'auth': {
      const { pendingAddr, pendingPk, nonce, nonceExp } = sess;
      if (!pendingAddr || !nonce || now > nonceExp) { ws.send(JSON.stringify({ t: 'error', reason: 'bad_challenge' })); return; }
      if (!identity.verifyAuth(pendingPk, nonce, String(msg.sig || ''))) {
        ws.send(JSON.stringify({ t: 'error', reason: 'bad_signature' }));
        ws.close(4001, 'bad signature');
        return;
      }
      // 验签通过:绑定身份(红线 R2)
      sess.authed = true;
      sess.addr = pendingAddr;
      sess.pk = pendingPk; // 转移签名验签用
      const old = connByAddr.get(pendingAddr);
      if (old && old !== ws) { try { old.close(4002, 'replaced'); } catch {} } // 同地址挤下线
      connByAddr.set(pendingAddr, ws);
      fed.addConn(ws);
      let fish = world.birth(pendingAddr, pendingPk); // 已存在则原样返回(重连继承全部状态)
      fish.pubkey = pendingPk;
      // 当日任务在登录时生成(确定种子),保证 eat 钩子 addProgress 有目标对象
      quests.ensure(fish, Date.now());
      // 链上角色 birth(链离线/失败进重试队列,不阻塞登录)
      chain.birth(pendingAddr, cfg.fish.birthValue).catch(() => {});
      // 链=权威账本:登录时同步镜像(转移接收/断线期间链上变动场景);
      // bal=0 仅见于首登种子铸造落地前,跳过同步保住镜像保底值
      if (chain.online) {
        const bal = await chain.balanceOf(pendingAddr);
        if (bal !== null && bal > 0 && bal !== Math.floor(fish.value)) {
          fish.value = bal;
          console.log(`[auth] ${pendingAddr.slice(0, 10)}… 镜像同步自链: 改为 ${bal}`);
        }
      }
      sendTo(pendingAddr, { t: 'friendUpdate', friends: [...(world.friends.get(pendingAddr) || [])].map((f) => ({ addr: f, online: connByAddr.has(f) })) });
      sendTo(pendingAddr, { t: 'skinUpdate', owned: fish.skins.owned, equipped: fish.skins.equipped, score: world.skinScore(fish) });
      ws.send(JSON.stringify({
        t: 'welcome',
        addr: pendingAddr,
        value: Math.floor(fish.value),
        x: fish.x, y: fish.y,
        roomId: fish.roomId,
        titles: fish.titles,
        form: fish.form,
        emitToday: fish.emitToday,
        birth: fish.bornAt > now - 5000,
        world: { width: cfg.world.width, height: cfg.world.height },
        config: {
          birthValue: cfg.fish.birthValue,
          radiusBase: cfg.fish.radiusBase,
          radiusGrowth: cfg.fish.radiusGrowth,
          radiusMax: cfg.fish.radiusMax,
          maxSpeed: cfg.fish.maxSpeed,
          emitCap: cfg.caps.emitPerFishPerDay,
          aoiRadius: cfg.fish.aoiRadius,
          eatReachBonus: cfg.items.eatReachBonus,
          equip: cfg.equip.slots,
          party: cfg.party,
          specEnabled: cfg.spec.enabled,
          unit: cfg.unit,
          skins: { tiers: cfg.skins.tiers, dropChance: cfg.skins.dropChance, dupComp: cfg.skins.dupComp, mutations: cfg.skins.mutations, mutationRate: cfg.skins.mutationRate },
          eco: { species: cfg.eco.species, dietByForm: cfg.eco.dietByForm },
          donation: { charityShare: cfg.donation.charityShare, charityAddress: cfg.donation.charityAddress, panelEnabled: !!cfg.donation.panelEnabled },
          titleBonus: cfg.titleBonus,
          evolution: {
            enabled: cfg.evolution.enabled,
            thresholds: cfg.evolution.thresholds,
            keepRatio: cfg.evolution.keepRatio,
            forms: cfg.evolution.forms,
          },
          tiers: cfg.items.tiers.map((x) => ({ name: x.name, value: x.value, shape: x.shape, color: x.color })),
        },
      }));
      // 存量快照必须在 welcome 之后发:客户端 onWelcome 把 welcome 当新会话、
      // 清空全部空间态(S.orgs/items/npcs/remotes)再靠快照重建——快照先于 welcome
      // 会被清空(2026-12-14 修复:修复前加入只看见自己的鱼和恰好游进来的 NPC)
      world.attach(pendingAddr, ws);
      console.log(`[auth] ${pendingAddr} 房间${fish.roomId} 价值${Math.floor(fish.value)}${fish.bornAt > now - 5000 ? ' (新生)' : ' (重连)'}`);
      break;
    }
    case 'sprint': {
      // 加速键:冷却 sprint.cooldownMs(20s)、时长 sprint.durationMs;服务器校验防客户端自行提速
      const spFish = (() => { const r = world.roomOf(sess.addr); return r && r.fish.get(sess.addr); })();
      if (!spFish || !sess.authed) break;
      const sNow = Date.now();
      const cd = cfg.sprint.cooldownMs;
      if (sNow - (spFish.sprintAt || 0) < cd) {
        ws.send(JSON.stringify({ t: 'sprintResult', ok: false, cooldownLeft: Math.ceil((cd - (sNow - spFish.sprintAt)) / 1000) }));
        break;
      }
      spFish.sprintAt = sNow;
      spFish.sprintUntil = sNow + cfg.sprint.durationMs;
      ws.send(JSON.stringify({ t: 'sprintResult', ok: true, until: spFish.sprintUntil, cooldownUntil: sNow + cd }));
      break;
    }
    case 'move': {
      if (world.observers.has(sess.addr)) return; // 观战者不动作
      if (!sess.authed) return;
      const x = Number(msg.x), y = Number(msg.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      world.move(sess.addr, x, y);
      // 回显钳制后的真实位置(客户端插值/探针追踪用)
      const f = world.roomOf(sess.addr) && world.roomOf(sess.addr).fish.get(sess.addr);
      if (f) ws.send(JSON.stringify({ t: 'selfpos', x: f.x, y: f.y }));
      break;
    }
    case 'eatItem': {
      if (world.observers.has(sess.addr)) return; // 观战者不动作
      if (!sess.authed) return;
      await world.eatItem(sess.addr, String(msg.id || ''));
      break;
    }
    case 'eat': {
      if (world.observers.has(sess.addr)) return; // 观战者不动作
      if (!sess.authed) return;
      await world.eatPredator(sess.addr, String(msg.target || ''));
      break;
    }
    case 'evolve': {
      if (!sess.authed) return;
      await world.evolve(sess.addr);
      break;
    }
    case 'transferInfo': {
      // 转移第一步:取链上 nonce + 截止时间(客户端签名前必须知道这两个值)
      if (!sess.authed) return;
      if (!chain.online) { ws.send(JSON.stringify({ t: 'transferInfo', ok: false, reason: 'chain_offline' })); break; }
      const nonce = await chain.nonceOf(sess.addr);
      if (nonce === null) { ws.send(JSON.stringify({ t: 'transferInfo', ok: false, reason: 'chain_read_fail' })); break; }
      // deadline 余量 60min:hardhat automine 时间戳单调,系统时钟若被向后校正(VM 休眠等),
      // 链上 block.timestamp 会永久领先墙钟(2026-12-15 观测 +600s),10min 余量会被吃穿 → 转移全 revert "expired"
      ws.send(JSON.stringify({ t: 'transferInfo', ok: true, nonce, deadline: Date.now() + 3600000 }));
      break;
    }
    case 'transferReq': {
      // 转移第二步:验玩家 P-256 签名后代交 transferWithSig(D17 修订:95% 继承/5% 烧毁)
      if (!sess.authed) return;
      const to = String(msg.to || '');
      const sig = String(msg.sig || '');
      const nonce = Number(msg.nonce);
      const deadline = Number(msg.deadline);
      const fail = (reason) => ws.send(JSON.stringify({ t: 'transferResult', ok: false, reason }));
      if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return fail('bad_to');
      if (!Number.isFinite(nonce) || !Number.isFinite(deadline)) return fail('bad_args');
      if (!chain.online) return fail('chain_offline');
      if (Date.now() > deadline) return fail('expired');
      const payload = `dayu-transfer-v1:${sess.addr}:${to}:${nonce}:${deadline}`;
      if (!identity.verifyPayload(sess.pk, payload, sig)) return fail('bad_signature');
      const chainNonce = await chain.nonceOf(sess.addr);
      if (chainNonce !== nonce) return fail('bad_nonce');
      const fromExists = await chain.existsOnChain(sess.addr);
      if (!fromExists) return fail('self_missing');
      const toExists = await chain.existsOnChain(to);
      if (toExists) return fail('to_exists');
      const r = await chain.transfer(sess.addr, to, nonce, Math.floor(deadline / 1000));
      if (!r.ok) return fail(r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail'));
      ws.send(JSON.stringify({ t: 'transferResult', ok: true, to }));
      world.removeFish(sess.addr); // 旧角色镜像移除;链上余额已随 registry 迁移
      const s = sessions.get(ws);
      if (s) s.authed = false;
      if (connByAddr.get(sess.addr) === ws) connByAddr.delete(sess.addr);
      setTimeout(() => { try { ws.close(4003, 'transferred'); } catch {} }, 500);
      break;
    }
    case 'fedSay': {
      // 鱼缸公告:信息联邦(01 §4),服务器不担保内容
      if (!sess.authed) return;
      const text = String(msg.text || '').slice(0, 120);
      if (!text.trim()) return;
      if (now - (sess.lastFedAt || 0) < 5000) { ws.send(JSON.stringify({ t: 'fedResult', ok: false, reason: 'rate' })); break; }
      sess.lastFedAt = now;
      fed.announce(text, sess.addr);
      ws.send(JSON.stringify({ t: 'fedResult', ok: true }));
      break;
    }
    case 'npcEat': {
      if (world.observers.has(sess.addr)) return; // 观战者不动作
      // 捕猎野鱼(NPC):日帽预检在前(避免浪费野鱼),mint 走 chain(失败回滚放回)
      if (!sess.authed) return;
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const fish = room.fish.get(sess.addr);
      fish.lastActive = Date.now();
      fish.decayAppliedHours = 0;
      const today = new Date().toISOString().slice(0, 10);
      if (fish.emitDay !== today) { fish.emitDay = today; fish.emitToday = 0; }
      const npcId = String(msg.id || '');
      const target = room.npcs.get(npcId);
      const npcGainMult = (1 + fish.equip.scale * cfg.equip.slots.scale.gainBonusPerTier) * world.escortBonusFor(sess.addr);
      const previewGain = target ? Math.floor(target.value * cfg.npc.gainRatio * npcGainMult) : 0;
      if (fish.emitToday + previewGain > cfg.caps.emitPerFishPerDay) {
        ws.send(JSON.stringify({ t: 'npcEatResult', ok: false, reason: 'cap' }));
        break;
      }
      const h = npcSys.hunt(room, npcId, fish, npcGainMult);
      if (!h.ok) { ws.send(JSON.stringify({ t: 'npcEatResult', ok: false, reason: h.reason })); break; }
      const r = await chain.emit(sess.addr, h.gain, fish.value + h.gain, room.id, 'npc-predation');
      if (!r.ok) {
        npcSys.restore(room, { id: npcId, roomId: room.id, x: h.npc.x, y: h.npc.y, value: h.npc.value, heading: 0, bornAt: Date.now(), nextTurnAt: Date.now() + 3000 });
        ws.send(JSON.stringify({ t: 'npcEatResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') }));
        break;
      }
      fish.value += h.gain;
      fish.emitToday += h.gain;
      fish.stats.npc++;
      quests.addProgress(fish, 'npc', 1);
      const unNpc = quests.checkAchievements(fish);
      if (unNpc.length) {
        sendTo(sess.addr, { t: 'titleUpd', titles: fish.titles });
        world.grantTitleBonus(fish, room, unNpc);
        world.grantAchievementSkins(fish, room, unNpc);
      }
      // 皮肤掉落(稀有度轮盘;重复转价值补偿)
      if (Math.random() < cfg.skins.dropChance) {
        const tier = world.rollSkinTier();
        world.grantSkin(fish, room, tier.id, 'drop').catch(() => {});
      }
      ws.send(JSON.stringify({ t: 'npcEatResult', ok: true, gained: h.gain }));
      sendTo(sess.addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
      break;
    }
    case 'quests': {
      if (!sess.authed) return;
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const fish = room.fish.get(sess.addr);
      quests.ensure(fish, Date.now());
      ws.send(JSON.stringify({ t: 'questState', day: fish.questDay, quests: fish.quests, titles: fish.titles, stats: fish.stats }));
      break;
    }
    case 'questClaim': {
      // 任务奖励=mint,走日帽阀+receipt 门控;失败回滚 claimed
      if (!sess.authed) return;
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const fish = room.fish.get(sess.addr);
      const q = (fish.quests || []).find((x) => x.id === String(msg.id || ''));
      if (!q) { ws.send(JSON.stringify({ t: 'questClaimResult', ok: false, reason: 'bad_id' })); break; }
      const c = quests.claim(fish, q.id);
      if (!c.ok) { ws.send(JSON.stringify({ t: 'questClaimResult', ok: false, reason: c.reason })); break; }
      const today = new Date().toISOString().slice(0, 10);
      if (fish.emitDay !== today) { fish.emitDay = today; fish.emitToday = 0; }
      if (fish.emitToday + c.reward > cfg.caps.emitPerFishPerDay) {
        q.claimed = false;
        ws.send(JSON.stringify({ t: 'questClaimResult', ok: false, reason: 'cap' }));
        break;
      }
      const r = await chain.emit(sess.addr, c.reward, fish.value + c.reward, room.id, 'quest');
      if (!r.ok) {
        q.claimed = false;
        ws.send(JSON.stringify({ t: 'questClaimResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') }));
        break;
      }
      fish.value += c.reward;
      fish.emitToday += c.reward;
      ws.send(JSON.stringify({ t: 'questClaimResult', ok: true, reward: c.reward }));
      sendTo(sess.addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
      break;
    }
    case 'chat': {
      // 房间聊天:服务器权威广播,3s 限速,120 字截断;不入审计(非价值操作)
      if (!sess.authed) return;
      const text = String(msg.text || '').slice(0, 120);
      if (!text.trim()) return;
      const nowC = Date.now();
      if (nowC - (sess.lastChat || 0) < 3000) { ws.send(JSON.stringify({ t: 'chatResult', ok: false, reason: 'rate' })); break; }
      sess.lastChat = nowC;
      if (msg.channel === 'party') {
        for (const m of world.partyMembers(sess.addr)) sendTo(m, { t: 'chat', addr: sess.addr, text, ts: nowC, channel: 'party' });
      } else {
        const roomC = world.roomOf(sess.addr);
        if (!roomC) return;
        sendRoom(roomC.id, { t: 'chat', addr: sess.addr, text, ts: nowC });
      }
      ws.send(JSON.stringify({ t: 'chatResult', ok: true }));
      break;
    }
    // ---- 账号交易(同意即完全继承;2026-12-15)----
    case 'tradeOffer': {
      if (!sess.authed) return;
      const to = String(msg.to || '');
      const room = world.roomOf(sess.addr);
      const target = room && room.fish.get(to);
      if (!room || !target || !target.conn || to === sess.addr) { ws.send(JSON.stringify({ t: 'tradeResult', ok: false, reason: 'bad_target' })); break; }
      tradeOffers.set(sess.addr, { to, at: Date.now() });
      console.log(`[trade] offer ${sess.addr.slice(0, 10)}… → ${to.slice(0, 10)}…`);
      sendTo(to, { t: 'tradeOfferIn', from: sess.addr, ts: Date.now() });
      ws.send(JSON.stringify({ t: 'tradeResult', ok: true, reason: 'offered' }));
      break;
    }
    case 'tradeAccept': {
      if (!sess.authed) return;
      const from = String(msg.from || '');
      const offer = tradeOffers.get(from);
      const room = world.roomOf(sess.addr);
      const fishA = room && room.fish.get(from);
      const fishB = room && room.fish.get(sess.addr);
      tradeOffers.delete(from);
      if (!offer || offer.to !== sess.addr || !room || !fishA || !fishB || !fishA.conn) { ws.send(JSON.stringify({ t: 'tradeResult', ok: false, reason: 'bad_offer' })); break; }
      const r = await chain.swap(from, sess.addr);
      console.log(`[trade] accept ${from.slice(0, 10)}… by ${sess.addr.slice(0, 10)}… swap=${JSON.stringify(r)}`);
      if (!r.ok) { ws.send(JSON.stringify({ t: 'tradeResult', ok: false, reason: r.reason || r.failed || 'chain_fail' })); break; }
      // 镜像层完全继承对方账号资产(皮肤/装备/称号/统计/日帽用量);价值以链为准
      for (const k of ['skins', 'equip', 'titles', 'stats', 'emitToday', 'emitDay', 'eatenCooldown']) {
        const t = fishA[k]; fishA[k] = fishB[k]; fishB[k] = t;
      }
      fishA.lastActive = Date.now(); fishB.lastActive = Date.now();
      const [balA, balB] = await Promise.all([chain.balanceOf(from), chain.balanceOf(sess.addr)]);
      if (balA !== null) fishA.value = balA;
      if (balB !== null) fishB.value = balB;
      for (const fa of [fishA, fishB]) {
        sendTo(fa.addr, { t: 'value', value: Math.floor(fa.value), emitToday: fa.emitToday });
        sendTo(fa.addr, { t: 'skinUpdate', owned: fa.skins.owned, equipped: fa.skins.equipped, score: world.skinScore(fa) });
        sendTo(fa.addr, { t: 'titleUpd', titles: fa.titles });
        sendTo(fa.addr, { t: 'tradeResult', ok: true, reason: 'done' });
      }
      sendRoom(room.id, { t: 'chat', addr: 'system', text: `🤝 ${from.slice(0, 10)}… 与 ${sess.addr.slice(0, 10)}… 完成账号交易(完全继承彼此)`, ts: Date.now(), sys: true, sysRare: true });
      break;
    }
    // ---- 割肉(单向部分赠与;与交易同同意基座;2026-12-15)----
    case 'giftOffer': {
      if (!sess.authed) return;
      const to = String(msg.to || '');
      const pct = Math.max(0, Math.min(100, Math.round(Number(msg.pct) || 0)));
      const room = world.roomOf(sess.addr);
      const target = room && room.fish.get(to);
      if (!room || !target || !target.conn || to === sess.addr || !pct) { ws.send(JSON.stringify({ t: 'giftResult', ok: false, reason: 'bad_target' })); break; }
      giftOffers.set(sess.addr, { to, pct, at: Date.now() });
      console.log(`[gift] offer ${sess.addr.slice(0, 10)}… → ${to.slice(0, 10)}… ${pct}%`);
      sendTo(to, { t: 'giftOfferIn', from: sess.addr, pct });
      ws.send(JSON.stringify({ t: 'giftResult', ok: true, reason: 'offered' }));
      break;
    }
    case 'giftAccept': {
      if (!sess.authed) return;
      const from = String(msg.from || '');
      const offer = giftOffers.get(from);
      const room = world.roomOf(sess.addr);
      const fishA = room && room.fish.get(from);
      const fishB = room && room.fish.get(sess.addr);
      giftOffers.delete(from);
      if (!offer || offer.to !== sess.addr || !room || !fishA || !fishB || !fishA.conn) { ws.send(JSON.stringify({ t: 'giftResult', ok: false, reason: 'bad_offer' })); break; }
      const r = await chain.gift(from, sess.addr, offer.pct * 100);
      console.log(`[gift] accept ${from.slice(0, 10)}… by ${sess.addr.slice(0, 10)}… ${offer.pct}% gift=${JSON.stringify(r)}`);
      if (!r.ok) { ws.send(JSON.stringify({ t: 'giftResult', ok: false, reason: r.reason || r.failed || 'chain_fail' })); break; }
      // 链上已移动:双方镜像同步
      const [gA, gB] = await Promise.all([chain.balanceOf(from), chain.balanceOf(sess.addr)]);
      if (gA !== null) fishA.value = gA;
      if (gB !== null) fishB.value = gB;
      fishA.lastActive = Date.now(); fishB.lastActive = Date.now();
      sendTo(from, { t: 'value', value: Math.floor(fishA.value), emitToday: fishA.emitToday });
      sendTo(sess.addr, { t: 'value', value: Math.floor(fishB.value), emitToday: fishB.emitToday });
      sendTo(from, { t: 'giftResult', ok: true, reason: 'done' }); // 赠与方也收完成通知
      sendRoom(room.id, { t: 'chat', addr: 'system', text: `🩸 ${from.slice(0, 10)}… 割肉 ${offer.pct}% 给了 ${sess.addr.slice(0, 10)}…`, ts: Date.now(), sys: true, sysRare: true });
      ws.send(JSON.stringify({ t: 'giftResult', ok: true, reason: 'done' }));
      break;
    }
    // ---- 头顶心情(≤10 字含表情;2026-12-15)----
    case 'setMood': {
      if (!sess.authed) return;
      const roomM = world.roomOf(sess.addr);
      const fish = roomM && roomM.fish.get(sess.addr);
      if (!fish) return;
      const text = String(msg.text || '').slice(0, 40);
      if (Array.from(text).length > 10) { ws.send(JSON.stringify({ t: 'moodResult', ok: false, reason: 'too_long' })); break; }
      fish.mood = text;
      sendRoom(roomM.id, { t: 'moodUpd', addr: sess.addr, mood: text });
      ws.send(JSON.stringify({ t: 'moodResult', ok: true }));
      break;
    }
    case 'roomPlayersReq': {
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const list = [...room.fish.values()].filter((f) => f.conn).map((f) => ({ addr: f.addr, value: Math.floor(f.value), mood: f.mood || '' }));
      ws.send(JSON.stringify({ t: 'roomPlayers', list }));
      break;
    }
    case 'equip': {
      // 装备升级:burn sink(鳍速度/鳞 gain/壳减损),三槽各 3 阶
      if (!sess.authed) return;
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const fish = room.fish.get(sess.addr);
      const slot = String(msg.slot || '');
      const slotCfg = cfg.equip.slots[slot];
      if (!slotCfg) { ws.send(JSON.stringify({ t: 'equipResult', ok: false, reason: 'bad_slot' })); break; }
      const tier = fish.equip[slot] || 0;
      if (tier >= slotCfg.costs.length) { ws.send(JSON.stringify({ t: 'equipResult', ok: false, reason: 'maxed' })); break; }
      const cost = slotCfg.costs[tier];
      if (fish.value < cost) { ws.send(JSON.stringify({ t: 'equipResult', ok: false, reason: 'insufficient' })); break; }
      const r = await chain.burn(sess.addr, cost, fish.value - cost, room.id);
      if (!r.ok) { ws.send(JSON.stringify({ t: 'equipResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') })); break; }
      fish.value -= cost;
      fish.equip[slot] = tier + 1;
      ws.send(JSON.stringify({ t: 'equipResult', ok: true, slot, tier: tier + 1, value: Math.floor(fish.value) }));
      ws.send(JSON.stringify({ t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday }));
      break;
    }
    case 'party': {
      // 组队:邀请/接受/离开;partyUpdate 广播成员列表
      if (!sess.authed) return;
      const op = String(msg.op || '');
      if (op === 'invite') {
        const to = String(msg.to || '');
        if (!/^0x[0-9a-fA-F]{40}$/.test(to) || to === sess.addr) { ws.send(JSON.stringify({ t: 'partyResult', ok: false, reason: 'bad_to' })); break; }
        if (!connByAddr.has(to)) { ws.send(JSON.stringify({ t: 'partyResult', ok: false, reason: 'to_offline' })); break; }
        world.invites.set(to, { from: sess.addr, at: Date.now() });
        sendTo(to, { t: 'partyInvite', from: sess.addr });
        ws.send(JSON.stringify({ t: 'partyResult', ok: true, op }));
      } else if (op === 'accept') {
        const inv = world.invites.get(sess.addr);
        if (!inv || inv.from !== String(msg.from || '') || Date.now() - inv.at > 60000) { ws.send(JSON.stringify({ t: 'partyResult', ok: false, reason: 'bad_invite' })); break; }
        world.invites.delete(sess.addr);
        let pid = world.partyOf(inv.from) || world.partyOf(sess.addr);
        if (pid && world.parties.get(pid).size >= cfg.party.maxSize) { ws.send(JSON.stringify({ t: 'partyResult', ok: false, reason: 'full' })); break; }
        if (!pid) { pid = 'p' + Date.now().toString(36) + sess.addr.slice(2, 6); world.parties.set(pid, new Set()); }
        world.parties.get(pid).add(inv.from);
        world.parties.get(pid).add(sess.addr);
        for (const m of world.parties.get(pid)) sendTo(m, { t: 'partyUpdate', id: pid, members: [...world.parties.get(pid)] });
        ws.send(JSON.stringify({ t: 'partyResult', ok: true, op, id: pid }));
      } else if (op === 'leave') {
        const pid = world.partyOf(sess.addr);
        if (pid) {
          world.parties.get(pid).delete(sess.addr);
          if (!world.parties.get(pid).size) world.parties.delete(pid);
          else for (const m of world.parties.get(pid)) sendTo(m, { t: 'partyUpdate', id: pid, members: [...world.parties.get(pid)] });
        }
        ws.send(JSON.stringify({ t: 'partyResult', ok: true, op }));
      } else {
        ws.send(JSON.stringify({ t: 'partyResult', ok: false, reason: 'bad_op' }));
      }
      break;
    }
    case 'friend': {
      // 好友:请求(在线目标)/接受/移除;双向关系+在线状态推送
      if (!sess.authed) return;
      const op = String(msg.op || '');
      const friendsOf = (a) => [...(world.friends.get(a) || [])];
      const pushFriends = (a) => {
        const list = friendsOf(a).map((f) => ({ addr: f, online: connByAddr.has(f) }));
        sendTo(a, { t: 'friendUpdate', friends: list });
      };
      if (op === 'request') {
        const to = String(msg.to || '');
        if (!/^0x[0-9a-fA-F]{40}$/.test(to) || to === sess.addr) { ws.send(JSON.stringify({ t: 'friendResult', ok: false, reason: 'bad_to' })); break; }
        if ((world.friends.get(sess.addr) || new Set()).has(to)) { ws.send(JSON.stringify({ t: 'friendResult', ok: false, reason: 'already' })); break; }
        if (!connByAddr.has(to)) { ws.send(JSON.stringify({ t: 'friendResult', ok: false, reason: 'to_offline' })); break; }
        world.friendPending.set(to, { from: sess.addr, at: Date.now() });
        sendTo(to, { t: 'friendRequest', from: sess.addr });
        ws.send(JSON.stringify({ t: 'friendResult', ok: true, op }));
      } else if (op === 'accept') {
        const from = String(msg.from || '');
        const pend = world.friendPending.get(sess.addr);
        if (!pend || pend.from !== from || Date.now() - pend.at > 60000) { ws.send(JSON.stringify({ t: 'friendResult', ok: false, reason: 'bad_request' })); break; }
        world.friendPending.delete(sess.addr);
        if (!world.friends.has(from)) world.friends.set(from, new Set());
        if (!world.friends.has(sess.addr)) world.friends.set(sess.addr, new Set());
        world.friends.get(from).add(sess.addr);
        world.friends.get(sess.addr).add(from);
        pushFriends(from); pushFriends(sess.addr);
        ws.send(JSON.stringify({ t: 'friendResult', ok: true, op }));
      } else if (op === 'remove') {
        const other = String(msg.addr || '');
        (world.friends.get(sess.addr) || new Set()).delete(other);
        (world.friends.get(other) || new Set()).delete(sess.addr);
        pushFriends(sess.addr); pushFriends(other);
        ws.send(JSON.stringify({ t: 'friendResult', ok: true, op }));
      } else {
        ws.send(JSON.stringify({ t: 'friendResult', ok: false, reason: 'bad_op' }));
      }
      break;
    }
    case 'skin': {
      if (!sess.authed) return;
      const room = world.roomOf(sess.addr);
      if (!room) return;
      const fish = room.fish.get(sess.addr);
      const op = String(msg.op || '');
      if (op === 'equip') {
        const id = String(msg.id || '');
        if (!id) { // 空 id = 卸下
          fish.skins.equipped = null;
          ws.send(JSON.stringify({ t: 'skinResult', ok: true }));
          ws.send(JSON.stringify({ t: 'skinUpdate', owned: fish.skins.owned, equipped: null, score: world.skinScore(fish) }));
          break;
        }
        if (!fish.skins.owned[id]) { ws.send(JSON.stringify({ t: 'skinResult', ok: false, reason: 'not_owned' })); break; }
        fish.skins.equipped = id;
        ws.send(JSON.stringify({ t: 'skinResult', ok: true }));
        ws.send(JSON.stringify({ t: 'skinUpdate', owned: fish.skins.owned, equipped: fish.skins.equipped, score: world.skinScore(fish) }));
      } else if (op === 'list') {
        ws.send(JSON.stringify({ t: 'skinUpdate', owned: fish.skins.owned, equipped: fish.skins.equipped, score: world.skinScore(fish) }));
      } else {
        ws.send(JSON.stringify({ t: 'skinResult', ok: false, reason: 'bad_op' }));
      }
      break;
    }
    case 'eatOrg': {
      if (!sess.authed) return;
      if (world.observers.has(sess.addr)) return;
      await world.eatOrg(sess.addr, String(msg.id || ''));
      break;
    }
    case 'spec': {
      // 观战:observer 收被观战房间的事件流;动作被忽略
      if (!sess.authed) return;
      if (!cfg.spec.enabled) { ws.send(JSON.stringify({ t: 'specResult', ok: false, reason: 'disabled' })); break; }
      const targetAddr = (msg.addr === null || msg.addr === undefined) ? null : String(msg.addr);
      if (targetAddr === null) {
        world.observers.delete(sess.addr);
        ws.send(JSON.stringify({ t: 'specResult', ok: true, spectating: null }));
        break;
      }
      const room = world.roomOf(targetAddr);
      if (!room) { ws.send(JSON.stringify({ t: 'specResult', ok: false, reason: 'not_found' })); break; }
      world.observers.set(sess.addr, { room: room.id, target: targetAddr });
      for (const f of room.fish.values()) {
        if (f.conn && f.addr !== sess.addr) ws.send(JSON.stringify({ t: 'join', room: room.id, addr: f.addr, value: Math.floor(f.value), x: f.x, y: f.y, r: world.radiusOf(f.value), form: f.form, titles: f.titles }));
      }
      for (const it of room.items.values()) ws.send(JSON.stringify({ t: 'itemSpawn', room: room.id, id: it.id, x: Math.round(it.x), y: Math.round(it.y), shape: it.tier.shape, color: it.tier.color, value: it.tier.value }));
      for (const npc of room.npcs.values()) ws.send(JSON.stringify({ t: 'npcSpawn', room: room.id, id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y), value: npc.value }));
      ws.send(JSON.stringify({ t: 'specResult', ok: true, spectating: { roomId: room.id, addr: targetAddr } }));
      break;
    }
    case 'lb': {
      // 排行榜:镜像价值 top10 + 自己排名(展示用,非权威价值)
      if (!sess.authed) return;
      const all = [];
      for (const room of world.rooms.values()) {
        for (const f of room.fish.values()) all.push({ addr: f.addr, value: Math.floor(f.value), form: f.form });
      }
      all.sort((a, b) => b.value - a.value);
      const selfFish = world.roomOf(sess.addr) && world.roomOf(sess.addr).fish.get(sess.addr);
      ws.send(JSON.stringify({
        t: 'lbResult',
        list: all.slice(0, 10),
        self: { addr: sess.addr, rank: all.findIndex((x) => x.addr === sess.addr) + 1, value: selfFish ? Math.floor(selfFish.value) : 0 },
        total: all.length,
      }));
      break;
    }
    case 'ping': {
      ws.send(JSON.stringify({ t: 'pong', now }));
      break; // ping 不刷 lastActive 之外的操作语义:挂机衰减只看 move/eat
    }
    default: break;
  }
}

// ping 只刷 lastSeen(活性),不刷 lastActive(操作)——挂机衰减只看 move/eat(D5)
// 已认证消息统一刷活性:
const _handle = handle;
handle = async function (ws, raw) {
  await _handle(ws, raw);
  const sess = sessions.get(ws);
  if (sess && sess.authed) world.touchSeen(sess.addr);
};

// ---- HTTP ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.css': 'text/css' };
const onRequest = (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, auditEntries: audit.count, auditLast: audit.lastLine, world: world.stats(), chain: chain.status(), uptimeS: Math.round(process.uptime()) }, null, 2));
    return;
  }
  if (url === '/admin/mint' && req.method === 'POST') {
    // dev 专用:探针/调参用铸币端点;未设 DAYU_ADMIN_TOKEN 时端点不存在(404)
    const token = process.env.DAYU_ADMIN_TOKEN;
    if (!token || req.headers['x-admin-token'] !== token) { res.writeHead(404); res.end('not found'); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const { addr, amt } = JSON.parse(body);
        const r = await chain._exec('mint', { addr: String(addr), amt: Number(amt) },
          { kind: 'admin-mint', addr: String(addr), delta: Number(amt), valueAfter: -1, room: -1, note: 'dev-admin' }, false);
        if (r.ok) {
          // 链=权威账本:镜像同步自链上余额
          const bal = await chain.balanceOf(String(addr));
          if (bal !== null) world.setValue(String(addr), bal);
        }
        res.writeHead(r.ok ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });
    return;
  }
  if (url === '/fed/announce' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        // 缸间认证(12 文档 §3):设了 secret 就验 HMAC 签名+时间窗;验不过直接拒(灌公告入口封死)
        if (FED_SECRET) {
          const ts = req.headers['x-fed-ts'];
          const sig = req.headers['x-fed-sig'];
          if (!fed.fedVerify(body, ts, sig)) { res.writeHead(401); res.end('bad signature'); return; }
        }
        const msg = JSON.parse(body);
        // 与 ws 路径同防护:截断+每源限流(P2-3)
        if (typeof msg.text === 'string') msg.text = msg.text.slice(0, 120);
        const ip = req.socket.remoteAddress || '?';
        const now = Date.now();
        const last = fedRate.get(ip) || 0;
        if (now - last < 5000) { res.writeHead(429); res.end('rate'); return; }
        fedRate.set(ip, now);
        const ok = fed.receive(msg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  // admin 强制刷新稀有(13 文档 §6:探针常规化吃路径用;未设 token 时 404)
  if (url === '/admin/rare-spawn' && req.method === 'POST') {
    const token = process.env.DAYU_ADMIN_TOKEN;
    if (!token || req.headers['x-admin-token'] !== token) { res.writeHead(404); res.end('not found'); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const reqBody = body ? JSON.parse(body) : {};
        // 房间:指定 roomId 优先,否则在线最多房间
        let room = reqBody.roomId !== undefined ? world.rooms.get(Number(reqBody.roomId)) : null;
        if (!room) {
          let best = -1;
          for (const r of world.rooms.values()) {
            const n = [...r.fish.values()].filter((f) => f.conn).length;
            if (n > best) { best = n; room = r; }
          }
        }
        if (!room) { res.writeHead(400); res.end(JSON.stringify({ ok: false, reason: 'no_room' })); return; }
        const players = [...room.fish.values()].filter((f) => f.conn).map((f) => ({ x: f.x, y: f.y, addr: f.addr }));
        const digest = rareFx.trajDigest(players);
        // 拒绝采样:生成满足 25% roll 的种子(事件自洽:spawned=true 与 roll 一致)
        let seed = '';
        do { seed = crypto.randomBytes(32).toString('hex'); } while (!rareFx.rollRare(seed, cfg.rare.chancePct));
        let pos = rareFx.spawnPos(seed, cfg.world.width, cfg.world.height);
        // 调试/视觉验证:显式坐标(token 门控端点,不开放给普通玩家)
        if (Number.isFinite(reqBody.x) && Number.isFinite(reqBody.y)) {
          pos = { x: Math.max(40, Math.min(cfg.world.width - 40, reqBody.x)), y: Math.max(40, Math.min(cfg.world.height - 40, reqBody.y)) };
        }
        const meta = { epoch: Math.floor(Date.now() / (cfg.rare.epochMs || 30000)), count: players.length, digest, seed, chancePct: cfg.rare.chancePct };
        const org = world.spawnRare(room.id, cfg.rare.speciesId, pos.x, pos.y, meta);
        pushSignedEvent({ tankId: FED_ID, ts: Date.now(), kind: 'rare-spawn', spawned: true, eatenBy: null, major: 0, followers: [], forced: true, ...meta });
        res.writeHead(200); res.end(JSON.stringify({ ok: true, id: org.id, x: Math.round(org.x), y: Math.round(org.y), roomId: room.id }));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  // 加密稀有事件承认(13 文档 §4):验签+复算种子/roll,一致才归档承认;不一致拒收
  if (url === '/fed/event' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        if (FED_SECRET) {
          const ts = req.headers['x-fed-ts'], sig = req.headers['x-fed-sig'];
          if (!fed.fedVerify(body, ts, sig)) { res.writeHead(401); res.end('bad signature'); return; }
        }
        const ev = JSON.parse(body);
        // 非对称验签(12 文档 §9.2):psig=P-256 优先;过渡期也认 HMAC sig
        const { psig, sig: evSig, ...evRest } = ev;
        let sigOk = false;
        if (psig) {
          const pub = await resolvePub(ev.tankId);
          sigOk = !!pub && verifyP256(pub, rareFx.canonical(evRest), psig);
        }
        if (!sigOk && evSig) sigOk = rareFx.verifyEvent(FED_SIGN_SECRET, ev);
        if (!sigOk) { res.writeHead(200); res.end(JSON.stringify({ ok: false, reason: 'bad_sig' })); return; }
        const ack = rareFx.checkSeed(RARE_SALTS, ev);
        if (!ack.ok) {
          console.warn(`[rare] 事件拒收: ${ack.reason} from=${ev && ev.tankId}`);
          res.writeHead(200); res.end(JSON.stringify({ ok: false, reason: ack.reason }));
          return;
        }
        appendRecord(ev);
        console.log(`[rare] 缸 ${ev.tankId} epoch ${ev.epoch} 事件承认(spawned=${ev.spawned} eatenBy=${String(ev.eatenBy || '').slice(0, 10)})`);
        res.writeHead(200); res.end(JSON.stringify({ ok: true }));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  // 缸状态归档(13 文档 §4:全缸记录本缸状态)
  if (url === '/fed/state' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        if (FED_SECRET) {
          const ts = req.headers['x-fed-ts'], sig = req.headers['x-fed-sig'];
          if (!fed.fedVerify(body, ts, sig)) { res.writeHead(401); res.end('bad signature'); return; }
        }
        const st = JSON.parse(body);
        // 非对称验签优先,HMAC 过渡兼容
        const { psig, sig: stSig, ...stRest } = st;
        let ok = false;
        if (psig) {
          const pub = await resolvePub(st.tankId);
          ok = !!pub && verifyP256(pub, rareFx.canonical(stRest), psig);
        }
        if (!ok && stSig) ok = rareFx.verifyEvent(FED_SIGN_SECRET, st);
        if (!ok) { res.writeHead(401); res.end('bad signature'); return; }
        if (st.tankId && st.ts) appendRecord(st);
        res.writeHead(200); res.end(JSON.stringify({ ok: true }));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  // 池塘出口:自身+peer 状态聚合(客户端换塘面板数据源)
  if (url === '/tanks/list') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ self: { id: FED_ID, online: world.stats().totalOnline, publicUrl: PUBLIC_URL, kid: tankKey.kid }, peers: fed.peersStatus() }));
    return;
  }
  if (url === '/lb/global') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(GLB_CACHE));
    return;
  }
  if (url === '/fed/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ...fed.status(world.stats().totalOnline), pub: tankKey.pubB64, kid: tankKey.kid }));
    return;
  }
  if (url === '/donate' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { addr, amount, ts, sig, pk } = JSON.parse(body);
        const fail = (reason) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, reason })); };
        if (!/^0x[0-9a-fA-F]{40}$/.test(String(addr || ''))) return fail('bad_addr');
        if (identity.addrFromPubkeyB64(String(pk || '')) !== addr) return fail('pk_mismatch');
        const amt = Number(amount);
        if (!(amt >= cfg.donation.min)) return fail('below_min');
        if (Math.abs(Date.now() - Number(ts)) > 300000) return fail('expired');
        const payload = `dayu-donate-v1:${addr}:${amount}:${ts}`;
        if (!identity.verifyPayload(String(pk), payload, String(sig || ''))) return fail('bad_signature');
        const last = donateRate.get(addr) || 0;
        if (Date.now() - last < 30000) return fail('rate');
        donateRate.set(addr, Date.now());
        const share = cfg.donation.charityShare;
        dLedger.list.push({ addr, amount: amt, ts: Date.now(), charity: Math.round(amt * share * 100) / 100, services: Math.round(amt * (1 - share) * 100) / 100 });
        if (dLedger.list.length > 1000) dLedger.list = dLedger.list.slice(-1000);
        donations.save(dLedger);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, reason: 'bad_json' })); }
    });
    return;
  }
  if (url === '/donations') {
    const list = dLedger.list;
    const total = list.reduce((s2, d) => s2 + d.amount, 0);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      ok: true, count: list.length, total: Math.round(total * 100) / 100,
      charityShare: cfg.donation.charityShare, charityAddress: cfg.donation.charityAddress,
      charityTotal: Math.round(list.reduce((s2, d) => s2 + d.charity, 0) * 100) / 100,
      servicesTotal: Math.round(list.reduce((s2, d) => s2 + d.services, 0) * 100) / 100,
      recent: list.slice(-10).reverse(),
    }));
    return;
  }
  if (url === '/admin/skin' && req.method === 'POST') {
    const token = process.env.DAYU_ADMIN_TOKEN;
    if (!token || req.headers['x-admin-token'] !== token) { res.writeHead(404); res.end('not found'); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const { addr, id, mut } = JSON.parse(body);
        const room = world.roomOf(String(addr));
        if (!room) { res.writeHead(400); res.end(JSON.stringify({ ok: false, reason: 'not_found' })); return; }
        const fish = room.fish.get(String(addr));
        const r = await world.grantSkin(fish, room, String(id), 'admin', mut ? String(mut) : null);
        res.writeHead(r ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r ? { ok: true, tier: r.tier.id, dup: r.dup } : { ok: false, reason: 'bad_tier' }));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, reason: 'bad_json' })); }
    });
    return;
  }
  if (url === '/healthz') { res.writeHead(200); res.end('ok'); return; }
  // 静态客户端
  let file = url === '/' ? '/index.html' : url;
  file = path.normalize(file).replace(/^(\.\.[\/\\])+/, '');
  const full = path.join(CLIENT, file);
  if (!full.startsWith(CLIENT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
};
const server = http.createServer(onRequest);

// ---- WS ----
const wss = new WebSocketServer({ noServer: true });
const onUpgrade = (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
};
server.on('upgrade', onUpgrade);
wss.on('connection', (ws) => {
  sessions.set(ws, { lastMsg: Date.now() });
  ws.on('message', (raw) => { handle(ws, raw.toString()).catch((e) => console.error('[msg] 处理异常:', e && e.stack ? e.stack : e)); });
  ws.on('close', () => {
    const sess = sessions.get(ws);
    sessions.delete(ws);
    if (sess && sess.authed && sess.addr) {
      fed.removeConn(ws);
      if (connByAddr.get(sess.addr) === ws) connByAddr.delete(sess.addr);
      world.detach(sess.addr); // 离线:落盘+广播离开;下线不扣价值(D5)
      saveWorld();
    }
  });
});

// ---- 定时 tick ----
setInterval(() => world.itemTick(), cfg.items.spawnIntervalMs);
setInterval(() => world.decayTick(Date.now()), cfg.idle.tickMs);
setInterval(() => world.pruneTick(Date.now()), 5000);
setInterval(saveWorld, 10000);
// 链:重试队列 30s 一轮;对账(链余额↔镜像)60s 一轮
setInterval(() => { chain.processQueue().catch((e) => console.error('[chain] 队列处理异常:', e.message)); }, 30000);
// 海洋生态:org 生成+游荡/营养级互捕
setInterval(() => { world.orgSpawnTick(Date.now()); }, 2000);
// 加密稀有:epoch 驱动(默认 30s;RARE_EPOCH_MS env 覆盖供测试;13 文档 §1)
const RARE_EPOCH_MS = Number(process.env.RARE_EPOCH_MS || cfg.rare.epochMs || 30000);
setInterval(() => {
  if (!cfg.rare.enabled) return;
  const epoch = Math.floor(Date.now() / RARE_EPOCH_MS);
  // 稀有归最热闹的战场:在线最多房间(平局取房号小)
  let room = null, best = -1;
  for (const r of world.rooms.values()) {
    const n = [...r.fish.values()].filter((f) => f.conn).length;
    if (n > best) { best = n; room = r; }
  }
  if (!room) return;
  const players = [...room.fish.values()].filter((f) => f.conn).map((f) => ({ x: f.x, y: f.y, addr: f.addr }));
  const digest = rareFx.trajDigest(players);
  const seed = rareFx.computeEpoch(RARE_SALT, FED_ID, epoch, players.length, digest);
  if (!rareFx.rollRare(seed, cfg.rare.chancePct)) return;
  const pos = rareFx.spawnPos(seed, cfg.world.width, cfg.world.height);
  const meta = { epoch, count: players.length, digest, seed, chancePct: cfg.rare.chancePct };
  world.spawnRare(room.id, cfg.rare.speciesId, pos.x, pos.y, meta);
  pushSignedEvent({ tankId: FED_ID, ts: Date.now(), kind: 'rare-spawn', spawned: true, eatenBy: null, major: 0, followers: [], ...meta });
}, RARE_EPOCH_MS);
// 缸状态广播(60s):peers 验签后归档(全缸记录)
setInterval(() => {
  const st = { tankId: FED_ID, ts: Date.now(), kind: 'state', online: world.stats().totalOnline };
  const signed = { ...st, sig: rareFx.signEvent(FED_SIGN_SECRET, st), psig: signP256(tankKey, rareFx.canonical(st)) };
  fed.pushState(signed);
  appendRecord(signed);
}, 60000);
setInterval(() => { world.orgTick(Date.now()); }, cfg.eco.orgTickMs);
setInterval(() => {
  chain.reconcile(world.mirrorEntries()).then((deltas) => {
    if (deltas && deltas.length) console.warn(`[chain] 对账 delta: ${deltas.length} 处`);
  }).catch(() => {});
}, 60000);
// 联邦:轮询 peers 在线状态(15s)
setInterval(() => { fed.pollPeers().catch(() => {}); }, 15000);
// 任务:在线分钟累计 + 存活天数成就评估
setInterval(() => {
  for (const room of world.rooms.values()) {
    for (const fish of room.fish.values()) {
      if (!fish.conn) continue;
      quests.tickOnline(fish, cfg.idle.tickMs);
      const un = quests.checkAchievements(fish);
      if (un.length) sendTo(fish.addr, { t: 'titleUpd', titles: fish.titles });
    }
  }
}, cfg.idle.tickMs);
// 野鱼群:生成+游荡/逃遁+广播(与 tick 同频)
setInterval(() => { const n = Date.now(); npcSys.spawnTick(n); npcSys.tick(n); }, cfg.npc.tickMs);

// 清理过期 session(防 nonce 泄漏累积)
setInterval(() => {
  const now = Date.now();
  for (const [ws, s] of sessions) {
    if (!s.authed && now - s.lastMsg > 120000) { try { ws.close(4008, 'timeout'); } catch {} sessions.delete(ws); } // 4008≠4003(转移),客户端不混淆(P3-5)
  }
}, 30000);

process.on('SIGTERM', () => { console.log('[shutdown] SIGTERM 落盘'); saveWorld(); process.exit(0); });
process.on('SIGINT', () => { saveWorld(); process.exit(0); });

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`[大鱼成长] 端口 ${PORT} 被占用(EADDRINUSE)。换端口:DAYU_PORT=<port> node server/index.js`);
    process.exit(2);
  }
  console.error('[大鱼成长] server error:', e.message);
});

// HTTPS 监听(公网入口须安全上下文:WebCrypto/subtle 仅 HTTPS/localhost 可用)。
// 自签证书(certs/,365 天,含 IP SAN);浏览器首次访问需点过证书警告。
const HTTPS_PORT = Number(process.env.DAYU_HTTPS_PORT || 0);
if (HTTPS_PORT) {
  const certPath = path.join(__dirname, '..', 'certs', 'cert.pem');
  const keyPath = path.join(__dirname, '..', 'certs', 'key.pem');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    const https = require('https');
    const httpsServer = https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, onRequest);
    httpsServer.on('upgrade', onUpgrade);
    httpsServer.on('error', (e) => {
      if (e && e.code === 'EADDRINUSE') { console.error(`[大鱼成长] HTTPS 端口 ${HTTPS_PORT} 被占用`); process.exit(2); }
      console.error('[大鱼成长] https error:', e.message);
    });
    httpsServer.listen(HTTPS_PORT, () => console.log(`[大鱼成长] HTTPS 监听 ${HTTPS_PORT}(安全上下文入口)`));
  } else {
    console.warn('[大鱼成长] DAYU_HTTPS_PORT 已设但 certs/ 缺证书 → 跳过 HTTPS 监听');
  }
}
server.listen(PORT, () => {
  console.log(`[大鱼成长] 服务器启动: http://0.0.0.0:${PORT} (房间数 ${world.rooms.size}, 容量/房 ${cfg.world.roomCapacity})`);
  console.log(`[大鱼成长] 审计链: ${audit.count} 条, 最新 hash ${String(audit.lastLine && audit.lastLine.hash).slice(0, 12) || 'GENESIS'}`);
  chain.connect().then((ok) => {
    if (!ok) console.warn('[大鱼成长] ⚠️ 链离线 → 价值操作进重试队列(游戏可玩,价值不上链直到链恢复)');
  });
});