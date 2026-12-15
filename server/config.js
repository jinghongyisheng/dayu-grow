'use strict';
// 配置加载 + fail-fast 校验(02 文档 §3:缺参直接拒启,不用 ?? 默认值掩盖)
const fs = require('fs');
const path = require('path');

const REQUIRED = [
  ['world', 'width'], ['world', 'height'], ['world', 'roomCapacity'],
  ['fish', 'birthValue'], ['fish', 'preyLossRatio'], ['fish', 'predatorGainRatio'], ['fish', 'burnRatio'],
  ['fish', 'respawnFloor'], ['fish', 'maxSpeed'], ['fish', 'aoiRadius'],
  ['items', 'spawnIntervalMs'], ['items', 'maxPerRoom'], ['items', 'tiers'],
  ['idle', 'graceMs'], ['idle', 'decayPerHour'], ['idle', 'tickMs'], ['idle', 'dormantAfterMs'],
  ['sprint', 'mult'], ['sprint', 'durationMs'], ['sprint', 'cooldownMs'],
  ['rare', 'epochMs'], ['rare', 'chancePct'], ['rare', 'majorBonus'], ['rare', 'followRadius'], ['rare', 'followShareBp'], ['rare', 'followCap'], ['rare', 'speciesId'],
  ['caps', 'emitPerFishPerDay'],
  ['tax', 'holdingThreshold'], ['tax', 'holdingPerDay'], ['tax', 'flushBucketMs'],
  ['antiAbuse', 'preyCooldownMs'],
  ['evolution', 'enabled'], ['evolution', 'thresholds'], ['evolution', 'forms'], ['evolution', 'keepRatio'],
  ['net', 'heartbeatMs'], ['net', 'pruneMs'], ['net', 'port'],
  ['fed', 'id'],
  ['party', 'maxSize'], ['party', 'escortRadius'], ['party', 'escortGainBonus'],
  ['spec', 'enabled'],
  ['equip', 'slots'],
  ['npc', 'schools'],
  ['unit', 'symbol'], ['unit', 'decimals'],
  ['accrual', 'perHour'], ['accrual', 'flushMs'],
  ['titleBonus'],
  ['donation', 'charityShare'], ['donation', 'charityAddress'], ['donation', 'min'], ['donation', 'panelEnabled'],
  ['skins', 'dropChance'], ['skins', 'tiers'], ['skins', 'mutationRate'], ['skins', 'mutations'],
  ['eco', 'species'], ['eco', 'dietByForm'], ['eco', 'quotas'], ['eco', 'orgSpeed'],
];

function loadConfig(file) {
  const p = file || path.join(__dirname, '..', 'config', 'economy.json');
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.error(`[config] 无法读取/解析 ${p}: ${e.message}`);
    process.exit(1);
  }
  const missing = [];
  for (const [a, b] of REQUIRED) {
    const v = b === undefined ? cfg[a] : (cfg[a] && cfg[a][b]);
    if (v === undefined || v === null) missing.push(b === undefined ? a : `${a}.${b}`);
  }
  const tiers = cfg.items && cfg.items.tiers;
  if (!Array.isArray(tiers) || tiers.length === 0) missing.push('items.tiers(非空数组)');
  else {
    tiers.forEach((t, i) => {
      for (const k of ['name', 'value', 'shape', 'color', 'weight']) {
        if (t[k] === undefined) missing.push(`items.tiers[${i}].${k}`);
      }
    });
    const wsum = tiers.reduce((s, t) => s + t.weight, 0);
    if (wsum <= 0) missing.push('items.tiers.weight 总和必须 > 0');
  }
  // 语义校验:装备三槽 costs 递增、bonus 键存在且 ∈ (0,1)
  const eq = cfg.equip;
  if (eq && eq.slots) {
    for (const slot of ['fin', 'scale', 'shell']) {
      const s2 = eq.slots[slot];
      if (!s2 || !Array.isArray(s2.costs) || s2.costs.length === 0) missing.push(`equip.slots.${slot}.costs`);
      else {
        for (let i = 1; i < s2.costs.length; i++) if (!(s2.costs[i] > s2.costs[i - 1])) missing.push(`equip.slots.${slot}.costs 递增`);
      }
      if (s2) {
        const bonusKey = { fin: 'speedBonusPerTier', scale: 'gainBonusPerTier', shell: 'lossReducePerTier' }[slot];
        if (!(s2[bonusKey] > 0 && s2[bonusKey] < 1)) missing.push(`equip.slots.${slot}.${bonusKey}`);
      }
    }
  }
  // 语义校验:eco 物种 trophic 1..4、eats 引用存在、quotas 键 1..4、行为/寿命字段(10 文档 §3)
  const eco = cfg.eco;
  if (eco && Array.isArray(eco.species) && eco.species.length) {
    const ids = new Set(eco.species.map((x) => x.id));
    for (const sp of eco.species) {
      if (!(sp.trophic >= 1 && sp.trophic <= 4)) missing.push(`eco.species.${sp.id}.trophic 1..4`);
      for (const e2 of sp.eats || []) if (!ids.has(e2)) missing.push(`eco.species.${sp.id}.eats 引用 ${e2} 不存在`);
      if (sp.move !== undefined && !['drift', 'crawl', 'static'].includes(sp.move)) missing.push(`eco.species.${sp.id}.move 须为 drift/crawl/static`);
      if (sp.speedMul !== undefined && !(sp.speedMul > 0)) missing.push(`eco.species.${sp.id}.speedMul 必须 > 0`);
      if (sp.lifetimeMs !== undefined && !(sp.lifetimeMs > 0)) missing.push(`eco.species.${sp.id}.lifetimeMs 必须 > 0`);
    }
    for (const q of Object.keys(eco.quotas || {})) if (!['1','2','3','4'].includes(q)) missing.push(`eco.quotas 键 ${q} 非法`);
    // 配额总和 ≤ maxPerRoom:生成循环按营养级 1→4 顺序填充,否则低营养级独占上限、高级饿死(10 文档 §1.1)
    const qSum = Object.values(eco.quotas || {}).reduce((a2, b) => a2 + b, 0);
    if (eco.maxPerRoom && qSum > eco.maxPerRoom) missing.push(`eco.quotas 总和 ${qSum} > maxPerRoom ${eco.maxPerRoom}(高级营养级会饿死)`);
    const lbt = eco.lifetimeByTrophic;
    if (lbt !== undefined) {
      if (typeof lbt !== 'object' || lbt === null) missing.push('eco.lifetimeByTrophic 须为对象');
      else for (const [k, v] of Object.entries(lbt)) {
        if (!['1','2','3','4'].includes(k)) missing.push(`eco.lifetimeByTrophic 键 ${k} 非法`);
        else if (!(v > 0)) missing.push(`eco.lifetimeByTrophic.${k} 必须 > 0`);
      }
    }
  } else missing.push('eco.species 非空数组');
  // 语义校验:mutations weight>0、pointsMult>1、mutationRate 0..1
  const muts = cfg.skins && cfg.skins.mutations;
  if (muts) {
    for (const m of muts) {
      if (!(m.weight > 0)) missing.push(`skins.mutations.${m.id}.weight > 0`);
      if (!(m.pointsMult > 1)) missing.push(`skins.mutations.${m.id}.pointsMult > 1`);
    }
    if (!(cfg.skins.mutationRate >= 0 && cfg.skins.mutationRate <= 1)) missing.push('skins.mutationRate 0..1');
  }
  // 语义校验:皮肤 tiers 非空、weight 总和 > 0、id 唯一、stars 1..5
  const sk = cfg.skins;
  if (sk && Array.isArray(sk.tiers) && sk.tiers.length) {
    const wsum = sk.tiers.reduce((a2, t) => a2 + (t.weight || 0), 0);
    if (!(wsum > 0)) missing.push('skins.tiers weight 总和 > 0');
    const ids = new Set();
    for (const t of sk.tiers) {
      if (!t.id || ids.has(t.id)) missing.push('skins.tiers id 唯一');
      ids.add(t.id);
      if (!(t.stars >= 1 && t.stars <= 5)) missing.push(`skins.tiers.${t.id}.stars 1..5`);
    }
  } else missing.push('skins.tiers 非空数组');
  // 语义校验:捐赠分账比例 ∈ (0,1)、小数位 0..18、accrual/奖励为非负
  const dn = cfg.donation;
  if (dn && !(dn.charityShare > 0 && dn.charityShare < 1)) missing.push('donation.charityShare ∈ (0,1)');
  if (cfg.unit && !(cfg.unit.decimals >= 0 && cfg.unit.decimals <= 18)) missing.push('unit.decimals 0..18');
  if (cfg.accrual && !(cfg.accrual.perHour >= 0)) missing.push('accrual.perHour ≥ 0');
  if (!(cfg.titleBonus >= 0)) missing.push('titleBonus ≥ 0');
  // 语义校验:进化阈值递增、forms 数 = thresholds 数 + 1、keepRatio ∈ (0,1)
  const ev = cfg.evolution;
  if (ev && ev.enabled) {
    if (!Array.isArray(ev.thresholds) || ev.thresholds.length === 0) missing.push('evolution.thresholds(非空数组)');
    else {
      for (let i = 1; i < ev.thresholds.length; i++) {
        if (!(ev.thresholds[i] > ev.thresholds[i - 1])) missing.push('evolution.thresholds 必须递增');
      }
      if (!Array.isArray(ev.forms) || ev.forms.length !== ev.thresholds.length + 1) {
        missing.push('evolution.forms 数量必须 = thresholds + 1');
      }
    }
    if (!(ev.keepRatio > 0 && ev.keepRatio < 1)) missing.push('evolution.keepRatio 必须在 (0,1)');
  }
  // 语义校验:持有税率 ∈ (0, 0.1),阈值 > 保底
  const tax = cfg.tax;
  if (tax) {
    if (!(tax.holdingPerDay > 0 && tax.holdingPerDay < 0.1)) missing.push('tax.holdingPerDay 必须在 (0,0.1)');
    if (!(tax.holdingThreshold > cfg.fish.birthValue)) missing.push('tax.holdingThreshold 必须 > 保底价值');
  }
  // 语义自检:损失 = 捕食者所得 + 烧毁(允许 ±1 舍入)
  const f = cfg.fish;
  if (Math.abs(f.preyLossRatio - (f.predatorGainRatio + f.burnRatio)) > 0.001) {
    console.error(`[config] 语义错误: preyLossRatio(${f.preyLossRatio}) != predatorGainRatio(${f.predatorGainRatio}) + burnRatio(${f.burnRatio})`);
    process.exit(1);
  }
  if (missing.length) {
    console.error(`[config] fail-fast: 缺少必填参数 → ${missing.join(', ')}`);
    process.exit(1);
  }
  return cfg;
}

module.exports = { loadConfig };