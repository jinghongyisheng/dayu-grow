// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.20;

interface ICoinLedger {
    function balanceOf(address) external view returns (uint256);
    function registryMove(address from, address to, uint256 amt) external;
    function registryBurn(address from, uint256 amt) external;
}

// CharacterRegistry · 大鱼成长角色层(照 02 文档 §1 语义重写,非拷贝)
// 职责:账号=地址的角色档案。birth 由 oracle(服务器)在首次登录时代付登记;
// transferWithSig:玩家用浏览器密钥(P-256)离线签名转移意图,服务器验签后代交 tx,
// 余额随角色全额迁移(D17 零税)。⚠️ 可信偏差:签名在服务器端用 P-256 验(WebCrypto
// 无 secp256k1/keccak,链上 ecrecover 不可用),oracle 代交=服务器可信,治理多签化前
// 为已声明偏差(01 文档 §6 模式)。
contract CharacterRegistry {
    address public oracle;
    address public ledger;
    address public owner;

    struct Character {
        bool exists;
        uint64 bornAt;
        address prevOwner; // 历史:上一任(首任为 0)
    }

    mapping(address => Character) public characters;
    mapping(address => uint256) public nonces; // 转移防重放

    event Birth(address indexed who, uint64 at);
    event CharacterTransferred(address indexed from, address indexed to, uint256 bal, uint256 nonce);
    event TradeSwapped(address indexed a, address indexed b, uint256 balA, uint256 balB);
    event Gifted(address indexed from, address indexed to, uint256 pctBp, uint256 amt);

    /// 割肉(单向部分赠与,与继承 swap 同基座):from 价值按 pctBp 单向转给 to
    /// (2026-12-15 用户需求:可选百分比;名称割肉;角色仍归 from)
    function gift(address from, address to, uint256 pctBp) external onlyOracle {
        if (!characters[from].exists) revert NotExists(from);
        if (!characters[to].exists) revert NotExists(to);
        require(pctBp <= 10000, "ratio");
        uint256 amt = ICoinLedger(ledger).balanceOf(from) * pctBp / 10000;
        ICoinLedger(ledger).registryMove(from, to, amt);
        emit Gifted(from, to, pctBp, amt);
    }
    event LedgerUpdated(address ledger);
    event OracleUpdated(address oracle);
    event OwnerUpdated(address owner);

    error NotOwner();
    error NotOracle();
    error AlreadyExists(address who);
    error NotExists(address who);
    error LedgerNotSet();

    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyOracle() { if (msg.sender != oracle) revert NotOracle(); _; }

    constructor(address oracle_, address owner_) {
        require(oracle_ != address(0) && owner_ != address(0), "zero addr");
        oracle = oracle_;
        owner = owner_;
    }

    function setLedger(address l) external onlyOwner {
        require(l != address(0), "zero addr");
        ledger = l;
        emit LedgerUpdated(l);
    }

    function setOracle(address o) external onlyOwner {
        require(o != address(0), "zero addr");
        oracle = o;
        emit OracleUpdated(o);
    }

    function setOwner(address o) external onlyOwner {
        require(o != address(0), "zero addr");
        owner = o;
        emit OwnerUpdated(o);
    }

    /// 首次登录登记角色(服务器代付)
    function birth(address who) external onlyOracle {
        if (characters[who].exists) revert AlreadyExists(who);
        characters[who] = Character(true, uint64(block.timestamp), address(0));
        emit Birth(who, uint64(block.timestamp));
    }

    /// 账号转移(零税,D16/D17):服务器验过玩家 P-256 签名后代交
    function transferWithSig(address from, address to, uint256 nonce, uint256 deadline) external onlyOracle {
        if (ledger == address(0)) revert LedgerNotSet();
        if (!characters[from].exists) revert NotExists(from);
        if (characters[to].exists) revert AlreadyExists(to);
        if (block.timestamp > deadline) revert("expired");
        if (nonces[from] != nonce) revert("bad nonce");
        nonces[from] = nonce + 1;

        uint256 bal = ICoinLedger(ledger).balanceOf(from);
        // 结构改进(2026-12-15):接收方继承 99.9%,0.1% 链上烧毁(sink);修订 D17「零税直转」
        // 整数单位 floor:余额 <1000 时烧毁为 0(天然行为)
        uint256 burnAmt = bal / 1000;
        uint256 moveAmt = bal - burnAmt;
        ICoinLedger(ledger).registryMove(from, to, moveAmt);
        ICoinLedger(ledger).registryBurn(from, burnAmt);

        characters[from] = Character(false, 0, from);
        characters[to] = Character(true, uint64(block.timestamp), from);
        emit CharacterTransferred(from, to, moveAmt, nonce);
    }

    /// 账号交易(同意互换):双方角色与余额完全互换(2026-12-15 用户需求:
    /// 只需对方同意即完全继承——互换语义,无销毁、无新地址限制)
    function swap(address a, address b) external onlyOracle {
        if (!characters[a].exists) revert NotExists(a);
        if (!characters[b].exists) revert NotExists(b);
        uint64 bornA = characters[a].bornAt;
        uint256 balA = ICoinLedger(ledger).balanceOf(a);
        uint256 balB = ICoinLedger(ledger).balanceOf(b);
        characters[a] = Character(true, characters[b].bornAt, a);
        characters[b] = Character(true, bornA, b);
        ICoinLedger(ledger).registryMove(a, b, balA);
        ICoinLedger(ledger).registryMove(b, a, balB);
        emit TradeSwapped(a, b, balA, balB);
    }

    function exists(address who) external view returns (bool) {
        return characters[who].exists;
    }
}