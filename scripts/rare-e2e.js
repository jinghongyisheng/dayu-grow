'use strict';
// 加密稀有跨缸 e2e(13 文档 §4):A 刷新事件 → B 复算+验签承认并归档;篡改事件拒收不归档
// 双实例共享 secret + 快 epoch(3s);A 挂一个保活玩家保证房间有人
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const fx = require('../server/rare-event.js');

const SECRET = 'rare-e2e-secret';
const PA = 8095, PB = 8096;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REC_B = path.join(__dirname, '..', 'data6', 'tank-records.jsonl');

function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return { pkB64: publicKey.toString('base64'), priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }) };
}
async function authedClient(port) {
  const id = genId();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  return ws;
}
function spawnTank(port, id, peers, dataDir) {
  return spawn('node', ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DAYU_PORT: String(port), DAYU_FED_ID: id, DAYU_FED_PEERS: peers, DAYU_FED_SECRET: SECRET, DAYU_DATA_DIR: dataDir, RARE_EPOCH_MS: '3000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitUp(port) {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.ok) return true; } catch {}
    await sleep(300);
  }
  return false;
}
let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log(`✓ ${n}`); } else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };

(async () => {
  try { fs.rmSync(REC_B, { force: true }); } catch {}
  const tA = spawnTank(PA, 'tank-a', `http://127.0.0.1:${PB}`, 'data5');
  const tB = spawnTank(PB, 'tank-b', `http://127.0.0.1:${PA}`, 'data6');
  check('双实例拉起', (await waitUp(PA)) && (await waitUp(PB)));
  const wsA = await authedClient(PA); // 保活玩家(A 房间有人)

  // 等 B 归档 A 的 spawn 事件(3s epoch × 25% → 期望 ~12s,上限 45s)
  let evLine = null;
  const t0 = Date.now();
  while (!evLine && Date.now() - t0 < 45000) {
    try {
      const lines = fs.readFileSync(REC_B, 'utf8').trim().split('\n').filter(Boolean);
      evLine = lines.map((l) => JSON.parse(l)).find((r) => r.kind === 'rare-spawn' && r.tankId === 'tank-a');
    } catch {}
    if (!evLine) await sleep(500);
  }
  check('B 复算承认并归档 A 的 spawn 事件', !!evLine, evLine ? `epoch=${evLine.epoch} count=${evLine.count}` : '45s 内未出现');
  if (evLine) {
    const re = fx.computeEpoch(SECRET, evLine.tankId, evLine.epoch, evLine.count, evLine.digest);
    check('事件 seed 与跨缸复算一致', re === evLine.seed);
  }

  // 篡改事件:传输签名+事件自签都正确,但事件体 seed 与算法不符 → 拒收(seed_mismatch)且不归档
  const before = fs.existsSync(REC_B) ? fs.readFileSync(REC_B, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  const badEv = { tankId: 'tank-a', epoch: 999, count: 1, digest: 'd', seed: fx.computeEpoch('wrong-salt', 'tank-a', 999, 1, 'd'), chancePct: 25, spawned: true, eatenBy: null, ts: Date.now(), kind: 'rare-spawn' };
  badEv.sig = fx.signEvent(SECRET, badEv);
  const badBody = JSON.stringify(badEv);
  const ts = String(Date.now());
  const r = await fetch(`http://127.0.0.1:${PB}/fed/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-fed-ts': ts, 'x-fed-sig': crypto.createHmac('sha256', SECRET).update(`${ts}|${badBody}`).digest('hex') },
    body: badBody,
  });
  const j = await r.json();
  await sleep(500);
  const after = fs.existsSync(REC_B) ? fs.readFileSync(REC_B, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  check('篡改事件拒收(seed 不符)', j.ok === false && j.reason === 'seed_mismatch', JSON.stringify(j));
  check('篡改事件不归档', after === before, `${before}→${after}`);

  wsA.close(); tA.kill(); tB.kill();
  console.log(`稀有跨缸 e2e: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });