// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.20;

// CoinLedger · 大鱼成长价值层(照 02 文档 §1 语义重写,非拷贝)
// 职责:成长值记账。oracle=服务器编排钱包(唯一 mint/burn/predation 角色);
// registry=CharacterRegistry(唯一账号转移迁移余额角色);owner=治理(角色轮换)。
// 日帽:P43.2 模式——oracle mint(物品排放)按地址按 UTC 日限帽,超帽 revert,
// 捕食结算为转移不占帽。
contract CoinLedger {
    address public oracle;
    address public registry;
    address public owner;

    uint256 public dailyEmitCap; // 每地址每日 oracle mint 上限(0=禁 mint)

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(uint256 => uint256)) public emittedToday; // addr => dayKey => emitted

    event Mint(address indexed to, uint256 amt, uint256 dayKey);
    event Burn(address indexed from, uint256 amt);
    event RegistryMove(address indexed from, address indexed to, uint256 amt);
    event PredationSettled(address indexed prey, address indexed predator, uint256 gain, uint256 burned);
    event CapUpdated(uint256 cap);
    event RolesUpdated(address oracle, address registry);
    event OwnerUpdated(address owner);

    error NotOwner();
    error NotOracle();
    error NotRegistry();
    error CapExceeded(uint256 attempted, uint256 cap, uint256 dayKey);
    error Insufficient(address who, uint256 have, uint256 want);

    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyOracle() { if (msg.sender != oracle) revert NotOracle(); _; }
    modifier onlyRegistry() { if (msg.sender != registry) revert NotRegistry(); _; }

    constructor(address oracle_, address owner_) {
        require(oracle_ != address(0) && owner_ != address(0), "zero addr");
        oracle = oracle_;
        owner = owner_;
        registry = address(0);
        dailyEmitCap = 0;
    }

    function setRoles(address oracle_, address registry_) external onlyOwner {
        require(oracle_ != address(0) && registry_ != address(0), "zero addr");
        oracle = oracle_;
        registry = registry_;
        emit RolesUpdated(oracle_, registry_);
    }

    function setOwner(address o) external onlyOwner {
        require(o != address(0), "zero addr");
        owner = o;
        emit OwnerUpdated(o);
    }

    function setDailyEmitCap(uint256 cap) external onlyOwner {
        dailyEmitCap = cap;
        emit CapUpdated(cap);
    }

    function dayKey() public view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// 物品排放:占日帽
    function mint(address to, uint256 amt) external onlyOracle {
        uint256 k = dayKey();
        uint256 used = emittedToday[to][k];
        if (used + amt > dailyEmitCap) revert CapExceeded(used + amt, dailyEmitCap, k);
        emittedToday[to][k] = used + amt;
        balanceOf[to] += amt;
        emit Mint(to, amt, k);
    }

    /// 回收 sink:烧毁/进化消耗/挂机衰减(不占帽)
    function burn(address from, uint256 amt) external onlyOracle {
        uint256 have = balanceOf[from];
        if (have < amt) revert Insufficient(from, have, amt);
        balanceOf[from] = have - amt;
        emit Burn(from, amt);
    }

    /// 捕食结算(单 tx 原子)。loss = min(preyValue*lossBp, balance-floorValue):
    /// floorValue 是重生保底(D10)——价值永不低于保底,故损失以"余额-保底"为上限;
    /// gain = loss*gainShareBp 转移给捕食者(不占日帽),其余烧毁。
    function predationSettle(address prey, address predator, uint256 preyValue, uint256 lossBp, uint256 gainShareBp, uint256 floorValue) external onlyOracle {
        require(prey != predator, "self");
        require(lossBp <= 10000 && gainShareBp <= 10000, "ratio");
        uint256 balance = balanceOf[prey];
        uint256 loss = (preyValue * lossBp) / 10000;
        uint256 cap = balance > floorValue ? balance - floorValue : 0;
        if (loss > cap) loss = cap;
        uint256 gain = (loss * gainShareBp) / 10000;
        uint256 burned = loss - gain;
        balanceOf[prey] = balance - loss;
        balanceOf[predator] += gain; // 转移入账不占帽
        emit PredationSettled(prey, predator, gain, burned);
        if (burned > 0) emit Burn(prey, burned);
    }

    /// 账号转移:余额随角色迁移(CharacterRegistry 专用)
    function registryMove(address from, address to, uint256 amt) external onlyRegistry {
        uint256 have = balanceOf[from];
        if (have < amt) revert Insufficient(from, have, amt);
        balanceOf[from] = have - amt;
        balanceOf[to] += amt;
        emit RegistryMove(from, to, amt);
    }

    /// registry 代烧(转移 5% sink,2026-12-15 结构改进:接收方继承 95%)
    function registryBurn(address from, uint256 amt) external onlyRegistry {
        uint256 have = balanceOf[from];
        if (have < amt) revert Insufficient(from, have, amt);
        balanceOf[from] = have - amt;
        emit Burn(from, amt);
    }

    /// 对账/探针读取
    function snapshot(address a) external view returns (uint256 bal, uint256 today, uint256 k) {
        k = dayKey();
        return (balanceOf[a], emittedToday[a][k], k);
    }
}