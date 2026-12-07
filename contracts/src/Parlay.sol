// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeExchange} from "./OutcomeExchange.sol";

interface IERC20A {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/// @notice Rolling parlays: 2 to 5 legs on different markets. The stake buys leg 1. When a leg
/// settles, anyone can roll: the winnings buy the next leg if it is still trading and its price
/// is at or below the leg's limit. Otherwise the winnings become cash the owner can claim.
/// A losing leg ends the parlay. Every buy goes through the exchange like any other trade.
contract Parlay {
    struct Leg {
        uint32 id;
        bool yes;
        uint128 maxPx; // 1e18, highest average price accepted for this leg, fee included
    }

    struct Ticket {
        address owner;
        uint8 legs;
        uint8 cur;
        uint8 status; // 0 live, 1 cash to claim, 2 lost, 3 claimed
        uint256 stake;
        uint256 shares; // shares held for the current leg
        uint256 cash;
    }

    OutcomeExchange public immutable ex;
    IERC20A public immutable usdc;

    Ticket[] internal tickets;
    mapping(uint256 => Leg[]) internal legsOf;
    mapping(address => uint256[]) internal byOwner;

    event Opened(uint256 indexed ticket, address indexed owner, uint256 stake, uint256 shares);
    event Rolled(uint256 indexed ticket, uint8 leg, uint256 payout, uint256 shares);
    event Lost(uint256 indexed ticket, uint8 leg);
    event Cashed(uint256 indexed ticket, uint8 leg, uint256 cash);
    event Claimed(uint256 indexed ticket, uint256 cash);

    error BadLegs();
    error PriceAboveLimit();
    error WrongState();
    error NotOwner();
    error NotSettled();
    error NeedsPrice();

    constructor(OutcomeExchange ex_) {
        ex = ex_;
        usdc = IERC20A(address(ex_.usdc()));
        usdc.approve(address(ex_), type(uint256).max);
    }

    function open(Leg[] calldata legs, uint256 stake, uint256 minShares) external returns (uint256 t) {
        if (legs.length < 2 || legs.length > 5) revert BadLegs();
        for (uint256 i; i < legs.length; ++i) {
            if (legs[i].maxPx == 0 || legs[i].maxPx > 1e18) revert BadLegs();
            for (uint256 j; j < i; ++j) if (legs[j].id == legs[i].id) revert BadLegs();
        }
        if (!usdc.transferFrom(msg.sender, address(this), stake)) revert WrongState();
        (uint256 n, uint256 spent) = ex.buyExactIn(legs[0].id, legs[0].yes, stake, minShares);
        if ((spent * 1e18) / n > legs[0].maxPx) revert PriceAboveLimit();
        if (stake > spent) usdc.transfer(msg.sender, stake - spent);

        t = tickets.length;
        tickets.push(Ticket(msg.sender, uint8(legs.length), 0, 0, spent, n, 0));
        for (uint256 i; i < legs.length; ++i) legsOf[t].push(legs[i]);
        byOwner[msg.sender].push(t);
        emit Opened(t, msg.sender, spent, n);
    }

    /// @notice Anyone can roll a ticket once its current leg has settled.
    function roll(uint256 t) external {
        Ticket storage k = tickets[t];
        if (k.status != 0) revert WrongState();
        Leg memory leg = legsOf[t][k.cur];
        OutcomeExchange.MarketView memory v = ex.marketView(leg.id);
        if (!v.settled) revert NotSettled();
        uint256 payout = leg.yes ? ex.redeemShares(leg.id, k.shares, 0) : ex.redeemShares(leg.id, 0, k.shares);
        k.shares = 0;
        if (payout == 0) {
            k.status = 2;
            emit Lost(t, k.cur);
            return;
        }
        if (k.cur + 1 == k.legs) return _cash(t, k, payout);

        Leg memory next = legsOf[t][k.cur + 1];
        // The next leg is still trading but nobody brought a fresh price: only the ticket's owner
        // may give up the roll and take the cash. Anyone else has to roll with prices (withPrices).
        OutcomeExchange.MarketView memory nv = ex.marketView(next.id);
        if (!nv.settled && block.timestamp < nv.closeTime && !nv.fresh && msg.sender != k.owner) revert NeedsPrice();
        uint256 n;
        try ex.quoteBuyExactIn(next.id, next.yes, payout) returns (uint256 q) {
            n = q;
        } catch {
            return _cash(t, k, payout);
        }
        if (n == 0) return _cash(t, k, payout);
        // check the price before buying: above the leg's limit, the winnings become cash instead
        try ex.quoteBuy(next.id, next.yes, n) returns (uint256 cost, uint256 fee) {
            if (((cost + fee) * 1e18) / n > next.maxPx) return _cash(t, k, payout);
        } catch {
            return _cash(t, k, payout);
        }
        try ex.buyExactIn(next.id, next.yes, payout, n) returns (uint256 got, uint256 spent) {
            k.cur += 1;
            k.shares = got;
            k.cash += payout - spent;
            emit Rolled(t, k.cur, payout, got);
        } catch {
            return _cash(t, k, payout);
        }
    }

    function _cash(uint256 t, Ticket storage k, uint256 payout) internal {
        k.cash += payout;
        k.status = 1;
        emit Cashed(t, k.cur, payout);
    }

    function claim(uint256 t) external {
        Ticket storage k = tickets[t];
        if (msg.sender != k.owner) revert NotOwner();
        if (k.status != 1 && !(k.status == 0 && k.cash > 0)) revert WrongState();
        uint256 c = k.cash;
        k.cash = 0;
        if (k.status == 1) k.status = 3;
        usdc.transfer(msg.sender, c);
        emit Claimed(t, c);
    }

    function ticket(uint256 t) external view returns (Ticket memory, Leg[] memory) {
        return (tickets[t], legsOf[t]);
    }

    function ticketCount() external view returns (uint256) {
        return tickets.length;
    }

    function ticketsOf(address o) external view returns (uint256[] memory) {
        return byOwner[o];
    }

    function count() external view returns (uint256) {
        return tickets.length;
    }

    /// @notice Submit signed prices to the feed, then run one call on this contract, in one
    /// transaction. `call` is any function of this contract, encoded; it runs as the caller.
    function withPrices(uint32[] calldata ids, uint128[] calldata px, uint64 observedAt, bytes calldata sigs, bytes calldata call)
        external
        returns (bytes memory out)
    {
        ex.feed().post(ids, px, observedAt, sigs);
        bool ok;
        (ok, out) = address(this).delegatecall(call);
        if (!ok) {
            assembly {
                revert(add(out, 32), mload(out))
            }
        }
    }
}
