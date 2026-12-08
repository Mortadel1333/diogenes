// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PriceFeed} from "./PriceFeed.sol";

interface IERC20 {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice Yes/No markets on HIP-4 outcomes, priced around the signed HIP-4 mid and
/// fully collateralized at all times.
///
/// How a trade works: buying n Yes at price p mints n pairs (n Yes + n No, backed by n USDC).
/// The buyer pays n·p (+2% fee: 1% to the vault, 1% to the team's treasury), the vault pays the other n·(1−p) and keeps the n No.
/// When the vault holds both sides of a market it merges them back into USDC. So every share
/// in existence is backed by exactly one USDC locked in this contract, and redemption can
/// never come up short.
///
/// Pricing: the vault's mid starts at the HIP-4 price and moves with the vault's net position.
/// No trade may end more than BAND (0.03) away from the HIP-4 price, which also caps the
/// vault's position in any market at `depth` shares (a tenth of the vault).
///
/// There is no owner and no admin function. Every rule below is a constant.
contract OutcomeExchange {
    uint256 public constant FEE_BPS = 100; // 1%, paid to the vault
    uint256 public constant TEAM_FEE_BPS = 100; // 1%, set aside for the team's treasury
    uint256 internal constant ALL_FEES_BPS = FEE_BPS + TEAM_FEE_BPS;
    uint256 public constant BAND = 0.03e18;
    uint256 public constant MIN_SIDE_PX = 0.01e18;
    uint256 public constant MAX_SIDE_PX = 0.99e18;
    uint256 public constant RISK_DIVISOR = 10; // depth = vault value / 10
    uint256 public constant MAX_ACTIVE = 100;
    uint256 public constant MIN_DEPOSIT = 10e6;

    IERC20 public immutable usdc;
    PriceFeed public immutable feed;
    /// @notice Where the team's share of the fees goes. Fixed at deployment; it has no other power.
    address public immutable treasury;
    /// @notice Team fees set aside and not yet collected. Never counted as vault cash.
    uint256 public teamFees;

    // lifetime counters, for anyone who wants to check the numbers
    uint256 public traders; // distinct addresses that bought or sold
    uint256 public trades;
    uint256 public totalVolume; // USDC
    uint256 public vaultFeesTotal; // USDC of fees kept by the vault
    uint256 public teamFeesTotal; // USDC of fees set aside for the team
    mapping(address => bool) internal seen;

    struct Market {
        bool exists;
        bool settled;
        uint64 closeTime;
        uint128 fraction; // set at settlement, 1e18 = Yes
        uint256 pairs; // Yes supply == No supply == USDC locked, before settlement
        uint256 locked; // USDC still owed to holders, after settlement
        uint256 vYes; // shares held by the vault
        uint256 vNo;
        uint256 volume;
        string question;
    }

    mapping(uint32 => Market) internal mk;
    mapping(uint32 => mapping(address => uint256)) public yesOf;
    mapping(uint32 => mapping(address => uint256)) public noOf;
    uint32[] internal activeIds;
    mapping(uint32 => uint256) internal activePos; // index + 1
    uint32[] public allIds;

    // vault
    uint256 public cash; // USDC the vault holds, free
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    uint256 public depth; // shares; refreshed on vault events and settlements

    event MarketCreated(uint32 indexed id, uint64 closeTime, string question);
    event TeamFeesCollected(uint256 amount);
    event Trade(uint32 indexed id, address indexed user, bool buy, bool yes, uint256 shares, uint256 usdc, uint256 fee);
    event Split(uint32 indexed id, address indexed user, uint256 amount);
    event Merge(uint32 indexed id, address indexed user, uint256 amount);
    event Settled(uint32 indexed id, uint256 fraction);
    event Redeemed(uint32 indexed id, address indexed user, uint256 usdc);
    event Deposit(address indexed user, uint256 usdc, uint256 shares);
    event Withdraw(address indexed user, uint256 usdc, uint256 shares);

    error Exists();
    error NoMarket();
    error Closed();
    error NotClosed();
    error Stale();
    error BandExceeded();
    error Slippage();
    error NoLiquidity();
    error TooMany();
    error NotFinal();
    error Balance();
    error Amount();
    error TransferFailed();

    constructor(IERC20 usdc_, PriceFeed feed_, address treasury_) {
        if (treasury_ == address(0)) revert Amount();
        usdc = usdc_;
        feed = feed_;
        treasury = treasury_;
    }

    // ---------------------------------------------------------------- markets

    /// @notice Anyone can open a market, with the close time and the question the signers signed,
    /// so only real HIP-4 outcomes can be listed. The id is HIP-4's own outcome id.
    function createMarket(uint32 id, uint64 closeTime, string calldata question, bytes calldata sigs) external {
        Market storage m = mk[id];
        if (m.exists) revert Exists();
        feed.checkMarket(id, closeTime, question, sigs);
        if (closeTime <= block.timestamp) revert Closed();
        (,, bool fresh) = feed.priceOf(id);
        if (!fresh) revert Stale();
        if (activeIds.length >= MAX_ACTIVE) revert TooMany();
        m.exists = true;
        m.closeTime = closeTime;
        m.question = question;
        activeIds.push(id);
        activePos[id] = activeIds.length;
        allIds.push(id);
        emit MarketCreated(id, closeTime, question);
    }

    // ---------------------------------------------------------------- pricing

    /// side: true = Yes. Returns the HIP-4 price of that side and the vault's mid for it.
    function _ref(uint32 id, bool yes) internal view returns (uint256 ref, int256 mid) {
        Market storage m = mk[id];
        if (!m.exists) revert NoMarket();
        if (m.settled || block.timestamp >= m.closeTime) revert Closed();
        (uint256 px,, bool fresh) = feed.priceOf(id);
        if (!fresh) revert Stale();
        if (depth == 0) revert NoLiquidity();
        ref = yes ? px : 1e18 - px;
        int256 net = yes ? int256(m.vNo) - int256(m.vYes) : int256(m.vYes) - int256(m.vNo);
        mid = int256(ref) + (int256(BAND) * net) / int256(depth);
    }

    function quoteBuy(uint32 id, bool yes, uint256 n) public view returns (uint256 cost, uint256 fee) {
        if (n == 0) revert Amount();
        (uint256 ref, int256 mid) = _ref(id, yes);
        int256 end = mid + int256((BAND * n) / depth);
        if (end > int256(ref + BAND)) revert BandExceeded();
        int256 avg = mid + int256((BAND * n) / (2 * depth));
        if (avg < int256(MIN_SIDE_PX) || avg > int256(MAX_SIDE_PX)) revert BandExceeded();
        cost = _mulUp(n, uint256(avg), 1e18);
        fee = _mulUp(cost, ALL_FEES_BPS, 10_000);
    }

    function quoteSell(uint32 id, bool yes, uint256 n) public view returns (uint256 out, uint256 fee) {
        if (n == 0) revert Amount();
        (uint256 ref, int256 mid) = _ref(id, yes);
        int256 end = mid - int256((BAND * n) / depth);
        if (end < int256(ref) - int256(BAND)) revert BandExceeded();
        int256 avg = mid - int256((BAND * n) / (2 * depth));
        if (avg < int256(MIN_SIDE_PX) || avg > int256(MAX_SIDE_PX)) revert BandExceeded();
        uint256 proceeds = (n * uint256(avg)) / 1e18;
        fee = _mulUp(proceeds, ALL_FEES_BPS, 10_000);
        out = proceeds - fee;
    }

    /// @notice Shares a given USDC amount buys (fee included), solving cost(n) for n.
    function quoteBuyExactIn(uint32 id, bool yes, uint256 amountIn) public view returns (uint256 n) {
        (, int256 mid) = _ref(id, yes);
        if (mid <= 0) revert BandExceeded();
        uint256 c = (amountIn * 10_000) / (10_000 + ALL_FEES_BPS);
        uint256 M = uint256(mid);
        uint256 S = _sqrt(M * M + (2 * BAND * c * 1e18) / depth);
        n = ((S - M) * depth) / BAND;
        if (n > 1) n -= 1; // rounding margin
    }

    /// @notice Largest buy that keeps the price inside the band.
    function maxBuy(uint32 id, bool yes) external view returns (uint256) {
        (uint256 ref, int256 mid) = _ref(id, yes);
        int256 room = int256(ref + BAND) - mid;
        if (room <= 0) return 0;
        return (uint256(room) * depth) / BAND;
    }

    // ---------------------------------------------------------------- trading

    function buy(uint32 id, bool yes, uint256 n, uint256 maxTotal) public returns (uint256 total) {
        (uint256 cost, uint256 fee) = quoteBuy(id, yes, n);
        total = cost + fee;
        if (total > maxTotal) revert Slippage();
        _fill(id, yes, n, cost, fee, total);
    }

    function buyExactIn(uint32 id, bool yes, uint256 amountIn, uint256 minShares)
        external
        returns (uint256 n, uint256 spent)
    {
        n = quoteBuyExactIn(id, yes, amountIn);
        if (n < minShares || n == 0) revert Slippage();
        (uint256 cost, uint256 fee) = quoteBuy(id, yes, n);
        spent = cost + fee;
        if (spent > amountIn) revert Slippage();
        _fill(id, yes, n, cost, fee, spent);
    }

    function _fill(uint32 id, bool yes, uint256 n, uint256 cost, uint256 fee, uint256 total) internal {
        Market storage m = mk[id];
        // the vault covers the rest of the n USDC that back the n new pairs
        uint256 team = (fee * TEAM_FEE_BPS) / ALL_FEES_BPS;
        if (cash + total < n + team) revert NoLiquidity();
        _pull(msg.sender, total);
        cash = cash + total - n - team;
        teamFees += team;
        m.pairs += n;
        m.volume += cost;
        _count(cost, fee, team);
        if (yes) {
            yesOf[id][msg.sender] += n;
            m.vNo += n;
        } else {
            noOf[id][msg.sender] += n;
            m.vYes += n;
        }
        _mergeVault(m);
        emit Trade(id, msg.sender, true, yes, n, total, fee);
    }

    function sell(uint32 id, bool yes, uint256 n, uint256 minOut) external returns (uint256 out) {
        uint256 fee;
        (out, fee) = quoteSell(id, yes, n);
        if (out < minOut) revert Slippage();
        uint256 team = (fee * TEAM_FEE_BPS) / ALL_FEES_BPS;
        if (out + team > cash) revert NoLiquidity();
        Market storage m = mk[id];
        if (yes) {
            if (yesOf[id][msg.sender] < n) revert Balance();
            yesOf[id][msg.sender] -= n;
            m.vYes += n;
        } else {
            if (noOf[id][msg.sender] < n) revert Balance();
            noOf[id][msg.sender] -= n;
            m.vNo += n;
        }
        cash -= out + team;
        teamFees += team;
        m.volume += out + fee;
        _count(out + fee, fee, team);
        _mergeVault(m);
        _push(msg.sender, out);
        emit Trade(id, msg.sender, false, yes, n, out, fee);
    }

    function _count(uint256 volume, uint256 fee, uint256 team) internal {
        if (!seen[msg.sender]) {
            seen[msg.sender] = true;
            ++traders;
        }
        ++trades;
        totalVolume += volume;
        vaultFeesTotal += fee - team;
        teamFeesTotal += team;
    }

    /// @notice Anyone can send the team's collected fees to the treasury.
    function collectTeamFees() external returns (uint256 amount) {
        amount = teamFees;
        if (amount == 0) revert Amount();
        teamFees = 0;
        _push(treasury, amount);
        emit TeamFeesCollected(amount);
    }

    /// @notice Lock USDC for the same number of Yes and No. Works even while prices are stale.
    function split(uint32 id, uint256 amount) external {
        Market storage m = mk[id];
        if (!m.exists) revert NoMarket();
        if (m.settled) revert Closed();
        if (amount == 0) revert Amount();
        _pull(msg.sender, amount);
        m.pairs += amount;
        yesOf[id][msg.sender] += amount;
        noOf[id][msg.sender] += amount;
        emit Split(id, msg.sender, amount);
    }

    /// @notice Return equal Yes and No for USDC, one for one.
    function merge(uint32 id, uint256 amount) external {
        Market storage m = mk[id];
        if (!m.exists) revert NoMarket();
        if (m.settled) revert Closed();
        if (amount == 0) revert Amount();
        if (yesOf[id][msg.sender] < amount || noOf[id][msg.sender] < amount) revert Balance();
        yesOf[id][msg.sender] -= amount;
        noOf[id][msg.sender] -= amount;
        m.pairs -= amount;
        _push(msg.sender, amount);
        emit Merge(id, msg.sender, amount);
    }

    function _mergeVault(Market storage m) internal {
        uint256 k = m.vYes < m.vNo ? m.vYes : m.vNo;
        if (k == 0) return;
        m.vYes -= k;
        m.vNo -= k;
        m.pairs -= k;
        cash += k;
    }

    // ---------------------------------------------------------------- settlement

    /// @notice Anyone can settle once the result is final in the PriceFeed.
    function settle(uint32 id) external {
        Market storage m = mk[id];
        if (!m.exists) revert NoMarket();
        if (m.settled) revert Closed();
        (bool fin, uint256 f) = feed.outcome(id);
        if (!fin) revert NotFinal();
        m.settled = true;
        m.fraction = uint128(f);
        m.locked = m.pairs;
        uint256 pay = (m.vYes * f) / 1e18 + (m.vNo * (1e18 - f)) / 1e18;
        m.vYes = 0;
        m.vNo = 0;
        m.locked -= pay;
        cash += pay;
        _removeActive(id);
        _refreshDepth();
        emit Settled(id, f);
    }

    function redeem(uint32 id) external returns (uint256 pay) {
        return redeemShares(id, yesOf[id][msg.sender], noOf[id][msg.sender]);
    }

    function redeemShares(uint32 id, uint256 y, uint256 no) public returns (uint256 pay) {
        Market storage m = mk[id];
        if (!m.settled) revert NotFinal();
        if (yesOf[id][msg.sender] < y || noOf[id][msg.sender] < no) revert Balance();
        yesOf[id][msg.sender] -= y;
        noOf[id][msg.sender] -= no;
        pay = (y * m.fraction) / 1e18 + (no * (1e18 - m.fraction)) / 1e18;
        m.locked -= pay;
        if (pay > 0) _push(msg.sender, pay);
        emit Redeemed(id, msg.sender, pay);
    }

    // ---------------------------------------------------------------- vault

    /// @notice Provide USDC to the vault that takes the other side of trades.
    /// Open positions are valued at the worst price for you: high when you enter, low when you leave.
    function deposit(uint256 amount) external returns (uint256 s) {
        if (amount < MIN_DEPOSIT) revert Amount();
        uint256 nav = _nav(true);
        s = totalShares == 0 ? amount : (amount * totalShares) / nav;
        if (s == 0) revert Amount();
        _pull(msg.sender, amount);
        cash += amount;
        totalShares += s;
        sharesOf[msg.sender] += s;
        _refreshDepth();
        emit Deposit(msg.sender, amount, s);
    }

    function withdraw(uint256 s) external returns (uint256 amount) {
        if (s == 0 || sharesOf[msg.sender] < s) revert Balance();
        uint256 nav = _nav(false);
        amount = (s * nav) / totalShares;
        if (amount > cash) revert NoLiquidity();
        sharesOf[msg.sender] -= s;
        totalShares -= s;
        cash -= amount;
        _refreshDepth();
        _push(msg.sender, amount);
        emit Withdraw(msg.sender, amount, s);
    }

    /// @param high true: value positions at the top of the band (deposits), false: at the bottom (withdrawals).
    /// Open markets must have a fresh price; closed but unsettled markets count as 1 (high) or 0 (low).
    function _nav(bool high) internal view returns (uint256 nav) {
        nav = cash;
        for (uint256 i; i < activeIds.length; ++i) {
            uint32 id = activeIds[i];
            Market storage m = mk[id];
            if (m.vYes == 0 && m.vNo == 0) continue;
            if (block.timestamp >= m.closeTime) {
                if (high) nav += m.vYes + m.vNo;
                continue;
            }
            (uint256 px,, bool fresh) = feed.priceOf(id);
            if (!fresh) {
                // No fresh price for this market. A deposit waits: it would be priced blind. A withdrawal goes through
                // and counts the vault's position here as zero, so one unpriced market can never lock depositors in.
                if (high) revert Stale();
                continue;
            }
            uint256 py = high ? _min(px + BAND, 1e18) : (px > BAND ? px - BAND : 0);
            uint256 pn = high ? _min(1e18 - px + BAND, 1e18) : (1e18 - px > BAND ? 1e18 - px - BAND : 0);
            nav += (m.vYes * py) / 1e18 + (m.vNo * pn) / 1e18;
        }
    }

    /// @notice Vault value at the last posted prices, for display.
    function vaultValue() public view returns (uint256 nav) {
        nav = cash;
        for (uint256 i; i < activeIds.length; ++i) {
            Market storage m = mk[activeIds[i]];
            (uint256 px,,) = feed.priceOf(activeIds[i]);
            nav += (m.vYes * px) / 1e18 + (m.vNo * (1e18 - px)) / 1e18;
        }
    }

    function refreshDepth() external {
        _refreshDepth();
    }

    function _refreshDepth() internal {
        depth = vaultValue() / RISK_DIVISOR;
    }

    // ---------------------------------------------------------------- views

    struct MarketView {
        uint32 id;
        string question;
        uint64 closeTime;
        bool settled;
        uint256 fraction;
        uint256 hip4Px;
        uint64 observedAt;
        bool fresh;
        uint256 yesPx; // vault mid for Yes
        uint256 pairs;
        uint256 volume;
        uint256 vYes;
        uint256 vNo;
    }

    function marketView(uint32 id) public view returns (MarketView memory v) {
        Market storage m = mk[id];
        if (!m.exists) revert NoMarket();
        v.id = id;
        v.question = m.question;
        v.closeTime = m.closeTime;
        v.settled = m.settled;
        v.fraction = m.fraction;
        (v.hip4Px, v.observedAt, v.fresh) = feed.priceOf(id);
        v.pairs = m.settled ? m.locked : m.pairs;
        v.volume = m.volume;
        v.vYes = m.vYes;
        v.vNo = m.vNo;
        if (depth > 0 && v.hip4Px > 0) {
            int256 mid = int256(v.hip4Px) + (int256(BAND) * (int256(m.vNo) - int256(m.vYes))) / int256(depth);
            v.yesPx = mid < 0 ? 0 : uint256(mid);
        } else {
            v.yesPx = v.hip4Px;
        }
    }

    function markets() external view returns (MarketView[] memory out) {
        out = new MarketView[](allIds.length);
        for (uint256 i; i < allIds.length; ++i) out[i] = marketView(allIds[i]);
    }

    function active() external view returns (uint32[] memory) {
        return activeIds;
    }

    function marketCount() external view returns (uint256) {
        return allIds.length;
    }

    // ---------------------------------------------------------------- internals

    function _removeActive(uint32 id) internal {
        uint256 p = activePos[id];
        if (p == 0) return;
        uint32 last = activeIds[activeIds.length - 1];
        activeIds[p - 1] = last;
        activePos[last] = p;
        activeIds.pop();
        activePos[id] = 0;
    }

    function _pull(address from, uint256 a) internal {
        if (a == 0) return;
        if (!usdc.transferFrom(from, address(this), a)) revert TransferFailed();
    }

    function _push(address to, uint256 a) internal {
        if (a == 0) return;
        if (!usdc.transfer(to, a)) revert TransferFailed();
    }

    function _mulUp(uint256 a, uint256 b, uint256 d) internal pure returns (uint256) {
        return (a * b + d - 1) / d;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x >> 1) + 1;
        while (y < z) {
            z = y;
            y = (x / y + y) >> 1;
        }
    }

    /// @notice Submit signed prices to the feed, then run one call on this contract, in one
    /// transaction. `call` is any function of this contract, encoded; it runs as the caller.
    function withPrices(uint32[] calldata ids, uint128[] calldata px, uint64 observedAt, bytes calldata sigs, bytes calldata call)
        external
        returns (bytes memory out)
    {
        feed.post(ids, px, observedAt, sigs);
        bool ok;
        (ok, out) = address(this).delegatecall(call);
        if (!ok) {
            assembly {
                revert(add(out, 32), mload(out))
            }
        }
    }
}
