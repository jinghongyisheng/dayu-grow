'use strict';
// 配置同步:把 config 里烘进合约的值(日帽)推到链上。
// 帽在部署时烘进合约(setDailyEmitCap),改 config 后必须跑本脚本或重部署。
// owner 签名:hardhat 演练链=accounts[0];主网前 owner 应换治理多签(Multisig),本脚本届时改走多签提案。
const { ethers, network } = require('hardhat');
const fs = require('fs');
const path = require('path');

async function main() {
  const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'chain-deploy.json'), 'utf8'));
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'economy.json'), 'utf8'));
  const [owner] = await ethers.getSigners();
  const ledger = new ethers.Contract(deploy.ledger, ['function setDailyEmitCap(uint256)', 'function dailyEmitCap() view returns (uint256)', 'function oracle() view returns (address)'], owner);
  const before = await ledger.dailyEmitCap();
  console.log(`链上帽=${before} config帽=${cfg.caps.emitPerFishPerDay} owner=${owner.address}`);
  if (BigInt(before) === BigInt(cfg.caps.emitPerFishPerDay)) {
    console.log('SYNC OK: 已一致,无需同步');
    return;
  }
  await (await ledger.setDailyEmitCap(cfg.caps.emitPerFishPerDay)).wait();
  const after = await ledger.dailyEmitCap();
  if (BigInt(after) !== BigInt(cfg.caps.emitPerFishPerDay)) {
    console.error(`SYNC FAIL: 同步后帽=${after}`);
    process.exit(1);
  }
  console.log(`SYNC OK: 帽 ${before} → ${after}`);
}

main().catch((e) => { console.error(e); process.exit(1); });