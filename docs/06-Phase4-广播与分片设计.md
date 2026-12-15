# 06 · Phase 4 设计:广播 AOI 优化(已落地)+ 分片预研(未动代码)

> 2026-12-14。上游依据:本包 reference/PHASE2-SHARDING-DESIGN.md(分片命题/状态归位/审计收口)+ 05 设计定稿。
> 状态:广播优化**已落地并实测**;分片**仅预研,等触发条件(~500 在线)**。

## 一、广播 AOI 优化(已落地)

### 问题

Phase 1-3 的 pos 广播经历两版错误:
1. AOI 距离过滤(无 enter/leave 事件)→ 鱼进入视野无通知,远端客户端停留在旧出生点("幽灵鱼");
2. 改全房间广播修幽灵 → 带宽 O(房间人数×10Hz),npcMove 也全房间,成为最大流量源。

### 方案(已实现)

- **玩家 pos**:enter/leave 状态机(`world.broadcastAoi` + 每鱼 `aoiSeen` 集合):
  进入视野发 `join` 快照 / 视野内发 `pos` / 离开视野发 `posGone`(客户端删除 remote)。
- **NPC**:`npc.seenBy` 同构状态机(npcSpawn/npcMove/npcGone),替代原全房间 npcMove。
- **attach 快照**:新连接补发存量物品/NPC/视野内玩家 join——修复"满房间进门看不见食物"。
- **attach 的 join 只发 AOI 内观察者**(全房间发 join 会让远端记住错误出生点,AOI 下永不修正)。
-  respawn(被吃重生 teleport)后调用 `broadcastAoi` 重建新旧视野配对。

### 实测(bench-aoi.js:24 客户端/4 簇/8 移动者/10s)

| 指标 | 全房间广播理论 | 实测(AOI enter/leave) |
|---|---|---|
| msg/s | 1840 | **601** |
| 收益 | — | **67% ↓** |
| 每客户端 | 76.7 msg/s | 25.0 msg/s |

残差 601 vs 簇内理论 ~400:enter/leave 快照 + npc  wander 的视野外溢,可接受。

### 已知残留 flake(探针)

跨进程追迹 e2e(吃物品/野鱼捕猎)在目标 flee/重选抖动下有小概率超时,已内置重试;复跑即过。
服务端判定逻辑本身由守卫测试与链上断言覆盖,不依赖追迹成功。

## 二、分片预研(未动代码,等触发条件)

### 触发条件

单房间容量 50 × 8 房间 = 400 进程内上限;观测到在线 >300 或单进程 CPU >60% 时启动。

### 与上游设计的差异(本仓库现状映射)

| 上游概念 | 本仓库对应 | 分片时归位 |
|---|---|---|
| rooms/房间制 | `world.rooms`(8 房) | shard 内保留 |
| relay 三端点 | `fed.js`(信息联邦:公告/在线/成交价) | hub 的 /bus 前身,**已存在** |
| 区域切换重连 | 无(单区) | 需新增门/传送 |
| 审计哈希链 | `audit.js`(单进程单写者) | **hub 单写者**;shard 经 bus 提交批次(否则分叉) |
| 链操作(chain-first) | `chain.js`(oracle 钱包单实例) | **只能 hub 持有 oracle**;shard 的价值操作经 bus 委托 hub 上链(延迟 +1 RTT,可接受)或 shard 持受限 emitter(安全审查后) |
| NPC/任务 | `npc.js`/`quests.js` | shard 内 |
| 市场/账户/社交 | 无(未做) | hub |

### Phase 4a 建议范围(双进程,单区域)

1. 拆 `index.js`:hub(chain/audit/fed/stats/admin/bus)+ shard(world/npc/quest/会话)。
2. 审计收口 hub(硬约束):shard 的 emit/sink 请求经 bus → hub 串行 append + 上链 → 回执回 shard。
3. 迁移流程:门/传送 → 客户端重连新 shard → hello+签名重绑 → hub 校验旧 shard 释放。
4. 验收:杀 shard 只影响该区;reconcile delta=0;审计单写者;广播量 O(邻域)。

### Phase 4b(多 shard)

hub 按区域分 shard;cap 配额下发(hub 台账 + 链上全局帽双闸);反 sybil 最小措施(首 24h 配额减半 + 聚集告警)。

### 风险

- 审计收口是**安全红线**:任何 shard 直写审计文件 = 哈希链分叉 = 黑账。代码评审硬门禁。
- oracle 单点:hub 持 oracle 钱包 → hub 可用性 = 价值操作可用性;主网前换多节点链/多 emitter 审查。
- 迁移丢状态:双写禁止,释放前不接收。

## 三、非目标(本轮明确不做)

世界状态联邦、全球同服、跨 shard 战斗、主网部署——维持 05 定稿的冻结项。