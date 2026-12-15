'use strict';
// 加密稀有事件纯函数单测(13 文档):派生确定性/概率/边界/签名/承认
const fx = require('../server/rare-event.js');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

const SALT = 'unit-salt';
const players = [{ x: 100.2, y: 200.7, addr: '0xaa' }, { x: 300.9, y: 400.1, addr: '0xbb' }];
const d1 = fx.trajDigest(players);
const d2 = fx.trajDigest([...players].reverse().map((p) => ({ ...p, x: p.x + 0.0001, y: p.y })));
check('轨迹摘要:量化+排序稳定(微抖/换序不变)', d1 === d2);

const seedA = fx.computeEpoch(SALT, 'tank-1', 7, 2, d1);
const seedB = fx.computeEpoch(SALT, 'tank-1', 7, 2, d1);
const seedC = fx.computeEpoch(SALT, 'tank-2', 7, 2, d1);
check('派生确定性:同输入同种子(跨缸可复算)', seedA === seedB);
check('派生敏感性:tankId 不同则种子不同', seedA !== seedC);
check('派生敏感性:epoch 不同则种子不同', seedA !== fx.computeEpoch(SALT, 'tank-1', 8, 2, d1));

// 概率:10000 个种子中 roll<25% 占比应≈25%
let hits = 0;
for (let i = 0; i < 10000; i++) if (fx.rollRare(fx.computeEpoch(SALT, `t${i}`, i, i % 7, `d${i}`), 25)) hits++;
check('概率≈25%(10000 种子)', Math.abs(hits / 10000 - 0.25) < 0.03, `${hits}/10000`);

const pos = fx.spawnPos(seedA, 2200, 1400);
check('刷新位置在界内', pos.x >= 60 && pos.x <= 2140 && pos.y >= 60 && pos.y <= 1340, JSON.stringify(pos));

const spawns = fx.rollRare(seedA, 25); // 声称值必须跟真实 roll 一致(承认语义)
const ev = { tankId: 'tank-1', epoch: 7, count: 2, digest: d1, seed: seedA, chancePct: 25, spawned: spawns, eatenBy: '0xaa', ts: Date.now(), major: 1000, followers: [] };
const signed = { ...ev, sig: fx.signEvent('sign-key', ev) };
check('签名往返', fx.verifyEvent('sign-key', signed));
check('篡改 text/字段拒签', !fx.verifyEvent('sign-key', { ...signed, major: 999 }));
check('错误密钥拒签', !fx.verifyEvent('other-key', signed));

check('承认:合法事件', fx.acknowledge('sign-key', SALT, signed).ok);
const badSeed = fx.computeEpoch('wrong-salt', 'tank-1', 7, 2, d1);
const badSeedEv = { ...ev, seed: badSeed };
check('承认:seed 与算法不符拒收', !fx.acknowledge('sign-key', SALT, { ...badSeedEv, sig: fx.signEvent('sign-key', badSeedEv) }).ok);
const flipEv = { ...ev, spawned: !spawns };
check('承认:roll 与声称不符拒收', !fx.acknowledge('sign-key', SALT, { ...flipEv, sig: fx.signEvent('sign-key', flipEv) }).ok);
check('承认:无签名拒收', !fx.acknowledge('sign-key', SALT, ev).ok);

// salt 轮换(13 文档 §6):过渡期配了旧盐则旧盐事件承认;没配则拒
const saltOld = 'unit-salt-old';
const seedOld = fx.computeEpoch(saltOld, 'tank-1', 7, 2, d1);
const evOld = { tankId: 'tank-1', epoch: 7, count: 2, digest: d1, seed: seedOld, chancePct: 25, spawned: fx.rollRare(seedOld, 25), eatenBy: '0xaa', ts: Date.now(), major: 0, followers: [] };
const signedOld = { ...evOld, sig: fx.signEvent('sign-key', evOld) };
check('承认:双盐过渡认旧盐事件', fx.acknowledge('sign-key', [SALT, saltOld], signedOld).ok);
check('承认:未配旧盐时旧盐事件拒收', !fx.acknowledge('sign-key', [SALT], signedOld).ok);

// 非对称密钥(12 文档 §9.2):P-256 签/验/篡改/异钥/持久化
const fedx = require('../server/fed.js');
const keyA = fedx.loadOrCreateKey('/tmp/unit-key-a.json');
const keyB = fedx.loadOrCreateKey('/tmp/unit-key-b.json');
const body = '{"a":1,"b":2}';
const sig = fedx.signP256(keyA, body);
check('P-256 签/验往返', fedx.verifyP256(keyA.pubB64, body, sig));
check('P-256 篡改拒验', !fedx.verifyP256(keyA.pubB64, body + ' ', sig));
check('P-256 异钥拒验', !fedx.verifyP256(keyB.pubB64, body, sig));
check('密钥持久化:重载同钥', fedx.loadOrCreateKey('/tmp/unit-key-a.json').pubB64 === keyA.pubB64);

console.log(`稀有事件单测: ${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);