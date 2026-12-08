// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice HIP-4 data on Elysium, brought onchain by whoever needs it.
/// Independent signers read each outcome's Yes mid from Hyperliquid's order book and sign it
/// offchain. Anyone (in practice the trader, in the same transaction as the trade) submits the
/// signed price; the contract checks the signatures. Nobody pays to keep prices onchain.
/// What a signed message can do is bounded:
///  - it is bound to this chain and this contract (EIP-712), and to one moment in time;
///  - a price older than MAX_AGE is not "fresh", and trading stops;
///  - an older price can never replace a newer one;
///  - THRESHOLD distinct signers must agree, so one leaked key is not enough when THRESHOLD > 1;
///  - a result opens a challenge window; a challenge cancels it once, and the replacement
///    needs both the signers and the owner;
///  - the signer set can only be replaced through a 2-day timelock, announced onchain;
///  - if a key leaks, the owner can freeze all prices at once, which stops trading and nothing else.
contract PriceFeed {
    /// A trader may use any signed price younger than this. Kept short on purpose: the longer it
    /// is, the longer someone can trade against the vault on a price the market has already left.
    uint256 public constant MAX_AGE = 45; // seconds
    /// After a challenge, only the owner can post the replacement for this long. Past it, anyone
    /// can, so a lost owner key can never leave a market unsettled.
    uint256 public constant OWNER_WINDOW = 3 days;
    uint256 public constant MAX_SKEW = 5; // a signer's clock may run this far ahead of the chain
    uint256 public constant CHALLENGE_WINDOW = 1 days;
    /// A challenge costs a bond in HYPE. It comes back if the replacement result differs from the one challenged,
    /// and goes to the owner if the replacement confirms it. Delaying a settlement for nothing is no longer free.
    uint256 public constant CHALLENGE_BOND = 0.25 ether;
    uint256 public constant SIGNER_TIMELOCK = 2 days;
    uint256 public constant MIN_PX = 0.005e18;
    uint256 public constant MAX_PX = 0.995e18;

    bytes32 public constant PRICES_TYPEHASH = keccak256("Prices(uint32[] ids,uint128[] px,uint64 observedAt)");
    bytes32 public constant RESULT_TYPEHASH = keccak256("Result(uint32 id,uint128 fraction,uint8 round)");
    bytes32 public constant MARKET_TYPEHASH = keccak256("Market(uint32 id,uint64 closeTime,bytes32 questionHash)");
    bytes32 public immutable DOMAIN_SEPARATOR;
    uint256 internal constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct Ref {
        uint128 px; // Yes price, 1e18
        uint64 observedAt; // when the signers read Hyperliquid
        uint64 postedAt;
    }

    struct Result {
        uint128 fraction; // 1e18: 1 = Yes, 0 = No, in between for partial settlement
        uint64 postedAt;
        bool posted;
        bool challenged; // the first posting was challenged
        bool reposted; // a replacement was posted, which cannot be challenged
        bool finalized;
        address challenger; // who posted the bond
        uint128 challengedFraction; // the result that was challenged
    }

    mapping(address => uint256) public bondOwed; // bonds waiting to be claimed

    address public owner;
    address[] internal signerList;
    mapping(uint256 => mapping(address => bool)) internal signerIn; // epoch => signer
    uint256 public epoch;
    uint256 public threshold;
    address[] internal pendingSigners;
    uint256 public pendingThreshold;
    uint64 public pendingSignersAt;
    /// @notice Set by the owner in an emergency (a leaked signing key). While true no price is
    /// accepted and no price is fresh, so trading stops everywhere. Splitting, merging, settling
    /// and redeeming keep working. Only a new signer set, after the timelock, lifts it.
    bool public frozen;

    mapping(uint32 => Ref) internal refs;
    mapping(uint32 => Result) public results;

    event ReferencePosted(uint32 indexed id, uint256 px, uint64 observedAt);
    event ResultPosted(uint32 indexed id, uint256 fraction, bool replacement);
    event ResultChallenged(uint32 indexed id, address indexed by);
    event ResultFinalized(uint32 indexed id, uint256 fraction);
    event SignersProposed(address[] signers, uint256 threshold, uint64 effectiveAt);
    event SignersChanged(address[] signers, uint256 threshold);
    event OwnerChanged(address owner);

    error NotOwner();
    error BadInput();
    error BadTime();
    error BadPrice();
    error BadSignature();
    error WrongState();
    error Frozen();

    event PricesFrozen();

    constructor(address[] memory signers_, uint256 threshold_) {
        owner = msg.sender;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Diogenes PriceFeed"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
        _setSigners(signers_, threshold_);
    }

    // ---------------- signatures ----------------

    /// @dev sigs holds 65-byte signatures (r, s, v), ordered by signer address ascending.
    function _check(bytes32 structHash, bytes calldata sigs) internal view {
        uint256 n = sigs.length / 65;
        if (sigs.length % 65 != 0 || n < threshold) revert BadSignature();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
        address last;
        for (uint256 i; i < n; ++i) {
            bytes32 r = bytes32(sigs[i * 65:i * 65 + 32]);
            bytes32 s = bytes32(sigs[i * 65 + 32:i * 65 + 64]);
            uint8 v = uint8(sigs[i * 65 + 64]);
            if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadSignature();
            address a = ecrecover(digest, v, r, s);
            if (a == address(0) || a <= last || !signerIn[epoch][a]) revert BadSignature();
            last = a;
        }
    }

    function signers() external view returns (address[] memory) {
        return signerList;
    }

    // ---------------- prices ----------------

    /// @notice Anyone can submit prices the signers signed. A price that is not newer than the
    /// stored one is skipped, so two traders submitting at once do not make each other fail.
    /// @param px Yes prices in 1e18, each between 0.005 and 0.995.
    function post(uint32[] calldata ids, uint128[] calldata px, uint64 observedAt, bytes calldata sigs) external {
        if (frozen) revert Frozen();
        if (ids.length != px.length || ids.length == 0) revert BadInput();
        if (observedAt > block.timestamp + MAX_SKEW || observedAt + MAX_AGE < block.timestamp) revert BadTime();
        _check(
            keccak256(
                abi.encode(PRICES_TYPEHASH, keccak256(abi.encodePacked(ids)), keccak256(abi.encodePacked(px)), observedAt)
            ),
            sigs
        );
        for (uint256 i; i < ids.length; ++i) {
            if (px[i] < MIN_PX || px[i] > MAX_PX) revert BadPrice();
            Ref storage r = refs[ids[i]];
            if (observedAt <= r.observedAt) continue;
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
        fresh = !frozen && r.observedAt != 0 && r.observedAt + MAX_AGE >= block.timestamp;
    }

    // ---------------- markets ----------------

    /// @notice Reverts unless the signers signed this market's close time and question, as they
    /// read them on Hyperliquid. Keeps anyone from listing an outcome under a misleading question.
    function checkMarket(uint32 id, uint64 closeTime, string calldata question, bytes calldata sigs) external view {
        _check(keccak256(abi.encode(MARKET_TYPEHASH, id, closeTime, keccak256(bytes(question)))), sigs);
    }

    // ---------------- results ----------------

    /// @notice Anyone can submit the result the signers signed (round 0). After a challenge, the
    /// replacement (round 1) has to be sent by the owner (or by anyone once OWNER_WINDOW has
    /// passed), and cannot be challenged.
    function postResult(uint32 id, uint128 fraction, bytes calldata sigs) external {
        if (fraction > 1e18) revert BadInput();
        Result storage r = results[id];
        if (r.finalized || r.posted) revert WrongState(); // a live posting can only be replaced after a challenge
        bool replacement;
        if (r.challenged) {
            if (r.reposted) revert WrongState();
            if (msg.sender != owner && block.timestamp <= r.postedAt + OWNER_WINDOW) revert NotOwner();
            r.reposted = true;
            replacement = true;
        }
        _check(keccak256(abi.encode(RESULT_TYPEHASH, id, fraction, replacement ? uint8(1) : uint8(0))), sigs);
        if (replacement) bondOwed[fraction == r.challengedFraction ? owner : r.challenger] += CHALLENGE_BOND;
        r.posted = true;
        r.fraction = fraction;
        r.postedAt = uint64(block.timestamp);
        emit ResultPosted(id, fraction, replacement);
    }

    /// @notice Anyone can challenge a first posting once, inside the window. It cancels the posting;
    /// the owner then submits a signed replacement that cannot be challenged.
    function challenge(uint32 id) external payable {
        if (msg.value != CHALLENGE_BOND) revert BadInput();
        Result storage r = results[id];
        if (!r.posted || r.challenged || r.finalized) revert WrongState();
        if (block.timestamp > r.postedAt + CHALLENGE_WINDOW) revert BadTime();
        r.challenged = true;
        r.challenger = msg.sender;
        r.challengedFraction = r.fraction;
        r.posted = false;
        r.postedAt = uint64(block.timestamp); // the owner's window to replace it starts now
        emit ResultChallenged(id, msg.sender);
    }

    /// @notice Collect a bond that came back to you (or, for the owner, bonds lost by wrong challenges).
    function claimBond() external {
        uint256 amount = bondOwed[msg.sender];
        if (amount == 0) revert BadInput();
        bondOwed[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert BadInput();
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

    // ---------------- signer rotation, timelocked ----------------

    function _setSigners(address[] memory list, uint256 threshold_) internal {
        if (list.length == 0 || threshold_ == 0 || threshold_ > list.length) revert BadInput();
        ++epoch;
        address last;
        for (uint256 i; i < list.length; ++i) {
            if (list[i] <= last) revert BadInput(); // ascending, no duplicates, no zero address
            last = list[i];
            signerIn[epoch][list[i]] = true;
        }
        signerList = list;
        threshold = threshold_;
        frozen = false;
        emit SignersChanged(list, threshold_);
    }

    /// @notice The owner's only emergency power: stop all prices at once. It cannot move funds,
    /// change a price, or be undone by the owner; a new signer set lifts it after the timelock.
    function freeze() external {
        if (msg.sender != owner) revert NotOwner();
        frozen = true;
        emit PricesFrozen();
    }

    function proposeSigners(address[] calldata list, uint256 threshold_) external {
        if (msg.sender != owner) revert NotOwner();
        if (list.length == 0 || threshold_ == 0 || threshold_ > list.length) revert BadInput();
        for (uint256 i = 1; i < list.length; ++i) if (list[i] <= list[i - 1]) revert BadInput(); // ascending
        if (list[0] == address(0)) revert BadInput();
        pendingSigners = list;
        pendingThreshold = threshold_;
        pendingSignersAt = uint64(block.timestamp + SIGNER_TIMELOCK);
        emit SignersProposed(list, threshold_, pendingSignersAt);
    }

    function acceptSigners() external {
        if (pendingSignersAt == 0 || block.timestamp < pendingSignersAt) revert BadTime();
        _setSigners(pendingSigners, pendingThreshold);
        delete pendingSigners;
        pendingThreshold = 0;
        pendingSignersAt = 0;
    }

    function transferOwnership(address o) external {
        if (msg.sender != owner) revert NotOwner();
        owner = o;
        emit OwnerChanged(o);
    }
}
