'use strict';
// 并发吃原子性审计(13 文档 §6.4):两客户端同时 eatOrg 同一 cryptorare,
// 断言恰一成功(预删 org 的同步预留生效),失败方回 no_org/too_far 而非双花
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const WebSocket = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ws');
const { ethers } = require(path.join(__dirname, '..', 'node_modules', 'ethers'));

const PORT = 8090;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
async function client(id) {
  const st = { pos: null, rare: null, result: null };
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
    else if (m.t === 'welcome') st.pos = { x: m.x, y: m.y };
    else if (m.t === 'selfpos') st.pos = { x: m.x, y: m.y };
    else if (m.t === 'orgSpawn' && m.species === 'cryptorare') st.rare = { id: m.id, x: m.x, y: m.y };
    else if (m.t === 'orgMove' && st.rare && m.id === st.rare.id) { st.rare.x = m.x; st.rare.y = m.y; }
    else if (m.t === 'orgEatResult' && !st.result) st.result = m;
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(800);
  return { ws, st, id };
}
async function approach(c, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (!c.st.pos || !c.st.rare) { await sleep(100); continue; }
    const d = Math.hypot(c.st.rare.x - c.st.pos.x, c.st.rare.y - c.st.pos.y);
    if (d < 22) return true;
    const k = Math.min(200, d) / d;
    c.ws.send(JSON.stringify({ t: 'move', x: c.st.pos.x + (c.st.rare.x - c.st.pos.x) * k, y: c.st.pos.y + (c.st.rare.y - c.st.pos.y) * k }));
    await sleep(100);
  }
  return false;
}

(async () => {
  const token = process.env.DAYU_ADMIN_TOKEN;
  if (!token) { console.error('缺 DAYU_ADMIN_TOKEN(admin 路由需同 token)'); process.exit(1); }
  const spawnRes = await fetch(`http://127.0.0.1:${PORT}/admin/rare-spawn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': token }, body: '{}',
  }).then((r) => (r.ok ? r.json() : { ok: false, reason: `http ${r.status}` }));
  if (!spawnRes.ok) { console.error('spawn 失败:', JSON.stringify(spawnRes)); process.exit(1); }
  console.log(`稀有已刷 @(${spawnRes.x},${spawnRes.y}) room=${spawnRes.roomId}`);

  const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const ledger = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], new ethers.JsonRpcProvider('http://127.0.0.1:8545'));

  const c1 = await client(genId());
  const c2 = await client(genId());
  // 等两客户端都收到稀有刷新
  const t0 = Date.now();
  while ((!c1.st.rare || !c2.st.rare) && Date.now() - t0 < 10000) await sleep(200);
  if (!c1.st.rare || !c2.st.rare) { console.error('客户端未收到稀有'); process.exit(1); }

  const bal1 = Number(await ledger.balanceOf(c1.id.addr));
  const bal2 = Number(await ledger.balanceOf(c2.id.addr));

  await approach(c1, 20000);
  await approach(c2, 20000);
  await approach(c1, 5000); // c2 到位后 c1 最后贴近
  // 同时开火:两 ws 背靠背发送,服务器按序处理 → 先到者预删 org
  c1.ws.send(JSON.stringify({ t: 'eatOrg', id: c1.st.rare.id }));
  c2.ws.send(JSON.stringify({ t: 'eatOrg', id: c1.st.rare.id }));
  await sleep(3000);

  const r1 = c1.st.result, r2 = c2.st.result;
  const okCount = [r1, r2].filter((r) => r && r.ok).length;
  const post1 = Number(await ledger.balanceOf(c1.id.addr));
  const post2 = Number(await ledger.balanceOf(c2.id.addr));
  console.log(`结果: c1=${JSON.stringify(r1)} c2=${JSON.stringify(r2)}`);
  console.log(`余额: c1 Δ=${post1 - bal1} c2 Δ=${post2 - bal2}`);

  let fail = 0;
  const check = (n, ok, extra) => { if (ok) console.log(`✓ ${n}`); else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };
  check('恰一客户端吃成功', okCount === 1, `ok=${okCount}`);
  const loser = okCount === 1 ? (r1 && r1.ok ? r2 : r1) : null;
  check('失败方回拒因(非静默/非双花)', !!loser && loser.ok === false && !!loser.reason, JSON.stringify(loser));
  const c1ok = !!(r1 && r1.ok);
  const winD = c1ok ? post1 - bal1 : post2 - bal2;
  const loseD = c1ok ? post2 - bal2 : post1 - bal1;
  check('胜者主奖励上链一次(+1100±3)', winD >= 1097 && winD <= 1103, `Δ=${winD}`);
  check('败者无双花(Δ=0 或跟随份额 200)', loseD === 0 || (loseD >= 197 && loseD <= 203), `Δ=${loseD}`);

  c1.ws.close(); c2.ws.close();
  console.log(fail ? `并发吃审计: FAIL(${fail})` : '并发吃审计: PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });