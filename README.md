# 大鱼成长(dayu-grow)

2D 多人「大鱼吃小鱼」链上游戏:**账号 = 自管密钥**(ECDSA P-256,丢失不找回),**价值 = 链上代币数额**;海洋生态食物网 + 皮肤稀有度 + 社交 + 多鱼缸联邦,chain-first 写链 + 审计哈希链。

## 特性

- **身份**:密钥自管、签名绑定登录、无注册/找回;备份引导强制截图确认
- **价值层**:chain-first(先写链成功再改镜像)+ 审计哈希链(tail 追加 + verify-audit)+ 链重试队列;hardhat 演练链为沙盒(重启清余额)
- **玩法**:吃物品/猎野鱼/捕食(链上结算)/形态进化(食谱+外观)/死亡保底/随机出生;在线挂机衰减 0.1%/h(下线不扣)
- **生态**:21 物种 4 营养级食物网;植物静止、价值越高跑得越快;加密稀有 25%/epoch 种子派生刷新(跨缸复算承认);捕食互链
- **稀有度**:7 档皮肤稀有度轮盘 + 成就映射;rare+ 生物/宝石档物资脉冲光环 + 全屏横幅 + 小地图显位
- **社交**:好友/组队/聊天(头顶气泡)/观战/排行榜(房间+全局链上聚合)/小地图/新手引导/头顶心情(≤10 字+表情)
- **经济**:持有税 sink、日帽哨兵(config 可重加帽)、账号交易(同意互换完全继承)、割肉(单向部分赠与)、转移(99.9% 继承)
- **联邦**:多鱼缸信息联邦(HMAC + P-256 双签)、hub 自动选举/故障转移、池塘出口自由换塘、进入/珍贵事件全塘广播
- **部署**:单进程权威服务器(8 房间 × 50)、AOI 广播 enter/leave 状态机、frp 公网隧道、PWA(PC + 手机)

## 架构

```
浏览器 PWA(PC/手机)
  │ 单 ws:心跳 15s / 重连 2s / prune 45s;客户端预测 + selfpos 软收敛
  ▼
权威服务器「鱼缸」(node server/index.js)
  ├─ 价值层 RPC ──► hardhat node :8545(CoinLedger + CharacterRegistry;chain-first)
  ├─ 审计哈希链 ──► data/value-audit.jsonl(receipt 门控)
  ├─ 持久化 ──► data/(store 原子写;休眠仓/交易邀约/归档)
  └─ 联邦 ──► peers(HTTP 中继 + hub 选举;信息联邦,不同步世界态)
```

红线:客户端零信任(R1)、身份不靠名字(R2)、审计不事后补(R3)、世界态不跨鱼缸联邦(R4)、生产前合规重评(R5)、演练链=沙盒(R6)、许可卫生(R7)。

## 技术栈

Node.js + ws + ethers + hardhat(演练链);前端 Canvas/PWA 零框架;无数据库(文件 + 链)。

## 快速开始

```bash
npm install --cache ./.npm-cache     # 系统 npm 缓存有 root 文件,用项目内缓存
npx hardhat node &                   # 演练链(沙盒:重启即清链上余额)
node scripts/deploy-local.js --network localhost   # 部署合约(写 data/chain-deploy.json)
DAYU_ADMIN_TOKEN=dev npm start       # 8090 http / 8093 https
```

浏览器打开 `http://localhost:8090`;公网 frp 透传 `https://<vps>:5272`(自签证书,必须 https 前缀)。运维见 `scripts/RUNBOOK.md`。

## 操作

- 桌面:方向键/WASD 游动,Shift 加速(20s 冷却);鼠标点击捕食/窗口
- 手机:左半屏摇杆,右半屏点按;圆形加速按钮
- 首次进入:备份密钥弹窗(账号=密钥,丢了找不回,D4)

## 测试矩阵(全绿基线)

| 套件 | 覆盖 | 基线 |
|---|---|---|
| `scripts/probe.js` | 主线 e2e(身份/捕食/进化/交易/生态/捐赠…) | 64/64 |
| `npx hardhat test` | 合约守卫(防重放/deadline/转移拒绝) | 14/14 |
| `scripts/fed-unit.js` / `fed-e2e.js` / `fed-auth-e2e.js` / `fed-hub-e2e.js` | 联邦协议/双实例/认证/hub 选举 | 5/5 · 4/4 · 5/5 · PASS |
| `scripts/rare-unit.js` | 稀有纯函数(派生/概率/签名/承认) | 19/19 |
| `scripts/race-eat-test.js` / `rare-broadcast-test.js` | 并发吃原子性 / 三类广播 | PASS |
| `scripts/trade-e2e.js` / `gift-e2e.js` | 交易互换 / 割肉 | PASS |
| `scripts/verify-audit.js` | 审计链完整性 | 完整 |

dev-admin 端点(`POST /admin/mint`、`/admin/rare-spawn`,x-admin-token 头)仅探针/调参;未设 env 时端点不存在;生产勿开。

## 文档(docs/)

01 网络结构 / 02 区块链价值层 / 03 工程坑清单 / 04 继承指南 / 05 设计定稿(主,19 项决策)/ 06 广播与分片 / 07 价值与捐赠 / 08 皮肤稀有度 / 09 海洋生态 / 10 池塘食物生态 / 11 拓扑快照 / 12 联邦同步设计 / 13 加密稀有与跨缸承认 / 14 账号交易与心情 / 15 实测清单。

## 许可与来源

- **MIT License**(见 `LICENSE`;2026-12-15 决策:公开 + MIT)。
- **来源卫生**:照上游设计文档(Genesis Frontier P60 提炼)语义重写实现,**未拷贝任何 AGPL 代码**(见 `server/store.js` 头注释与 `LICENSE-NOTES.md`);公开仓库已脱敏(无 token/公网 IP/pid)。
- **演练链沙盒**:hardhat 内存链,重启即清链上余额;生产部署前须 RUNBOOK 全配齐(异地备份/域名/受信任证书)。

## 结构

```
server/   index(入口+协议) world(房间/AOI/判定/休眠仓) config(参数 fail-fast)
          audit(哈希链) store(原子写+轮转) identity(P-256 验签)
          chain(编排+重试队列) fed(联邦+hub 选举) rare-event(稀有派生/承认)
          npc(野鱼群) quests(任务成就)
client/   index.html game.js(渲染+输入+皮肤) net.js(心跳/重连/换塘) identity.js(密钥)
config/   economy.json(全部数值单源,改后须重启;帽类须 sync-config)
contracts/ CoinLedger + CharacterRegistry(照 02 文档语义重写)
scripts/  probe/verify-audit/fed-*/rare-*/trade/gift/deploy-local/sync-config/RUNBOOK
data/     运行时状态(gitignore):world/审计链/部署身份/归档
```

## 已知边界

- 单进程 8 房间(容量 50);分片触发 >300 在线或 CPU>60%(06 文档 §二)
- 链离线时价值操作入重试队列、镜像不动
- 密钥为 P-256(浏览器 WebCrypto 原生);主网前按需迁移链账户曲线
- 进化阈值/keepRatio/日帽在 config/economy.json,数值待经济模拟校准