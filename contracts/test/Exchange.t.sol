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
    address keeper = address(0xBEEF);
    address lp = address(0x1111);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    uint32 constant ID = 1480;
    uint32 constant ID2 = 11493;
    uint256 T = 1_800_000_000;

    function _warp(uint256 dt) internal {
        T += dt;
        vm.warp(T);
    }

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        feed = new PriceFeed(keeper);
        ex = new OutcomeExchange(IERC20(address(usdc)), feed);
        parlay = new Parlay(ex);
        address[4] memory who = [lp, alice, bob, address(this)];
        for (uint256 i; i < who.length; ++i) {
            usdc.mint(who[i], 1_000_000e6);
            vm.prank(who[i]);
            usdc.approve(address(ex), type(uint256).max);
            vm.prank(who[i]);
            usdc.approve(address(parlay), type(uint256).max);
        }
        _post(ID, 0.2e18);
        _post(ID2, 0.25e18);
        ex.createMarket(ID, uint64(T + 30 days), "Barcelona wins the 2026/27 Champions League");
        ex.createMarket(ID2, uint64(T + 30 days), "San Antonio Spurs win the 2026/27 NBA title");
        vm.prank(lp);
        ex.deposit(100_000e6);
    }

    function _post(uint32 id, uint128 px) internal {
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = id;
        p[0] = px;
        vm.prank(keeper);
        feed.post(ids, p, uint64(T));
    }

    function _solvent() internal view {
        // every USDC the contract holds is either vault cash or backing for shares
        uint256 owed = ex.cash();
        OutcomeExchange.MarketView[] memory ms = ex.markets();
        for (uint256 i; i < ms.length; ++i) owed += ms[i].pairs;
        require(usdc.balanceOf(address(ex)) == owed, "not solvent");
    }

    function _settle(uint32 id, uint128 f) internal {
        vm.prank(keeper);
        feed.postResult(id, f);
        _warp(1 days + 1);
        feed.finalize(id);
        ex.settle(id);
    }

    // ------------------------------------------------------------------ tests

    function test_buyPricedAroundHip4() public {
        (uint256 cost, uint256 fee) = ex.quoteBuy(ID, true, 1000e6);
        // 0.20 plus a little impact, plus 1%
        require(cost > 200e6 && cost < 202e6, "cost");
        require(fee == (cost + 99) / 100, "fee");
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
        _warp(901);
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
        vm.prank(keeper);
        feed.postResult(ID, 1e18);
        vm.prank(bob);
        feed.challenge(ID);
        vm.expectRevert(PriceFeed.WrongState.selector);
        feed.finalize(ID);
        vm.prank(keeper);
        feed.postResult(ID, 0);
        vm.prank(bob);
        vm.expectRevert(PriceFeed.WrongState.selector);
        feed.challenge(ID); // a replacement cannot be challenged
        _warp(1 days + 1);
        feed.finalize(ID);
        (bool fin, uint256 f) = feed.outcome(ID);
        require(fin && f == 0, "final No");
    }

    function test_keeperRotationIsTimelocked() public {
        feed.proposeKeeper(alice);
        vm.expectRevert(PriceFeed.BadTime.selector);
        feed.acceptKeeper();
        _warp(2 days);
        feed.acceptKeeper();
        require(feed.keeper() == alice, "keeper");
    }

    function test_onlyKeeperPosts() public {
        uint32[] memory ids = new uint32[](1);
        uint128[] memory p = new uint128[](1);
        ids[0] = ID;
        p[0] = 0.5e18;
        vm.prank(alice);
        vm.expectRevert(PriceFeed.NotKeeper.selector);
        feed.post(ids, p, uint64(T));
    }

    function test_cannotListUnpricedOutcome() public {
        vm.expectRevert(OutcomeExchange.Stale.selector);
        ex.createMarket(999, uint64(block.timestamp + 1 days), "fake");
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
        vm.prank(keeper);
        feed.postResult(ID, 1e18);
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
        vm.prank(keeper);
        feed.postResult(ID, 1e18);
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
        require(usdc.balanceOf(address(ex)) < 100, "only rounding dust left");
    }
}
