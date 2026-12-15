# 许可与来源笔记(LICENSE-NOTES)

> 2026-12-15 补建(README 引用本文件;此前悬空)。

## 来源卫生(R7)

- 本仓库代码为**照上游设计文档语义重写**:上游材料包(Genesis Frontier P60 提炼,含 AGPL 许可的
  contracts/server 模板与 Apache 的 net.js)只作语义参考,**未拷贝任何一行其代码**;
  `server/store.js` 头注释记录了原子写模块的重写来源(03 文档 §3 模式,自写实现)。
- 设计文档(docs/01-15)为项目自有撰写,随仓库 MIT 发布。

## 许可决策

- **2026-12-15 决策:公开 + MIT**(新增 `LICENSE`,package.json license=MIT)。
- 决策前为闭源自留(`UNLICENSED`);决策后公开仓库已脱敏:
  - dev token 占位 → `<dev-token>`(运行时 env 注入,仓库不存真值);
  - 公网 IP → `<VPS_IP>`(实际值在 `~/frp/frpc.toml`,仓库外);
  - 进程 pid → 运行时占位(pid  ephemeral,无信息量)。

## 沙盒声明

- 链为 hardhat 内存演练链:重启即清链上余额(R6);生产部署前须 RUNBOOK 全配齐
  (异地备份凭据、域名 + 受信任证书、链账户迁移)。
- dev-admin 端点(mint/rare-spawn)仅探针/调参;未设 `DAYU_ADMIN_TOKEN` 时端点不存在;生产勿开。