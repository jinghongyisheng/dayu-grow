# RUNBOOK · 大鱼成长运维手册(Phase 4)

> 原则(03 文档):重启必落盘、重部署必走流程、配置改动必同步链上烘进的值、备份同盘=未备份。

## 1. 日常重启

```bash
kill $(pgrep -f 'node server/index[.]js')   # SIGTERM 触发落盘(store.js 原子写)
sleep 1
DAYU_ADMIN_TOKEN=<token> setsid node server/index.js >> data/server.log 2>&1 &
sleep 2 && curl -s localhost:8090/stats | head -3   # 验证:chain.online + 房间数
```

多实例 dev:`DAYU_PORT=8092 DAYU_DATA_DIR=data2 DAYU_FED_ID=tank-2 DAYU_FED_PEERS=http://127.0.0.1:8090 node server/index.js`。
端口被占时进程以 exit 2 退出并提示换端口(EADDRINUSE 友好报错)。

## 2. 重部署(链状态全清)

```bash
kill 服务器进程; kill hardhat node 进程
rm -f data/world.json data/world.json.sha256 data/value-audit.jsonl data/chain-queue.json \
      data/chain-deploy.json data/oracle-key.json data/reconcile.json
rm -rf data/backups
setsid npx hardhat node >> data/chain.log 2>&1 &   # 等 5s
npx hardhat run scripts/deploy-local.js --network localhost   # WIRING OK + 字节码新鲜度
setsid node server/index.js >> data/server.log 2>&1 &
DAYU_ADMIN_TOKEN=<token> node scripts/probe.js                  # 28 项全绿才算完成
```

## 3. 配置改动(⚠️ 帽烘进合约,改 config 不自动生效)

| 改动项 | 生效方式 |
|---|---|
| `caps.emitPerFishPerDay` | **链上烘进**:重部署,或 `npx hardhat run scripts/sync-config.js --network localhost`(owner 执行 setDailyEmitCap) |
| `tax.*` / `evolution.*` / `fish.*` / `items.*` | 服务器读 config,重启即生效(税/进化/衰减都在服务器侧计提) |
| `net.port` / `fed.*` | 重启;fed peers 也可用 env `DAYU_FED_PEERS` 覆盖 |

事故记录(2026-12-14):改 config 帽 1500 但链上仍是 150 → 铸币全 CapExceeded。改帽后**必须**同步。

## 4. 备份与恢复

### 4.1 本地备份(store.js 自动)

- 原子写 + sha256 旁车 + 5 代轮转(data/backups);损坏主文件跳过轮转并回退
- 校验:`npm run verify-audit` + 启动日志 store 回退告警

### 4.2 异地备份(挂账项,主网前必须落地)

**同盘备份=未备份(03 §5)**。机制已就绪(`scripts/backup-offsite.sh` + `scripts/restore-drill.sh`),
**目标可插拔**;当前未接真异地(本机无 VPS SSH 通道、无云凭据),演练用替身目标验证了全链路:
快照→MANIFEST 校验和→目标侧逐文件比对→保留 7 代→恢复演练(审计链完整+world 可解析)。

```bash
# 真异地(示例:VPS/云主机走 rsync over ssh;或任何物理分离目标)
BACKUP_DEST=ssh://user@<异地主机>:/backups/dayu ./scripts/backup-offsite.sh
# 恢复演练(拉最新快照验证审计链+world)
BACKUP_DEST=ssh://user@<异地主机>:/backups/dayu ./scripts/restore-drill.sh
```

- 默认**排除** oracle 私钥(密钥不进异地);确需携带:`BACKUP_INCLUDE_SECRET=1`(仅受控目标)
- 备份内容:world.json+sha / value-audit.jsonl / chain-deploy.json / reconcile.json / 本地备份代
- crontab 示例(每日 04:30 UTC,失败发告警由 cron MAILTO 或包装脚本决定):
  `30 4 * * * BACKUP_DEST=ssh://user@host:/backups/dayu /path/to/scripts/backup-offsite.sh >> /var/log/dayu-backup.log 2>&1`
- **切换真异地只需改 BACKUP_DEST 一行**;切换后必须跑一次 restore-drill 确认目标侧校验通过
- 恢复流程:restore-drill 验证 → 停服 → 用快照覆盖 data/ → 重部署链?否——链状态在链上,world/audit 覆盖后启动即恢复;oracle 钱包另需 INCLUDE_SECRET 快照或重部署新 oracle(旧余额作废,审计链仍完整)

## 5. 公网入口(FRP + TLS)

- 隧道:`dayu-game` 公网 5272 → 本机 **8093(HTTPS,自签证书 certs/,含 IP SAN)**;frp 为 TCP 透传,TLS 终止在本机
- 复用 5272 的原因:5273 被 VPS 防火墙/安全组拦截(超时丢包);genesis-game 原服务已死
- 浏览器首访会报证书警告(自签),点「高级→继续」后游戏加载;**WebCrypto 仅安全上下文可用**,明文 http 公网入口会显示友好横幅而非报错
- dev 入口:http://127.0.0.1:8090(localhost 属安全上下文,WebCrypto 正常)
- 证书 365 天有效,到期重生成:`openssl req -x509 -newkey rsa:2048 -keyout certs/key.pem -out certs/cert.pem -days 365 -nodes -subj "/CN=dayu-game" -addext "subjectAltName=IP:<VPS_IP>,IP:127.0.0.1,DNS:localhost"` 后重启服务器
- 正式对外前:换真实域名+受信任证书(Let's Encrypt),自签仅适合内测

## 6. 稳定性压测(soak)

```bash
node scripts/soak.js --bots 24 --secs 120   # 24 bot 随机游走 + 中途全量断连重连(churn)
```

- 每 30s 采样 /stats:`rssMB` 与 `maps.{aoiSeen,seenBy,cooldown,observers,parties,invites}`
- **判读**:churn 后 maps 应**重置后按在线数有界重建**(不是累积);rss 无指数增长
- 2026-12-14 基线:25 在线 ×186s,rss 89→97MB(Δ8),aoiSeen churn 后 0→116(有界),cooldown 恒定 11
- 泄漏审计修复记录:detach 必须清 aoiSeen/seenBy/observers(否则随 churn 累积)
- 分片触发数据源:在线 >300 或单进程 CPU >60% 时启动 06 文档 §二

## 7. 联邦(信息联邦,不同步世界态)

- 公告:`/fed/announce` HTTP 中继,去重靠公告 id;peer 离线=公告丢失(可接受)
- 在线状态:15s 轮询 `/fed/status`
- 单元验证:`node scripts/fed-unit.js`(临时端口双 Fed,不依赖双实例环境)
- 双实例 e2e:`node scripts/fed-e2e.js`(需 8092 空闲;本机 8091 被 strata 占用,勿用)

## 6. 验证门禁(每次改动后)

```bash
npx hardhat test                      # 守卫 13 条
DAYU_ADMIN_TOKEN=<t> node scripts/probe.js   # e2e 28 项
node scripts/fed-unit.js              # 联邦 5 项
npm run verify-audit                  # 审计链
node scripts/econ-sim.js --days 60    # 经济稳态(改数值后)
```