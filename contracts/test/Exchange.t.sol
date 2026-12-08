// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PriceFeed} from "../src/PriceFeed.sol";
import {OutcomeExchange, IERC20} from "../src/OutcomeExchange.sol";
import {Parlay} from "../src/Parlay.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function assume(bool) external;
    function sign(uint256 pk, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function addr(uint256 pk) external returns (address);
    function deal(address who, uint256 amount) external;
}

contract MockUSDC {
    string public name = "USD Coin";
    string public symbol = "USDC";
    uint8 public decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
        return true;
    }
}

contract ExchangeTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockUSDC usdc;
    PriceFeed feed;
    OutcomeExchange ex;
    Parlay parlay;
    uint256 constant PK1 = 0xA11;
    uint256 constant PK2 = 0xB22;
    uint256 pkLo;
    uint256 pkHi;
    address lp = address(0x1111);
    address treasury = address(0x7EA);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    uint32 constant ID = 1480;
    uint32 constant ID2 = 11493;
    uint256 T = 1_800_000_000;
    uint256 constant BOND = 0.25 ether;

    function _warp(uint256 dt) internal {
        T += dt;
        vm.warp(T);
    }

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        address a1 = vm.addr(PK1);
        address a2 = vm.addr(PK2);
        (pkLo, pkHi) = a1 < a2 ? (PK1, PK2) : (PK2, PK1);
        address[] memory sg = new address[](2);
        (sg[0], sg[1]) = a1 < a2 ? (a1, a2) : (a2, a1);
        feed = new PriceFeed(sg, 2);
        ex = new OutcomeExchange(IERC20(address(usdc)), feed, treasury);
        parlay = new Parlay(ex);
        address[4] memory who = [lp, alice, bob, address(this)];
        for (uint256 i; i < who.length; ++i) {
            usdc.mint(who[i], 1_000_000e6);
            vm.prank(who[i]);
            usdc.approve(address(ex), type(uint256).max);
            vm.prank(who[i]);
            usdc.approve(address(parlay), type(uint256).max);
        }
        vm.deal(bob, 10 ether);
        _post(ID, 0.2e18);
        _post(ID2, 0.25e18);
        _create(ID, uint64(T + 30 days), "Barcelona wins the 2026/27 Champions League");
        _create(ID2, uint64(T + 30 days), "San Antonio Spurs win the 2026/27 NBA title");
        vm.prank(lp);
        ex.deposit(100_000e6);
    }

    function _post(uint32 id, uint128 px) internal {
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = id;
        p[0] = px;
        feed.post(ids, p, uint64(T), _sigPrices(ids, p, uint64(T)));
    }

    function _sig(bytes32 structHash, uint256 pk) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", feed.DOMAIN_SEPARATOR(), structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _pricesHash(uint32[] memory ids, uint128[] memory p, uint64 at) internal view returns (bytes32) {
        return keccak256(
            abi.encode(feed.PRICES_TYPEHASH(), keccak256(abi.encodePacked(ids)), keccak256(abi.encodePacked(p)), at)
        );
    }

    function _sigPrices(uint32[] memory ids, uint128[] memory p, uint64 at) internal returns (bytes memory) {
        bytes32 h = _pricesHash(ids, p, at);
        return abi.encodePacked(_sig(h, pkLo), _sig(h, pkHi));
    }

    function _sigResult(uint32 id, uint128 f, uint8 round) internal returns (bytes memory) {
        bytes32 h = keccak256(abi.encode(feed.RESULT_TYPEHASH(), id, f, round));
        return abi.encodePacked(_sig(h, pkLo), _sig(h, pkHi));
    }

    function _sigMarket(uint32 id, uint64 close, string memory q) internal returns (bytes memory) {
        bytes32 h = keccak256(abi.encode(feed.MARKET_TYPEHASH(), id, close, keccak256(bytes(q))));
        return abi.encodePacked(_sig(h, pkLo), _sig(h, pkHi));
    }

    function _create(uint32 id, uint64 close, string memory q) internal {
        ex.createMarket(id, close, q, _sigMarket(id, close, q));
    }

    function _result(uint32 id, uint128 f) internal {
        feed.postResult(id, f, _sigResult(id, f, 0));
    }

    function _solvent() internal view {
        // every USDC the contract holds is either vault cash or backing for shares
        uint256 owed = ex.cash() + ex.teamFees();
        OutcomeExchange.MarketView[] memory ms = ex.markets();
        for (uint256 i; i < ms.length; ++i) owed += ms[i].pairs;
        require(usdc.balanceOf(address(ex)) == owed, "not solvent");
    }

    function _settle(uint32 id, uint128 f) internal {
        _result(id, f);
        _warp(1 days + 1);
        feed.finalize(id);
        ex.settle(id);
    }

    // ------------------------------------------------------------------ tests

    function test_buyPricedAroundHip4() public {
        (uint256 cost, uint256 fee) = ex.quoteBuy(ID, true, 1000e6);
        // 0.20 plus a little impact, plus 2% (1% vault, 1% team)
        require(cost > 200e6 && cost < 202e6, "cost");
        require(fee == (cost + 49) / 50, "fee");
        vm.prank(alice);
        ex.buy(ID, true, 1000e6, type(uint256).max);
        require(ex.yesOf(ID, alice) == 1000e6, "shares");
        _solvent();
    }

    function test_bandCapsTrades() public {
        uint256 m = ex.maxBuy(ID, true);
        require(m > 0 && m <= ex.depth(), "max");
        vm.prank(alice);
        vm.expectRevert(OutcomeExchange.BandExceeded.selector);
        ex.buy(ID, true, m + 2e6, type(uint256).max);
        vm.prank(alice);
        ex.buy(ID, true, m - 1e6, type(uint256).max);
        _solvent();
    }

    function test_stalePausesTradingNotSplit() public {
        _warp(46);
        vm.prank(alice);
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.buy(ID, true, 10e6, type(uint256).max);
        vm.prank(alice);
        ex.split(ID, 50e6);
        vm.prank(alice);
        ex.merge(ID, 20e6);
        require(ex.yesOf(ID, alice) == 30e6 && ex.noOf(ID, alice) == 30e6, "split");
        _solvent();
    }

    function test_roundTripLosesOnlyFeesAndImpact() public {
        uint256 b0 = usdc.balanceOf(alice);
        vm.startPrank(alice);
        ex.buy(ID, true, 2000e6, type(uint256).max);
        ex.sell(ID, true, 2000e6, 0);
        vm.stopPrank();
        uint256 b1 = usdc.balanceOf(alice);
        require(b1 < b0, "round trip must not profit");
        require(b0 - b1 < 20e6, "lost too much");
        _solvent();
    }

    function test_exactIn() public {
        uint256 q = ex.quoteBuyExactIn(ID2, false, 500e6);
        vm.prank(bob);
        (uint256 n, uint256 spent) = ex.buyExactIn(ID2, false, 500e6, q);
        require(n == q && spent <= 500e6 && spent > 499e6, "exact in");
        _solvent();
    }

    function test_settleAndRedeem() public {
        vm.prank(alice);
        ex.buy(ID, true, 1000e6, type(uint256).max);
        vm.prank(bob);
        ex.buy(ID, false, 3000e6, type(uint256).max);
        vm.prank(bob);
        ex.split(ID, 100e6);
        _solvent();
        _warp(31 days);
        _settle(ID, 1e18);
        _solvent();
        uint256 a0 = usdc.balanceOf(alice);
        vm.prank(alice);
        ex.redeem(ID);
        require(usdc.balanceOf(alice) - a0 == 1000e6, "alice paid 1 per Yes");
        uint256 b0 = usdc.balanceOf(bob);
        vm.prank(bob);
        ex.redeem(ID);
        require(usdc.balanceOf(bob) - b0 == 100e6, "bob: only his split Yes pays");
        _solvent();
    }

    function test_challengeThenReplacement() public {
        _result(ID, 1e18);
        vm.prank(bob);
        feed.challenge{value: BOND}(ID);
        vm.expectRevert(PriceFeed.WrongState.selector);
        feed.finalize(ID);
        // the first-round signature cannot be replayed as the replacement
        bytes memory round0 = _sigResult(ID, 1e18, 0);
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.postResult(ID, 1e18, round0);
        // and the replacement has to come from the owner
        bytes memory round1 = _sigResult(ID, 0, 1);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.NotOwner.selector);
        feed.postResult(ID, 0, round1);
        feed.postResult(ID, 0, round1);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.WrongState.selector);
        feed.challenge{value: BOND}(ID); // a replacement cannot be challenged
        _warp(1 days + 1);
        feed.finalize(ID);
        (bool fin, uint256 f) = feed.outcome(ID);
        require(fin && f == 0, "final No");
    }

    function test_teamFeeIsHalfOfFeesAndNeverVaultCash() public {
        (uint256 cost, uint256 fee) = ex.quoteBuy(ID, true, 1000e6);
        uint256 cash0 = ex.cash();
        vm.prank(alice);
        ex.buy(ID, true, 1000e6, cost + fee);
        uint256 team = ex.teamFees();
        require(team == fee / 2, "half of the fee is the team's");
        // the vault received the cost and its own half of the fee, and paid for the pairs
        require(ex.cash() == cash0 + cost + (fee - team) - 1000e6, "vault cash excludes team fees");
        _solvent();
        // anyone can send them to the treasury, and only there
        vm.prank(bob);
        ex.collectTeamFees();
        require(usdc.balanceOf(treasury) == team && ex.teamFees() == 0, "collected");
        vm.expectRevert(OutcomeExchange.Amount.selector);
        ex.collectTeamFees();
        _solvent();
    }

    function test_signerRotationIsTimelocked() public {
        address[] memory sg = new address[](1);
        sg[0] = alice;
        feed.proposeSigners(sg, 1);
        vm.expectRevert(PriceFeed.BadTime.selector);
        feed.acceptSigners();
        _warp(2 days);
        feed.acceptSigners();
        require(feed.signers()[0] == alice && feed.threshold() == 1, "signers");
        // the old signers no longer count
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.5e18;
        bytes memory sg2 = _sigPrices(ids, p, uint64(T));
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.post(ids, p, uint64(T), sg2);
    }

    function test_onlySignedPricesCount() public {
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.5e18;
        bytes32 h = _pricesHash(ids, p, uint64(T));
        // one signer out of two is not enough
        bytes memory one = _sig(h, pkLo);
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.post(ids, p, uint64(T), one);
        // the same signer twice is not two signers
        bytes memory twice = abi.encodePacked(_sig(h, pkLo), _sig(h, pkLo));
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.post(ids, p, uint64(T), twice);
        // a stranger's signature does not count
        bytes memory stranger = abi.encodePacked(_sig(h, 0xDEAD), _sig(h, pkHi));
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.post(ids, p, uint64(T), stranger);
        // a signed price cannot be edited
        bytes memory good = abi.encodePacked(_sig(h, pkLo), _sig(h, pkHi));
        p[0] = 0.9e18;
        vm.expectRevert(PriceFeed.BadSignature.selector);
        feed.post(ids, p, uint64(T), good);
        // nor used once it is too old, nor dated in the future
        p[0] = 0.5e18;
        _warp(46);
        vm.expectRevert(PriceFeed.BadTime.selector);
        feed.post(ids, p, uint64(T - 46), good);
        bytes memory future = _sigPrices(ids, p, uint64(T + 60));
        vm.expectRevert(PriceFeed.BadTime.selector);
        feed.post(ids, p, uint64(T + 60), future);
    }

    function test_olderPriceNeverReplacesNewer() public {
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.9e18;
        bytes memory old = _sigPrices(ids, p, uint64(T));
        _warp(30);
        _post(ID, 0.4e18);
        feed.post(ids, p, uint64(T - 30), old); // accepted, and skipped
        (uint256 px,,) = feed.priceOf(ID);
        require(px == 0.4e18, "kept the newer price");
    }

    function test_tradeCarriesItsOwnPrice() public {
        _warp(3600); // nobody posted for an hour: the market is stale
        vm.prank(alice);
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.buy(ID, true, 100e6, 100e6);
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.3e18;
        bytes memory sg = _sigPrices(ids, p, uint64(T));
        vm.prank(alice);
        ex.withPrices(ids, p, uint64(T), sg, abi.encodeCall(OutcomeExchange.buy, (ID, true, 100e6, 100e6)));
        require(ex.yesOf(ID, alice) == 100e6, "alice holds the shares, not the contract");
        (uint256 px,,) = feed.priceOf(ID);
        require(px == 0.3e18, "price posted");
        _solvent();
    }

    function test_cannotListUnpricedOutcome() public {
        bytes memory sg = _sigMarket(999, uint64(block.timestamp + 1 days), "fake");
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.createMarket(999, uint64(block.timestamp + 1 days), "fake", sg);
    }

    function test_marketNeedsSignedQuestionAndCloseTime() public {
        uint32 id = 4242;
        _post(id, 0.5e18);
        uint64 close = uint64(T + 7 days);
        bytes memory sg = _sigMarket(id, close, "BTC above $100,000 on 31 Dec");
        // a different question, or a different close time, is refused
        vm.expectRevert(PriceFeed.BadSignature.selector);
        ex.createMarket(id, close, "BTC below $100,000 on 31 Dec", sg);
        vm.expectRevert(PriceFeed.BadSignature.selector);
        ex.createMarket(id, close + 30 days, "BTC above $100,000 on 31 Dec", sg);
        // anyone can open it with what the signers signed
        vm.prank(bob);
        ex.createMarket(id, close, "BTC above $100,000 on 31 Dec", sg);
        require(ex.marketView(id).closeTime == close, "listed");
    }

    function test_ownerCanFreezePricesAndNothingElse() public {
        vm.prank(alice);
        ex.buy(ID, true, 100e6, 100e6);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.NotOwner.selector);
        feed.freeze();
        feed.freeze();
        // no trade, and no new price, even a correctly signed one
        vm.prank(alice);
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.buy(ID, true, 100e6, 100e6);
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.5e18;
        bytes memory sg = _sigPrices(ids, p, uint64(T));
        vm.expectRevert(PriceFeed.Frozen.selector);
        feed.post(ids, p, uint64(T), sg);
        // holders are not stuck: the market still settles and pays
        _warp(31 days);
        _settle(ID, 1e18);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        ex.redeem(ID);
        require(usdc.balanceOf(alice) - before == 100e6, "redeemed while frozen");
        // a new signer set, after the timelock, lifts the freeze
        address[] memory sg2 = new address[](1);
        sg2[0] = alice;
        feed.proposeSigners(sg2, 1);
        _warp(2 days);
        feed.acceptSigners();
        require(!feed.frozen(), "unfrozen");
        _solvent();
    }

    function test_countersFollowTrades() public {
        (uint256 cost, uint256 fee) = ex.quoteBuy(ID, true, 100e6);
        vm.prank(alice);
        ex.buy(ID, true, 100e6, cost + fee);
        vm.prank(alice);
        ex.sell(ID, true, 40e6, 0);
        vm.prank(bob);
        ex.buy(ID2, false, 10e6, 10e6);
        require(ex.traders() == 2 && ex.trades() == 3, "traders and trades");
        require(ex.teamFeesTotal() == ex.teamFees(), "nothing collected yet");
        require(ex.vaultFeesTotal() > 0 && ex.totalVolume() > cost, "volume and fees");
    }

    function test_vaultEarnsFees() public {
        // alternate buys and sells around the same price: the vault keeps the fees
        for (uint256 i; i < 10; ++i) {
            vm.startPrank(alice);
            ex.buy(ID, true, 1000e6, type(uint256).max);
            ex.sell(ID, true, 1000e6, 0);
            vm.stopPrank();
        }
        require(ex.vaultValue() > 100_000e6, "vault grew");
        uint256 s = ex.sharesOf(lp);
        vm.prank(lp);
        uint256 got = ex.withdraw(s);
        require(got > 99_000e6, "withdraw");
        _solvent();
    }

    function test_withdrawCannotDrainBackingCollateral() public {
        vm.prank(alice);
        ex.buy(ID, true, ex.maxBuy(ID, true) - 1e6, type(uint256).max);
        uint256 s = ex.sharesOf(lp);
        vm.prank(lp);
        vm.expectRevert(OutcomeExchange.NoLiquidity.selector);
        ex.withdraw(s); // cannot take the USDC that backs Alice's shares
        vm.prank(lp);
        ex.withdraw(s / 2);
        _solvent();
        _warp(31 days);
        _settle(ID, 1e18);
        vm.prank(alice);
        ex.redeem(ID); // still paid in full
        _solvent();
    }

    function test_parlayWinsAndClaims() public {
        Parlay.Leg[] memory legs = new Parlay.Leg[](2);
        legs[0] = Parlay.Leg(ID, true, 0.3e18);
        legs[1] = Parlay.Leg(ID2, true, 0.4e18);
        vm.prank(alice);
        uint256 t = parlay.open(legs, 100e6, 0);
        // leg 1 settles Yes while leg 2 is still trading
        _result(ID, 1e18);
        _warp(1 days + 1);
        feed.finalize(ID);
        ex.settle(ID);
        _post(ID2, 0.25e18);
        parlay.roll(t);
        (Parlay.Ticket memory k,) = parlay.ticket(t);
        require(k.cur == 1 && k.shares > 1000e6, "rolled into leg 2");
        _warp(31 days);
        _settle(ID2, 1e18);
        parlay.roll(t);
        uint256 a0 = usdc.balanceOf(alice);
        vm.prank(alice);
        parlay.claim(t);
        require(usdc.balanceOf(alice) - a0 > 1500e6, "about 100 / 0.2 / 0.25");
        _solvent();
    }

    function test_strangerCannotCashAParlayByRollingWithoutAPrice() public {
        Parlay.Leg[] memory legs = new Parlay.Leg[](2);
        legs[0] = Parlay.Leg(ID, true, 0.3e18);
        legs[1] = Parlay.Leg(ID2, true, 0.4e18);
        vm.prank(alice);
        uint256 t = parlay.open(legs, 100e6, 0);
        _result(ID, 1e18);
        _warp(1 days + 1);
        feed.finalize(ID);
        ex.settle(ID);
        // leg 2 is still trading but its stored price is a day old
        vm.prank(bob);
        vm.expectRevert(Parlay.NeedsPrice.selector);
        parlay.roll(t);
        // with a fresh price, anyone can roll it
        _post(ID2, 0.25e18);
        vm.prank(bob);
        parlay.roll(t);
        (Parlay.Ticket memory k,) = parlay.ticket(t);
        require(k.cur == 1 && k.status == 0, "rolled, not cashed");
    }

    function test_ownerCanAlwaysTakeTheCash() public {
        Parlay.Leg[] memory legs = new Parlay.Leg[](2);
        legs[0] = Parlay.Leg(ID, true, 0.3e18);
        legs[1] = Parlay.Leg(ID2, true, 0.4e18);
        vm.prank(alice);
        uint256 t = parlay.open(legs, 100e6, 0);
        _result(ID, 1e18);
        _warp(1 days + 1);
        feed.finalize(ID);
        ex.settle(ID);
        vm.prank(alice);
        parlay.roll(t); // no fresh price: the owner chooses to stop here
        (Parlay.Ticket memory k,) = parlay.ticket(t);
        require(k.status == 1 && k.cash > 400e6, "cash for the owner");
    }

    function test_lostOwnerKeyCannotBlockSettlement() public {
        _result(ID, 1e18);
        vm.prank(bob);
        feed.challenge{value: BOND}(ID);
        bytes memory round1 = _sigResult(ID, 1e18, 1);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.NotOwner.selector);
        feed.postResult(ID, 1e18, round1);
        _warp(3 days + 1);
        vm.prank(bob);
        feed.postResult(ID, 1e18, round1); // the owner never showed up: anyone can finish
        _warp(1 days + 1);
        feed.finalize(ID);
        ex.settle(ID);
    }

    function test_parlayLoses() public {
        Parlay.Leg[] memory legs = new Parlay.Leg[](2);
        legs[0] = Parlay.Leg(ID, false, 0.9e18);
        legs[1] = Parlay.Leg(ID2, true, 0.4e18);
        vm.prank(alice);
        uint256 t = parlay.open(legs, 100e6, 0);
        _warp(31 days);
        _settle(ID, 1e18);
        parlay.roll(t);
        (Parlay.Ticket memory k,) = parlay.ticket(t);
        require(k.status == 2, "lost");
    }

    function test_parlayCashesWhenNextLegAboveLimit() public {
        Parlay.Leg[] memory legs = new Parlay.Leg[](2);
        legs[0] = Parlay.Leg(ID, true, 0.3e18);
        legs[1] = Parlay.Leg(ID2, true, 0.1e18); // limit far below the 0.25 market
        vm.prank(alice);
        uint256 t = parlay.open(legs, 100e6, 0);
        _result(ID, 1e18);
        _warp(1 days + 1);
        feed.finalize(ID);
        ex.settle(ID);
        _post(ID2, 0.25e18);
        parlay.roll(t);
        (Parlay.Ticket memory k,) = parlay.ticket(t);
        require(k.status == 1 && k.cash > 400e6, "cash instead of leg 2");
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_alwaysSolventAndPaysEveryone(uint256 seed, uint64 frac) public {
        uint256 f = uint256(frac) % 1e18;
        address[2] memory us = [alice, bob];
        for (uint256 i; i < 24; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address u = us[r % 2];
            bool yes = (r >> 8) % 2 == 0;
            uint256 n = ((r >> 16) % 3000e6) + 1e6;
            uint256 op = (r >> 64) % 4;
            vm.startPrank(u);
            if (op == 0) {
                try ex.buy(ID, yes, n, type(uint256).max) {} catch {}
            } else if (op == 1) {
                uint256 bal = yes ? ex.yesOf(ID, u) : ex.noOf(ID, u);
                if (bal > 0) try ex.sell(ID, yes, bal / 2 + 1, 0) {} catch {}
            } else if (op == 2) {
                ex.split(ID, n / 10 + 1);
            } else {
                try ex.buyExactIn(ID, yes, n / 5 + 1e6, 0) {} catch {}
            }
            vm.stopPrank();
            if (i % 6 == 5) {
                _warp(300);
                _post(ID, uint128(0.05e18 + ((r >> 128) % 0.9e18)));
            }
            _solvent();
        }
        _warp(31 days);
        _settle(ID, uint128(f));
        _solvent();
        vm.prank(alice);
        ex.redeem(ID);
        vm.prank(bob);
        ex.redeem(ID);
        uint256 s = ex.sharesOf(lp);
        // the other market still holds nothing for the vault, so everything is withdrawable
        vm.prank(lp);
        ex.withdraw(s);
        // what is left is the team's share, and it can always be collected
        uint256 team = ex.teamFees();
        if (team > 0) {
            ex.collectTeamFees();
            require(usdc.balanceOf(treasury) == team, "team fees reach the treasury");
        }
        require(usdc.balanceOf(address(ex)) < 100, "only rounding dust left");
    }

    receive() external payable {}

    // Reported by @0xRmvd: one market without a fresh price used to freeze every vault deposit and withdrawal.
    function test_staleMarketNoLongerLocksTheVault() public {
        vm.prank(alice);
        ex.buy(ID, true, 5_000e6, type(uint256).max); // the vault now holds No in ID
        _warp(46); // the price of ID is stale, and nobody can sign a new one
        uint256 s = ex.sharesOf(lp) / 2;
        uint256 fair = (s * ex.vaultValue()) / ex.totalShares();
        uint256 b0 = usdc.balanceOf(lp);
        vm.prank(lp);
        ex.withdraw(s); // leaving works
        uint256 got = usdc.balanceOf(lp) - b0;
        require(got > 0 && got <= fair, "paid, and never more than a fair share");
        uint256 rest = ex.sharesOf(lp);
        vm.prank(lp);
        ex.withdraw(rest); // all the way out
        require(ex.sharesOf(lp) == 0, "fully out");
        vm.prank(bob);
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.deposit(10_000e6); // entering waits for a price
        _solvent();
    }

    // Reported by @0xRmvd: a challenge used to cost only gas, and could delay any settlement by three days.
    function test_challengeCostsABond() public {
        _result(ID, 1e18);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.BadInput.selector);
        feed.challenge(ID);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.BadInput.selector);
        feed.challenge{value: BOND - 1}(ID);
    }

    function test_wrongChallengeLosesItsBond() public {
        _result(ID, 1e18);
        vm.prank(bob);
        feed.challenge{value: BOND}(ID);
        bytes memory round1 = _sigResult(ID, 1e18, 1);
        feed.postResult(ID, 1e18, round1); // the replacement confirms the result that was challenged
        require(feed.bondOwed(address(this)) == BOND && feed.bondOwed(bob) == 0, "the bond goes to the owner");
        uint256 b = address(this).balance;
        feed.claimBond();
        require(address(this).balance - b == BOND, "collected");
        vm.prank(bob);
        vm.expectRevert(PriceFeed.BadInput.selector);
        feed.claimBond();
    }

    function test_rightChallengeGetsItsBondBack() public {
        _result(ID, 1e18);
        vm.prank(bob);
        feed.challenge{value: BOND}(ID);
        bytes memory round1 = _sigResult(ID, 0, 1);
        feed.postResult(ID, 0, round1); // the replacement is different: the challenger was right
        require(feed.bondOwed(bob) == BOND && feed.bondOwed(address(this)) == 0, "the bond goes back");
        uint256 b = bob.balance;
        vm.prank(bob);
        feed.claimBond();
        require(bob.balance - b == BOND, "returned");
        require(address(feed).balance == 0, "nothing left behind");
    }
}
