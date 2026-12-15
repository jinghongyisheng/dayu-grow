'use strict';
// AOI 广播基准:24 客户端分 4 聚类(簇间距>aoiRadius),每簇 2 个移动者绕簇心圆周运动。
// 测服务器→客户端总消息率/字节率,对比"全房间广播"理论值,得出 AOI enter/leave 的带宽收益。
// 用法:node scripts/bench-aoi.js [--clients 24] [--seconds 10]
const crypto = require('crypto');
const WebSocket = require('ws');

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? Number(args[i + 1]) : d; };
const N = getArg('clients', 24);
const SECONDS = getArg('seconds', 10);
const AOI = 1200;
const CENTERS = [[800, 800], [3200, 800], [800, 3200], [3200, 3200]];
const PER_CLUSTER = Math.ceil(N / 4);
const MOVERS_PER_CLUSTER = 2;

function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return { pk: publicKey.toString('base64'), priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }) };
}

(async () => {
  const clients = [];
  for (let i = 0; i < N; i++) {
    const cluster = Math.floor(i / PER_CLUSTER);
    const [cx, cy] = CENTERS[cluster % 4];
    const isMover = (i % PER_CLUSTER) < MOVERS_PER_CLUSTER;
    const start = { x: cx + (Math.random() - 0.5) * 300, y: cy + (Math.random() - 0.5) * 300 };
    clients.push({ id: genId(), ws: null, cluster, isMover, cx, cy, start, theta: Math.random() * Math.PI * 2, msgs: 0, bytes: 0, authed: false });
  }

  let totalMsgs = 0, totalBytes = 0;
  for (const c of clients) {
    c.ws = new WebSocket('ws://127.0.0.1:8090');
    c.ws.on('message', (raw) => {
      const s = raw.toString();
      if (!c.authed) {
        const m = JSON.parse(s);
        if (m.t === 'challenge') {
          const sig = crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), c.id.priv).toString('base64');
          c.ws.send(JSON.stringify({ t: 'auth', sig }));
        } else if (m.t === 'welcome') {
          c.authed = true;
          // 静态者上报初始位置(服务端 birth 已有位置;这里确保 AOI 配对建立靠服务端 attach 快照,静态者无需发送)
        }
        return;
      }
      c.msgs++; c.bytes += Buffer.byteLength(s);
    });
    c.ws.on('open', () => c.ws.send(JSON.stringify({ t: 'hello', pk: c.id.pk })));
  }

  // 等全部 authed
  const t0 = Date.now();
  while (clients.some((c) => !c.authed) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 100));
  if (clients.some((c) => !c.authed)) { console.error('有客户端未 authed'); process.exit(1); }
  await new Promise((r) => setTimeout(r, 1500)); // settle:join 快照风暴不计入

  const mark = clients.map((c) => ({ m: c.msgs, b: c.bytes }));
  const startAt = Date.now();
  const drive = setInterval(() => {
    for (const c of clients) {
      if (!c.isMover || !c.authed) continue;
      c.theta += 0.1; // 10Hz × 0.1 = 0.628s/圈? R=150 周长 942px / 圈时长... 速度=150*0.1*10=150px/s ✓<260
      const x = c.cx + Math.cos(c.theta) * 150;
      const y = c.cy + Math.sin(c.theta) * 150;
      c.ws.send(JSON.stringify({ t: 'move', x: Math.round(x), y: Math.round(y) }));
    }
  }, 100);

  await new Promise((r) => setTimeout(r, SECONDS * 1000));
  clearInterval(drive);
  const dt = (Date.now() - startAt) / 1000;
  totalMsgs = clients.reduce((s, c, i) => s + (c.msgs - mark[i].m), 0);
  totalBytes = clients.reduce((s, c, i) => s + (c.bytes - mark[i].b), 0);

  const movers = clients.filter((c) => c.isMover).length;
  const roomWideTheoretical = movers * (N - 1) * 10; // 每个移动者 10Hz 全房间广播
  const aoiExpected = movers * (PER_CLUSTER - 1) * 10; // 理论 AOI:簇内邻域
  console.log(`基准:${N} 客户端 / ${movers} 移动者 / ${SECONDS}s`);
  console.log(`实测消息率: ${(totalMsgs / dt).toFixed(0)} msg/s(${(totalBytes / dt / 1024).toFixed(1)} KB/s,均 ${(totalMsgs / dt / N).toFixed(1)} msg/s/客户端)`);
  console.log(`全房间广播理论: ${roomWideTheoretical} msg/s;AOI 簇内理论: ~${aoiExpected} msg/s`);
  console.log(`带宽收益(vs 全房间): ${(100 - (totalMsgs / dt) / roomWideTheoretical * 100).toFixed(0)}%`);
  for (const c of clients) c.ws.close();
  process.exit(0);
})().catch((e) => { console.error('bench 异常:', e); process.exit(1); });