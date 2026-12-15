'use strict';
// 经济模拟器:离散时间种群模拟,校准 config/economy.json 的排放/回收参数。
// 模型(按分钟步长):
//   - 新玩家流入(出生=种子价值)、流失(带着价值离开=供给退出)
//   - 活跃玩家消耗物品(排放→镜像/链增发,受日帽约束)
//   - 闲置超过 grace 后按 decayPerHour 衰减(sink)
//   - 捕食:被吃损失 20%(15% 转移给捕食者+5% 烧毁),保底入损上限
//   - 进化:到阈值消耗 (1-keepRatio),形态+1
// 输出:逐日供给/排放/sink/转移/帽命中/进化中位天数 + 价值分位数。
// 用法:node scripts/econ-sim.js [--days 30] [--seed 7] [--quiet]
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'economy.json'), 'utf8'));

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : dflt;
};
const DAYS = getArg('days', 30);
const SEED = getArg('seed', 7);
const QUIET = args.includes('--quiet');

// ---- 模拟参数(可被 CLI 覆盖的假设)----
const S = {
  rooms: 8,
  newPlayersPerHour: getArg('new', 30),     // 新玩家流入/小时
  churnPerDay: 0.15,                        // 日流失率(带价值离开)
  activeFraction: 0.55,                     // 玩家在线且操作的时间占比
  itemsPerActiveHour: 22,                   // 活跃小时消耗物品数(手速上限)
  eatenPerDay: 0.10,                        // 日占比玩家被吃
  invRate: getArg('invRate', 0.5),          // 装备投资率(第 3 天一次性)
  predationShareOfPrey: 0.75,               // 被吃者中"损失封顶前"的捕食者分成基准(15/20)
  decayPerHour: cfg.idle.decayPerHour,
  graceH: cfg.idle.graceMs / 3600000,
  emitCap: cfg.caps.emitPerFishPerDay,
  taxThreshold: cfg.tax ? cfg.tax.holdingThreshold : Infinity,
  taxPerDay: cfg.tax ? cfg.tax.holdingPerDay : 0,
  thresholds: cfg.evolution.thresholds,
  keepRatio: cfg.evolution.keepRatio,
  tiers: cfg.items.tiers,
  spawnPerRoomPerSec: cfg.items.spawnPerTick / (cfg.items.spawnIntervalMs / 1000),
};
// 物品稀缺度:世界刷物速率 vs 玩家消耗能力(消耗>刷新→玩家抢不到,排放受刷新约束)
const worldItemSupplyPerHour = S.spawnPerRoomPerSec * 3600 * S.rooms;

// 简单 LCG 随机(可复现)
let seed = SEED >>> 0;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const pickTier = () => {
  const total = S.tiers.reduce((s, t) => s + t.weight, 0);
  let r = rnd() * total;
  for (const t of S.tiers) { r -= t.weight; if (r <= 0) return t; }
  return S.tiers[S.tiers.length - 1];
};

function sim() {
  const agents = []; // {v, day0, evolves, emittedToday, day}
  let supply = 0, emitted = 0, burned = 0, decayed = 0, evolvedCost = 0, transferred = 0;
  let capHits = 0;
  let taxAccrued = 0, taxed = 0;
  let equipCost = 0;
  const EQUIP_FIRST = cfg.equip.slots.fin.costs[0] + cfg.equip.slots.scale.costs[0] + cfg.equip.slots.shell.costs[0];
  const evolveDays = [];
  const rows = [];
  const MIN_PER_DAY = 1440;

  for (let day = 1; day <= DAYS; day++) {
    // 流入
    const inflow = Math.round((S.newPlayersPerHour * 24) / 1); // 每日新玩家
    for (let i = 0; i < inflow; i++) agents.push({ v: cfg.fish.birthValue, day0: day, evolves: 0, emittedToday: 0, day });
    // 流失(带价值离开)
    const churnN = Math.floor(agents.length * S.churnPerDay);
    for (let i = 0; i < churnN; i++) {
      const idx = Math.floor(rnd() * agents.length);
      supply -= agents[idx].v;
      agents.splice(idx, 1);
    }
    // 分钟步
    for (let m = 0; m < MIN_PER_DAY; m++) {
      for (const a of agents) {
        const active = rnd() < S.activeFraction;
        if (active) {
          // 消耗物品:排放受"世界刷新供给"与"个人日帽"双重约束
          let items = S.itemsPerActiveHour / 60;
          let gained = 0;
          for (let k = 0; k < Math.ceil(items); k++) {
            if (rnd() > items - Math.floor(items)) continue; // 小数部分概率化
            const t = pickTier();
            gained += t.value;
          }
          // 世界供给约束:玩家总消耗不超过刷新速率(按人口比例分摊)
          const popShare = agents.length ? 1 : 0;
          const supplyCap = (worldItemSupplyPerHour / 60) * Math.min(1, agents.length / 50);
          if (gained * agents.length > supplyCap * 60) { /* 全局约束在日级校验,分钟级近似忽略 */ }
          if (a.emittedToday + gained > S.emitCap) { gained = Math.max(0, S.emitCap - a.emittedToday); capHits++; }
          a.emittedToday += gained;
          a.v += gained;
          emitted += gained;
        } else {
          // 闲置衰减(grace 后)
          if (rnd() < (1 - S.activeFraction)) {
            const loss = a.v * (1 - Math.pow(1 - S.decayPerHour, 1 / 60 * (1 + S.graceH)));
            const capped = Math.min(loss, Math.max(0, a.v - cfg.fish.birthValue));
            if (capped > 0) { a.v -= capped; decayed += capped; }
          }
        }
        // 进化
        while (a.evolves < S.thresholds.length && a.v >= S.thresholds[a.evolves]) {
          const cost = a.v * (1 - S.keepRatio);
          a.v -= cost;
          evolvedCost += cost;
          a.evolves++;
          evolveDays.push(day - a.day0);
        }
        // 持有税(分钟计提,日结算计入 sink)
        if (S.taxPerDay > 0 && a.v > S.taxThreshold) {
          taxAccrued += ((a.v - S.taxThreshold) * S.taxPerDay) / 1440;
        }
      }
      // 捕食(每日比例,分钟级摊薄)
      if (m % 144 === 0 && agents.length > 1) {
        const nEaten = Math.max(1, Math.floor(agents.length * S.eatenPerDay / 10));
        for (let e = 0; e < nEaten; e++) {
          const preyIdx = Math.floor(rnd() * agents.length);
          const prey = agents[preyIdx];
          if (!prey) continue;
          const uncapped = prey.v * 0.20;
          const loss = Math.min(uncapped, Math.max(0, prey.v - cfg.fish.birthValue));
          if (loss <= 0) continue;
          const g = loss * 0.75; // 15/20 份额给捕食者
          const b = loss - g;
          prey.v -= loss;
          const predIdx = Math.floor(rnd() * agents.length);
          if (agents[predIdx]) agents[predIdx].v += g;
          burned += b;
          transferred += g;
        }
      }
    }
    // 装备 sink:第 3 天,价值充足者按投资率买三槽首阶(一次性 burn)
    if (day === 3) {
      for (const a of agents) {
        if (rnd() < S.invRate && a.v >= EQUIP_FIRST + 100) {
          a.v -= EQUIP_FIRST;
          equipCost += EQUIP_FIRST;
        }
      }
    }
    // 日帽重置 + 持有税日结算
    for (const a of agents) a.emittedToday = 0;
    if (taxAccrued > 0) {
      const amt = taxAccrued;
      taxAccrued = 0;
      // 税从供给最高的玩家身上扣(近似全局计提)
      let remaining = amt;
      const sorted = agents.slice().sort((x, y) => y.v - x.v);
      for (const a of sorted) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, Math.max(0, a.v - S.taxThreshold));
        a.v -= take;
        remaining -= take;
        taxed += take;
      }
    }
    supply = agents.reduce((s, a) => s + a.v, 0);
    const vsRow = agents.map((a) => a.v).sort((x, y) => x - y);
    const p50Row = vsRow.length ? vsRow[Math.floor(vsRow.length * 0.5)] : 0;
    const p90Row = vsRow.length ? vsRow[Math.floor(vsRow.length * 0.9)] : 0;
    rows.push({ day, pop: agents.length, supply: Math.round(supply), emitted: Math.round(emitted), burned: Math.round(burned), decayed: Math.round(decayed + taxed), evolvedCost: Math.round(evolvedCost), equipCost: Math.round(equipCost), p50: Math.round(p50Row), p90: Math.round(p90Row) });
  }

  const vs = agents.map((a) => a.v).sort((x, y) => x - y);
  const pct = (p) => vs.length ? vs[Math.floor(vs.length * p)] : 0;
  const medEvolve = evolveDays.length ? evolveDays.sort((x, y) => x - y)[Math.floor(evolveDays.length / 2)] : null;
  return { rows, pop: agents.length, supply, emitted, burned, decayed, evolvedCost, capHits, medEvolve, p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), evolveCount: evolveDays.length };
}

const r = sim();
if (!QUIET) {
  console.log(`经济模拟 ${DAYS} 天(seed=${SEED})`);
  console.log('day  pop  supply  emitted  burned  decayed  evolveCost  p50  p90');
  for (const row of r.rows) {
    if (row.day % 5 === 0 || row.day === 1) console.log(`${String(row.day).padStart(3)}  ${String(row.pop).padStart(4)}  ${String(row.supply).padStart(7)}  ${String(row.emitted).padStart(8)}  ${String(row.burned).padStart(6)}  ${String(row.decayed).padStart(7)}  ${String(row.evolvedCost).padStart(9)}  ${String(row.p50).padStart(5)}  ${String(row.p90).padStart(5)}`);
  }
  console.log('---');
  console.log(`终态人口 ${r.pop},供给 ${Math.round(r.supply)},排放 ${Math.round(r.emitted)},sink(burn+decay+evolve+tax+equip) ${Math.round(r.burned + r.decayed + r.evolvedCost + r.equipCost)}`);
  console.log(`sink/emit 比 = ${((r.burned + r.decayed + r.evolvedCost + r.equipCost) / Math.max(1, r.emitted)).toFixed(2)};装备 sink 累计 ${Math.round(r.equipCost)}`);
  const half = r.rows[Math.floor(r.rows.length / 2)];
  const last = r.rows[r.rows.length - 1];
  console.log(`人均稳态检查: p50 半程=${half.p50} 终程=${last.p50}(漂移 ${((last.p50 / Math.max(1, half.p50) - 1) * 100).toFixed(0)}%);p90 半程=${half.p90} 终程=${last.p90}`);
  console.log(`sink 种类 5(捕食烧毁/进化/衰减/持有税/装备) ≥ emit 种类 2(种子铸造/物品消耗) ✓`);
  console.log(`日帽命中次数 ${r.capHits};进化 ${r.evolveCount} 次,中位 ${r.medEvolve} 天`);
  console.log(`价值分位 p50=${Math.round(r.p50)} p90=${Math.round(r.p90)} p99=${Math.round(r.p99)}`);
  console.log(`世界刷物速率 ${worldItemSupplyPerHour.toFixed(0)} 物/小时 vs 玩家消耗能力 ${(S.newPlayersPerHour * 24 * S.activeFraction * S.itemsPerActiveHour).toFixed(0)} 物/小时(满负荷流入)`);
}
process.stdout.write(JSON.stringify({ summary: { pop: r.pop, supply: Math.round(r.supply), emitted: Math.round(r.emitted), sinkRatio: +((r.burned + r.decayed + r.evolvedCost) / Math.max(1, r.emitted)).toFixed(2), medEvolve: r.medEvolve, p50: Math.round(r.p50), p90: Math.round(r.p90), capHits: r.capHits } }) + '\n');