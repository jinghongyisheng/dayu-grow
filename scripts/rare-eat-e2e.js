'use strict';
// 加密稀有「吃路径」e2e(13 文档 §2/§3 全链路):
//   P1 抢先吃 cryptorare → 本体价值+majorBonus 上链;P2(跟随半径内)→ 20% 份额上链;
//   吃事件签名广播 → tank-b 复算承认并归档 tank-records.jsonl
// 位置追踪用服务器 selfpos 真值(客户端追迹规范,HANDOFF §7)
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { ethers } = require('ethers');

const SECRET = 'rare-eat-secret';
const PA = 8097, PB = 8098;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REC_B = path.join(__dirname, '..', 'data7', 'tank-records.jsonl');

function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const pkB64 = publicKey.toString('base64');
  return {
    pkB64,
    addr: '0x' + crypto.createHash('sha256').update(Buffer.from(pkB64, 'base64')).digest('hex').slice(0, 40),
    priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }),
  };
}
async function client(port, id, onMsg) {
  const st = { pos: null };
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
    else if (m.t === 'welcome') st.pos = { x: m.x, y: m.y }; // 初始位置:approach 起步依赖
    else if (m.t === 'selfpos') st.pos = { x: m.x, y: m.y };
    else if (onMsg) onMsg(m);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(800);
  return { ws, st };
}
// 步进靠近目标(selfpos 真值驱动,≤200px/步,100ms 间隔)
async function approach(c, target, stopD, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (!c.st.pos) { await sleep(100); continue; }
    const d = Math.hypot(target().x - c.st.pos.x, target().y - c.st.pos.y);
    if (d < stopD) return true;
    const k = Math.min(200, d) / d;
    c.ws.send(JSON.stringify({ t: 'move', x: c.st.pos.x + (target().x - c.st.pos.x) * k, y: c.st.pos.y + (target().y - c.st.pos.y) * k }));
    await sleep(100);
  }
  return false;
}
function spawnTank(port, id, peers, dataDir) {
  return spawn('node', ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DAYU_PORT: String(port), DAYU_FED_ID: id, DAYU_FED_PEERS: peers, DAYU_FED_SECRET: SECRET, DAYU_DATA_DIR: dataDir, RARE_EPOCH_MS: '3000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitUp(port) {
  for (let i = 0; i < 40; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.ok) return true; } catch {} await sleep(300); }
  return false;
}
let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log(`✓ ${n}`); } else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };

(async () => {
  try { fs.rmSync(REC_B, { force: true }); } catch {}
  const tA = spawnTank(PA, 'tank-a', `http://127.0.0.1:${PB}`, 'data5');
  const tB = spawnTank(PB, 'tank-b', `http://127.0.0.1:${PA}`, 'data7');
  check('双实例拉起', (await waitUp(PA)) && (await waitUp(PB)));

  const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
  const ledger = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], provider);
  const bal = async (addr) => Number(await ledger.balanceOf(addr));

  let rare = null;
  const id1 = genId(), id2 = genId();
  const c1 = await client(PA, id1, (m) => {
    if (m.t === 'orgSpawn' && m.species === 'cryptorare') rare = { id: m.id, x: m.x, y: m.y };
    if (m.t === 'orgMove' && rare && m.id === rare.id) { rare.x = m.x; rare.y = m.y; }
  });
  const c2 = await client(PA, id2, () => {});
  let pre1 = 0, pre2 = 0;
  for (let i = 0; i < 20 && (!pre1 || !pre2); i++) { pre1 = await bal(id1.addr); pre2 = await bal(id2.addr); if (!pre1 || !pre2) await sleep(300); }
  check('玩家链上基线', pre1 > 0 && pre2 > 0, `p1=${pre1} p2=${pre2}`);

  const t0 = Date.now();
  while (!rare && Date.now() - t0 < 60000) await sleep(300);
  check('cryptorare 刷新', !!rare, rare ? `@(${rare.x | 0},${rare.y | 0})` : '60s 未刷');
  if (!rare) { c1.ws.close(); c2.ws.close(); tA.kill(); tB.kill(); process.exit(1); }

  // 顺序:P1 先追本体 → P2 跟进半径 → P1 最后一步贴近 → eat(本体漂移 18px/s,顺序错会出半径)
  const arrived1 = await approach(c1, () => ({ x: rare.x, y: rare.y }), 20, 30000);
  check('P1 追到本体', arrived1);
  const arrived2 = await approach(c2, () => ({ x: rare.x + 100, y: rare.y }), 60, 15000);
  check('P2 进入跟随半径', arrived2);
  await approach(c1, () => ({ x: rare.x, y: rare.y }), 20, 5000);
  c1.ws.send(JSON.stringify({ t: 'eatOrg', id: rare.id }));
  await sleep(3000);

  const post1 = await bal(id1.addr), post2 = await bal(id2.addr);
  // 本体 100 + majorBonus 1000 = +1100(P1);跟随份额 200(P2);accrual 噪音 ±3
  check('P1 主奖励上链(+1100±3)', post1 >= pre1 + 1097 && post1 <= pre1 + 1103, `Δ=${post1 - pre1}`);
  check('P2 跟随份额上链(+200±3)', post2 >= pre2 + 197 && post2 <= pre2 + 203, `Δ=${post2 - pre2}`);

  let eatEv = null;
  const t1 = Date.now();
  while (!eatEv && Date.now() - t1 < 10000) {
    try {
      const lines = fs.readFileSync(REC_B, 'utf8').trim().split('\n').filter(Boolean);
      eatEv = lines.map((l) => JSON.parse(l)).find((r) => r.kind === 'rare-eat' && r.tankId === 'tank-a');
    } catch {}
    if (!eatEv) await sleep(500);
  }
  check('吃事件 tank-b 承认归档', !!eatEv, eatEv ? `followers=${(eatEv.followers || []).length}` : '10s 未归档');
  if (eatEv) check('事件含跟随份额记录', (eatEv.followers || []).length >= 1);

  c1.ws.close(); c2.ws.close(); tA.kill(); tB.kill();
  console.log(`稀有吃路径 e2e: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });