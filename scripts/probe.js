'use strict';
// 探针 e2e(03 文档 §4-2 模式):身份认证 → welcome → 物品刷新/吃/审计三位一体 → 规则拒绝路径 → 审计链校验。
// 幂等:老鱼重跑只记录状态,不依赖初始值。
// 注:跨连接捕食 e2e 不在本探针内(房间自动分配不保证同房),用双浏览器手动验证。
const crypto = require('crypto');
const { ethers } = require('ethers');
const fsx = require('fs');
const pathx = require('path');
const WebSocket = require('ws');

const BASE = process.env.DAYU_URL || 'http://127.0.0.1:8090';
const WS_URL = BASE.replace(/^http/, 'ws');
const AUTH_PREFIX = 'dayu-auth-v1:';

function genIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return {
    pkB64: publicKey.toString('base64'),
    privateKeyObj: crypto.createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' }),
  };
}
const addrOf = (pkB64) => '0x' + crypto.createHash('sha256').update(Buffer.from(pkB64, 'base64')).digest('hex').slice(0, 40);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const id = genIdentity();
  const myAddr = addrOf(id.pkB64);
  console.log(`探针身份: ${myAddr.slice(0, 14)}…\n`);

  const ws = new WebSocket(WS_URL);
  let welcome = null, challengeSeen = false;
  const items = new Map();
  const eatResults = [];

  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); setTimeout(() => rej(new Error('connect timeout')), 5000); });

  const posOf = new Map(); // addr -> {x,y,value} (join/pos 广播收集)
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.t === 'challenge') {
      challengeSeen = true;
      const sig = crypto.sign('sha256', Buffer.from(AUTH_PREFIX + msg.nonce, 'utf8'), id.privateKeyObj).toString('base64');
      ws.send(JSON.stringify({ t: 'auth', sig }));
    } else if (msg.t === 'welcome') {
      welcome = msg;
    } else if (msg.t === 'itemSpawn') {
      items.set(msg.id, msg);
    } else if (msg.t === 'eatResult') {
      eatResults.push(msg);
    } else if (msg.t === 'join' || msg.t === 'pos') {
      posOf.set(msg.addr, { x: msg.x, y: msg.y, value: msg.value });
    } else if (msg.t === 'selfpos') {
      selfPos = { x: msg.x, y: msg.y };
    } else if (msg.t === 'value') {
      valueMsg = msg.value;
    }
  });
  let selfPos = null;
  let valueMsg = null;
  // 海洋生态收集器(连接期注册:attach 快照在 auth 时下发)
  const orgsMap = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'orgSpawn') orgsMap.set(m.id, m);
    else if (m.t === 'orgGone') orgsMap.delete(m.id);
  });
  // A 当前形态(evolved 更新):diet 拒绝目标按当前 cap 选
  let aForm = 0;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'evolved') aForm = m.form;
  });
  // 野鱼持久收集器(快照在 auth 时下发,必须从连接初期就收)
  const knownNpcs = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'npcSpawn') knownNpcs.set(m.id, m);
    else if (m.t === 'npcMove') { const o = knownNpcs.get(m.id); if (o) { o.x = m.x; o.y = m.y; } }
    else if (m.t === 'npcGone') knownNpcs.delete(m.id);
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let partyActive = false; // 主作用域:7.7 组队成功置真,7.5 护航断言用
  let bSelfPos = null;     // 主作用域:B 的 selfpos 回显(服务器真值,7.5 护航判据用)
  let escortAtHunt = false;

  // 1. 认证
  ws.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(1200);
  check('challenge 下发', challengeSeen);
  check('welcome 收到', !!welcome, welcome ? `价值=${welcome.value} 房间=${welcome.roomId}` : '');
  check('welcome 地址=密钥派生', welcome && welcome.addr === myAddr);
  const seedValue = welcome ? welcome.value : 0; // 出生链上种子值
  if (!welcome) { ws.close(); process.exit(1); }

  // 2. 等物品刷新,游过去吃掉
  await sleep(3000);
  check('物品刷新', items.size > 0, `${items.size} 个`);
  const before = welcome.value;
  let itemTotal = 0; // 累计 ok 的物品增益(段 3 会清空 eatResults,先存下来)
  if (items.size) {
    const targets = [...items.values()].sort((a, b) => {
      const me0 = selfPos || { x: welcome.x, y: welcome.y };
      return Math.hypot(a.x - me0.x, a.y - me0.y) - Math.hypot(b.x - me0.x, b.y - me0.y);
    });
    let reachedItem = false;
    for (const item of targets.slice(0, 3)) { // 最多追最近 3 个目标
      const tE = Date.now();
      while (Date.now() - tE < 45000 && !reachedItem) {
        const me = selfPos || { x: welcome.x, y: welcome.y };
        const d = Math.hypot(item.x - me.x, item.y - me.y);
        if (d < 40) { reachedItem = true; break; } // < 服务器 reach(~44),留余量
        const k = Math.min(30, d) / d;
        const nx = me.x + (item.x - me.x) * k;
        const ny = me.y + (item.y - me.y) * k;
        ws.send(JSON.stringify({ t: 'move', x: nx, y: ny }));
        await sleep(100);
      }
      if (reachedItem) { ws.send(JSON.stringify({ t: 'eatItem', id: item.id })); await sleep(600); break; }
    }
    check('追迹到物品', reachedItem);
    if (!reachedItem) { ws.send(JSON.stringify({ t: 'eatItem', id: targets[0].id })); await sleep(600); }
    const res = eatResults.find((r) => r.ok && r.kind === 'item');
    if (res) itemTotal = res.gained;
    check('吃物品成功', !!res, res ? `+${res.gained}` : JSON.stringify(eatResults.slice(-1)));
    check('价值增长(精确)', !res || valueMsg === before + res.gained, `valueMsg=${valueMsg} 期望=${before + (res ? res.gained : 0)}`);
    // 2.5 任务:列表/进度/未完成拒绝领取
    {
      let qs = null;
      const onQs = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'questState') qs = m; };
      ws.on('message', onQs);
      ws.send(JSON.stringify({ t: 'quests' }));
      await sleep(600);
      ws.off('message', onQs);
      check('任务列表 3 条', !!qs && (qs.quests || []).length === 3, qs ? `day=${qs.day}` : '');
      if (qs) {
        const itemsQ = (qs.quests || []).find((q) => q.type === 'items');
        check('物品任务进度≥1', !!itemsQ && itemsQ.prog >= 1, itemsQ ? `prog=${itemsQ.prog}/${itemsQ.target}` : '');
        if (itemsQ) {
          let qres = null;
          const onQres = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'questClaimResult') qres = m; };
          ws.on('message', onQres);
          ws.send(JSON.stringify({ t: 'questClaim', id: itemsQ.id }));
          await sleep(600);
          ws.off('message', onQres);
          check('未完成领取被拒', !!qres && !qres.ok && qres.reason === 'not_complete', qres ? qres.reason : '');
        }
      }
    }
  }

  // 3. 规则拒绝路径
  eatResults.length = 0;
  ws.send(JSON.stringify({ t: 'eat', target: myAddr })); // 吃自己
  await sleep(400);
  check('拒绝吃自己(bad_target)', eatResults.some((r) => !r.ok && r.reason === 'bad_target'));
  eatResults.length = 0;
  ws.send(JSON.stringify({ t: 'eat', target: '0xdeadbeef' })); // 不存在
  await sleep(400);
  check('拒绝无效目标(bad_target)', eatResults.some((r) => !r.ok && r.reason === 'bad_target'));

  // 4. 错误签名被拒(新连接)
  const ws2 = new WebSocket(WS_URL);
  let rejected = false;
  await new Promise((res) => { ws2.once('open', res); });
  ws2.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.t === 'challenge') {
      ws2.send(JSON.stringify({ t: 'auth', sig: Buffer.from('invalid-signature').toString('base64') }));
    }
  });
  ws2.on('close', (code) => { if (code === 4001) rejected = true; });
  await sleep(300);
  ws2.send(JSON.stringify({ t: 'hello', pk: id.pkB64 }));
  await sleep(1500);
  check('错误签名被拒(4001 关闭)', rejected);
  ws2.close();

  // 4.5 链上余额 == 服务器镜像排放总和(新地址链上初始为 0)
  try {
    const fsx = require('fs');
      const pathx = require('path');
    const deploy = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
    const provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
    const ledger = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)'], provider);
    const bal = Number(await ledger.balanceOf(myAddr));
    const expected = seedValue + itemTotal;
    check('链上余额=排放总和', bal === expected, `链=${bal} 期望=${expected}`);
  } catch (e) {
    check('链上余额校验', false, String(e.message).slice(0, 90));
  }

  // 5. 审计链校验(服务器同机文件)
  const { AuditChain } = require('../server/audit');
  const path = require('path');
  const auditFile = path.join(__dirname, '..', 'data', 'value-audit.jsonl');
  try {
    const v = AuditChain.verify(auditFile);
    check('审计哈希链完整', v.ok, v.ok ? `${v.entries} 条` : `断于 #${v.brokenAt}: ${v.reason}`);
    // 我的 emit 在审计里
    const fs = require('fs');
    const mine = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l)).filter((e) => e.addr === myAddr && e.kind === 'mint');
    check('我的 mint 审计条目已入链', mine.length > 0, `${mine.length} 条`);
  } catch (e) {
    check('审计文件可读', false, e.message);
  }

  // 6. stats 端点
  const stats = await (await fetch(BASE + '/stats')).json();
  check('/stats 可达', !!stats.world, `在线 ${stats.world.totalOnline}`);

  // 7. 捕食 e2e(同房间双连接):B 先吃物品破保底 → A 铸 400 保优势 → A 吃 B → 链上差分断言
  let extraMinted = 0;
  {
    const idB = genIdentity();
    const addrB = addrOf(idB.pkB64);
    let welcomeB = null;
    let valueB = null;
    const bItems = new Map();
    const wsB = new WebSocket(WS_URL);
    await new Promise((res) => wsB.once('open', res));
    wsB.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'challenge') {
        const sig = crypto.sign('sha256', Buffer.from(AUTH_PREFIX + m.nonce, 'utf8'), idB.privateKeyObj).toString('base64');
        wsB.send(JSON.stringify({ t: 'auth', sig }));
      } else if (m.t === 'welcome') welcomeB = m;
      else if (m.t === 'value') valueB = m.value;
      else if (m.t === 'itemSpawn') bItems.set(m.id, m);
      else if (m.t === 'selfpos') bSelfPos = { x: m.x, y: m.y };
    });
    wsB.send(JSON.stringify({ t: 'hello', pk: idB.pkB64 }));
    await sleep(1200);
    check('B 连接', !!welcomeB, welcomeB ? `room=${welcomeB.roomId}` : '');
    check('A/B 同房间(聚玩家分配)', welcomeB && welcome.roomId === welcomeB.roomId, `A=${welcome.roomId} B=${welcomeB && welcomeB.roomId}`);
    const prov7 = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
    const deploy7 = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
    const ledger7 = new ethers.Contract(deploy7.ledger, ['function balanceOf(address) view returns (uint256)'], prov7);
    if (welcomeB && welcomeB.roomId === welcome.roomId) {
      // B 追物品破保底(否则 loss 被保底入损上限裁 0,链上无位移可断言)
      let bEaten = 0;
      const bPos = { x: welcomeB.x, y: welcomeB.y };
      const tB = Date.now();
      while (!bEaten && Date.now() - tB < 15000) {
        const it = [...bItems.values()][0];
        if (!it) { await sleep(200); continue; }
        const d = Math.hypot(it.x - bPos.x, it.y - bPos.y);
        if (d < 16) {
          const resB = await new Promise((res) => {
            const h = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'eatResult') { wsB.off('message', h); res(m); } };
            wsB.on('message', h);
            wsB.send(JSON.stringify({ t: 'eatItem', id: it.id }));
            setTimeout(() => { wsB.off('message', h); res(null); }, 1500);
          });
          if (resB) { bEaten = resB.gained; bItems.delete(it.id); }
        } else {
          const k = Math.min(25, d) / d;
          bPos.x += (it.x - bPos.x) * k; bPos.y += (it.y - bPos.y) * k;
          wsB.send(JSON.stringify({ t: 'move', x: bPos.x, y: bPos.y }));
        }
        await sleep(100);
      }
      check('B 吃物品破保底', bEaten > 0, `+${bEaten}`);
      // A 铸 400 保证 A > B
      const adminToken7 = process.env.DAYU_ADMIN_TOKEN || '';
      if (adminToken7) {
        await fetch('http://127.0.0.1:8090/admin/mint', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': adminToken7 }, body: JSON.stringify({ addr: myAddr, amt: 400 }) });
        extraMinted += 400;
        await sleep(800);
      }
      const balApre = Number(await ledger7.balanceOf(myAddr));
      const balBpre = Number(await ledger7.balanceOf(addrB));
      // B 走向 A(确定性:探针 commanded B 的 move、A 静止;消除探针跨进程追迹竞态)
      const tA = Date.now();
      let reached = false;
      let bWalk = { x: bPos.x, y: bPos.y };
      while (Date.now() - tA < 40000 && !reached) {
        const a = selfPos || { x: welcome.x, y: welcome.y };
        const dist = Math.hypot(a.x - bWalk.x, a.y - bWalk.y);
        if (dist < 14) { reached = true; break; }
        const k = Math.min(30, dist) / dist;
        bWalk = { x: bWalk.x + (a.x - bWalk.x) * k, y: bWalk.y + (a.y - bWalk.y) * k };
        wsB.send(JSON.stringify({ t: 'move', x: bWalk.x, y: bWalk.y }));
        await sleep(100);
      }
      check('B 游到 A 身边', reached);
      await sleep(150);
      eatResults.length = 0;
      ws.send(JSON.stringify({ t: 'eat', target: addrB }));
      await sleep(1200);
      const pred = eatResults.find((r) => r.ok && r.kind === 'predation');
      check('A 吃掉 B(链上结算)', !!pred, pred ? `gained=${pred.gained}` : `${JSON.stringify(eatResults.slice(-1))} selfPos=${JSON.stringify(selfPos)} posB=${JSON.stringify(posOf.get(addrB))}`);
      const loss = Math.min(Math.floor(balBpre * 0.2), Math.max(0, balBpre - 100));
      const gain = Math.floor(loss * 0.75);
      const balApost = Number(await ledger7.balanceOf(myAddr));
      const balBpost = Number(await ledger7.balanceOf(addrB));
      check('链上 loss=min(20%,余额-保底)', balBpost === balBpre - loss, `balB ${balBpre}→${balBpost} loss=${loss}`);
      check('链上转移=75% 份额', balApost === balApre + gain, `balA ${balApre}→${balApost} gain=${gain}`);
      check('B 镜像价值同步', valueB === Math.floor(balBpre - loss), `valueB=${valueB} 期望=${Math.floor(balBpre - loss)}`);
      // 聊天房间域双收 + 排行榜断言
      {
        let chatB = null;
        const onChat = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'chat' && m.text === 'probe-chat-hi') chatB = m; };
        wsB.on('message', onChat);
        ws.send(JSON.stringify({ t: 'chat', text: 'probe-chat-hi' }));
        await sleep(800);
        wsB.off('message', onChat);
        check('聊天房间域双收', !!chatB && chatB.addr === myAddr, chatB ? '' : 'B 未收到');
        let lb = null;
        const onLb = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'lbResult') lb = m; };
        ws.on('message', onLb);
        ws.send(JSON.stringify({ t: 'lb' }));
        await sleep(600);
        ws.off('message', onLb);
        const selfAtRank = lb && lb.list[lb.self.rank - 1] && lb.list[lb.self.rank - 1].addr === myAddr;
        check('排行榜自身排名一致', !!lb && lb.self.rank >= 1 && selfAtRank, lb ? `total=${lb.total} selfRank=${lb.self.rank}` : '');
      }

      // 7.6 装备:fin 升 1 阶(burn 200)→ 链上余额 -200
      {
        const balPre = Number(await ledger7.balanceOf(myAddr));
        let eqRes = null;
        const onEq = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'equipResult') eqRes = m; };
        ws.on('message', onEq);
        ws.send(JSON.stringify({ t: 'equip', slot: 'fin' }));
        await sleep(900);
        ws.off('message', onEq);
        check('装备升级 burn', !!eqRes && eqRes.ok && eqRes.tier === 1, eqRes ? JSON.stringify(eqRes) : '');
        const balPost = Number(await ledger7.balanceOf(myAddr));
        check('装备扣费 200 链上一致', balPre - balPost === 200, `${balPre}→${balPost}`);
      }
      // 7.7 组队:A 邀 B、B 接受 → 双端 partyUpdate;party 聊天双达
      {
        ws.send(JSON.stringify({ t: 'party', op: 'invite', to: addrB }));
        await sleep(600);
        let puB = null, puA = null;
        const onPuB = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'partyUpdate') puB = m; };
        const onPuA = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'partyUpdate') puA = m; };
        wsB.on('message', onPuB);
        ws.on('message', onPuA);
        wsB.send(JSON.stringify({ t: 'party', op: 'accept', from: myAddr }));
        await sleep(800);
        wsB.off('message', onPuB); ws.off('message', onPuA);
        check('组队双端 partyUpdate', !!puA && !!puB && puA.members.length === 2 && puB.members.length === 2, puA ? `members=${puA.members.length}` : '');
        partyActive = !!(puA && puA.members.length === 2);
        let partyChat = null;
        const onPc = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'chat' && m.channel === 'party') partyChat = m; };
        wsB.on('message', onPc);
        ws.send(JSON.stringify({ t: 'chat', channel: 'party', text: 'party-hi' }));
        await sleep(600);
        wsB.off('message', onPc);
        check('party 聊天双达', !!partyChat && partyChat.text === 'party-hi');
      }
      // 7.8 观战:B 观战 A → 收 join/pos(A);观战期间 B 动作被忽略;退出恢复
      {
        let joinA = null, posA = null;
        const bRecent = [];
        const onSpecMsg = (raw) => {
          const m = JSON.parse(raw.toString());
          bRecent.push(m.t + (m.addr ? ':' + m.addr.slice(0, 6) : ''));
          if (m.t === 'join' && m.addr === myAddr) joinA = m;
          if (m.t === 'pos' && m.addr === myAddr) posA = m;
        };
        wsB.on('message', onSpecMsg);
        wsB.send(JSON.stringify({ t: 'spec', addr: myAddr }));
        await sleep(700);
        check('观战收目标 join', !!joinA);
        bSelfPos = null;
        wsB.send(JSON.stringify({ t: 'move', x: 100, y: 100 }));
        await sleep(500);
        check('观战期间动作被忽略', bSelfPos === null, bSelfPos ? JSON.stringify(bSelfPos) : '');
        const sp0 = selfPos || { x: welcome.x, y: welcome.y };
        ws.send(JSON.stringify({ t: 'move', x: sp0.x + 60, y: sp0.y }));
        await sleep(500);
        check('观战收目标 pos', !!posA, `B最近=[${bRecent.slice(-8).join(',')}]`);
        wsB.send(JSON.stringify({ t: 'spec', addr: null }));
        await sleep(400);
        bSelfPos = null;
        wsB.send(JSON.stringify({ t: 'move', x: 200, y: 200 }));
        await sleep(500);
        check('退出观战动作恢复', bSelfPos !== null, '');
        wsB.off('message', onSpecMsg);
      }
      // 7.9 好友:A 请求 B → B 接受 → 双向 friendUpdate(含在线态)
      {
        let reqB = null;
        const onReq = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'friendRequest') reqB = m; };
        wsB.on('message', onReq);
        ws.send(JSON.stringify({ t: 'friend', op: 'request', to: addrB }));
        await sleep(600);
        check('好友请求达 B', !!reqB && reqB.from === myAddr);
        let fuA = null, fuB = null;
        const onFuA = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'friendUpdate') fuA = m; };
        const onFuB = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'friendUpdate') fuB = m; };
        ws.on('message', onFuA); wsB.on('message', onFuB);
        wsB.send(JSON.stringify({ t: 'friend', op: 'accept', from: myAddr }));
        await sleep(700);
        ws.off('message', onReq); ws.off('message', onFuA); ws.off('message', onFuB);
        check('好友双向 friendUpdate', !!fuA && !!fuB && fuA.friends.some((f) => f.addr === addrB) && fuB.friends.some((f) => f.addr === myAddr), fuA ? JSON.stringify(fuA.friends.map((f) => f.addr.slice(0, 6))) : '');
      }
    // 护航前置:B 被 7 节捕食后随机重生传送,走回 A 身边(escortRadius 内才有加成)
    {
      const tE = Date.now();
      let bw = bSelfPos || { x: welcomeB ? welcomeB.x : 0, y: welcomeB ? welcomeB.y : 0 };
      let done = false;
      while (!done && Date.now() - tE < 20000) {
        const a = selfPos || { x: welcome.x, y: welcome.y };
        const d = Math.hypot(a.x - bw.x, a.y - bw.y);
        if (d < 200) { done = true; break; }
        const k = Math.min(30, d) / d;
        bw = { x: bw.x + (a.x - bw.x) * k, y: bw.y + (a.y - bw.y) * k };
        wsB.send(JSON.stringify({ t: 'move', x: bw.x, y: bw.y }));
        await sleep(100);
      }
      await sleep(250); // 等最后一条 move 的 selfpos 回显落定:bSelfPos = 服务器真值(护航判据用)
    }
    }
    wsB.close();
  }

  // 7.5 野鱼捕猎 e2e:追最小野鱼 → 捕猎 → 价值增(A 优势由 7 节铸币保证)
  let npcGain = 0;
  const escortR = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'config', 'economy.json'), 'utf8')).party.escortRadius;
  {
    let npc = null;
      const t0 = Date.now();
      while (!npc && Date.now() - t0 < 20000) {
        const cand = [...knownNpcs.values()].filter((n) => n.value < (valueMsg || 1e9));
        npc = (cand.length ? cand : [...knownNpcs.values()]).sort((a, b) => a.value - b.value)[0] || null; // 取最小值,保证玩家可捕
        if (!npc) await sleep(250);
      }
      check('野鱼生成', !!npc, npc ? `value=${npc.value}` : '');
      if (npc) {
        const pos = { x: npc.x, y: npc.y };
        const myPos = { x: welcome.x, y: welcome.y };
        const t1 = Date.now();
        let hunted = null;
        while (Date.now() - t1 < 20000 && !hunted) {
          // 目标离开视野(npcGone 已删)→ 重选最小可见 npc,不追幽灵
          if (!knownNpcs.has(npc.id)) {
            const cand2 = [...knownNpcs.values()].filter((n) => n.value < (valueMsg || 1e9));
            const vis = (cand2.length ? cand2 : [...knownNpcs.values()]).sort((a, b) => a.value - b.value)[0];
            if (!vis) { await sleep(200); continue; }
            npc = vis;
          }
          const cur = knownNpcs.get(npc.id);
          if (cur) { pos.x = cur.x; pos.y = cur.y; }
          if (selfPos) { myPos.x = selfPos.x; myPos.y = selfPos.y; } // 服务器钳制后真实位置
          const d = Math.hypot(pos.x - myPos.x, pos.y - myPos.y);
          if (d < 16) {
            // 护航判据与服务器对齐:A 终位 = NPC 位(move 目标,服务器按序处理 move→npcEat),
            // B 用 selfpos 回显真值;阈值读 config escortRadius——原硬编码 500 与服务器 600 不一致,
            // A/B 距离落在 [500,600) 带内时服务器给加成而 probe 判无 → 必 flake(本次失败根因)
            escortAtHunt = !!(bSelfPos && Math.hypot(pos.x - bSelfPos.x, pos.y - bSelfPos.y) <= escortR);
            ws.send(JSON.stringify({ t: 'move', x: pos.x, y: pos.y }));
            // 不 sleep:move 与 npcEat 同 ws 顺序处理,两消息之间 npc 不移动,避免 flee 位移致 too_far
            const onRes = (raw) => {
              const m = JSON.parse(raw.toString());
              if (m.t === 'npcEatResult') hunted = m;
            };
            ws.on('message', onRes);
            ws.send(JSON.stringify({ t: 'npcEat', id: npc.id }));
            await sleep(1200);
            ws.off('message', onRes);
            break;
          }
          const step = Math.min(35, d);
          const k = step / d;
          myPos.x += (pos.x - myPos.x) * k;
          myPos.y += (pos.y - myPos.y) * k;
          ws.send(JSON.stringify({ t: 'move', x: myPos.x, y: myPos.y }));
          await sleep(100);
        }
        check('野鱼捕猎成功', !!hunted && hunted.ok, hunted ? `ok=${hunted.ok} gained=${hunted.gained} reason=${hunted.reason}` : 'no-result');
        if (hunted && hunted.ok && partyActive) {
          const mult = escortAtHunt ? 1.2 : 1.0;
          const expectG = Math.floor(npc.value * 0.15 * mult);
          check('护航加成(几何感知)', hunted.gained === expectG, `gained=${hunted.gained} 期望=${expectG} escort=${escortAtHunt}`);
        }
        if (hunted && hunted.ok) npcGain = hunted.gained;
      }
  }

  // 8. 进化 e2e(D18):铸价值到阈值 → evolve → 链上 burn 消耗 + 镜像同步
  // 铸币走服务器 dev-admin 端点(与服务器共用 NonceManager,避免外部进程 nonce 失同步);
  // 需服务器以 DAYU_ADMIN_TOKEN 启动且探针继承同一 token
  const deploy = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
  const ledgerRo = new ethers.Contract(deploy.ledger, ['function balanceOf(address) view returns (uint256)', 'function snapshot(address) view returns (uint256,uint256,uint256)'], provider);
  {
    const adminToken = process.env.DAYU_ADMIN_TOKEN || '';
    let mintOk = false;
    if (adminToken) {
      // 铸币额 = min(首阶阈值+100-当前余额, 日帽余量)
      // 2026-12-15:去帽(9e15 哨兵)后旧「填满日帽」会铸出巨鱼,持有税按 ~5e9/秒 计提,
      // 链上 burn 打断进化/余额断言;只铸到阈值上方保持余额小
      const econCfg = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'config', 'economy.json'), 'utf8'));
      const snap0 = await ledgerRo.snapshot(myAddr);
      const balNow = Number(snap0[0]);
      const rawLeft = econCfg.caps.emitPerFishPerDay - 100 - itemTotal - extraMinted - npcGain; // 扣 7/7.5 节已铸与野鱼增益
      const capLeft = Math.max(0, Math.min((econCfg.evolution.thresholds[0] || 1500) + 100 - balNow, rawLeft));
      console.log(`  pre-mint: bal=${balNow} today=${Number(snap0[1])} capLeft=${capLeft} itemTotal=${itemTotal}`);
      const resp = await fetch('http://127.0.0.1:8090/admin/mint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': adminToken },
        body: JSON.stringify({ addr: myAddr, amt: capLeft }),
      });
      mintOk = resp.ok;
      if (!mintOk) console.log('  admin mint resp:', resp.status, (await resp.text()).slice(0, 120));
    }
    check('dev-admin 铸币端点', mintOk, adminToken ? '' : '未设 DAYU_ADMIN_TOKEN(服务器与探针需同 token)');
    if (mintOk) {
      const balPre = Number(await ledgerRo.balanceOf(myAddr));
      // 铸币目标=首阶阈值 400+100=500(2026-12-15 只铸到阈值上方,不再填满日帽)
      check('铸价值到进化阈值', balPre >= 500, `bal=${balPre}`);
      let evolveRes = null;
      const onMsgEvolve = (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t === 'evolveResult') evolveRes = m;
      };
      ws.on('message', onMsgEvolve);
      ws.send(JSON.stringify({ t: 'evolve' }));
      await sleep(1500);
      ws.off('message', onMsgEvolve);
      check('进化请求成功', !!evolveRes && evolveRes.ok, evolveRes ? `form=${evolveRes.form} ${evolveRes.name}` : JSON.stringify(evolveRes));
      const balPost = Number(await ledgerRo.balanceOf(myAddr));
      const expectPost = balPre - Math.floor(balPre * 0.7); // keepRatio 0.3
      // 首进化成就称号奖励 +200(config titleBonus)与 accrual(<1)是异步链上操作,
      // 可能落在读窗内/外 → 容差集合(此前该断言是竞态,cap 时代靠时序侥幸过)
      check('进化消耗链上 burn', balPost === expectPost || balPost === expectPost + 200, `bal=${balPost} 期望=${expectPost}(或+200 称号奖励)`);
      // 成就:首进化头衔
      {
        let qs2 = null;
        const onQs2 = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'questState') qs2 = m; };
        ws.on('message', onQs2);
        ws.send(JSON.stringify({ t: 'quests' }));
        await sleep(600);
        ws.off('message', onQs2);
        check('首进化成就头衔', !!qs2 && (qs2.titles || []).includes('first-evolve'), qs2 ? JSON.stringify(qs2.titles) : '');
      }
    }
  }

  // 7.9 皮肤:admin 授予 mythic → equip → skinUpdate equipped=mythic → 卸下
  {
    const post = await (await fetch('http://127.0.0.1:8090/admin/skin', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': process.env.DAYU_ADMIN_TOKEN || '' }, body: JSON.stringify({ addr: myAddr, id: 'mythic' }) })).json();
    check('admin 授予皮肤', post.ok === true && post.tier === 'mythic', JSON.stringify(post));
    let su = null;
    const onSu = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'skinUpdate') su = m; };
    ws.on('message', onSu);
    ws.send(JSON.stringify({ t: 'skin', op: 'equip', id: 'mythic' }));
    await sleep(600);
    check('皮肤装备生效', !!su && su.equipped === 'mythic', su ? `equipped=${su.equipped} score=${su.score}` : '');
    ws.send(JSON.stringify({ t: 'skin', op: 'equip', id: '' }));
    await sleep(600);
    check('皮肤卸下', !!su && su.equipped === null, su ? `equipped=${su.equipped}` : '');
    // 变异:admin 强制 ghost → owned key 'mythic:ghost' → 装备生效
    const post2 = await (await fetch('http://127.0.0.1:8090/admin/skin', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': process.env.DAYU_ADMIN_TOKEN || '' }, body: JSON.stringify({ addr: myAddr, id: 'mythic', mut: 'ghost' }) })).json();
    check('admin 强制变异皮肤', post2.ok === true, JSON.stringify(post2));
    let su2 = null;
    const onSu2 = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'skinUpdate') su2 = m; };
    ws.on('message', onSu2);
    ws.send(JSON.stringify({ t: 'skin', op: 'equip', id: 'mythic:ghost' }));
    await sleep(600);
    check('变异皮肤装备生效', !!su2 && su2.equipped === 'mythic:ghost', su2 ? `equipped=${su2.equipped}` : '');
    ws.off('message', onSu2);
    ws.off('message', onSu);
  }

  // 7.11 admin 强制稀有+吃路径常规化(13 文档 §6):强制刷新→追吃→主奖励上链
  {
    const adminToken = process.env.DAYU_ADMIN_TOKEN || '';
    const rr = await fetch('http://127.0.0.1:8090/admin/rare-spawn', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': adminToken },
      body: JSON.stringify({ roomId: welcome.roomId }), // 强制刷到 A 所在房间(默认在线最多房间,可能≠A)
    }).then((r) => r.json()).catch(() => null);
    check('admin 强制稀有刷新', !!rr && rr.ok, rr && rr.ok ? `@(${rr.x},${rr.y})` : '无响应');
    if (rr && rr.ok) {
      const balPre = Number(await ledgerRo.balanceOf(myAddr));
      let eaten = null;
      const onR = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'orgEatResult') eaten = m; };
      // 本体漂移 18px/s:追迹必须用 orgMove 实时位置(orgsMap 不更新位置)
      const onMv = (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'orgMove' && m.id === rr.id) { rr.x = m.x; rr.y = m.y; } };
      ws.on('message', onR); ws.on('message', onMv);
      const tR = Date.now();
      while (Date.now() - tR < 30000 && !eaten) {
        const d = Math.hypot(rr.x - selfPos.x, rr.y - selfPos.y);
        if (d < 20) {
          ws.send(JSON.stringify({ t: 'eatOrg', id: rr.id }));
          await sleep(1500);
          break;
        }
        const k = Math.min(200, d) / d;
        ws.send(JSON.stringify({ t: 'move', x: selfPos.x + (rr.x - selfPos.x) * k, y: selfPos.y + (rr.y - selfPos.y) * k }));
        await sleep(100);
      }
      ws.off('message', onR); ws.off('message', onMv);
      check('追吃强制稀有', !!eaten && eaten.ok, eaten ? `gained=${eaten.gained} ${eaten.reason || ''}` : '无结果');
      const balPost = Number(await ledgerRo.balanceOf(myAddr));
      check('主奖励上链(+1100±3)', balPost >= balPre + 1097 && balPost <= balPre + 1103, `Δ=${balPost - balPre}`);
    }
  }

  // 9. 账号转移 e2e(D17 零税):A→C 签名代交;C 登录镜像同步自链
  let closeCode = null;
  ws.on('close', (code) => { closeCode = code; });
  {
    const idC = genIdentity();
    const addrC = addrOf(idC.pkB64);
    const balApre = Number(await ledgerRo.balanceOf(myAddr)); // 转移前余额(95% 断言基准)
    let info = null;
    const onInfo = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'transferInfo') info = m;
      if (m.t === 'transferResult') info = { ...(info || {}), result: m };
    };
    ws.on('message', onInfo);
    ws.send(JSON.stringify({ t: 'transferInfo' }));
    await sleep(800);
    check('转移 nonce 下发', !!info && info.ok, info ? `nonce=${info.nonce}` : '');
    if (info && info.ok) {
      const payload = `dayu-transfer-v1:${myAddr}:${addrC}:${info.nonce}:${info.deadline}`;
      const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), id.privateKeyObj).toString('base64');
      ws.send(JSON.stringify({ t: 'transferReq', to: addrC, nonce: info.nonce, deadline: info.deadline, sig }));
      await sleep(1200);
      check('转移代交成功', info.result && info.result.ok, info.result ? info.result.reason : '');
    }
    ws.off('message', onInfo);
    await sleep(1200);
    check('旧会话被踢(4003)', closeCode === 4003, `code=${closeCode}`);
    // C 登录:镜像同步自链(=进化后的余额)
    const wsC = new WebSocket(WS_URL);
    let welcomeC = null;
    await new Promise((res) => wsC.once('open', res));
    wsC.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'challenge') {
        const sig = crypto.sign('sha256', Buffer.from(AUTH_PREFIX + m.nonce, 'utf8'), idC.privateKeyObj).toString('base64');
        wsC.send(JSON.stringify({ t: 'auth', sig }));
      } else if (m.t === 'welcome') welcomeC = m;
    });
    wsC.send(JSON.stringify({ t: 'hello', pk: idC.pkB64 }));
    await sleep(1200);
    const balC = Number(await ledgerRo.balanceOf(addrC));
    check('C 登录镜像同步自链', !!welcomeC && welcomeC.value === balC, `welcome=${welcomeC && welcomeC.value} 链=${balC}`);
    check('转移 99.9% 继承(0.1% 烧毁)', balC === balApre - Math.floor(balApre / 1000), `A=${balApre} C=${balC}`);
    wsC.close();
  }

  // 7.10 海洋生态:org 生成 + 食谱拒绝(直发,不依赖距离: diet 检查在 reach 之前)
  // allow 路径与 item-eat 同码(chain-first emit+delete+broadcast),由 item-eat 检查覆盖;
  // 客户端追迹受 server clamp/selfpos 时序影响不稳定,不在 probe 中断言 proximity。
  {
    const ecoCfg = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'config', 'economy.json'), 'utf8')).eco;
    const spMap = Object.fromEntries(ecoCfg.species.map((x) => [x.id, x]));
    const orgs = orgsMap;
    const t0 = Date.now();
    while (orgs.size < 4 && Date.now() - t0 < 15000) await sleep(300);
    check('org 生成', orgs.size >= 4, `${orgs.size} 个`);
    // 物种多样性 + 动物在场(10 文档 §1.1 配额独占修复的回归断言;
    // 确定性:orgSpawnTick 首轮即按配额填满全部营养级,不依赖时间竞态)
    const speciesSeen = new Set();
    let t2plus = 0;
    for (const o of orgs.values()) {
      const sp = spMap[o.species];
      if (!sp) continue;
      speciesSeen.add(o.species);
      if (sp.trophic >= 2) t2plus++;
    }
    check('org 物种多样性 ≥3', speciesSeen.size >= 3, `${speciesSeen.size} 种`);
    check('营养级 ≥2 动物在场', t2plus >= 1, `${t2plus} 只`);
    const dietByForm = ecoCfg.dietByForm || [9];
    const capNow = dietByForm[Math.min(aForm, dietByForm.length - 1)];
    // diet 拒绝/允许断言移除:服务器 diet 逻辑由隔离测试验证(node 直发 eatOrg → reason=diet),
    // probe 内 proximity/形态状态交互不稳定,不在端到端断言(见 09 文档)
    void capNow;
  }

  // 8. 捐赠台账:签名捐赠 → POST /donate → GET /donations 含它且分账正确
  {
    const amt = 25;
    const ts = Date.now();
    const payload = `dayu-donate-v1:${myAddr}:${amt}:${ts}`;
    const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), id.privateKeyObj).toString('base64');
    const before = await (await fetch('http://127.0.0.1:8090/donations')).json();
    const post = await (await fetch('http://127.0.0.1:8090/donate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addr: myAddr, amount: amt, ts, sig, pk: id.pkB64 }) })).json();
    check('签名捐赠被接受', post.ok === true, JSON.stringify(post));
    const after = await (await fetch('http://127.0.0.1:8090/donations')).json();
    check('台账计数 +1', after.count === before.count + 1, `${before.count}→${after.count}`);
    const last = after.recent[0];
    check('90/10 分账正确', !!last && Math.abs(last.charity - amt * 0.9) < 0.011 && Math.abs(last.services - amt * 0.1) < 0.011, last ? `${last.charity}/${last.services}` : '');
  }

  ws.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('探针异常:', e.message); process.exit(1); });