'use strict';
// 割肉 e2e:单向部分赠与(30%)——邀约/接受/链上移动 70/130/系统 chat
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const WebSocket = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ws');
const { ethers } = require('/home/sun/桌面/大鱼成长-游戏/node_modules/ethers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function genId() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const pkB64 = publicKey.toString('base64');
  return { pkB64, priv: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }) };
}
async function client(id, onMsg) {
  const st = { offerIn: null, results: [] };
  const ws = new WebSocket('ws://127.0.0.1:8090');
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (onMsg) onMsg(m, ws);
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', sig: crypto.sign('sha256', Buffer.from('dayu-auth-v1:' + m.nonce, 'utf8'), id.priv).toString('base64') }));
    else if (m.t === 'giftOfferIn') st.offerIn = m;
    else if (m.t === 'giftResult') st.results.push(m);
  });
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(900);
  return { ws, st };
}
(async () => {
  const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const ledger = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], new ethers.JsonRpcProvider('http://127.0.0.1:8545'));
  const A = genId(), B = genId();
  const addrOf = (pk) => '0x' + crypto.createHash('sha256').update(Buffer.from(pk, 'base64')).digest('hex').slice(0, 40);
  const aAddr = addrOf(A.pkB64), bAddr = addrOf(B.pkB64);
  const ca = await client(A);
  const cb = await client(B, (m, ws) => { if (m.t === 'giftOfferIn') ws.send(JSON.stringify({ t: 'giftAccept', from: m.from })); });
  let balA = 0, balB = 0;
  for (let i = 0; i < 30 && (!balA || !balB); i++) {
    balA = Number(await ledger.balanceOf(aAddr));
    balB = Number(await ledger.balanceOf(bAddr));
    if (!balA || !balB) await sleep(400);
  }
  console.log(`种子: A=${balA} B=${balB}`);
  let fail = 0;
  const check = (n, ok, extra) => { if (ok) console.log(`✓ ${n}`); else { fail++; console.log(`✗ ${n}${extra ? ' — ' + extra : ''}`); } };
  check('种子落地', balA > 0 && balB > 0);
  ca.ws.send(JSON.stringify({ t: 'giftOffer', to: bAddr, pct: 30 }));
  await sleep(2500);
  check('B 收割肉邀约', !!cb.st.offerIn && cb.st.offerIn.pct === 30, JSON.stringify(cb.st.offerIn));
  check('B 自动接受后双方 done', ca.st.results.some((r) => r.ok && r.reason === 'done') && cb.st.results.some((r) => r.ok && r.reason === 'done'), JSON.stringify([ca.st.results, cb.st.results]));
  await sleep(1200);
  const nA = Number(await ledger.balanceOf(aAddr)), nB = Number(await ledger.balanceOf(bAddr));
  check('链上移动 30%(70/130)', nA === balA - Math.floor(balA * 0.3) && nB === balB + Math.floor(balA * 0.3), `A=${balA}→${nA} B=${balB}→${nB}`);
  ca.ws.close(); cb.ws.close();
  console.log(fail ? `割肉 e2e: FAIL(${fail})` : '割肉 e2e: PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });