'use strict';
// 守卫测试:角色门控/日帽/捕食结算/账号转移规则(02 文档 §1 关键机制)。
// 跑在 hardhat 内存临时链(npx hardhat test),不碰生产链。
const { expect } = require('chai');
const { ethers } = require('hardhat');

async function expectRevert(promise, substr) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  if (!err) throw new Error(`期望 revert(~${substr}~)但交易成功`);
  const msg = String((err && err.message) || err);
  if (!msg.includes(substr)) {
    throw new Error(`revert 原因不符: 实际「${msg.slice(0, 220)}」 期望含「${substr}」`);
  }
}

describe('CoinLedger + CharacterRegistry 守卫', () => {
  let owner, oracle, rogue, alice, bob, dave, erin;
  let ledger, registry;

  beforeEach(async () => {
    [owner, oracle, rogue, alice, bob, dave, erin] = await ethers.getSigners();
    const L = await ethers.getContractFactory('CoinLedger');
    ledger = await L.deploy(oracle.address, owner.address);
    await ledger.waitForDeployment();
    const R = await ethers.getContractFactory('CharacterRegistry');
    registry = await R.deploy(oracle.address, owner.address);
    await registry.waitForDeployment();
    await ledger.setRoles(oracle.address, await registry.getAddress());
    await ledger.setDailyEmitCap(2000);
    await registry.setLedger(await ledger.getAddress());
    // 预置余额走 mint(占帽)
    await ledger.connect(oracle).mint(alice.address, 1000);
  });

  describe('CoinLedger 角色门控', () => {
    it('非 oracle mint 被拒', async () => {
      await expectRevert(ledger.connect(rogue).mint(bob.address, 10), 'NotOracle');
    });
    it('非 owner 改角色被拒', async () => {
      await expectRevert(ledger.connect(rogue).setRoles(rogue.address, rogue.address), 'NotOwner');
    });
    it('非 registry 迁移余额被拒', async () => {
      await expectRevert(ledger.connect(rogue).registryMove(alice.address, bob.address, 10), 'NotRegistry');
    });
    it('余额不足 burn 被拒', async () => {
      await expectRevert(ledger.connect(oracle).burn(alice.address, 99999), 'Insufficient');
    });
  });

  describe('日帽(P43.2)', () => {
    it('超帽 mint revert 且不部分入账', async () => {
      // 已 mint 1000,帽 2000 → 再 1001 超帽
      await expectRevert(ledger.connect(oracle).mint(alice.address, 1001), 'CapExceeded');
      const bal = await ledger.balanceOf(alice.address);
      expect(bal).to.equal(1000n);
    });
    it('帽内 mint 成功并累计 emittedToday', async () => {
      await ledger.connect(oracle).mint(alice.address, 1000);
      const snap = await ledger.snapshot(alice.address);
      expect(snap.bal).to.equal(2000n);
      expect(snap.today).to.equal(2000n);
    });
    it('捕食转移不占日帽', async () => {
      await ledger.connect(oracle).predationSettle(alice.address, bob.address, 1000, 2000, 7500, 0);
      const snap = await ledger.snapshot(bob.address);
      expect(snap.bal).to.equal(150n);   // loss 200 → gain 75% = 150
      expect(snap.today).to.equal(0n);   // 不占排放帽
      const aliceSnap = await ledger.snapshot(alice.address);
      expect(aliceSnap.bal).to.equal(800n); // 1000-200
    });
    it('捕食损失以"余额-保底"为上限(D10)', async () => {
      // alice 余额 1000,保底 950 → 损失上限 50:gain 37 burn 13
      await ledger.connect(oracle).predationSettle(alice.address, bob.address, 1000, 2000, 7500, 950);
      expect((await ledger.snapshot(alice.address)).bal).to.equal(950n);
      expect((await ledger.snapshot(bob.address)).bal).to.equal(37n);
    });
    it('跨 UTC 日帽重置', async () => {
      await ledger.connect(oracle).mint(alice.address, 1000); // today=2000 满帽
      await ethers.provider.send('evm_increaseTime', [86400 * 2]);
      await ethers.provider.send('evm_mine', []);
      await ledger.connect(oracle).mint(alice.address, 2000); // 新日可再 mint
      const snap = await ledger.snapshot(alice.address);
      expect(snap.today).to.equal(2000n);
    });
  });

  it('chain.js ABI 声明与合约 artifact 一致(审计 P1-1 回归)', async () => {
    const { LEDGER_ABI, REGISTRY_ABI } = require('../server/chain');
    const arts = [
      [LEDGER_ABI, await ethers.getContractFactory('CoinLedger'), 'CoinLedger'],
      [REGISTRY_ABI, await ethers.getContractFactory('CharacterRegistry'), 'CharacterRegistry'],
    ];
    for (const [decls, art, name] of arts) {
      for (const d of decls) {
        if (!d.startsWith('function ')) continue;
        const sig = d.slice('function '.length);
        const fnName = sig.slice(0, sig.indexOf('('));
        const frag = art.interface.fragments.find((f) => f.type === 'function' && f.name === fnName);
        if (!frag) throw new Error(`${name} 缺少声明 ${sig}`);
        const declArgs = sig.slice(sig.indexOf('(') + 1, -1).split(',').filter((x) => x.trim()).length;
        if (frag.inputs.length !== declArgs) {
          throw new Error(`${name} 声明参数数不符: ${sig} 声明 ${declArgs} 个, 合约 ${frag.inputs.length} 个`);
        }
      }
    }
  });

  describe('CharacterRegistry', () => {
    it('birth 仅 oracle,重复 birth 被拒', async () => {
      await registry.connect(oracle).birth(alice.address);
      expect(await registry.exists(alice.address)).to.equal(true);
      await expectRevert(registry.connect(oracle).birth(alice.address), 'AlreadyExists');
      await expectRevert(registry.connect(rogue).birth(bob.address), 'NotOracle');
    });
    it('账号转移:接收方已有角色被拒', async () => {
      await registry.connect(oracle).birth(alice.address);
      await registry.connect(oracle).birth(bob.address); // 占位
      // bob 已有角色 → 转移应被拒
      await expectRevert(
        registry.connect(oracle).transferWithSig(alice.address, bob.address, 0, 2n ** 64n - 1n),
        'AlreadyExists');
    });
    it('nonce 防重放 + deadline 过期', async () => {
      const MAX = 2n ** 64n - 1n;
      await registry.connect(oracle).birth(alice.address);
      await registry.connect(oracle).transferWithSig(alice.address, bob.address, 0, MAX);
      // 99.9% 继承(2026-12-15):1000 - 1000/1000 = 999 归接收方,1 烧毁
      expect(await ledger.balanceOf(bob.address)).to.equal(999n);
      expect(await registry.exists(alice.address)).to.equal(false);
      expect(await registry.exists(bob.address)).to.equal(true);
      // 合法转移 bob→dave 用 nonce 0 → nonces[bob]=1
      await registry.connect(oracle).transferWithSig(bob.address, dave.address, 0, MAX);
      // 重放旧签名:首交已烧掉发送方角色 → NotExists 拦截(nonce 为第二道防线;
      // 成功转移必烧角色,重放先触角色检查,两道防线任一生效即安全)
      await expectRevert(
        registry.connect(oracle).transferWithSig(bob.address, dave.address, 0, MAX),
        'NotExists');
      // deadline 过期(接收方用无角色新地址,避开 AlreadyExists 前置检查)
      await ethers.provider.send('evm_increaseTime', [86400]);
      await ethers.provider.send('evm_mine', []);
      await registry.connect(oracle).birth(alice.address);
      await expectRevert(
        registry.connect(oracle).transferWithSig(alice.address, erin.address, 0, 100),
        'expired');
    });
    it('非 oracle 代交被拒', async () => {
      await registry.connect(oracle).birth(alice.address);
      await expectRevert(
        registry.connect(rogue).transferWithSig(alice.address, bob.address, 0, 2n ** 64n - 1n),
        'NotOracle');
    });
  });
});