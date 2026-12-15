'use strict';
// 账号交易 e2e:心情广播 + 邀约/同意 + 链上余额互换 + 系统 chat
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const WebSocket = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ws');
const { ethers } = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ethers');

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
async function client(id, onMsg) {
  const st = { welcome: null, moodUpd: null, offerIn: null, tradeDone: 0, tradeResults: [], sysChat: null, valueMsgs: [] };
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (onMsg) onMsg(m, ws); // 先回调(B 的自动接受依赖 tradeOfferIn 回调)
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
    else if (m.t === 'welcome') st.welcome = m;
    else if (m.t === 'moodUpd' && !st.moodUpd) st.moodUpd = m;
    else if (m.t === 'tradeOfferIn') st.offerIn = m;
    else if (m.t === 'tradeResult') { st.tradeResults.push(m); if (m.ok && m.reason === 'done') st.tradeDone++; }
    else if (m.t === 'chat' && m.sys && /账号交易/.test(m.text)) st.sysChat = m;
    else if (m.t === 'value') st.valueMsgs.push(m.value);
    else if (onMsg) onMsg(m, ws);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(900);
  return { ws, st, id };
}
(async () => {
  const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const ledger = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], new ethers.JsonRpcProvider('http://127.0.0.1:8545'));
  const A = genId(), B = genId();
  const ca = await client(A);
  const cb = await client(B, (m, ws) => { if (m.t === 'tradeOfferIn') ws.send(JSON.stringify({ t: 'tradeAccept', from: m.from })); });
  // 等种子铸造落地
  let balA0 = 0, balB0 = 0;
  for (let i = 0; i < 30 && (!balA0 || !balB0); i++) {
    balA0 = Number(await ledger.balanceOf(A.addr));
    balB0 = Number(await ledger.balanceOf(B.addr));
    if (!balA0 || !balB0) await sleep(400);
  }
  console.log(`初始: A=${balA0} B=${balB0}`);
  let fail = 0;
  const check = (n, ok, extra) => { if (ok) console.log(`✓ ${n}`); else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };
  check('双方种子落地', balA0 > 0 && balB0 > 0);

  // 心情广播:A 设心情 → B 收 moodUpd
  ca.ws.send(JSON.stringify({ t: 'setMood', text: '🔥冲😎' }));
  await sleep(800);
  check('心情广播到全塘', !!cb.st.moodUpd && cb.st.moodUpd.mood === '🔥冲😎' && cb.st.moodUpd.addr === A.addr, JSON.stringify(cb.st.moodUpd));

  // 交易:A 邀约 → B 自动同意 → 余额互换 + 系统 chat
  ca.ws.send(JSON.stringify({ t: 'tradeOffer', to: B.addr }));
  await sleep(2500);
  check('B 收到邀约并自动接受', !!cb.st.offerIn && cb.st.offerIn.from === A.addr);
  check('双方 tradeResult done', ca.st.tradeDone >= 1 && cb.st.tradeDone >= 1, `A=${JSON.stringify(ca.st.tradeResults)} B=${JSON.stringify(cb.st.tradeResults)}`);
  check('系统 chat 广播', !!cb.st.sysChat, cb.st.sysChat ? cb.st.sysChat.text.slice(0, 40) : '');
  // swap 上块后读余额( settles + 新实例防 provider 旧态)
  await sleep(1500);
  const ledger2 = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], new ethers.JsonRpcProvider('http://127.0.0.1:8545'));
  let balA1 = Number(await ledger2.balanceOf(A.addr));
  let balB1 = Number(await ledger2.balanceOf(B.addr));
  console.log(`addrs A=${A.addr} B=${B.addr} post A=${balA1} B=${balB1}`);
  check('链上余额互换', balA1 === balB0 && balB1 === balA0, `A:${balA0}→${balA1} B:${balB0}→${balB1}`);
  check('value 消息推送', ca.st.valueMsgs.length >= 1 && cb.st.valueMsgs.length >= 1);

  ca.ws.close(); cb.ws.close();
  console.log(fail ? `trade e2e: FAIL(${fail})` : 'trade e2e: PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });