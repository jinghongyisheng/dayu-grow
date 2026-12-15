'use strict';
// 珍贵道具全鱼塘广播测试:进程内 World 捕获 sendRoom,断言吃 rare+ org 与宝石档物资后全房系统 chat
const path = require('path');
const { loadConfig } = require('../server/config.js');
const { World } = require('../server/world.js');
const cfg = loadConfig(path.join(__dirname, '..', 'config', 'economy.json'));
const ADDR = '0xtaster0000000000000000000000000000';
const captured = [];
const chain = { emit: async () => ({ ok: true }), balanceOf: async () => null };
const w = new World(cfg, chain, (roomId, msg) => captured.push(msg), () => {}, null);
const fish = w.birth(ADDR, 'pk');
const rid = fish.roomId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 新玩家进入广播(birth 即触发)
  const bcEntry = captured.find((m) => m.t === 'chat' && m.sys && /新玩家/.test(m.text));
  console.log(bcEntry ? `✓ 入场广播: ${bcEntry.text}` : '✗ 无入场广播');
  // cryptorare(legendary)放在鱼位置 → eatOrg → 全房广播
  const org = w.spawnRare(rid, 'cryptorare', fish.x, fish.y, { epoch: 1, count: 1, digest: 'd', seed: 'ab', chancePct: 25 });
  await w.eatOrg(ADDR, org.id);
  const bc1 = captured.find((m) => m.t === 'chat' && m.sys && /吃到/.test(m.text));
  console.log(bc1 ? `✓ org 广播: ${bc1.text}` : '✗ 无 org 广播');
  // 防刷间隔 1.5s 后再吃宝石档物资
  await sleep(1600);
  const tier = cfg.items.tiers.find((t) => t.value >= 125);
  const room = w.rooms.get(rid);
  room.items.set(`${rid}:900`, { id: `${rid}:900`, roomId: rid, x: fish.x, y: fish.y, tier });
  await w.eatItem(ADDR, `${rid}:900`);
  const bcs = captured.filter((m) => m.t === 'chat' && m.sys && /吃到/.test(m.text));
  console.log(bcs.length >= 2 ? `✓ 物资广播: ${bcs[1].text}` : `✗ 仅 ${bcs.length} 条广播`);
  console.log(bcs.length >= 2 && bc1 && bcEntry ? '广播测试: PASS' : '广播测试: FAIL');
  process.exit(bcs.length >= 2 && bc1 && bcEntry ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });