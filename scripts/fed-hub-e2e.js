'use strict';
// hub 自动选举 e2e(12 文档 §9.1):三塘, C priority=50 当 hub;
//  1) A(spoke) 公告 → C(hub) 中继 → B 收到;
//  2) 杀 C → 下轮选举 hub=tank-a → B(spoke) 公告 → A 直收(故障转移)
const { spawn } = require('child_process');
const WebSocket = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORTS = { a: 8095, b: 8096, c: 8097 };
const URLS = `http://127.0.0.1:${PORTS.a},http://127.0.0.1:${PORTS.b},http://127.0.0.1:${PORTS.c}`;

function startTank(key, id, priority) {
  const others = Object.entries(PORTS).filter(([k]) => k !== key).map(([, p]) => `http://127.0.0.1:${p}`).join(',');
  return spawn('node', ['server/index.js'], {
    cwd: '/home/sun/桌面/大鱼成长-游戏',
    env: {
      ...process.env, DAYU_PORT: String(PORTS[key]), DAYU_FED_ID: id,
      DAYU_FED_PEERS: others, DAYU_FED_PRIORITY: String(priority),
      DAYU_DATA_DIR: `data-hub-${key}`,
    },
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
async function client(port) {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });
  const pkB64 = publicKey.toString('base64');
  const priv = crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' });
  const got = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), priv).toString('base64') }));
    else if (m.t === 'fedMsg') got.push(m.text);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: pkB64 }));
  await sleep(800);
  return { ws, got, send: (text) => ws.send(JSON.stringify({ t: 'fedSay', text })) };
}
(async () => {
  const ta = startTank('a', 'tank-a', 100);
  const tb = startTank('b', 'tank-b', 100);
  const tc = startTank('c', 'tank-c', 50);
  const ups = await Promise.all([waitUp(PORTS.a), waitUp(PORTS.b), waitUp(PORTS.c)]);
  let fail = 0;
  const check = (n, ok, extra) => { if (ok) console.log(`✓ ${n}`); else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };
  check('三塘拉起', ups.every(Boolean), JSON.stringify(ups));
  if (!ups.every(Boolean)) { ta.kill(); tb.kill(); tc.kill(); process.exit(1); }

  const ca = await client(PORTS.a);
  const cb = await client(PORTS.b);
  // 选举轮询周期 15s:等状态交换 + 选举稳定
  await sleep(18000);
  ca.send('hub-test-1');
  await sleep(3000);
  check('A 公告经 hub C 中继到 B', cb.got.includes('hub-test-1'), JSON.stringify(cb.got));

  tc.kill(); // hub 死亡 → 故障转移:alive=a,b(同 priority)→ id 最小 tank-a 当 hub
  await sleep(20000);
  ca.got.length = 0;
  cb.send('hub-test-2');
  await sleep(3000);
  check('C 死后 B 公告直收新 hub A', ca.got.includes('hub-test-2'), JSON.stringify(ca.got));

  ca.ws.close(); cb.ws.close(); ta.kill(); tb.kill();
  console.log(fail ? `hub e2e: FAIL(${fail})` : 'hub e2e: PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });