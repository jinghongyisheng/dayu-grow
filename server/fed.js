'use strict';
// 鱼缸联邦(01 文档 §4:信息联邦,不同步世界状态;设计见 12 文档)
// 同步内容:公告(fedSay)/在线状态(/fed/status 轮询)。世界态永不过联邦线。
// 缸间认证(12 文档 §3):HMAC-SHA256 签名公告(DAYU_FED_SECRET 双方共享;空=关闭认证+warn)
// 角色(12 文档 §4):mesh=全 mesh 中继 / hub=星型枢纽(收 spoke 公告再广播全 spoke) / spoke=只发 hub、不中继
const crypto = require('crypto');
class Fed {
  constructor(id, peers, log, opts) {
    this.id = id;
    // log 约定为对象 {log,warn,error};缺省包装 console
    this.log = log && typeof log.log === 'function' ? log : {
      log: (...a) => console.log(...a),
      warn: (...a) => console.warn(...a),
      error: (...a) => console.error(...a),
    };
    this.peers = (peers || []).map((url) => ({ url, lastOnline: null, lastSeenAt: 0, status: null }));
    this.publicUrl = (opts && opts.publicUrl) || '';
    // hub 自动选举(12 文档 §9.1):auto 模式按 (priority, id) 从存活塘选 hub;
    // spoke 只向 hub 推, hub 向全 peers 中继;hub 死→下轮选举自动换
    this.priority = (opts && opts.priority) || 100;
    this.hubMode = (opts && opts.hubMode) || 'auto';
    this.seen = new Set();
    this.conns = new Set(); // 本实例已认证的 ws
    this.seq = 0;
    this.count = 0;
    this.secret = (opts && opts.secret) || '';
    this.role = (opts && opts.role) || 'mesh';
    if (!this.secret) this.log.warn('[fed] 未设 DAYU_FED_SECRET → 缸间认证关闭(公告无签名,任何来源可灌)');
  }

  // HMAC 签名原语:sig = HMAC(secret, `${ts}|${body}`);ts 窗口由接收方校验(±60s)
  fedSign(body, ts) {
    return crypto.createHmac('sha256', this.secret).update(`${ts}|${body}`).digest('hex');
  }
  fedVerify(body, ts, sig) {
    if (!this.secret || !/^[0-9]+$/.test(String(ts)) || typeof sig !== 'string') return false;
    if (Math.abs(Date.now() - Number(ts)) > 60000) return false; // 重放窗口
    const want = this.fedSign(body, ts);
    // 定长比较防时序侧信道
    if (want.length !== sig.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
    return diff === 0;
  }

  addConn(ws) { this.conns.add(ws); }

  // 选举 hub:存活候选(peers 状态 <60s 新鲜)含自身,按 (priority, id) 最小者胜;static 模式返回 null
  electHub() {
    if (this.hubMode !== 'auto') return null;
    const now = Date.now();
    const cands = [{ id: this.id, priority: this.priority, self: true }];
    for (const p of this.peers) {
      if (p.status && now - p.lastSeenAt < 60000) cands.push({ id: p.status.id, priority: p.status.priority || 100, self: false });
    }
    cands.sort((a, b) => (a.priority - b.priority) || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
    return cands[0];
  }
  removeConn(ws) { this.conns.delete(ws); }

  announce(text, addr) {
    const id = `${this.id}:${Date.now()}:${this.seq++}`;
    const msg = { from: this.id, text, addr, id, ts: Date.now() };
    this.seen.add(id);
    this.count++;
    this.broadcast(msg);
    this.pushToPeers(msg);
    return msg;
  }

  // 收到 peers 的公告:去重 → 本地广播 → 中继给其余 peers(信息联邦)
  receive(msg) {
    if (!msg || typeof msg.text !== 'string' || this.seen.has(msg.id)) return false;
    if (this.seen.size > 5000) this.seen.clear(); // seen 有界(P2-3)
    this.seen.add(msg.id);
    this.count++;
    this.log.log(`[fed] 收到 ${msg.from} 的公告: ${msg.text.slice(0, 40)}`);
    this.broadcast(msg);
    // 中继规则:auto 模式仅选举 hub 中继(spoke 不中继);static 模式按配置 role
    const relay = this.hubMode === 'auto' ? !!(this.electHub() && this.electHub().self) : this.role !== 'spoke';
    if (relay) this.pushToPeers(msg);
    return true;
  }

  broadcast(msg) {
    const payload = JSON.stringify({ t: 'fedMsg', from: msg.from, text: msg.text, addr: msg.addr, ts: msg.ts });
    for (const ws of this.conns) {
      if (ws.readyState === 1) { try { ws.send(payload); } catch {} }
    }
  }

  // 通用 peer POST(带认证头);公告/事件/状态共用
  postToPeer(p, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.secret) {
      const ts = String(Date.now());
      headers['x-fed-ts'] = ts;
      headers['x-fed-sig'] = this.fedSign(body, ts);
    }
    fetch(p.url + path, { method: 'POST', headers, body }).catch(() => {}); // peer 离线可接受(信息联邦,非可靠传输)
  }
  // 目标选择:auto 模式 spoke 的推送只到选举 hub;hub/无候选 → 全 peers(星型扩散/降级 mesh)
  hubPeers() {
    if (this.hubMode !== 'auto') return this.peers;
    const hub = this.electHub();
    if (hub && !hub.self) {
      const t = this.peers.find((p) => p.status && p.status.id === hub.id);
      if (t) return [t];
    }
    return this.peers;
  }
  postPeers(path, body) {
    for (const p of this.hubPeers()) this.postToPeer(p, path, body);
  }
  pushToPeers(msg) { this.postPeers('/fed/announce', JSON.stringify(msg)); }
  // 加密稀有事件/缸状态推送(13 文档 §4:复算承认 + 全缸记录)
  pushEvent(ev) { this.postPeers('/fed/event', JSON.stringify(ev)); }
  pushState(st) { this.postPeers('/fed/state', JSON.stringify(st)); }

  // 轮询 peers 在线状态(由 index 定时调用)
  async pollPeers() {
    for (const p of this.peers) {
      try {
        const r = await fetch(p.url + '/fed/status');
        if (r.ok) {
          const j = await r.json();
          p.lastOnline = j.online;
          p.lastSeenAt = Date.now();
          p.status = j; // 全量状态缓存(/tanks/list 聚合用:online/publicUrl/kid)
        }
      } catch { p.lastOnline = null; p.status = null; } // peer 不可达:立即退出选举候选(故障转移不等 60s 窗口)
    }
  }

  status(totalOnline) {
    return {
      id: this.id,
      online: totalOnline,
      announced: this.count,
      role: this.role,
      authOn: !!this.secret,
      priority: this.priority,
      publicUrl: this.publicUrl,
      peers: this.peers.map((p) => ({ url: p.url, lastOnline: p.lastOnline, stale: Date.now() - p.lastSeenAt > 60000 })),
    };
  }

  // peer 全状态聚合(/tanks/list 数据源:id/online/publicUrl/kid + peer url)
  peersStatus() {
    return this.peers.map((p) => ({ url: p.url, ...(p.status || { online: null }) }));
  }
}

// ---- 非对称密钥认证(12 文档 §9.2):每缸 P-256 密钥对,事件/状态 P-256 签名 ----
// 与玩家身份同曲线(prime256v1);公钥经 /fed/status 发布;peer 校验:pin > TOFU 缓存 > 按需抓取
const fsKey = require('fs');
const pathKey = require('path');
function loadOrCreateKey(file) {
  let k = null;
  try { k = JSON.parse(fsKey.readFileSync(file, 'utf8')); } catch {}
  if (!k || !k.privB64 || !k.pubB64) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
      publicKeyEncoding: { type: 'spki', format: 'der' },
    });
    k = { privB64: privateKey.toString('base64'), pubB64: publicKey.toString('base64') };
    try {
      fsKey.mkdirSync(pathKey.dirname(file), { recursive: true });
      fsKey.writeFileSync(file, JSON.stringify(k));
    } catch { /* 内存密钥兜底:不落盘则重启换钥(未 pin 时 TOFU 会告警) */ }
  }
  k.priv = crypto.createPrivateKey({ key: Buffer.from(k.privB64, 'base64'), format: 'der', type: 'pkcs8' });
  k.kid = crypto.createHash('sha256').update(k.pubB64).digest('hex').slice(0, 8);
  return k;
}
function signP256(key, body) {
  return crypto.sign('sha256', Buffer.from(body), key.priv).toString('base64');
}
function verifyP256(pubB64, body, sigB64) {
  try {
    return crypto.verify('sha256', Buffer.from(body), crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sigB64, 'base64'));
  } catch { return false; }
}

module.exports = { Fed, loadOrCreateKey, signP256, verifyP256 };