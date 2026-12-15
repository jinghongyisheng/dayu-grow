'use strict';
// 链编排层(02 文档 §2-4):所有价值变动经此走链,receipt 门控落审计;
// 链不可达/tx 卡住 → 持久重试队列(退避+死信);调用方仅在 ok 时更新镜像。
// ⚠️ 可信偏差声明:oracle 钱包代付代签(服务器可信),治理多签化前为已声明偏差。
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DATA = path.join(__dirname, '..', 'data');
const DEPLOY_FILE = path.join(DATA, 'chain-deploy.json');
const ORACLE_FILE = path.join(DATA, 'oracle-key.json');
const QUEUE_FILE = path.join(DATA, 'chain-queue.json');
const RECON_FILE = path.join(DATA, 'reconcile.json');

const LEDGER_ABI = [
  'function mint(address to, uint256 amt)',
  'function burn(address from, uint256 amt)',
  // 6 参:与 CoinLedger.sol 一致(审计 P1-1:曾声明 5 参导致第 6 参被当 overrides)
  'function predationSettle(address prey, address predator, uint256 preyValue, uint256 lossBp, uint256 gainShareBp, uint256 floorValue)',
  'function balanceOf(address) view returns (uint256)',
  // 声明自定义错误,使 revert 原因可映射(审计 P3-6)
  'error CapExceeded(uint256 attempted, uint256 cap, uint256 dayKey)',
  'error Insufficient(address who, uint256 have, uint256 want)',
];
const REGISTRY_ABI = [
  'function birth(address who)',
  'function transferWithSig(address from, address to, uint256 nonce, uint256 deadline)',
  'function swap(address a, address b)',
  'function gift(address from, address to, uint256 pctBp)',
  'function exists(address who) view returns (bool)',
  'function nonces(address who) view returns (uint256)',
];

class ChainOps {
  constructor(audit, log) {
    this.audit = audit;
    this.log = log || console;
    this.online = false;
    this.chainId = null;
    this.queue = [];
    this.deadLetters = [];
    this._lockTail = Promise.resolve();
    this.lastReconcile = null;
    this.reconcileDelta = null;
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(QUEUE_FILE)) {
        const q = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
        this.queue = q.queue || [];
        this.deadLetters = q.deadLetters || [];
      }
    } catch (e) { this.log.error('[chain] 队列文件损坏,重置:', e.message); }
    this._persistQueue();
  }
  _persistQueue() {
    try { fs.writeFileSync(QUEUE_FILE, JSON.stringify({ queue: this.queue, deadLetters: this.deadLetters }, null, 1)); } catch (e) { this.log.error('[chain] 队列持久化失败:', e.message); }
  }

  async connect(rpcUrl) {
    if (!fs.existsSync(DEPLOY_FILE)) {
      this.log.error('[chain] 缺 data/chain-deploy.json → 离线降级模式(价值操作进重试队列)');
      return false;
    }
    const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
    const rpc = rpcUrl || process.env.DAYU_RPC || 'http://127.0.0.1:8545';
    this.provider = new ethers.JsonRpcProvider(rpc);
    let wallet = null;
    if (fs.existsSync(ORACLE_FILE)) {
      wallet = new ethers.Wallet(JSON.parse(fs.readFileSync(ORACLE_FILE, 'utf8')).privateKey, this.provider);
    } else {
      this.log.error('[chain] 缺 oracle 钱包 → 离线降级模式');
      return false;
    }
    this.deploy = deploy;
    this.wallet = wallet;
    // NonceManager 自管 nonce 计数(防 provider pending 查询滞后导致 stale nonce);
    // 与 _exec 串行锁双保险
    this._wallet = new ethers.NonceManager(wallet);
    this.ledger = new ethers.Contract(deploy.ledger, LEDGER_ABI, this._wallet);
    this.registry = new ethers.Contract(deploy.registry, REGISTRY_ABI, this._wallet);
    try {
      const net = await this.provider.getNetwork();
      if (Number(net.chainId) !== deploy.chainId) {
        this.log.error(`[chain] 链 ID 不匹配: 期望 ${deploy.chainId} 实际 ${net.chainId}(部署身份绑定,02 §4)→ 离线降级`);
        return false;
      }
      this.chainId = Number(net.chainId);
      this.online = true;
      this.log.log(`[chain] 已连接链 ${this.chainId} ledger=${deploy.ledger} oracle=${wallet.address}`);
      await this._processQueue();
      return true;
    } catch (e) {
      this.log.error(`[chain] 连接失败(${e.message.slice(0, 80)})→ 离线降级模式`);
      this.online = false;
      return false;
    }
  }

  async processQueue() { return this._processQueue(); }

  enqueue(op, args, auditInfo) {
    this.queue.push({ op, args, auditInfo, enqueuedAt: Date.now(), tries: 0 });
    this._persistQueue();
    this.log.warn(`[chain] 入队 ${op}(${auditInfo && auditInfo.addr ? auditInfo.addr.slice(0, 10) : ''}) 队列深度 ${this.queue.length}`);
  }

  async _processQueue() {
    if (!this.online || !this.queue.length) return;
    this.log.log(`[chain] 重试队列 ${this.queue.length} 条`);
    const pending = this.queue;
    this.queue = [];
    for (const item of pending) {
      const backoffMs = Math.min(3600000, 30000 * Math.pow(2, item.tries));
      if (Date.now() - item.enqueuedAt < backoffMs) { this.queue.push(item); this._persistQueue(); continue; }
      item.tries++;
      item.enqueuedAt = Date.now();
      try {
        const r = await this._exec(item.op, item.args, item.auditInfo, true);
        if (r.ok) this.log.log(`[chain] 队列重试成功 ${item.op}`);
        else if (item.tries >= 8) { this.deadLetters.push({ ...item, deadAt: Date.now() }); this.log.error(`[chain] 死信 ${item.op} tries=${item.tries}(审计 P2-2:连接类失败也须死信封顶)`); }
        else this.queue.push(item);
      } catch (e) {
        if (item.tries >= 8) { this.deadLetters.push({ ...item, deadAt: Date.now() }); this.log.error(`[chain] 死信(异常) ${item.op}`); }
        else this.queue.push(item);
      }
      this._persistQueue();
    }
  }

  // 单进程单 oracle 钱包 → tx 必须串行(并发 send 会 nonce 碰撞)
  _enqueueLock(fn) {
    const p = this._lockTail.then(fn, fn);
    this._lockTail = p.catch(() => {});
    return p;
  }

  // nonce 失同步自愈:重建 NonceManager(外部进程用同地址发过 tx 时计数器会错位)
  _resetWallet() {
    try {
      this._wallet = new ethers.NonceManager(this.wallet);
      this.ledger = new ethers.Contract(this.deploy.ledger, LEDGER_ABI, this._wallet);
      this.registry = new ethers.Contract(this.deploy.registry, REGISTRY_ABI, this._wallet);
      this.log.warn('[chain] NonceManager 已重建(nonce 自愈)');
    } catch (e) { this.log.error('[chain] 重建 NonceManager 失败:', e.message); }
  }

  // 单条链上操作(锁内串行;nonce 错误自愈重试一次)。
  // 审计 P0-1:**默认不入队**——用户面操作在连接错误时返回失败,由调用方回滚预留;
  // 入队+调用方回滚=重放后镜像无人更新=重复增发,禁止再引入。只有 birth(复合操作,
  // 镜像预置 birthValue,重放与镜像一致)允许入队。
  async _exec(op, args, auditInfo, fromQueue, extraAudits, opts) {
    const enqueueOnConnErr = !!(opts && opts.enqueueOnConnErr);
    return this._enqueueLock(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await this._execOnce(op, args, auditInfo, extraAudits);
        if (r.ok) return r;
        if (r.nonceErr && attempt === 0) { this._resetWallet(); continue; }
        if (r.failed === 'conn' && !fromQueue && enqueueOnConnErr) this.enqueue(op, args, auditInfo);
        return r;
      }
      return { ok: false, failed: 'nonce' };
    });
  }

  // receipt 等待失败(连接抖动)时轮询兜底;超时仍未知 → 调用方按失败回滚
  // (演练链自动出块,未知=未上块;主网前须换 idempotency-key 方案)
  async _waitReceipt(tx, op) {
    try {
      return await tx.wait();
    } catch (e) {
      this.log.warn(`[chain] wait 失败 op=${op},轮询兜底: ${String(e.message).slice(0, 80)}`);
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const rec = await this.provider.getTransactionReceipt(tx.hash);
          if (rec) return rec;
        } catch {}
      }
      return null;
    }
  }

  async _execOnce(op, args, auditInfo, extraAudits) {
    // 显式 gasLimit:跳过 estimateGas(审计 P2-2/P2-5:estimateGas 阶段失败会污染
    // NonceManager 计数;且 revert 预检无意义——链上帽/余额是第二道防线)
    const GL = { mint: 200000n, burn: 150000n, predation: 250000n, birth: 200000n, birthSeed: 400000n, transfer: 300000n, swap: 500000n, gift: 250000n };
    const ov = { gasLimit: GL[op] || 250000n };
    const run = async () => {
      switch (op) {
        case 'mint': return this.ledger.mint(args.addr, args.amt, ov);
        case 'burn': return this.ledger.burn(args.addr, args.amt, ov);
        case 'predation': return this.ledger.predationSettle(args.prey, args.predator, args.preyValue, args.lossBp, args.gainShareBp, args.floor, ov);
        case 'birth': return this.registry.birth(args.addr, ov);
        case 'birthSeed': { // 复合:角色注册+种子铸造同 op 入队/重试(审计 P1-4)
          const tx1 = await this.registry.birth(args.addr, ov);
          const r1 = await this._waitReceipt(tx1, 'birth');
          if (!r1 || Number(r1.status) !== 1) return { multi: true, fail: 'birth' };
          const tx2 = await this.ledger.mint(args.addr, args.amt, ov);
          return { multi: true, tx2 };
        }
        case 'transfer': return this.registry.transferWithSig(args.from, args.to, args.nonce, args.deadline, ov);
        case 'swap': return this.registry.swap(args.a, args.b, ov);
        case 'gift': return this.registry.gift(args.from, args.to, args.pctBp, ov);
        default: throw new Error('unknown op ' + op);
      }
    };
    try {
      const res = await run();
      if (res && res.multi) {
        if (res.fail) return { ok: false, failed: 'revert', reason: res.fail };
        const receipt = await this._waitReceipt(res.tx2, 'birthSeed-mint');
        if (!receipt) return { ok: false, failed: 'unknown' };
        if (Number(receipt.status) !== 1) return { ok: false, failed: 'revert', reason: receipt.status };
        this._appendAudit(auditInfo, extraAudits, receipt.hash);
        return { ok: true, hash: receipt.hash };
      }
      const receipt = await this._waitReceipt(res, op);
      if (!receipt) return { ok: false, failed: 'unknown' }; // 广播后结果未知:按失败处理,不入队
      if (Number(receipt.status) !== 1) {
        return { ok: false, failed: 'revert', reason: receipt.status };
      }
      this._appendAudit(auditInfo, extraAudits, receipt.hash);
      return { ok: true, hash: receipt.hash };
    } catch (e) {
      const code = e && (e.code || '');
      const msg = String((e && e.message) || e);
      // revert 原因串在 e.data.data 里(嵌套对象),截断日志读不到 → 全量带上(截 500 防日志爆炸)
      const rawD = (e && e.data) || (e && e.error && e.error.data) || '';
      const fullData = typeof rawD === 'string' ? rawD : String((rawD && rawD.data) || JSON.stringify(rawD).slice(0, 300));
      this.log.error(`[chain] tx 异常 op=${op} code=${code} msg=${msg.slice(0, 200)}${fullData ? ` data=${fullData.slice(0, 500)}` : ''}`);
      if (/nonce/i.test(msg)) return { ok: false, failed: 'nonce', nonceErr: true };
      if (code === 'CALL_EXCEPTION' || msg.includes('reverted')) {
        // 合约 revert:不入队(重试也白费)
        const reason = msg.includes('CapExceeded') ? 'cap' : msg.includes('Insufficient') ? 'insufficient' : 'revert';
        return { ok: false, failed: 'revert', reason };
      }
      // 连接类错误:由 _exec 按 opt-in 决定是否入队
      return { ok: false, failed: 'conn' };
    }
  }

  // 审计 append 独立 try/catch:审计是记录,不是门控;写失败不该把已确认的链上操作报失败
  _appendAudit(auditInfo, extraAudits, hash) {
    if (!this.audit || !auditInfo) return;
    try {
      this.audit.append(auditInfo.kind, auditInfo.addr, auditInfo.delta, auditInfo.valueAfter, auditInfo.room,
        (auditInfo.note || '') + ' tx=' + hash);
      for (const ex of (extraAudits || [])) {
        this.audit.append(ex.kind, ex.addr, ex.delta, ex.valueAfter, ex.room, (ex.note || '') + ' tx=' + hash);
      }
    } catch (e) {
      this.log.error(`[chain] 审计 append 失败(链上已确认,记 delta 告警): ${e.message}`);
    }
  }

  // ---- 对外操作(调用方仅在 ok 时更新镜像)----
  async emit(addr, amt, valueAfter, room, note) {
    return this._exec('mint', { addr, amt }, { kind: 'mint', addr, delta: amt, valueAfter, room, note: note || 'item-emit' }, false);
  }
  async burn(addr, amt, valueAfter, room) {
    return this._exec('burn', { addr, amt }, { kind: 'burn', addr, delta: -amt, valueAfter, room, note: 'sink' }, false);
  }
  async predation(prey, predator, preyValue, predValueAfter, room, opts) {
    // 损失=20%(其中 75% 份额转移给捕食者、25% 烧毁),以"余额-保底"为上限(D10 一致);
    // 两条审计:转移+烧毁;loss=0 时 world 不会调用本函数
    const o = opts || {};
    return this._exec('predation',
      { prey, predator, preyValue, lossBp: o.lossBp, gainShareBp: o.gainShareBp, floor: o.floor },
      { kind: 'predation', addr: predator, delta: o.gain || 0, valueAfter: predValueAfter, room, note: `prey=${prey.slice(0, 10)}` },
      false,
      (o.burn > 0) ? [{ kind: 'burn', addr: prey, delta: -o.burn, valueAfter: predValueAfter, room, note: 'predation-burn' }] : []);
  }
  // 出生 = 角色注册 + 链上铸初始价值(链是真账:镜像价值必须与链余额一致,
  // 否则捕食结算会被合约"余额不足"裁零)
  async birth(addr, birthValue) {
    try {
      if (await this.registry.exists(addr)) return { ok: true, skipped: true };
    } catch { /* 链离线:走 birthSeed 入队 */ }
    // birthSeed=角色注册+种子铸造复合 op(审计 P1-4:两步分离时种子可能永远丢失);
    // 允许入队:镜像 birthValue 在 world.birth 已预置,重放成功后链↔镜像一致
    return this._exec('birthSeed', { addr, amt: birthValue },
      { kind: 'birth', addr, delta: birthValue, valueAfter: birthValue, room: -1, note: 'char-birth' },
      false,
      birthValue > 0 ? [{ kind: 'seed', addr, delta: birthValue, valueAfter: birthValue, room: -1, note: 'birth-seed' }] : [],
      { enqueueOnConnErr: true });
  }
  async transfer(from, to, nonce, deadline) {
    return this._exec('transfer', { from, to, nonce, deadline }, { kind: 'transfer', addr: from, delta: 0, valueAfter: 0, room: -1, note: `to=${to.slice(0, 10)}` }, false);
  }

  // 账号交易互换(同意即完全继承;2026-12-15)
  async swap(a, b) {
    return this._exec('swap', { a, b }, { kind: 'trade-swap', addr: a, delta: 0, valueAfter: 0, room: -1, note: `with=${b.slice(0, 10)}` }, false);
  }

  // 割肉(单向部分赠与;2026-12-15)
  async gift(from, to, pctBp) {
    return this._exec('gift', { from, to, pctBp }, { kind: 'gift', addr: from, delta: 0, valueAfter: 0, room: -1, note: `to=${to.slice(0, 10)} pct=${pctBp / 100}%` }, false);
  }

  async balance(addr) {
    try { return await this.ledger.balanceOf(addr); } catch { return null; }
  }

  // 对账:链余额 ↔ 服务器镜像(02 §4 常态化)
  async reconcile(mirrorEntries) {
    const deltas = [];
    for (const e of mirrorEntries) {
      const onchain = await this.balance(e.addr);
      if (onchain === null) continue;
      const d = Number(onchain) - e.mirror;
      if (d !== 0) deltas.push({ addr: e.addr, onchain: Number(onchain), mirror: e.mirror, delta: d });
    }
    this.lastReconcile = { at: new Date().toISOString(), checked: mirrorEntries.length, mismatches: deltas.length };
    this.reconcileDelta = deltas;
    try { fs.writeFileSync(RECON_FILE, JSON.stringify(this.lastReconcile, null, 1)); } catch {}
    if (deltas.length) this.log.warn(`[chain] 对账发现 ${deltas.length} 处镜像≠链(前3: ${deltas.slice(0, 3).map((x) => x.addr.slice(0, 8) + ':' + x.delta).join(', ')})`);
    return deltas;
  }

  // ---- 链上读取(镜像同步/转移校验用)----
  async balanceOf(addr) {
    try { return Number(await this.ledger.balanceOf(addr)); } catch { return null; }
  }
  async nonceOf(addr) {
    try { return Number(await this.registry.nonces(addr)); } catch { return null; }
  }
  async existsOnChain(addr) {
    try { return await this.registry.exists(addr); } catch { return null; }
  }

  status() {
    return {
      online: this.online, chainId: this.chainId,
      queueDepth: this.queue.length, deadLetters: this.deadLetters.length,
      lastReconcile: this.lastReconcile,
    };
  }
}

module.exports = { ChainOps, LEDGER_ABI, REGISTRY_ABI };