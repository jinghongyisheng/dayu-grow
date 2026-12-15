'use strict';
// 稳定性压测:N 个 bot 随机游走 T 秒,中途全量断连重连(churn 验证 detach 清理),
// 每 30s 采样 /stats(rss/maps/online),结束打印增长表。
// 用法:node scripts/soak.js [--bots 24] [--secs 120] [--no-churn]
const crypto = require('crypto');
const WebSocket = require('ws');

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? Number(args[i + 1]) : d; };
const BOTS = getArg('bots', 24);
const SECS = getArg('secs', 120);
const CHURN = !args.includes('--no-churn');

function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return { pk: publicKey.toString('base64'), priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }) };
}

const samples = [];
async function sampleOnce(tag) {
  try {
    const r = await fetch('http://127.0.0.1:8090/stats');
    const j = await r.json();
    const w = j.world;
    samples.push({ tag, t: Math.round(process.uptime()), online: w.totalOnline, rss: w.rssMB, maps: w.maps });
    console.log(`[${tag}] t=${samples[samples.length - 1].t}s online=${w.totalOnline} rss=${w.rssMB}MB maps=${JSON.stringify(w.maps)}`);
  } catch (e) { console.error('采样失败:', e.message); }
}

const bots = [];
function spawnBot(i) {
  const id = genId();
  const bot = { id, ws: null, x: Math.random() * 3600 + 200, y: Math.random() * 3600 + 200, hx: 0, hy: 0, nextTurn: 0, alive: true };
  const connect = () => {
    bot.ws = new WebSocket('ws://127.0.0.1:8090');
    bot.ws.on('open', () => bot.ws.send(JSON.stringify({ t: 'hello', pk: bot.id.pk })));
    bot.ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'challenge') {
        const sig = crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), bot.id.priv).toString('base64');
        bot.ws.send(JSON.stringify({ t: 'auth', sig }));
      }
    });
    bot.ws.on('close', () => { if (bot.alive) setTimeout(connect, 1000); }); // 自动重连(churn 后恢复)
  };
  bot.connect = connect;
  connect();
  bots.push(bot);
}
for (let i = 0; i < BOTS; i++) spawnBot(i);

// 随机游走 10Hz
const walk = setInterval(() => {
  const now = Date.now();
  for (const b of bots) {
    if (!b.ws || b.ws.readyState !== 1) continue;
    if (now > b.nextTurn) {
      const a = Math.random() * Math.PI * 2;
      b.hx = Math.cos(a); b.hy = Math.sin(a);
      b.nextTurn = now + 1000 + Math.random() * 2000;
    }
    b.x = Math.max(100, Math.min(3900, b.x + b.hx * 30));
    b.y = Math.max(100, Math.min(3900, b.y + b.hy * 30));
    b.ws.send(JSON.stringify({ t: 'move', x: Math.round(b.x), y: Math.round(b.y) }));
  }
}, 100);

(async () => {
  await new Promise((r) => setTimeout(r, 3000));
  await sampleOnce('start');
  const sampler = setInterval(() => sampleOnce('mid'), 30000);
  if (CHURN) {
    await new Promise((r) => setTimeout(r, SECS * 1000 / 2));
    console.log('[churn] 全量断连…');
    for (const b of bots) { b.alive = false; if (b.ws) b.ws.close(); }
    await new Promise((r) => setTimeout(r, 3000));
    for (const b of bots) { b.alive = true; b.connect(); } // 显式重连(churn 后恢复负载)
    await sampleOnce('post-churn');
  }
  await new Promise((r) => setTimeout(r, SECS * 1000));
  clearInterval(sampler);
  clearInterval(walk);
  await sampleOnce('end');
  for (const b of bots) { b.alive = false; if (b.ws) b.ws.close(); }

  const first = samples[0], last = samples[samples.length - 1];
  console.log('---');
  console.log(`rss: ${first.rss}MB → ${last.rss}MB (Δ${last.rss - first.rss}MB)`);
  for (const k of Object.keys(last.maps)) {
    console.log(`maps.${k}: ${first.maps[k]} → ${last.maps[k]}`);
  }
  console.log(`online: start=${first.online} end=${last.online}(churn=${CHURN})`);
  process.exit(0);
})().catch((e) => { console.error('soak 异常:', e); process.exit(1); });