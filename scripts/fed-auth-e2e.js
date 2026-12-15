'use strict';
// 缸间认证 e2e(12 文档 §3):双实例共享 secret,验三件事——
//  ① 签名公告跨缸可达  ② 无签名 POST 被拒(401)  ③ 签名但 ts 过期被拒(重放窗口)
// 自包含:自己拉起 8095/8096 两实例(独立数据目录),不碰主实例;结束自动清理。
const { spawn } = require('child_process');
const crypto = require('crypto');
const WebSocket = require('ws');
const path = require('path');

const SECRET = 'auth-e2e-secret-0123456789';
const A = 8095, B = 8096;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return { pkB64: publicKey.toString('base64'), priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }) };
}
async function authedClient(port, onMsg) {
  const id = genId();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
    else if (onMsg) onMsg(m);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(600);
  return ws;
}
function spawnTank(port, id, peers) {
  return spawn('node', ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DAYU_PORT: String(port), DAYU_FED_ID: id, DAYU_FED_PEERS: peers, DAYU_FED_SECRET: SECRET, DAYU_DATA_DIR: `data${port - 8090}` },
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
const results = [];
const check = (name, ok, extra) => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`); };

(async () => {
  const tA = spawnTank(A, 'tank-a', `http://127.0.0.1:${B}`);
  const tB = spawnTank(B, 'tank-b', `http://127.0.0.1:${A}`);
  const upA = await waitUp(A), upB = await waitUp(B);
  check('双实例拉起', upA && upB, `A=${upA} B=${upB}`);
  if (!upA || !upB) { tA.kill(); tB.kill(); process.exit(1); }

  // ① 签名公告跨缸可达:A 发 → B 收
  let got = null;
  const wsB = await authedClient(B, (m) => { if (m.t === 'fedMsg') got = m; });
  const wsA = await authedClient(A, () => {});
  wsA.send(JSON.stringify({ t: 'fedSay', text: 'auth-e2e-hello' }));
  await sleep(1500);
  check('签名公告跨缸可达', !!got && got.text === 'auth-e2e-hello', got ? `from=${got.from}` : '未收到');

  // ② 无签名 POST 被拒
  const r2 = await fetch(`http://127.0.0.1:${B}/fed/announce`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'tank-x', text: 'unsigned-inject', id: 'x:1', ts: Date.now() }),
  });
  check('无签名 POST 被拒', r2.status === 401, `status=${r2.status}`);

  // ③ 签名但 ts 过期被拒(重放窗口 ±60s)
  const body3 = JSON.stringify({ from: 'tank-a', text: 'replay', id: 'r:1', ts: Date.now() - 120000 });
  const ts3 = String(Date.now() - 120000);
  const sig3 = crypto.createHmac('sha256', SECRET).update(`${ts3}|${body3}`).digest('hex');
  const r3 = await fetch(`http://127.0.0.1:${B}/fed/announce`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-fed-ts': ts3, 'x-fed-sig': sig3 }, body: body3,
  });
  check('过期签名被拒(重放窗口)', r3.status === 401, `status=${r3.status}`);

  // ④ status 暴露认证状态
  const st = await (await fetch(`http://127.0.0.1:${B}/fed/status`)).json();
  check('status 暴露 authOn/role', st.authOn === true && !!st.role, `authOn=${st.authOn} role=${st.role}`);

  wsA.close(); wsB.close();
  tA.kill(); tB.kill();
  const failed = results.filter((x) => !x).length;
  console.log(`缸间认证 e2e: ${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });