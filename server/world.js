'use strict';
// 世界核心:房间分片 + AOI + 捕食/物品/死亡重生/挂机衰减。
// 红线 R1:一切判定在这里(服务器权威),客户端只提交输入。
const crypto = require('crypto');

const ROOM_COUNT = 8; // Phase 1 固定 8 个房间(水域);分片 Phase2 再扩
const RARITY_CN = { rare: '稀有', epic: '史诗', legendary: '传说' }; // 珍贵道具全塘广播标签

class World {
  constructor(cfg, chain, sendRoom, sendTo, quests) {
    this.cfg = cfg;
    this.chain = chain; // 链编排层:价值变动走链,receipt 门控审计
    this.quests = quests || null; // 任务/成就钩子(可选注入)
    this.observers = new Map(); // specAddr -> roomId(观战转发)
    this.friends = new Map();      // addr -> Set<addr>(好友关系,双向)
    this.friendPending = new Map();  // toAddr -> {from, at}(60s TTL)

    this.parties = new Map();   // partyId -> Set<members>
    this.dormant = new Map();   // 休眠仓:断线+无操作超 idle.dormantAfterMs → 撤出活动房间(账号数据全保,登录自动恢复;2026-12-15)
    this.rareHook = null;       // 加密稀有事件钩子(index 设置:签名+联邦广播+归档;13 文档)
    this.invites = new Map();   // toAddr -> { from, at }
    const origSendRoom = sendRoom;
    const origSendTo = sendTo;
    this.sendTo = (addr, msg) => {
      origSendTo(addr, msg);
      for (const [obsAddr, obs] of this.observers) {
        if (obsAddr === addr) continue;
        const room = this.rooms.get(obs.room);
        if (!room) continue;
        if (msg.addr && (room.fish.has(msg.addr) || msg.addr === obs.target)) origSendTo(obsAddr, msg);
        else if (msg.id && typeof msg.id === 'string' && msg.id.startsWith(`n${obs.room}:`)) origSendTo(obsAddr, msg);
      }
    };
    this.sendRoom = (roomId, msg, excludeAddr) => {
      msg.room = roomId; // 观战/客户端视图过滤用
      origSendRoom(roomId, msg, excludeAddr);
      for (const [obsAddr, obs] of this.observers) {
        if (obs.room === roomId && obsAddr !== excludeAddr) origSendTo(obsAddr, msg);
      }
    };
    this.rooms = new Map();     // id -> { id, fish:Map, items:Map, itemSeq }
    for (let i = 0; i < ROOM_COUNT; i++) {
      this.rooms.set(i, { id: i, fish: new Map(), items: new Map(), npcs: new Map(), orgs: new Map(), itemSeq: 1 });
    }
    this.capSkips = 0;
    this.rejections = { not_bigger: 0, too_far: 0, cooldown: 0, cap: 0, bad_target: 0 };
  }

  // ---- 观战/组队状态 ----
  // observer 转发:pos/join/posGone 按 msg.addr + 房间域事件 + 该房 NPC 移动
  partyOf(addr) {
    for (const [id, members] of this.parties) if (members.has(addr)) return id;
    return null;
  }
  partyMembers(addr) {
    const id = this.partyOf(addr);
    return id ? [...this.parties.get(id)] : [addr];
  }
  // 护航加成:同房间有队员在 escortRadius 内 → gain ×(1+escortGainBonus)
  escortBonusFor(addr) {
    const id = this.partyOf(addr);
    if (!id) return 1;
    const room = this._roomOf(addr);
    if (!room) return 1;
    const self = room.fish.get(addr);
    if (!self) return 1;
    for (const m of this.parties.get(id)) {
      if (m === addr) continue;
      const f = room.fish.get(m);
      if (f && Math.hypot(f.x - self.x, f.y - self.y) <= this.cfg.party.escortRadius) return 1 + this.cfg.party.escortGainBonus;
    }
    return 1;
  }


  radiusOf(value) {
    const f = this.cfg.fish;
    const r = f.radiusBase + f.radiusGrowth * Math.log10(value / f.birthValue + 1);
    return Math.min(f.radiusMax, r);
  }

  _roomOf(addr) {
    for (const room of this.rooms.values()) if (room.fish.has(addr)) return room;
    return null;
  }

  assignRoom(preferAddr) {
    // 组队凝聚:有队员时优先进队员所在房间(未满)
    if (preferAddr) {
      const pid = this.partyOf(preferAddr);
      if (pid) {
        for (const m of this.parties.get(pid)) {
          if (m === preferAddr) continue;
          const room = this._roomOf(m);
          if (room) {
            let online = 0;
            for (const f of room.fish.values()) if (f.conn) online++;
            if (online < this.cfg.world.roomCapacity) return room;
          }
        }
      }
    }
    // 聚玩家:优先填入已有在线玩家且未满的房间(捕食玩法需要同房间);
    // 全满或全空时退化为 least-loaded。纯函数语义不变,改的是优先级。
    let bestFill = null;
    let bestLeast = null;
    for (const room of this.rooms.values()) {
      let online = 0;
      for (const f of room.fish.values()) if (f.conn) online++;
      if (!bestLeast || online < bestLeast.online) bestLeast = { room, online };
      if (online < this.cfg.world.roomCapacity && (!bestFill || online > bestFill.online)) bestFill = { room, online };
    }
    const best = bestFill || bestLeast;
    if (best.online >= this.cfg.world.roomCapacity) {
      console.warn(`[world] 房间 ${best.room.id} 在线 ${best.online} 超容量 ${this.cfg.world.roomCapacity}`);
    }
    return best.room;
  }

  birth(addr, pubkey) {
    if (this._roomOf(addr)) return this._roomOf(addr).fish.get(addr);
    // 休眠恢复:超时无操作撤入休眠仓的角色,登录时原样回房(账号信息自动保留)
    const dor = this.dormant.get(addr);
    if (dor) {
      this.dormant.delete(addr);
      dor.pubkey = pubkey || dor.pubkey;
      dor.lastActive = Date.now(); dor.lastSeen = Date.now();
      dor.lastMoveAt = Date.now(); dor.lastPosX = dor.x; dor.lastPosY = dor.y;
      dor.lastDecayAuditAt = Date.now();
      const droom = this.rooms.get(dor.roomId) || this.assignRoom(addr);
      dor.roomId = droom.id;
      droom.fish.set(addr, dor);
      return dor;
    }
    const room = this.assignRoom(addr);
    const fish = {
      addr, pubkey,
      roomId: room.id,
      x: Math.random() * this.cfg.world.width,
      y: Math.random() * this.cfg.world.height,
      value: this.cfg.fish.birthValue,
      form: 0,
      stats: { items: 0, npc: 0, pred: 0, evolves: 0, minutes: 0, days: 1, firstDay: new Date().toISOString().slice(0, 10) },
      titles: [],
      questDay: null,
      quests: null,
      conn: null,
      lastActive: Date.now(),   // 操作(move/eat)刷新 → 挂机衰减用它
      lastSeen: Date.now(),     // 任何消息刷新 → 活性/prune 用它(01 §2)
      lastMoveAt: 0, lastPosX: 0, lastPosY: 0,
      emitToday: 0, emitDay: '',
      eatenCooldown: new Map(),
      equip: { fin: 0, scale: 0, shell: 0 },
      skins: { owned: {}, equipped: null },
      aoiSeen: new Set(),
      pendingTax: 0, lastTaxAt: 0, lastTaxFlushAt: 0, lastDecayAuditAt: Date.now(),
      bornAt: Date.now(),
    };
    fish.lastPosX = fish.x; fish.lastPosY = fish.y;
    room.fish.set(addr, fish);
    // 新玩家进入全塘广播(2026-12-15 用户需求;重连不广播——仅新建角色时)
    this.broadcastEntry(addr);
    // 链上角色 birth 由 index 在认证后异步触发(可入队重试);裸 join 不广播(attach 会发完整 join,审计 P3-4)
    return fish;
  }

  // 新玩家进入全塘广播(系统 chat;800ms 防刷)
  broadcastEntry(addr) {
    const now = Date.now();
    if (now - (this._entryBcAt || 0) < 800) return;
    this._entryBcAt = now;
    const room = this._roomOf(addr);
    if (!room) return;
    this.sendRoom(room.id, { t: 'chat', addr: 'system', text: `🎉 新玩家 ${String(addr).slice(0, 10)}… 进入池塘`, ts: now, sys: true, sysRare: true });
  }

  attach(addr, conn) {
    const fish = this._roomOf(addr) && this._roomOf(addr).fish.get(addr);
    if (!fish) return null;
    fish.conn = conn;
    fish.lastActive = Date.now();
    fish.lastSeen = Date.now();
    // 重连重置限速窗口(审计 P1-5:否则挂机后重连首条 move 可无界位移)
    fish.lastMoveAt = Date.now();
    fish.lastPosX = fish.x; fish.lastPosY = fish.y;
    const room = this.rooms.get(fish.roomId) || this._roomOf(addr);
    if (!room) return null;
    // join 只广播给 AOI 内观察者(全房间广播会让远端客户端记住错误出生点,AOI 下永不修正)
    fish.aoiSeen = fish.aoiSeen || new Set();
    for (const other of room.fish.values()) {
      if (!other.conn || other.addr === addr) continue;
      other.aoiSeen = other.aoiSeen || new Set();
      if (this._dist(other, fish) <= this.cfg.fish.aoiRadius) {
        fish.aoiSeen.add(other.addr);
        other.aoiSeen.add(addr);
        this.sendTo(other.addr, { t: 'join', room: fish.roomId, addr, value: Math.floor(fish.value), x: fish.x, y: fish.y, r: this.radiusOf(fish.value), form: fish.form, titles: fish.titles, mood: fish.mood || '' });
      }
    }
    // 给新连接者发全房间快照(AOI 内),并初始化 aoiSeen 配对(AOI enter/leave 状态)
    fish.aoiSeen = new Set();
    for (const other of room.fish.values()) {
      if (other.addr === addr || !other.conn) continue;
      if (this._dist(other, fish) <= this.cfg.fish.aoiRadius) {
        fish.aoiSeen.add(other.addr);
        other.aoiSeen.add(addr);
        this.sendTo(addr, { t: 'join', addr: other.addr, value: Math.floor(other.value), x: other.x, y: other.y, r: this.radiusOf(other.value), form: other.form, titles: other.titles, mood: other.mood || '' });
      }
    }
    // 野鱼快照(房间满员后无新 npcSpawn,新客户端必须补发当前存量)
    for (const npc of room.npcs.values()) {
      if (!npc.seenBy) npc.seenBy = new Set();
      npc.seenBy.add(addr);
      this.sendTo(addr, { t: 'npcSpawn', id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y), value: npc.value });
    }
    // org 快照(生态层:新客户端补发当前存量,否则后加入者看不到已生成的海洋生物)
    for (const o of (room.orgs || new Map()).values()) {
      this.sendTo(addr, { t: 'orgSpawn', room: room.id, id: o.id, species: o.speciesId, x: Math.round(o.x), y: Math.round(o.y) });
    }
    // 物品快照(同理:满房间后无新 itemSpawn,存量必须下发,否则进门看不见任何食物)
    for (const it of room.items.values()) {
      this.sendTo(addr, { t: 'itemSpawn', id: it.id, x: Math.round(it.x), y: Math.round(it.y), shape: it.tier.shape, color: it.tier.color, value: it.tier.value, name: it.tier.name });
    }
    return fish;
  }

  detach(addr) {
    const room = this._roomOf(addr);
    if (!room) return;
    const fish = room.fish.get(addr);
    if (fish) fish.conn = null;
    // 泄漏审计(2026-12-14):断连必须清视图配对,否则 aoiSeen/seenBy 随 churn 累积
    for (const other of room.fish.values()) {
      if (other.addr === addr) continue;
      other.aoiSeen.delete(addr);
      if (fish) fish.aoiSeen.delete(other.addr);
    }
    for (const npc of room.npcs.values()) npc.seenBy.delete(addr);
    for (const k of [...this.observers.keys()]) if (k === addr) this.observers.delete(k);
    this.sendRoom(room.id, { t: 'leave', addr });
  }

  _dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  touchSeen(addr) {
    const room = this._roomOf(addr);
    if (room && room.fish.has(addr)) room.fish.get(addr).lastSeen = Date.now();
  }

  move(addr, x, y) {
    const room = this._roomOf(addr);
    if (!room) return;
    const fish = room.fish.get(addr);
    const now = Date.now();
    const r = this.radiusOf(fish.value);
    // 边界
    x = Math.max(r, Math.min(this.cfg.world.width - r, x));
    y = Math.max(r, Math.min(this.cfg.world.height - r, y));
    // 限速(反瞬移):超出按最大速度钳制;dt 设上限防"挂机后重连首条 move 无界位移"(审计 P1-5)
    const dt = Math.min(5, (now - fish.lastMoveAt) / 1000);
    if (fish.lastMoveAt > 0 && dt > 0) {
      const finBonus = 1 + fish.equip.fin * this.cfg.equip.slots.fin.speedBonusPerTier;
      // 加速键生效期客户端提速由服务器钳制校验(防作弊)
      const maxDist = this.cfg.fish.maxSpeed * finBonus * (fish.sprintUntil > now ? this.cfg.sprint.mult : 1) * dt * 1.5;
      const d = Math.hypot(x - fish.lastPosX, y - fish.lastPosY);
      if (d > maxDist) {
        const k = maxDist / d;
        x = fish.lastPosX + (x - fish.lastPosX) * k;
        y = fish.lastPosY + (y - fish.lastPosY) * k;
      }
    }
    fish.x = x; fish.y = y;
    fish.lastMoveAt = now; fish.lastPosX = x; fish.lastPosY = y;
    fish.lastActive = now;
    fish.decayAppliedHours = 0; // 操作即重置衰减窗口
    this.broadcastAoi(fish);
  }

  // AOI enter/leave 广播(Phase 4 带宽优化):
  // 只给视野内观察者发 pos;进入视野发 join 快照(修复幽灵:新进入者不会停留在旧出生点),
  // 离开视野发 posGone。复杂度 O(邻域) 而非 O(房间人数)。
  broadcastAoi(fish) {
    const room = this._roomOf(fish.addr);
    if (!room) return;
    for (const other of room.fish.values()) {
      if (!other.conn || other.addr === fish.addr) continue;
      const d = Math.hypot(other.x - fish.x, other.y - fish.y);
      const inAoi = d <= this.cfg.fish.aoiRadius;
      const wasIn = fish.aoiSeen.has(other.addr);
      if (inAoi && !wasIn) {
        fish.aoiSeen.add(other.addr);
        other.aoiSeen.add(fish.addr);
        this.sendTo(other.addr, { t: 'join', room: fish.roomId, addr: fish.addr, value: Math.floor(fish.value), x: fish.x, y: fish.y, r: this.radiusOf(fish.value), form: fish.form, titles: fish.titles, mood: fish.mood || '' });
      } else if (inAoi && wasIn) {
        this.sendTo(other.addr, { t: 'pos', room: fish.roomId, addr: fish.addr, x: fish.x, y: fish.y, value: Math.floor(fish.value), r: this.radiusOf(fish.value), form: fish.form, titles: fish.titles, mood: fish.mood || '' });
      } else if (!inAoi && wasIn) {
        fish.aoiSeen.delete(other.addr);
        other.aoiSeen.delete(fish.addr);
        this.sendTo(other.addr, { t: 'posGone', room: fish.roomId, addr: fish.addr });
      }
    }
    // 观战者:目标鱼的每次移动无视 AOI 直达(观战语义=跟踪目标)
    for (const [obsAddr, obs] of this.observers) {
      if (obs.room === fish.roomId && obs.target === fish.addr) {
        this.sendTo(obsAddr, { t: 'pos', room: fish.roomId, addr: fish.addr, x: fish.x, y: fish.y, value: Math.floor(fish.value), r: this.radiusOf(fish.value), form: fish.form, titles: fish.titles, mood: fish.mood || '' });
      }
    }
  }

  async eatItem(addr, itemId) {
    const room = this._roomOf(addr);
    if (!room) return;
    const fish = room.fish.get(addr);
    const item = room.items.get(itemId);
    if (!item || item.roomId !== room.id) return;
    fish.lastActive = Date.now();
    fish.decayAppliedHours = 0;
    const reach = this.radiusOf(fish.value) + 10 + this.cfg.items.eatReachBonus;
    if (Math.hypot(item.x - fish.x, item.y - fish.y) > reach) { this.rejections.too_far++; return; }
    // 日帽预检(P43.2:超帽直接 reject,不制造风暴;链上还有第二道帽)
    const today = new Date().toISOString().slice(0, 10);
    if (fish.emitDay !== today) { fish.emitDay = today; fish.emitToday = 0; }
    if (fish.emitToday + item.tier.value > this.cfg.caps.emitPerFishPerDay) {
      this.capSkips++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'cap' });
      return;
    }
    // 同步预留物品(防并发消息对同一物品双重 mint);链上失败放回
    room.items.delete(itemId);
    // chain-first:链上 mint 确认后(receipt 门控)才消费物品+更新镜像
    const r = await this.chain.emit(addr, item.tier.value, fish.value + item.tier.value, room.id);
    if (!r.ok) {
      room.items.set(itemId, item);
      this.sendRoom(room.id, { t: 'itemSpawn', id: itemId, x: item.x, y: item.y, shape: item.tier.shape, color: item.tier.color, value: item.tier.value, name: item.tier.name });
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') });
      return;
    }
    fish.emitToday += item.tier.value;
    fish.value += item.tier.value;
    if (this.quests) {
      fish.stats.items++;
      this.quests.addProgress(fish, 'items', 1);
      const un = this.quests.checkAchievements(fish);
      if (un.length) {
        this.sendTo(addr, { t: 'titleUpd', titles: fish.titles, mood: fish.mood || '' });
        this.grantTitleBonus(fish, room, un);
        this.grantAchievementSkins(fish, room, un);
      }
    }
    this.sendRoom(room.id, { t: 'itemGone', id: itemId }); // 不能排除吃者:客户端 eatResult 不乐观删除,靠这条消息删本地实体
    this.sendTo(addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
    this.sendTo(addr, { t: 'eatResult', ok: true, kind: 'item', gained: item.tier.value });
    // 珍贵道具全鱼塘广播(宝石档物资 value≥125)
    if (item.tier.value >= 125) this.broadcastRareEat(addr, `珍贵物资(value ${item.tier.value})`, true);
  }

  async eatPredator(addr, targetAddr) {
    const room = this._roomOf(addr);
    if (!room) return;
    const fish = room.fish.get(addr);
    const target = room.fish.get(targetAddr);
    fish.lastActive = Date.now();
    if (!target || target.addr === addr || !target.conn) {
      this.rejections.bad_target++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'bad_target' });
      return;
    }
    const now = Date.now();
    // 24h 内同一捕食者对同一猎物只结算一次(防守尸/刷分,D9 兜底;跨捕食者不互斥,见审计 P3-19)
    const last = fish.eatenCooldown.get(targetAddr) || 0;
    if (now - last < this.cfg.antiAbuse.preyCooldownMs) {
      this.rejections.cooldown++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'cooldown' });
      return;
    }
    const reach = this.radiusOf(fish.value) + this.radiusOf(target.value);
    const dd = Math.hypot(target.x - fish.x, target.y - fish.y);
    if (dd > reach) {
      this.rejections.too_far++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'too_far' });
      return;
    }
    if (!(fish.value > target.value)) {
      this.rejections.not_bigger++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'not_bigger' });
      return;
    }
    // 同步预留:防并发消息对同一猎物双重结算(同捕食者用 cooldown,跨捕食者用 pendingEat)
    if (target.pendingEat) {
      this.rejections.bad_target++;
      this.sendTo(addr, { t: 'eatResult', ok: false, reason: 'bad_target' });
      return;
    }
    target.pendingEat = addr;
    fish.eatenCooldown.set(targetAddr, now);
    // 结算:D3 损 20%(其中 75% 份额转移给捕食者 + 25% 烧毁);D10 保底入损上限:
    // loss = min(20%*preyValue, preyValue-floor) → 猎物价值永不低于保底,镜像与合约同公式
    const preyValue = Math.floor(target.value);
    const floorV = this.cfg.fish.birthValue;
    // 装备/护航修正:壳减损、鳞增 gain、同房队员护航增 gain(bp 与链上同公式)
    const lossBp = Math.round(this.cfg.fish.preyLossRatio * 10000 * (1 - fish.equip.shell * this.cfg.equip.slots.shell.lossReducePerTier));
    const escort = this.escortBonusFor(addr);
    const gainShareBp = Math.min(10000, Math.round((this.cfg.fish.predatorGainRatio / this.cfg.fish.preyLossRatio) * 10000 * (1 + fish.equip.scale * this.cfg.equip.slots.scale.gainBonusPerTier) * escort));
    const uncapped = Math.floor(preyValue * lossBp / 10000);
    const loss = Math.min(uncapped, Math.max(0, preyValue - floorV));
    const gain = Math.floor(loss * gainShareBp / 10000);
    const burn = loss - gain;
    if (loss > 0) {
      // chain-first:链上 predationSettle 确认后才更新镜像+重生
      const r = await this.chain.predation(targetAddr, addr, preyValue, fish.value + gain, room.id, { lossBp, gainShareBp, floor: floorV, gain, burn });
      if (!r.ok) {
        target.pendingEat = null;
        fish.eatenCooldown.delete(targetAddr);
        this.sendTo(addr, { t: 'eatResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') });
        return;
      }
      target.value -= loss;
    }
    target.pendingEat = null;
    fish.value += gain;
    fish.stats.pred++;
    if (this.quests) {
      const un = this.quests.checkAchievements(fish);
      if (un.length) {
        this.sendTo(addr, { t: 'titleUpd', titles: fish.titles, mood: fish.mood || '' });
        this.grantTitleBonus(fish, room, un);
        this.grantAchievementSkins(fish, room, un);
      }
    }
    // 清理过期冷却记录
    for (const [k, ts] of fish.eatenCooldown) if (now - ts > this.cfg.antiAbuse.preyCooldownMs) fish.eatenCooldown.delete(k);
    // 猎物重生:随机出生地(D:出生点随机)
    target.x = Math.random() * this.cfg.world.width;
    target.y = Math.random() * this.cfg.world.height;
    target.lastPosX = target.x; target.lastPosY = target.y; target.lastMoveAt = Date.now();
    this.broadcastAoi(target); // 传送后重建 AOI 配对(旧视野 posGone,新视野 join) // 重生重置限速窗口(P1-5)
    this.sendRoom(room.id, { t: 'died', addr: targetAddr, byAddr: addr, newValue: Math.floor(target.value), x: target.x, y: target.y, floored: loss < uncapped });
    this.sendTo(addr, { t: 'eatResult', ok: true, kind: 'predation', gained: gain, preyAddr: targetAddr });
    this.sendTo(targetAddr, { t: 'value', value: Math.floor(target.value) });
  }

  // ---- 进化(D11/D18):转生式——消耗价值换形态跃迁+体型重置(价值=新起点)----
  // 称号解锁价值奖励(价值与荣誉称号挂钩):每解锁一个称号一次性发放 titleBonus
  async grantTitleBonus(fish, room, unlocked) {
    if (!unlocked || !unlocked.length || !this.cfg.titleBonus) return;
    for (const u of unlocked) {
      const r = await this.chain.emit(fish.addr, this.cfg.titleBonus, fish.value + this.cfg.titleBonus, room.id, `title-bonus:${u.id}`);
      if (r.ok) {
        fish.value += this.cfg.titleBonus;
        this.sendTo(fish.addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
      }
    }
  }

  // 皮肤稀有度按 weight 轮盘(研究依据:IUCN 稀缺度分级 + 游戏界 Common→Secret 惯例)
  rollSkinTier() {
    const tiers = this.cfg.skins.tiers;
    const total = tiers.reduce((a2, t) => a2 + t.weight, 0);
    let r = Math.random() * total;
    for (const t of tiers) { r -= t.weight; if (r <= 0) return t; }
    return tiers[tiers.length - 1];
  }
  skinScore(fish) {
    const tiers = Object.fromEntries(this.cfg.skins.tiers.map((t) => [t.id, t]));
    const muts = Object.fromEntries((this.cfg.skins.mutations || []).map((m) => [m.id, m]));
    return Object.entries(fish.skins.owned).reduce((a2, [key, n]) => {
      const [base, mutId] = key.split(':');
      if (!tiers[base]) return a2;
      const mult = mutId && muts[mutId] ? muts[mutId].pointsMult : 1;
      return a2 + tiers[base].points * mult * n;
    }, 0);
  }
  // 掉落/授予皮肤:重复转价值补偿(emit,进日帽+审计)
  async grantSkin(fish, room, tierId, via, mutForce) {
    const tier = this.cfg.skins.tiers.find((t) => t.id === tierId);
    if (!tier) return null;
    // 变异 roll(研究背书:观赏鱼 albino/melanistic/golden/bioluminescent 因稀有受追捧)
    let mut = null;
    if (mutForce) {
      mut = (this.cfg.skins.mutations || []).find((m) => m.id === mutForce) || null;
    } else if (Math.random() < (this.cfg.skins.mutationRate || 0)) {
      const ms = this.cfg.skins.mutations || [];
      const total = ms.reduce((a2, m) => a2 + m.weight, 0);
      let r = Math.random() * total;
      for (const m of ms) { r -= m.weight; if (r <= 0) { mut = m; break; } }
    }
    const key = mut ? `${tierId}:${mut.id}` : tierId;
    const dup = !!fish.skins.owned[key];
    if (dup) {
      const comp = this.cfg.skins.dupComp[tierId] || 0;
      if (comp > 0) {
        const r = await this.chain.emit(fish.addr, comp, fish.value + comp, room.id, `skin-dup-comp:${tierId}`);
        if (r.ok) {
          fish.value += comp;
          this.sendTo(fish.addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
        }
      }
      fish.skins.owned[key] += 1;
    } else {
      fish.skins.owned[key] = 1;
    }
    this.sendTo(fish.addr, { t: 'skinDrop', tier: tierId, mut: mut ? mut.id : null, dup, via, score: this.skinScore(fish) });
    this.sendTo(fish.addr, { t: 'skinUpdate', owned: fish.skins.owned, equipped: fish.skins.equipped, score: this.skinScore(fish) });
    return { tier, dup, mut };
  }
  async grantAchievementSkins(fish, room, unlocked) {
    const map = this.cfg.skins.achievementSkins || {};
    for (const u of unlocked || []) {
      const tierId = map[u.id];
      if (tierId) await this.grantSkin(fish, room, tierId, 'achievement');
    }
  }

  // ---- 海洋生态层(orgs):营养级食物网,玩家按 form 食谱捕食 ----
  ecoSpecies(id) {
    return this.cfg.eco.species.find((x) => x.id === id);
  }
  orgSpawnTick(now) {
    const eco = this.cfg.eco;
    for (const room of this.rooms.values()) {
      if (!room.orgs) room.orgs = new Map();
      const byTrophic = { 1: 0, 2: 0, 3: 0, 4: 0 };
      for (const o of room.orgs.values()) byTrophic[this.ecoSpecies(o.speciesId).trophic]++;
      for (const t of [1, 2, 3, 4]) {
        const quota = eco.quotas[String(t)] || 0;
        while (byTrophic[t] < quota && room.orgs.size < eco.maxPerRoom) {
          const pool = eco.species.filter((x) => x.trophic === t);
          const total = pool.reduce((a2, x) => a2 + x.weight, 0);
          let r = Math.random() * total;
          let sp = pool[pool.length - 1];
          for (const x of pool) { r -= x.weight; if (r <= 0) { sp = x; break; } }
          const org = {
            id: `o${room.id}:${room.itemSeq++}`,
            roomId: room.id,
            speciesId: sp.id,
            x: 60 + Math.random() * (this.cfg.world.width - 120),
            y: 60 + Math.random() * (this.cfg.world.height - 120),
            heading: Math.random() * Math.PI * 2,
            nextTurnAt: now + 2000 + Math.random() * 4000,
            bornAt: now,
          };
          room.orgs.set(org.id, org);
          byTrophic[t]++;
          this.sendRoom(room.id, { t: 'orgSpawn', room: room.id, id: org.id, species: sp.id, x: Math.round(org.x), y: Math.round(org.y) });
        }
      }
    }
  }
  // 加密稀有刷新:index epoch 调用(位置由种子派生,确定性;13 文档 §1)
  spawnRare(roomId, speciesId, x, y, rareMeta) {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    if (!room.orgs) room.orgs = new Map();
    const org = {
      id: `o${room.id}:${room.itemSeq++}`,
      roomId: room.id,
      speciesId,
      x, y,
      heading: Math.random() * Math.PI * 2,
      nextTurnAt: Date.now() + 2000 + Math.random() * 4000,
      bornAt: Date.now(),
      rareMeta: rareMeta || null,
    };
    room.orgs.set(org.id, org);
    this.sendRoom(room.id, { t: 'orgSpawn', room: room.id, id: org.id, species: speciesId, x: Math.round(x), y: Math.round(y) });
    return org;
  }

  // 珍贵道具全鱼塘广播(用户需求 2026-12-15):吃到 rare+ org / 宝石档物资 → 全房系统 chat
  broadcastRareEat(addr, label, sysRare) {
    const room = this._roomOf(addr);
    if (!room) return;
    const now = Date.now();
    if (now - (this._rareBcAt || 0) < 1500) return; // 防刷:两次广播最小间隔
    this._rareBcAt = now;
    this.sendRoom(room.id, { t: 'chat', addr: 'system', text: `🎉 ${String(addr).slice(0, 10)}… 吃到 ${label}`, ts: now, sys: true, sysRare: !!sysRare });
  }

  orgTick(now) {
    const eco = this.cfg.eco;
    const lifeByT = eco.lifetimeByTrophic || {};
    for (const room of this.rooms.values()) {
      if (!room.orgs) continue;
      // 游荡 + 寿命周转(10 文档 §3):static 固着不动;寿命到期移除→生成 tick 补位
      // (否则固着物种累积占满配额,把动态物种挤出生成池)
      const moving = [];
      for (const [oid, o] of [...room.orgs.entries()]) {
        const sp = this.ecoSpecies(o.speciesId);
        const life = sp.lifetimeMs || lifeByT[String(sp.trophic)] || 0;
        if (life > 0 && now - o.bornAt > life) {
          room.orgs.delete(oid);
          this.sendRoom(room.id, { t: 'orgGone', room: room.id, id: oid, by: 'lifetime' });
          continue;
        }
        if (sp.move === 'static') continue; // 固着:不移动、不广播
        if (now >= o.nextTurnAt) { o.heading += (Math.random() - 0.5) * 1.6; o.nextTurnAt = now + 2000 + Math.random() * 4000; }
        // 速度价值驱动:植物(trophic 1)不动;价值越高跑得越快(用户需求 2026-12-15)
        const os = this.cfg.eco.orgSpeed;
        const speed = sp.trophic === 1 ? 0 : Math.min(os.max, os.base + sp.value * os.perValue) * (sp.speedMul || 1);
        o.x = Math.max(40, Math.min(this.cfg.world.width - 40, o.x + Math.cos(o.heading) * speed * (eco.orgTickMs / 1000)));
        o.y = Math.max(40, Math.min(this.cfg.world.height - 40, o.y + Math.sin(o.heading) * speed * (eco.orgTickMs / 1000)));
        moving.push(o);
      }
      // 营养级互捕:消费者吃 eats 列表内邻近猎物(概率限流)
      for (const pred of [...room.orgs.values()]) {
        const sp = this.ecoSpecies(pred.speciesId);
        if (!sp.eats || !sp.eats.length) continue;
        for (const preyId of [...room.orgs.keys()]) {
          if (preyId === pred.id) continue;
          const prey = room.orgs.get(preyId);
          if (!prey) continue;
          const ps = this.ecoSpecies(prey.speciesId);
          if (!sp.eats.includes(ps.id)) continue;
          if (Math.hypot(prey.x - pred.x, prey.y - pred.y) > eco.orgPredRadius) continue;
          if (Math.random() < eco.orgPredationChance) {
            room.orgs.delete(preyId);
            this.sendRoom(room.id, { t: 'orgGone', room: room.id, id: preyId, by: 'predation' });
            break;
          }
        }
      }
      // 广播移动(节流;static 固着物种不移动不广播,10 文档 §3)
      // 注:节流键按房间隔离——原全局 _orgMoveAt 会被 room0 每 tick 刷新,导致 room1-7 移动广播永久跳过
      if (now - (room._orgMoveAt || 0) >= eco.orgTickMs && moving.length) {
        room._orgMoveAt = now;
        for (const o of moving) {
          this.sendRoom(room.id, { t: 'orgMove', room: room.id, id: o.id, x: Math.round(o.x), y: Math.round(o.y) });
        }
      }
    }
  }
  // 玩家捕食 org:食谱=form 对应营养级上限;chain-first
  async eatOrg(addr, orgId) {
    const room = this._roomOf(addr);
    if (!room || !room.orgs) return;
    const fish = room.fish.get(addr);
    const org = room.orgs.get(orgId);
    if (!org) { this.sendTo(addr, { t: 'orgEatResult', ok: false, reason: 'no_org' }); return; } // 不静默:跨房间/已消失可诊断
    fish.lastActive = Date.now();
    fish.decayAppliedHours = 0;
    const sp = this.ecoSpecies(org.speciesId);
    const capIdx = Math.min(fish.form, this.cfg.eco.dietByForm.length - 1);
    const cap = this.cfg.eco.dietByForm[capIdx];
    if (sp.trophic > cap) { this.sendTo(addr, { t: 'orgEatResult', ok: false, reason: 'diet' }); return; }
    const reach = this.radiusOf(fish.value) + 16;
    if (Math.hypot(org.x - fish.x, org.y - fish.y) > reach) { this.sendTo(addr, { t: 'orgEatResult', ok: false, reason: 'too_far' }); return; }
    const today = new Date().toISOString().slice(0, 10);
    if (fish.emitDay !== today) { fish.emitDay = today; fish.emitToday = 0; }
    if (fish.emitToday + sp.value > this.cfg.caps.emitPerFishPerDay) {
      this.capSkips++;
      this.sendTo(addr, { t: 'orgEatResult', ok: false, reason: 'cap' });
      return;
    }
    // 同步预留(审计坑 #8 同类:防并发 eatOrg 消息对同一 org 双重 mint);链上失败放回+补广播
    room.orgs.delete(orgId);
    const r = await this.chain.emit(addr, sp.value, fish.value + sp.value, room.id, `org:${org.speciesId}`);
    if (!r.ok) {
      room.orgs.set(orgId, org);
      this.sendRoom(room.id, { t: 'orgSpawn', room: room.id, id: org.id, species: sp.id, x: Math.round(org.x), y: Math.round(org.y) });
      this.sendTo(addr, { t: 'orgEatResult', ok: false, reason: r.reason || 'chain_fail' });
      return;
    }
    fish.emitToday += sp.value;
    fish.value += sp.value;
    // 加密稀有:抢先吃者大幅奖励 + 周围跟随者份额(chain-first,每人一 tx;13 文档 §2)
    if (sp.id === this.cfg.rare.speciesId && org.rareMeta) {
      const rc = this.cfg.rare;
      const rMajor = await this.chain.emit(addr, rc.majorBonus, fish.value + rc.majorBonus, room.id, 'rare-major');
      if (rMajor.ok) {
        fish.value += rc.majorBonus;
        const followers = [];
        const near = [...room.fish.values()]
          .filter((o) => o.conn && o.addr !== addr)
          .map((o) => ({ o, d: Math.hypot(o.x - org.x, o.y - org.y) }))
          .filter((t) => t.d <= rc.followRadius)
          .sort((a, b) => a.d - b.d)
          .slice(0, rc.followCap);
        for (const t of near) {
          const share = Math.floor(rc.majorBonus * rc.followShareBp / 10000);
          const rF = await this.chain.emit(t.o.addr, share, t.o.value + share, room.id, 'rare-follow');
          if (rF.ok) { t.o.value += share; followers.push({ addr: t.o.addr, bonus: share }); }
        }
        if (this.rareHook) this.rareHook({ ...org.rareMeta, eatenBy: addr, ts: Date.now(), major: rc.majorBonus, followers });
      }
    }
    // 珍贵道具全鱼塘广播(rare+ org)
    if (sp.rarity && RARITY_CN[sp.rarity]) this.broadcastRareEat(addr, `${RARITY_CN[sp.rarity]}·${sp.name}`, true);
    this.sendRoom(room.id, { t: 'orgGone', room: room.id, id: orgId });
    this.sendTo(addr, { t: 'orgEatResult', ok: true, gained: sp.value, species: sp.name });
    this.sendTo(addr, { t: 'value', value: Math.floor(fish.value), emitToday: fish.emitToday });
  }

  canEvolve(fish) {
    const ev = this.cfg.evolution;
    if (!ev.enabled || !fish) return false;
    return fish.form < ev.thresholds.length && fish.value >= ev.thresholds[fish.form];
  }

  async evolve(addr) {
    const room = this._roomOf(addr);
    if (!room) return;
    const fish = room.fish.get(addr);
    if (fish.evolving) { // 并发预留(审计 P2-1:防双 evolve 越界 forms)
      this.sendTo(addr, { t: 'evolveResult', ok: false, reason: 'in_flight' });
      return;
    }
    if (!this.canEvolve(fish)) {
      this.sendTo(addr, { t: 'evolveResult', ok: false, reason: 'not_ready' });
      return;
    }
    fish.evolving = true;
    const ev = this.cfg.evolution;
    const consumed = Math.floor(fish.value * (1 - ev.keepRatio));
    const newValue = fish.value - consumed;
    fish.lastActive = Date.now();
    // chain-first:链上 burn 确认后才更新镜像+形态(最大 sink)
    const r = await this.chain.burn(addr, consumed, newValue, room.id);
    if (!r.ok) {
      fish.evolving = false;
      this.sendTo(addr, { t: 'evolveResult', ok: false, reason: r.reason || (r.failed === 'conn' ? 'chain_offline' : 'chain_fail') });
      return;
    }
    fish.evolving = false;
    fish.value = newValue;
    fish.form += 1;
    fish.stats.evolves++;
    if (this.quests) {
      const un = this.quests.checkAchievements(fish);
      if (un.length) {
        this.sendTo(addr, { t: 'titleUpd', titles: fish.titles, mood: fish.mood || '' });
        this.grantTitleBonus(fish, room, un);
        this.grantAchievementSkins(fish, room, un);
      }
    }
    const form = ev.forms[fish.form];
    this.sendRoom(room.id, { t: 'evolved', addr, form: fish.form, name: form.name, color: form.color, newValue: Math.floor(fish.value) });
    this.sendTo(addr, { t: 'evolveResult', ok: true, form: fish.form, name: form.name });
    this.sendTo(addr, { t: 'value', value: Math.floor(fish.value) });
  }

  // ---- 账号转移成功后:移除旧角色镜像(链上余额已随 registry 迁移)----
  removeFish(addr) {
    const room = this._roomOf(addr);
    if (!room) return;
    room.fish.delete(addr);
    this.sendRoom(room.id, { t: 'leave', addr });
  }

  // dev-admin/对账用:直接设置镜像价值(链=权威账本)
  roomOf(addr) { return this._roomOf(addr); }

  getValue(addr) {
    const room = this._roomOf(addr);
    return room && room.fish.has(addr) ? room.fish.get(addr).value : null;
  }
  setValue(addr, val) {
    const room = this._roomOf(addr);
    if (room && room.fish.has(addr)) { room.fish.get(addr).value = val; return true; }
    return false;
  }

  // 物品刷新 tick
  itemTick() {
    for (const room of this.rooms.values()) {
      if (room.items.size >= this.cfg.items.maxPerRoom) continue;
      for (let i = 0; i < this.cfg.items.spawnPerTick; i++) {
        if (room.items.size >= this.cfg.items.maxPerRoom) break;
        const tier = this._pickTier();
        const item = {
          id: `${room.id}:${room.itemSeq++}`,
          roomId: room.id,
          x: Math.random() * this.cfg.world.width,
          y: Math.random() * this.cfg.world.height,
          tier,
        };
        room.items.set(item.id, item);
        this.sendRoom(room.id, {
          t: 'itemSpawn', id: item.id, x: Math.round(item.x), y: Math.round(item.y),
          shape: tier.shape, color: tier.color, value: tier.value, name: tier.name,
        });
      }
    }
  }

  _pickTier() {
    const tiers = this.cfg.items.tiers;
    const total = tiers.reduce((s, t) => s + t.weight, 0);
    let roll = Math.random() * total;
    for (const t of tiers) { roll -= t.weight; if (roll <= 0) return t; }
    return tiers[tiers.length - 1];
  }

  // 挂机衰减 tick(D5:在线且超 grace 才扣,0.1%/小时)
  decayTick(now) {
    const { graceMs, decayPerHour, auditBucketMs } = this.cfg.idle;
    const tax = this.cfg.tax;
    for (const room of this.rooms.values()) {
      for (const fish of room.fish.values()) {
        // 持有税(反囤积 sink,02 §3):超阈值部分按日计提,链上 batch burn;在线离线都计提
        if (tax && fish.value > tax.holdingThreshold) {
          // 按真实经过时间计提(rate 为日率 → 小时率 = rate/24)
          if (!fish.lastTaxAt) fish.lastTaxAt = now;
          const elapsedH = (now - fish.lastTaxAt) / 3600000;
          fish.lastTaxAt = now;
          const owed = ((fish.value - tax.holdingThreshold) * tax.holdingPerDay * elapsedH) / 24;
          fish.pendingTax = (fish.pendingTax || 0) + owed;
          if (now - (fish.lastTaxFlushAt || 0) >= tax.flushBucketMs && fish.pendingTax >= 1 && !fish.taxInFlight) {
            const amt = Math.floor(fish.pendingTax);
            fish.taxInFlight = true;
            fish.lastTaxFlushAt = now;
            this.chain.burn(fish.addr, amt, fish.value - amt, room.id)
              .then((r) => { if (r.ok) { fish.value -= amt; fish.pendingTax -= amt; } })
              .catch(() => {})
              .finally(() => { fish.taxInFlight = false; });
          }
        }
        if (!fish.conn) continue; // 下线不衰减(税照提)
        // 活跃时长 accrual:在线即按小时率累积,批量 mint(进日帽,chain-first)
        if (this.cfg.accrual && this.cfg.accrual.perHour > 0) {
          fish.pendingAccrual = (fish.pendingAccrual || 0) + this.cfg.accrual.perHour * (this.cfg.idle.tickMs / 3600000);
          if (now - (fish.lastAccrualFlushAt || 0) >= this.cfg.accrual.flushMs && fish.pendingAccrual >= this.cfg.accrual.minFlush && !fish.accrualInFlight) {
            const amt = Math.floor(fish.pendingAccrual);
            fish.accrualInFlight = true;
            fish.lastAccrualFlushAt = now;
            this.chain.emit(fish.addr, amt, fish.value + amt, room.id, 'accrual')
              .then((r) => { if (r.ok) { fish.value += amt; fish.pendingAccrual -= amt; } })
              .catch(() => {})
              .finally(() => { fish.accrualInFlight = false; });
          }
        }
        const idleFor = now - fish.lastActive - graceMs;
        if (idleFor <= 0) continue;
        const totalHours = idleFor / 3600000;
        const pendingHours = totalHours - (fish.decayAppliedHours || 0);
        if (pendingHours <= 0) continue;
        const factor = Math.pow(1 - this.cfg.idle.decayPerHour, pendingHours);
        const theoretical = Math.max(fish.value * factor, this.cfg.fish.birthValue);
        const owed = fish.value - theoretical;
        if (owed < 1) continue;
        // 链上 burn 批量 Flush(每鱼每桶一条 tx);镜像仅在链确认后更新(chain-first);
        // queued/failed 时 pendingHours 保持,下桶重试
        if (now - fish.lastDecayAuditAt >= auditBucketMs && !fish.decayInFlight) {
          const amt = Math.floor(owed);
          const hoursAtFlush = pendingHours;
          fish.decayInFlight = true;
          fish.lastDecayAuditAt = now;
          this.chain.burn(fish.addr, amt, fish.value - amt, room.id)
            .then((r) => {
              if (r.ok) {
                fish.value -= amt;
                fish.decayAppliedHours = (fish.decayAppliedHours || 0) + hoursAtFlush;
              }
            })
            .catch(() => {})
            .finally(() => { fish.decayInFlight = false; });
        }
      }
    }
  }

  // 清理:45s 无消息 → 离线(落盘由 index 统一 save)
  pruneTick(now) {
    this.sweepDormant(now);
    for (const room of this.rooms.values()) {
      for (const fish of room.fish.values()) {
        if (fish.conn && now - fish.lastSeen > this.cfg.net.pruneMs) {
          const ws = fish.conn;
          this.detach(fish.addr);
          // 关连接迫使客户端完整重连(审计 P3-17:半僵尸态收不到他人广播)
          try { ws.close(4005, 'idle'); } catch {}
        }
      }
    }
  }

  // 休眠扫描:断线且无操作超 dormantAfterMs → 撤出活动房间进休眠仓。
  // 界面/排行榜/stats 不再出现闲置角色;账号数据在仓里全保,登录 birth 自动恢复
  sweepDormant(now) {
    const after = this.cfg.idle.dormantAfterMs;
    if (!(after > 0)) return;
    for (const room of this.rooms.values()) {
      for (const [addr, f] of [...room.fish.entries()]) {
        if (!f.conn && now - f.lastActive > after) {
          room.fish.delete(addr);
          this.dormant.set(addr, f);
        }
      }
    }
  }

  stats() {
    const out = { rooms: {}, totalOnline: 0, totalFish: 0, totalItems: 0, capSkips: this.capSkips, rejections: this.rejections };
    let aoiSeen = 0, seenBy = 0, cooldown = 0;
    for (const room of this.rooms.values()) {
      let online = 0;
      for (const f of room.fish.values()) {
        if (f.conn) online++;
        aoiSeen += f.aoiSeen ? f.aoiSeen.size : 0;
        cooldown += f.eatenCooldown ? f.eatenCooldown.size : 0;
      }
      for (const npc of room.npcs.values()) seenBy += npc.seenBy ? npc.seenBy.size : 0;
      out.rooms[room.id] = { online, fish: room.fish.size, items: room.items.size, npcs: room.npcs.size };
      out.totalOnline += online;
      out.totalFish += room.fish.size;
      out.totalItems += room.items.size;
    }
    // 稳定性指标(泄漏审计/分片触发数据用)
    out.maps = { aoiSeen, seenBy, cooldown, observers: this.observers.size, parties: this.parties.size, invites: this.invites.size };
    out.dormant = this.dormant.size; // 休眠仓角色数(2026-12-15)
    out.rssMB = Math.round(process.memoryUsage().rss / 1048576);
    out.uptimeS = Math.round(process.uptime());
    return out;
  }

  // 对账用:所有鱼的镜像价值(链余额应等于镜像)
  mirrorEntries() {
    const out = [];
    for (const room of this.rooms.values()) {
      for (const f of room.fish.values()) out.push({ addr: f.addr, mirror: Math.floor(f.value) });
    }
    return out;
  }

  serialize() {
    const rooms = {};
    for (const room of this.rooms.values()) rooms[room.id] = [...room.fish.values()].map((f) => this.dumpFish(f));
    return {
      version: 1, savedAt: new Date().toISOString(), rooms,
      dormant: [...this.dormant.values()].map((f) => this.dumpFish(f)), // 休眠仓持久化(账号信息自动保留)
    };
  }

  // 存档字段投影(rooms/dormant 共用)
  dumpFish(f) {
    return {
      addr: f.addr, pubkey: f.pubkey, roomId: f.roomId, form: f.form, x: f.x, y: f.y, value: f.value,
      stats: f.stats, titles: f.titles, questDay: f.questDay, quests: f.quests, equip: f.equip, skins: f.skins,
      pendingTax: f.pendingTax || 0, lastTaxAt: f.lastTaxAt || 0, lastTaxFlushAt: f.lastTaxFlushAt || 0,
      emitToday: f.emitToday, emitDay: f.emitDay, bornAt: f.bornAt,
      eatenCooldown: [...f.eatenCooldown.entries()],
    };
  }
  // 存档→运行时:世界边界钳制(世界缩小后旧存档坐标可能越界)+连接态重置
  reviveFish(f, rid) {
    const fx = Math.min(Math.max(f.x || 0, 40), this.cfg.world.width - 40);
    const fy = Math.min(Math.max(f.y || 0, 40), this.cfg.world.height - 40);
    return {
      ...f,
      x: fx, y: fy,
      form: f.form || 0,
      stats: f.stats || { items: 0, npc: 0, pred: 0, evolves: 0, minutes: 0, days: 1, firstDay: new Date().toISOString().slice(0, 10) },
      titles: f.titles || [],
      questDay: f.questDay || null,
      quests: f.quests || null,
      roomId: rid !== undefined ? rid : (f.roomId || 0), // 旧存档缺 roomId 时的兜底
      conn: null,
      lastActive: Date.now(),
      lastSeen: Date.now(),
      lastMoveAt: Date.now(), lastPosX: fx, lastPosY: fy, // 重启重置限速窗口(P1-5)
      eatenCooldown: new Map(f.eatenCooldown || []),
      aoiSeen: new Set(),
      pendingTax: f.pendingTax || 0, lastTaxAt: f.lastTaxAt || 0, lastTaxFlushAt: f.lastTaxFlushAt || 0, // 持久化(审计 P2-4)
      equip: f.equip || { fin: 0, scale: 0, shell: 0 },
      skins: f.skins || { owned: {}, equipped: null },
      lastDecayAuditAt: Date.now(),
    };
  }

  hydrate(data) {
    if (!data || !data.rooms) return;
    for (const [rid, fishes] of Object.entries(data.rooms)) {
      const room = this.rooms.get(Number(rid));
      if (!room) continue;
      for (const f of fishes) room.fish.set(f.addr, this.reviveFish(f, Number(rid)));
    }
    // 休眠仓恢复(账号信息自动保留;2026-12-15)
    this.dormant = new Map();
    for (const f of data.dormant || []) this.dormant.set(f.addr, this.reviveFish(f));
  }
}

module.exports = { World, ROOM_COUNT };