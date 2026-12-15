'use strict';
// 联邦单元级验证(不依赖双实例端口环境):
// 两个 Fed 实例 + 两个临时端口 HTTP 服务,验证 公告去重/跨实例中继/本地广播/在线轮询。
const http = require('http');
const { Fed } = require('../server/fed');

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); };

function makePeerServer(fed) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/fed/announce' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { fed.receive(JSON.parse(body)); } catch {}
        res.writeHead(200); res.end('{"ok":true}');
      });
      return;
    }
    if (req.url === '/fed/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fed.status(7)));
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ srv, port: srv.address().port })));
}

(async () => {
  // 诊断:打印 fetch 错误(生产代码静默吞 peer 离线错误)
  const ofetch = global.fetch;
  global.fetch = (...a) => ofetch(...a).catch((e) => { console.log('FETCH ERR →', a[0], e.message); throw e; });

  const fedA = new Fed('tank-A', [], { log: console.log, warn: console.warn, error: console.error });
  const fedB = new Fed('tank-B', [], { log: console.log, warn: console.warn, error: console.error });
  const srvA = await makePeerServer(fedA);
  const srvB = await makePeerServer(fedB);
  fedA.peers = [{ url: `http://127.0.0.1:${srvB.port}`, lastOnline: null, lastSeenAt: 0 }];
  fedB.peers = [{ url: `http://127.0.0.1:${srvA.port}`, lastOnline: null, lastSeenAt: 0 }];

  // 假 ws 连接:记录广播
  const sentA = [], sentB = [];
  fedA.conns.add({ readyState: 1, send: (s) => sentA.push(JSON.parse(s)) });
  fedB.conns.add({ readyState: 1, send: (s) => sentB.push(JSON.parse(s)) });

  // A 发公告
  fedA.announce('hello-from-A', '0xaaaa');
  await new Promise((r) => setTimeout(r, 300));
  const manual = await fetch(`http://127.0.0.1:${srvB.port}/fed/status`).then((r) => r.json()).catch((e) => ({ err: e.message }));
  console.log('  probe: B status →', JSON.stringify(manual).slice(0, 120));
  console.log('  probe: fedA.seen =', [...fedA.seen], ' fedB.seen =', [...fedB.seen]);
  check('A 本地广播', sentA.some((m) => m.t === 'fedMsg' && m.text === 'hello-from-A'));
  check('公告中继到 B', sentB.some((m) => m.t === 'fedMsg' && m.text === 'hello-from-A' && m.from === 'tank-A'));

  // B 中继回 A?A 已 seen → 去重
  const countBefore = fedA.count;
  fedB.receive({ from: 'tank-B', text: 'hello-from-A', addr: '0xaaaa', id: sentB[0].id, ts: Date.now() }); // 重放同 id
  check('重复公告去重', fedA.count === countBefore);

  // B 的新公告 → A 收到
  fedB.announce('reply-from-B', '0xbbbb');
  await new Promise((r) => setTimeout(r, 300));
  check('B 公告到 A', sentA.some((m) => m.t === 'fedMsg' && m.text === 'reply-from-B' && m.from === 'tank-B'));

  // 在线轮询
  await fedA.pollPeers();
  const st = fedA.status(3);
  check('A 轮询到 B 在线', st.peers[0].lastOnline === 7, `lastOnline=${st.peers[0].lastOnline}`);

  srvA.srv.close(); srvB.srv.close();
  const failed = results.filter((x) => !x).length;
  console.log(`联邦单元验证: ${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('fed-unit 异常:', e); process.exit(1); });