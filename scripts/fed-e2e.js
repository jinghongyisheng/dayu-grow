'use strict';
// 联邦 e2e:拉起第二实例(tank-2:8092,数据目录 data2),跨实例发公告并验证中继+在线轮询。
// 前提:主实例(tank-1:8090)已在跑且 config.fed.peers 指向 8091。
const { spawn } = require('child_process');
const crypto = require('crypto');
const WebSocket = require('ws');

const AUTH_PREFIX = 'dayu-auth-v1:';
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
    if (m.t === 'challenge') {
      const sig = crypto.sign('sha256', Buffer.from(AUTH_PREFIX + m.nonce, 'utf8'), id.priv).toString('base64');
      ws.send(JSON.stringify({ t: 'auth', sig }));
    } else if (onMsg) onMsg(m);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(800);
  return ws;
}

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); };

(async () => {
  // 拉起 tank-2(无链部署文件 → 镜像模式,联邦不依赖链)
  const child = spawn('node', ['server/index.js'], {
    cwd: require('path').join(__dirname, '..'),
    env: { ...process.env, DAYU_PORT: '8092', DAYU_DATA_DIR: 'data2', DAYU_FED_ID: 'tank-2', DAYU_FED_PEERS: 'http://127.0.0.1:8090' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { const s = String(d); if (/fed|启动/.test(s)) process.stdout.write('  [tank-2] ' + s.trim() + '\n'); });
  child.stderr.on('data', (d) => process.stderr.write('  [tank-2!] ' + String(d).slice(0, 200)));
  await sleep(3000);

  try {
    // B 在 tank-2 上等公告
    let got = null;
    const wsB = await authedClient(8092, (m) => { if (m.t === 'fedMsg') got = m; });
    // A 在 tank-1 发公告(监听先于 send:fedResult 即时回,后挂监听必漏)
    const wsA = await authedClient(8090, () => {});
    let sentOk = false;
    wsA.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'fedResult' && m.ok) sentOk = true; });
    wsA.send(JSON.stringify({ t: 'fedSay', text: 'hello-from-tank1' }));
    await sleep(500);
    await sleep(4200); // 跨实例中继 + B 端等待
    check('tank-1 接受公告', sentOk);
    check('公告中继到 tank-2 并广播', !!got && got.text === 'hello-from-tank1', got ? `from=${got.from}` : '未收到');
    check('公告来源标识 tank-1', !!got && got.from === 'tank-1');
    wsB.close(); wsA.close();

    // 在线轮询:tank-1 的 /fed/status 应看到 tank-2 在线(轮询 15s 一轮)
    let peerOnline = null;
    for (let i = 0; i < 8 && peerOnline === null; i++) {
      await sleep(2000);
      try {
        const j = await (await fetch('http://127.0.0.1:8090/fed/status')).json();
        const p = (j.peers || [])[0];
        if (p && p.lastOnline !== null && p.lastOnline !== undefined) peerOnline = p.lastOnline;
      } catch {}
    }
    check('tank-1 轮询到 tank-2 在线', peerOnline !== null, `lastOnline=${peerOnline}`);
  } finally {
    child.kill('SIGTERM');
  }
  const failed = results.filter((x) => !x).length;
  console.log(`联邦 e2e: ${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('fed-e2e 异常:', e.message); process.exit(1); });