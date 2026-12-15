'use strict';
// 部署脚本(localhost 演练链):部署两合约 → 接线 → 链上读回断言(WIRING OK)→
// 字节码新鲜度校验 → 写部署身份 data/chain-deploy.json(审计身份绑定,02 §4)。
// 用法:npx hardhat node(另窗口) + npx hardhat run scripts/deploy-local.js --network localhost
const fs = require('fs');
const path = require('path');
const { ethers, artifacts, network } = require('hardhat');

const DATA = path.join(__dirname, '..', 'data');
const DEPLOY_FILE = path.join(DATA, 'chain-deploy.json');
const ORACLE_KEY_FILE = path.join(DATA, 'oracle-key.json');

function loadCfg() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'economy.json'), 'utf8'));
}

async function main() {
  if (network.name !== 'localhost') {
    console.error('拒绝部署:网络必须是 localhost 演练链(当前 ' + network.name + ')。内存链=沙盒红线(04 §4)。');
    process.exit(1);
  }
  fs.mkdirSync(DATA, { recursive: true });
  const cfg = loadCfg();
  const [deployer] = await ethers.getSigners();

  // oracle 钱包:持久化(服务器用它编排链上动作)
  let oracle;
  if (fs.existsSync(ORACLE_KEY_FILE)) {
    oracle = new ethers.Wallet(JSON.parse(fs.readFileSync(ORACLE_KEY_FILE, 'utf8')).privateKey, ethers.provider);
  } else {
    oracle = ethers.Wallet.createRandom().connect(ethers.provider);
    fs.writeFileSync(ORACLE_KEY_FILE, JSON.stringify({ address: oracle.address, privateKey: oracle.privateKey }, null, 2));
    console.log('生成 oracle 钱包:', oracle.address);
  }

  const Ledger = await ethers.getContractFactory('CoinLedger');
  const ledger = await Ledger.deploy(oracle.address, deployer.address);
  await ledger.waitForDeployment();
  const ledgerAddr = await ledger.getAddress();

  const Registry = await ethers.getContractFactory('CharacterRegistry');
  const registry = await Registry.deploy(oracle.address, deployer.address);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();

  // 接线( owner=deployer )
  await (await ledger.setRoles(oracle.address, registryAddr)).wait();
  await (await ledger.setDailyEmitCap(cfg.caps.emitPerFishPerDay)).wait();
  await (await registry.setLedger(ledgerAddr)).wait();
  await (await registry.setOracle(oracle.address)).wait();

  // 接线断言:部署后立刻链上读回(02 §6-4,不靠人记)
  const checks = [
    ['ledger.oracle', await ledger.oracle(), oracle.address],
    ['ledger.registry', await ledger.registry(), registryAddr],
    ['ledger.dailyEmitCap', await ledger.dailyEmitCap(), BigInt(cfg.caps.emitPerFishPerDay)],
    ['registry.ledger', await registry.ledger(), ledgerAddr],
    ['registry.oracle', await registry.oracle(), oracle.address],
  ];
  for (const [name, got, want] of checks) {
    if (String(got) !== String(want)) {
      console.error(`WIRING FAIL: ${name} got=${got} want=${want}`);
      process.exit(1);
    }
  }

  // 字节码新鲜度校验(03 坑 #15 模式):部署字节码 == artifact
  for (const [name, addr, artName] of [['CoinLedger', ledgerAddr, 'CoinLedger'], ['CharacterRegistry', registryAddr, 'CharacterRegistry']]) {
    const art = await artifacts.readArtifact(artName);
    const code = await ethers.provider.getCode(addr);
    const deployed = art.deployedBytecode.startsWith('0x') ? art.deployedBytecode : '0x' + art.deployedBytecode;
    if (code.toLowerCase() !== deployed.toLowerCase()) {
      console.error(`BYTECODE STALE: ${name} 部署字节码与 artifact 不一致`);
      process.exit(1);
    }
  }

  // 兜底:给 oracle 钱包转一点 ETH(链若要求 gas 时仍可交 tx;gasPrice 0 模式下非必需)
  try {
    await (await deployer.sendTransaction({ to: oracle.address, value: ethers.parseEther('1') })).wait();
    console.log('oracle 已获 1 ETH 兜底余额');
  } catch (e) { console.log('oracle 兜底转账跳过:', e.message.slice(0, 60)); }

  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const block = await ethers.provider.getBlockNumber();
  const info = {
    chainId, network: network.name,
    ledger: ledgerAddr, registry: registryAddr,
    oracle: oracle.address, deployer: deployer.address,
    dailyEmitCap: cfg.caps.emitPerFishPerDay,
    deployedAt: new Date().toISOString(), block,
    note: 'localhost 演练链;主网前须 RUNBOOK 异地全配齐(04 §4)',
  };
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(info, null, 2));
  console.log('WIRING OK + BYTECODE FRESH');
  console.log(JSON.stringify(info, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });