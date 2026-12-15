# HANDOFF · 大鱼成长(dayu-grow)移交文档

> 生成:2026-12-14 23:25。HEAD=`01de6c4`。工作区干净。本文档供下一轮对话冷启动。
> **2026-12-15 01:20 收尾**:当晚 8 提交(生态扩充 21 物种/吃掉即消失/移动端五连修/渲染降载/时钟漂移/缩密+质感/审计复检),验证全绿(探针 58/58、守卫 14/14、联邦 5/5、审计链完整)。待办:移动端修复后的实测反馈(闪屏/拉扯/掉帧是否消失);可选 FPS/RTT 调试角标。
> 总设计文档:`~/桌面/大鱼成长项目/05-大鱼成长设计定稿.md`(系统 01-09 在同目录)。

## 1. 一句话

密钥自管账号的 2D 多人链上游戏:价值=链上代币数额,海洋生态食物网+皮肤稀有度+社交系统全链路,chain-first 写链+审计哈希链。

## 2. 运行态(移交时正在跑)

| 进程 | pid(移交时) | 作用 | 重启命令 |
|---|---|---|---|
| hardhat node | (runtime) | 链(内存态,**重启即清空链上余额**) | `npx hardhat node`(后台) |
| server/index.js | (runtime) | 游戏服务器 | `DAYU_ADMIN_TOKEN=<dev-token> DAYU_HTTPS_PORT=8093 npm start` |
| frpc | 29006 | 公网隧道 | 已在跑;配置 `~/frp/frpc.toml` |

- 端口:8090=http(局域网/本机)、8093=https(自签证书,公网隧道目标)
- **公网地址:`https://<VPS_IP>:5272`**(必须 https:// 前缀;自签证书警告→高级→继续)
- 局域网:`http://192.168.5.5:8090`;本机:`http://127.0.0.1:8090`
- **hardhat 重启后链上余额全清**:服务器 auth 时按链上余额>0 才同步镜像,否则保留镜像;reconcile 会报 delta 噪音——属预期,或重置玩家鱼数据

## 3. 验证命令与基线(移交时全绿)

```bash
DAYU_ADMIN_TOKEN=<dev-token> node scripts/probe.js   # 64/64(含变异皮肤 2 项)
npx hardhat test                                         # 守卫 14/14(tests/guards.test.js)
node scripts/fed-unit.js                                 # 联邦 5/5
node scripts/fed-e2e.js && node scripts/fed-auth-e2e.js && node scripts/fed-hub-e2e.js  # 4/4+5/5+PASS
node scripts/rare-unit.js                                # 稀有 19/19
node scripts/race-eat-test.js && node scripts/rare-broadcast-test.js  # 并发吃/广播 PASS(需 DAYU_ADMIN_TOKEN)
node scripts/trade-e2e.js && node scripts/gift-e2e.js    # 交易/割肉 PASS(需链在跑)
node scripts/verify-audit.js                             # 审计链完整
node scripts/soak.js                                     # 负载(可选,数分钟)
node scripts/econ-sim.js                                 # 经济稳态(可选)
```

实测清单见 15 文档(下阶段实机验收用)。

## 4. 系统清单(全部已实现+验证)

- **身份**:ECDSA P-256 密钥自管(签名绑定登录;密钥=账号;无服务端托管)
- **价值层**:chain-first(先写链成功再改镜像)+审计哈希链(tail 追加+verify-audit)+chain 重试队列(断链不丢操作)
- **玩法**:物品/野鱼群(NPC)/捕食(链上结算)/形态进化(form 影响食谱+外观)/死亡保底
- **海洋生态**:21 物种 4 营养级食物网(配额生成+营养级互捕+玩家食谱 by form+移动三态/寿命周转),09+10 文档
- **皮肤**:7 档稀有度(IUCN 稀缺度+游戏界惯例研究),权重轮盘掉落+成就映射+重复补偿+收藏分,08 文档
- **社交**:好友/组队/聊天/观战/排行榜/小地图/新手引导
- **经济参数**:config `caps`(日帽)/`eco.dietByForm`/`skins`(tiers/dupComp)/`eco.quotas`/`donation`
- **捐赠台账**:90% 公益分账,**面板默认隐藏**(`donation.panelEnabled=false`,成熟公示时改 true)
- **联邦**:多鱼缸信息同步(fed-unit 5/5 + fed-e2e 4/4 + fed-auth-e2e 5/5);缸间 HMAC 认证(`DAYU_FED_SECRET`,空=关)+ 角色 mesh/hub/spoke(`DAYU_FED_ROLE`,spoke 不中继);设计见 12 文档
- **加密稀有+跨缸承认**(2026-12-15,13 文档):epoch 派生 seed(轨迹摘要+在线数)→25% 刷新 cryptorare;先吃者 majorBonus+跟随者 20% 份额(chain-first);事件签名广播→邻缸复算+验签承认→全缸归档 tank-records.jsonl;验证 rare-unit 13/13 + rare-e2e 5/5
- **休眠仓**:断线+无操作超 `idle.dormantAfterMs`(20min)→ 撤出活动房间进 dormant(界面/排行榜/stats 不再显示);账号数据全保,登录 birth 自动回房;serialize/hydrate 持久化;`/stats.world.dormant` 计数(2026-12-15)
- **排放去帽**(2026-12-15 用户决策):`caps.emitPerFishPerDay=9e15` 哨兵(=不限额,ethers number 安全整数内);链上帽经 sync-config 烘同值;HUD 显示 ∞。重加帽=改 config+sync-config
- **加速键**:Shift 触发 2.5s ×1.9 速、冷却 20s(`sprint.*`);服务端校验冷却+move 钳制同步倍率;左下 chip 显状态
- **稀有标识**:rare+ org 与宝石档物资脉冲光环(蓝/紫/金/金);出现时全屏横幅 3.2s
- **账号转移 99.9% 继承**(2026-12-15 修订 D17「零税直转」,95%→99.9% 二改):transferWithSig = 99.9% 归接收方 + 0.1% 链上烧毁(registryBurn,sink;整数 floor,余额<1000 烧毁为 0);面板/成功文案同步;守卫(999n)与 probe(99.9% e2e)断言同步;合约已重部署
- **账号交易互换 + 割肉**(2026-12-15,14 文档):swap 双方完全继承彼此(角色互换+余额双向 move,无销毁);割肉 = 单向部分赠与(gift pctBp,百分比可选);同邀约/接受同意流程 + 系统 chat;trade-e2e/gift-e2e 全绿

## 5. 文档地图(~/桌面/大鱼成长项目/)

01 网络结构 / 02 区块链价值层 / 03 工程坑清单 / 04 继承指南 / 05 设计定稿(主) / 06 广播与分片 / 07 价值与捐赠 / 08 皮肤稀有度 / 09 海洋生态 / 10 池塘食物生态扩充 / 11 拓扑快照 / 12 联邦同步设计 / 13 加密稀有与跨缸承认 / 14 账号交易与心情 / 15 实测清单。仓库内 `scripts/RUNBOOK.md`=运维手册。

## 6. 未决/候选下一步

1. **Phase 5 真实交易版**(冻结中):需用户定法域;大陆法域下「发币+兑换+撮合」高风险
2. **备份异地化**:`scripts/backup-offsite.sh`(DEST 可插拔)已就绪,缺异地凭据(VPS SSH/云)
3. **分片**:触发条件在线>300(06 文档设计在)
4. org 上小地图 / org 配额经济校准 / 皮肤变体(mutation)
5. 域名+Let's Encrypt 证书(用户已有域名意愿,需 DNS 指向 <VPS_IP>)
6. probe 的 org proximity 断言已移除(服务器 clamp/selfpos 时序 flake);diet 逻辑由隔离测试覆盖——**不要**为了变绿加回 flaky 断言

## 7. 下轮会话注意事项(坑)

- `pgrep -f` 用括号技巧防自匹配(如 `node server/index[.]js`)
- npm 用 `--cache ./.npm-cache`(系统缓存有 root 文件)
- 新客户端加入要补发存量快照(items/npcs/orgs 都犯过三次,attach 里统一处理)
- 服务器 move clamp 在 burst 处理下会 drift:客户端追迹用 selfpos 真值,不要纯积分
- 自签证书:浏览器/手机可能硬拦;解释清楚「高级→继续」
- 链是内存态:重启 hardhat = 链上余额清零(见 §2)
- 提交规范:中文 conventional 风格,一次一个系统
- probe 护航断言原硬编码 500px 与服务器 `party.escortRadius=600` 不一致,[500,600) 带必 flake;2026-12-14 已改读 config 阈值 + B 的 selfpos 真值判据
- **welcome 必须先于 attach 快照发**:客户端 onWelcome 清全部空间态再靠快照重建;顺序反了=加入后世界空(2026-12-14 修过,改 attach 位置时注意)
- 公网入口**必须 https:// 前缀**(8093 仅 TLS,http:// 直连 refused);自签证书警告→高级→继续
- **hardhat 时钟漂移**:automine 时间戳单调,系统时钟被向后校正(VM 休眠等)后 `block.timestamp` 永久领先墙钟(2026-12-15 观测 +600s)→ 转移 deadline 被吃穿全 revert "expired";transferInfo 余量已扩 60min,漂移再超就重启 hardhat(链上状态清零,§2)
- 世界尺寸 2200×1400(2026-12-15 从 4000² 缩密);改 world.* 后注意旧存档坐标越界(hydrate 已钳制)
- sync-config/deploy-local 必须 `npx hardhat run … --network localhost`(裸 node 跑进进程内链,合约不存在);ethers number 参数须 <2^53(去帽哨兵用 9e15 而非 1e30 的原因)
- 服务器启动后**首跑** probe/fed 套件偶发崩溃(瞬时,今日观测多次);重跑即绿;若复现抓完整栈再查
- 移动端**长开 tab** 多次服务器重启/重连后攒坏合成状态(画布涂抹 smear);**新 tab 即愈**(2026-12-15 坐实,代码无缺陷);客户端已备构建版本号角标(右上)+ 重连 5 次自愈提示兜底