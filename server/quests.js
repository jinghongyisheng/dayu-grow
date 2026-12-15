'use strict';
// 每日任务 + 终身成就。
// 任务:按 UTC 日+地址种子生成 3 条;奖励 mint 走日帽阀(与物品/野鱼同经济阀);
// 成就:终身里程碑,授予头衔(纯展示,零经济影响),随 join/pos/welcome 广播。
// 种子 RNG:mulberry32(hash),同一天同一地址任务确定(重连不变)。

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const QUEST_TYPES = [
  { type: 'items', label: '吃物品', min: 5, max: 10, reward: [40, 80] },
  { type: 'npc', label: '猎野鱼', min: 2, max: 4, reward: [50, 90] },
  { type: 'online', label: '在线分钟', min: 10, max: 20, reward: [30, 60] },
];

const ACHIEVEMENTS = [
  { id: 'first-evolve', title: '先驱', label: '首次进化', check: (s) => s.evolves >= 1 },
  { id: 'hunt-10', title: '猎手', label: '累计猎野鱼 10', check: (s) => s.npc >= 10 },
  { id: 'items-100', title: '美食家', label: '累计吃物品 100', check: (s) => s.items >= 100 },
  { id: 'pred-5', title: '凶猛', label: '累计捕食玩家 5', check: (s) => s.pred >= 5 },
  { id: 'survive-7d', title: '老鱼', label: '存活 7 天', check: (s) => s.days >= 7 },
];

class Quests {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || console;
  }

  dayKey(now) { return new Date(now).toISOString().slice(0, 10); }

  // 生成/刷新某地址的当日任务(确定种子)
  ensure(fish, now) {
    const day = this.dayKey(now);
    if (fish.questDay === day && fish.quests && fish.quests.length) return fish.quests;
    const rnd = mulberry32(hashStr(day + ':' + fish.addr));
    const quests = [];
    const used = new Set();
    for (let i = 0; i < 3; i++) {
      let idx = Math.floor(rnd() * QUEST_TYPES.length);
      while (used.has(idx)) idx = (idx + 1) % QUEST_TYPES.length;
      used.add(idx);
      const t = QUEST_TYPES[idx];
      const target = t.min + Math.floor(rnd() * (t.max - t.min + 1));
      const reward = t.reward[0] + Math.floor(rnd() * (t.reward[1] - t.reward[0] + 1));
      quests.push({ id: `q${i}`, type: t.type, label: t.label, target, reward, prog: 0, claimed: false });
    }
    fish.questDay = day;
    fish.quests = quests;
    return quests;
  }

  // 进度钩子:type + amount;返回是否有变化
  addProgress(fish, type, amount) {
    let changed = false;
    for (const q of fish.quests || []) {
      if (q.type === type && !q.claimed && q.prog < q.target) {
        q.prog = Math.min(q.target, q.prog + amount);
        changed = true;
      }
    }
    return changed;
  }

  // 领取:校验完成+未领 → 返回奖励(调用方走 chain mint,日帽阀)
  claim(fish, id) {
    const q = (fish.quests || []).find((x) => x.id === id);
    if (!q) return { ok: false, reason: 'bad_id' };
    if (q.claimed) return { ok: false, reason: 'claimed' };
    if (q.prog < q.target) return { ok: false, reason: 'not_complete' };
    q.claimed = true;
    return { ok: true, reward: q.reward };
  }

  // 成就评估:返回新解锁头衔列表
  checkAchievements(fish) {
    const unlocked = [];
    const stats = fish.stats || (fish.stats = { items: 0, npc: 0, pred: 0, evolves: 0, minutes: 0, days: 1, firstDay: this.dayKey(Date.now()) });
    for (const a of ACHIEVEMENTS) {
      if ((fish.titles || []).includes(a.id)) continue;
      if (a.check(stats)) {
        fish.titles = fish.titles || [];
        fish.titles.push(a.id);
        unlocked.push(a);
        this.log.log(`[quests] ${fish.addr.slice(0, 10)}… 解锁成就「${a.label}」`);
      }
    }
    return unlocked;
  }

  // 在线分钟累计(decayTick/index tick 调用;每 tick 加 tickMs)
  tickOnline(fish, tickMs) {
    const stats = fish.stats || (fish.stats = { items: 0, npc: 0, pred: 0, evolves: 0, minutes: 0, days: 1, firstDay: this.dayKey(Date.now()) });
    const dm = tickMs / 60000;
    stats.minutes += dm;
    this.addProgress(fish, 'online', dm); // 在线型任务进度(审计 P1-2:原先只记 stats 不加进度)
    // 存活天数:按 firstDay 起算
    const dayDiff = Math.floor((Date.now() - Date.parse(stats.firstDay + 'T00:00:00Z')) / 86400000);
    stats.days = Math.max(1, dayDiff + 1);
  }
}

module.exports = { Quests, ACHIEVEMENTS, QUEST_TYPES };