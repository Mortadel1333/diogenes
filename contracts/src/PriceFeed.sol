// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice HIP-4 data on Elysium. A keeper posts each outcome's Yes mid from Hyperliquid's
/// order book, and the result Hyperliquid publishes. Elysium cannot read HyperCore directly
/// yet, so the keeper is trusted; everything it posts is public and bounded:
///  - a price older than MAX_AGE is not "fresh", and trading stops;
///  - a result opens a challenge window; a challenge cancels it once, and the keeper must repost;
///  - the keeper can only be replaced through a 2-day timelock, announced onchain.
contract PriceFeed {
    uint256 public constant MAX_AGE = 900; // 15 minutes
    uint256 public constant CHALLENGE_WINDOW = 1 days;
    uint256 public constant KEEPER_TIMELOCK = 2 days;
    uint256 public constant MIN_PX = 0.005e18;
    uint256 public constant MAX_PX = 0.995e18;

    struct Ref {
        uint128 px; // Yes price, 1e18
        uint64 observedAt; // when the keeper read Hyperliquid
        uint64 postedAt;
    }

    struct Result {
        uint128 fraction; // 1e18: 1 = Yes, 0 = No, in between for partial settlement
        uint64 postedAt;
        bool posted;
        bool challenged; // the first posting was challenged
        bool reposted; // the keeper posted a replacement, which cannot be challenged
        bool finalized;
    }

    address public owner;
    address public keeper;
    address public pendingKeeper;
    uint64 public pendingKeeperAt;

    mapping(uint32 => Ref) internal refs;
    mapping(uint32 => Result) public results;

    event ReferencePosted(uint32 indexed id, uint256 px, uint64 observedAt);
    event ResultPosted(uint32 indexed id, uint256 fraction, bool replacement);
    event ResultChallenged(uint32 indexed id, address indexed by);
    event ResultFinalized(uint32 indexed id, uint256 fraction);
    event KeeperProposed(address keeper, uint64 effectiveAt);
    event KeeperChanged(address keeper);
    event OwnerChanged(address owner);

    error NotKeeper();
    error NotOwner();
    error BadInput();
    error BadTime();
    error BadPrice();
    error WrongState();

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address keeper_) {
        owner = msg.sender;
        keeper = keeper_;
        emit KeeperChanged(keeper_);
    }

    // ---------------- prices ----------------

    /// @param px Yes prices in 1e18, each between 0.005 and 0.995.
    function post(uint32[] calldata ids, uint128[] calldata px, uint64 observedAt) external onlyKeeper {
        if (ids.length != px.length || ids.length == 0) revert BadInput();
        if (observedAt > block.timestamp || observedAt + MAX_AGE < block.timestamp) revert BadTime();
        for (uint256 i; i < ids.length; ++i) {
            if (px[i] < MIN_PX || px[i] > MAX_PX) revert BadPrice();
            Ref storage r = refs[ids[i]];
            if (observedAt < r.observedAt) revert BadTime();
            r.px = px[i];
            r.observedAt = observedAt;
            r.postedAt = uint64(block.timestamp);
            emit ReferencePosted(ids[i], px[i], observedAt);
        }
    }

    /// @return px Yes price 1e18, observedAt, fresh (younger than MAX_AGE).
    function priceOf(uint32 id) public view returns (uint256 px, uint64 observedAt, bool fresh) {
        Ref memory r = refs[id];
        px = r.px;
        observedAt = r.observedAt;
        fresh = r.observedAt != 0 && r.observedAt + MAX_AGE >= block.timestamp;
    }

    // ---------------- results ----------------

    function postResult(uint32 id, uint128 fraction) external onlyKeeper {
        if (fraction > 1e18) revert BadInput();
        Result storage r = results[id];
        if (r.finalized) revert WrongState();
        bool replacement;
        if (!r.posted) {
            if (r.challenged) {
                if (r.reposted) revert WrongState();
                r.reposted = true;
                replacement = true;
            }
        } else {
            revert WrongState(); // a live posting can only be replaced after a challenge
        }
        r.posted = true;
        r.fraction = fraction;
        r.postedAt = uint64(block.timestamp);
        emit ResultPosted(id, fraction, replacement);
    }

    /// @notice Anyone can challenge a first posting once, inside the window. It cancels the posting;
    /// the keeper then posts a replacement that cannot be challenged.
    function challenge(uint32 id) external {
        Result storage r = results[id];
        if (!r.posted || r.challenged || r.finalized) revert WrongState();
        if (block.timestamp > r.postedAt + CHALLENGE_WINDOW) revert BadTime();
        r.challenged = true;
        r.posted = false;
        emit ResultChallenged(id, msg.sender);
    }

    function finalize(uint32 id) external {
        Result storage r = results[id];
        if (!r.posted || r.finalized) revert WrongState();
        if (block.timestamp <= r.postedAt + CHALLENGE_WINDOW) revert BadTime();
        r.finalized = true;
        emit ResultFinalized(id, r.fraction);
    }

    function outcome(uint32 id) external view returns (bool finalized, uint256 fraction) {
        Result memory r = results[id];
        return (r.finalized, r.fraction);
    }

    // ---------------- keeper rotation, timelocked ----------------

    function proposeKeeper(address k) external {
        if (msg.sender != owner) revert NotOwner();
        pendingKeeper = k;
        pendingKeeperAt = uint64(block.timestamp + KEEPER_TIMELOCK);
        emit KeeperProposed(k, pendingKeeperAt);
    }

    function acceptKeeper() external {
        if (pendingKeeperAt == 0 || block.timestamp < pendingKeeperAt) revert BadTime();
        keeper = pendingKeeper;
        pendingKeeper = address(0);
        pendingKeeperAt = 0;
        emit KeeperChanged(keeper);
    }

    function transferOwnership(address o) external {
        if (msg.sender != owner) revert NotOwner();
        owner = o;
        emit OwnerChanged(o);
    }
}
