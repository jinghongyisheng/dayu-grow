'use strict';
// 野鱼群(NPC):服务器权威的移动猎物——游荡+逃遁+寿命管理。
// 不可捕食玩家(D6 死法仅捕食不变);玩家捕猎 NPC 走日帽 mint(与物品同阀)。
// 广播走房间域+AOI(与玩家 pos 同策略),500ms 节流。
class Npc {
  constructor(fullCfg, world, sendRoom, sendTo) {
    this.cfg = fullCfg.npc;
    this.W = fullCfg.world;
    this.eatReach = fullCfg.items.eatReachBonus; // 与物品/玩家捕食同 reach 配置(P3-10)
    this.world = world;
    this.sendRoom = sendRoom;
    this.sendTo = sendTo || sendRoom;
    this.seq = 1;
    this.lastBroadcast = new Map(); // roomId -> ts
  }

  spawnTick(now) {
    for (const room of this.world.rooms.values()) {
      if (!room.npcs) room.npcs = new Map();
      if (room.npcs.size >= this.cfg.maxPerRoom) continue;
      for (let i = 0; i < this.cfg.spawnPerTick; i++) {
        if (room.npcs.size >= this.cfg.maxPerRoom) break;
        const value = Math.round(this.cfg.valueMin + Math.random() * (this.cfg.valueMax - this.cfg.valueMin));
        // 鱼群:加入现有小鱼群或开新群
        if (!room.schools) room.schools = new Map();
        let sid = null;
        const candidates = [...room.schools.entries()].filter(([, sc]) => sc.count < this.cfg.schools.maxSize);
        if (candidates.length && Math.random() < 0.75) {
          sid = candidates[Math.floor(Math.random() * candidates.length)][0];
        } else if (room.schools.size < this.cfg.schools.maxPerRoom) {
          this.schoolSeq = (this.schoolSeq || 0) + 1;
          sid = `s${room.id}:${this.schoolSeq}`;
          room.schools.set(sid, { cx: Math.random() * this.W.width, cy: Math.random() * this.W.height, heading: Math.random() * Math.PI * 2, nextTurnAt: now + 3000, count: 0, panicUntil: 0, panicX: 0, panicY: 0 });
        }
        const school = sid ? room.schools.get(sid) : null;
        const spawnX = school ? school.cx + (Math.random() - 0.5) * 120 : Math.random() * this.W.width;
        const spawnY = school ? school.cy + (Math.random() - 0.5) * 120 : Math.random() * this.W.height;
        if (school) school.count++;
        const npc = {
          id: `n${room.id}:${this.seq++}`,
          roomId: room.id,
          schoolId: sid,
          x: spawnX,
          y: spawnY,
          vx: 0, vy: 0,
          heading: Math.random() * Math.PI * 2,
          nextTurnAt: now + 2000 + Math.random() * 4000,
          bornAt: now,
          value,
          seenBy: new Set(),
        };
        room.npcs.set(npc.id, npc);
        // AOI:只发给视野内玩家(视野外者由 tick 的 enter 事件补发)
        for (const f of room.fish.values()) {
          if (!f.conn) continue;
          if (Math.hypot(f.x - npc.x, f.y - npc.y) <= this.world.cfg.fish.aoiRadius) {
            npc.seenBy.add(f.addr);
            this.sendTo(f.addr, { t: 'npcSpawn', room: npc.roomId, id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y), value: npc.value });
          }
        }
      }
    }
  }

  tick(now) {
    const W = this.W;
    if (process.env.NPC_DEBUG && now - (this._dbgAtAll || 0) > 5000) {
      this._dbgAtAll = now;
      for (const room of this.world.rooms.values()) {
        let dsum = 0, dn = 0;
        for (const n of (room.npcs || new Map()).values()) {
          const sc2 = room.schools && room.schools.get(n.schoolId);
          if (sc2) { dsum += Math.hypot(sc2.cx - n.x, sc2.cy - n.y); dn++; }
        }
        console.log(`[npc-dbg] room=${room.id} schools=${room.schools ? room.schools.size : 0} avgDistToCenter=${dn ? (dsum / dn).toFixed(0) : '-'} npcs=${room.npcs ? room.npcs.size : 0}`);
      }
    }
    for (const room of this.world.rooms.values()) {
      if (!room.npcs) continue;
      // 寿命清理
      for (const [id, npc] of room.npcs) {
        if (now - npc.bornAt > this.cfg.lifetimeMs) {
          room.npcs.delete(id);
          this.sendRoom(room.id, { t: 'npcGone', id });
        }
      }
      // 鱼群中心漂移 + 空群清理
      if (room.schools) {
        for (const sc of room.schools.values()) sc.count = 0;
        for (const npc of room.npcs.values()) {
          const sc = room.schools.get(npc.schoolId);
          if (sc) sc.count++;
        }
        for (const [sid, sc] of [...room.schools]) {
          if (sc.count === 0) { room.schools.delete(sid); continue; }
          if (now >= sc.nextTurnAt) { sc.heading += (Math.random() - 0.5) * 1.6; sc.nextTurnAt = now + 3000 + Math.random() * 4000; }
          const cs = this.cfg.speed * 0.6 * (this.cfg.tickMs / 1000);
          sc.cx = Math.max(100, Math.min(W.width - 100, sc.cx + Math.cos(sc.heading) * cs));
          sc.cy = Math.max(100, Math.min(W.height - 100, sc.cy + Math.sin(sc.heading) * cs));
        }
      }
      // 游荡+逃遁+鱼群转向
      for (const npc of room.npcs.values()) {
        // 逃遁:最近玩家进入 fleeRadius → 反向加速
        let flee = null;
        for (const f of room.fish.values()) {
          if (!f.conn) continue;
          const d = Math.hypot(f.x - npc.x, f.y - npc.y);
          if (d < this.cfg.fleeRadius && (!flee || d < flee.d)) flee = { f, d };
        }
        const sc = npc.schoolId && room.schools ? room.schools.get(npc.schoolId) : null;
        if (flee) {
          const ang = Math.atan2(npc.y - flee.f.y, npc.x - flee.f.x);
          npc.heading = ang;
        } else if (sc && now < sc.panicUntil) {
          // 受惊:整群背离惊源加速逃散
          npc.heading = Math.atan2(npc.y - sc.panicY, npc.x - sc.panicX) + (Math.random() - 0.5) * 0.6;
        } else if (sc) {
          const dC = Math.hypot(sc.cx - npc.x, sc.cy - npc.y);
          if (dC > this.cfg.schools.joinRadius) {
            let sepX = 0, sepY = 0;
            for (const other of room.npcs.values()) {
              if (other === npc || other.schoolId !== npc.schoolId) continue;
              const dd = Math.hypot(other.x - npc.x, other.y - npc.y);
              if (dd < this.cfg.schools.separation && dd > 0.01) { sepX -= (other.x - npc.x) / dd; sepY -= (other.y - npc.y) / dd; }
            }
            const vx = Math.cos(Math.atan2(sc.cy - npc.y, sc.cx - npc.x)) * 0.8 + sepX * 0.5;
            const vy = Math.sin(Math.atan2(sc.cy - npc.y, sc.cx - npc.x)) * 0.8 + sepY * 0.5;
            npc.heading = Math.atan2(vy, vx) + (Math.random() - 0.5) * 0.4;
          } else if (now >= npc.nextTurnAt) {
            npc.heading += (Math.random() - 0.5) * 1.2;
            npc.nextTurnAt = now + 2000 + Math.random() * 3000;
          }
        } else if (now >= npc.nextTurnAt) {
          npc.heading += (Math.random() - 0.5) * 2.4;
          npc.nextTurnAt = now + 2000 + Math.random() * 4000;
        }
        // 价值越高跑得越快:系数 0.6+0.8*value/valueMax(用户需求 2026-12-15)
        const vFactor = 0.6 + 0.8 * Math.min(1, npc.value / this.cfg.valueMax);
        const speed = (flee ? this.cfg.fleeSpeed : (sc && now < sc.panicUntil ? this.cfg.speed * this.cfg.schools.panicSpeed : this.cfg.speed)) * vFactor;
        npc.x += Math.cos(npc.heading) * speed * (this.cfg.tickMs / 1000);
        npc.y += Math.sin(npc.heading) * speed * (this.cfg.tickMs / 1000);
        // 边界反弹
        if (npc.x < 20 || npc.x > W.width - 20) { npc.heading = Math.PI - npc.heading; npc.x = Math.max(20, Math.min(W.width - 20, npc.x)); }
        if (npc.y < 20 || npc.y > W.height - 20) { npc.heading = -npc.heading; npc.y = Math.max(20, Math.min(W.height - 20, npc.y)); }
      }
      // AOI 广播(enter/leave 快照 + 视野内移动更新;替代房间域广播,带宽 O(邻域))
      const last = this.lastBroadcast.get(room.id) || 0;
      if (now - last >= this.cfg.tickMs) {
        this.lastBroadcast.set(room.id, now);
        for (const npc of room.npcs.values()) {
          if (!npc.seenBy) npc.seenBy = new Set();
          for (const f of room.fish.values()) {
            if (!f.conn) continue;
            const inAoi = Math.hypot(f.x - npc.x, f.y - npc.y) <= this.world.cfg.fish.aoiRadius;
            const wasIn = npc.seenBy.has(f.addr);
            if (inAoi && !wasIn) {
              npc.seenBy.add(f.addr);
              this.sendTo(f.addr, { t: 'npcSpawn', room: npc.roomId, id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y), value: npc.value });
            } else if (inAoi && wasIn) {
              this.sendTo(f.addr, { t: 'npcMove', room: npc.roomId, id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y) });
            } else if (!inAoi && wasIn) {
              npc.seenBy.delete(f.addr);
              this.sendTo(f.addr, { t: 'npcGone', room: npc.roomId, id: npc.id });
            }
          }
        }
      }
    }
  }

  // 玩家捕猎 NPC:reach 内且玩家价值更大 → 移除+返回 gain(日帽阀在调用侧预检,mint 在 chain 侧)
  hunt(room, npcId, fish, gainMult) {
    const npc = room.npcs.get(npcId);
    if (!npc) return { ok: false, reason: 'bad_target' };
    const reach = this.world.radiusOf(fish.value) + 10 + this.eatReach;
    if (Math.hypot(npc.x - fish.x, npc.y - fish.y) > reach) return { ok: false, reason: 'too_far' };
    if (fish.value <= npc.value) return { ok: false, reason: 'not_bigger' };
    const gain = Math.floor(npc.value * this.cfg.gainRatio * (gainMult || 1));
    // 受惊:同群 NPC 逃散一段时间
    const scP = npc.schoolId && room.schools ? room.schools.get(npc.schoolId) : null;
    if (scP) { scP.panicUntil = Date.now() + this.cfg.schools.panicMs; scP.panicX = fish.x; scP.panicY = fish.y; }
    room.npcs.delete(npcId);
    this.sendRoom(room.id, { t: 'npcGone', id: npcId });
    return { ok: true, gain, npc };
  }

  // mint 失败时回滚:把野鱼放回原处
  restore(room, npc) {
    room.npcs.set(npc.id, npc);
    this.sendRoom(room.id, { t: 'npcSpawn', id: npc.id, x: Math.round(npc.x), y: Math.round(npc.y), value: npc.value });
  }
}

module.exports = { Npc };