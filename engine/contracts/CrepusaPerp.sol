// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IStable {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address from, address to, uint256 v) external returns (bool);
}

interface ICrepusaBook {
    function prints(uint256 i) external view returns (uint64 printedAt, uint64 index, uint32 depth, uint32 open, bool thin);
    function counts() external view returns (uint256, uint256, uint256, uint256);
    function preview() external view returns (uint256 index, uint256 depth, uint256 open);
    function DEPTH() external view returns (uint256);
}

/// @title CrepusaPerp: a perpetual on the CrepusaBook GPU-hour index, settled in the stable token.
/// @notice Traders take long or short exposure to the price of one GPU-hour against an LP vault.
///   mark      the average of the last TWAP_PRINTS index prints (1 hour). Usable only when none of them is
///             thin, the newest is at most STALE old and the oldest at most TWAP_SPAN before it. Otherwise
///             the market is frozen: no new positions; closes and liquidations use the last good mark.
///             The mark moves at most MAX_MOVE_BPS from the last good mark per PRINT_EVERY that has passed,
///             so a burst of manipulated prints cannot jump it (however often it is poked, and for at most
///             MAX_STEPS intervals at once after a quiet spell). poke() (the keeper calls it after each print)
///             keeps the last good mark current.
///   price     mark moved by the skew (long size minus short size) over skewScale, plus a FEE_BPS fee.
///             The mark lags the book, so an opening long pays at least, and an opening short gets at most,
///             what the latest print and the live book already say. Nobody opens on a move everyone can see.
///   funding   accrues every second: rate = skew / skewScale x MAX_FUNDING_BPS per hour of notional.
///             The heavy side pays; the vault is the counterparty.
///   caps      MAX_LEVERAGE, open interest per side at most half of the vault, and an absolute cap.
/// Sizes use 6 decimals (1_000_000 = one GPU-hour). Prices are stable units per GPU-hour.
contract CrepusaPerp {
    uint256 public constant TWAP_PRINTS = 4; // 4 x 15 min = 1 hour
    uint256 public constant STALE = 30 minutes;
    uint256 public constant TWAP_SPAN = 2 hours; // oldest of the TWAP prints may be at most this far before the newest
    uint256 public constant MAX_MOVE_BPS = 200; // 2 % per print interval (about 8 % an hour): GPU rent does not move faster
    uint256 public constant MAX_STEPS = 4; // print intervals of movement allowed at once after a quiet spell
    uint256 public constant PRINT_EVERY = 15 minutes; // must match the book
    uint256 public constant LP_LOCK = 1 days; // after a deposit: no jumping in for one trader's loss
    uint256 public constant INITIAL_BPS = 1000; // equity right after opening: at least 10 % of notional
    uint256 public constant MAX_LEVERAGE = 5;
    uint256 public constant MAINT_BPS = 500; // 5 % of notional
    uint256 public constant FEE_BPS = 10;
    uint256 public constant MAX_FUNDING_BPS = 10; // per hour at full skew
    uint256 public constant LIQ_REWARD_BPS = 2000; // share of what is left that goes to the liquidator
    uint256 internal constant ONE = 1e6;

    IStable public immutable stable;
    ICrepusaBook public immutable book;
    uint256 public immutable skewScale; // size units
    uint256 public immutable sideCap; // max notional per side, stable units

    struct Position {
        bool isLong;
        uint256 size; // 6 decimals
        uint256 entry; // price per GPU-hour
        uint256 margin;
        int256 fundingAt; // funding index at open
    }

    mapping(address => Position) public positions;
    uint256 public longSize;
    uint256 public shortSize;
    uint256 public longCost; // sum size*entry/ONE
    uint256 public shortCost;

    uint256 public lpCash; // stable owned by the vault (excludes trader margin)
    uint256 public totalShares;
    mapping(address => uint256) public shares;
    mapping(address => uint64) public lockedUntil; // LP shares, LP_LOCK after the last deposit

    int256 public fundingIndex; // cumulative funding paid by a long per ONE size, stable units scaled 1e6
    uint64 public fundingAt;
    uint256 public lastGoodMark;
    uint64 public lastGoodAt;

    bool private locked;

    event Deposited(address indexed lp, uint256 amount, uint256 shares);
    event Withdrawn(address indexed lp, uint256 amount, uint256 shares);
    event Opened(address indexed trader, bool isLong, uint256 size, uint256 price, uint256 margin, uint256 fee);
    event Closed(address indexed trader, uint256 price, int256 pnl, int256 funding, uint256 payout);
    event Liquidated(address indexed trader, address indexed by, uint256 price, uint256 reward);

    error Bad();
    error Frozen();
    error Cap();
    error Healthy();
    error Locked();

    modifier nonReentrant() {
        if (locked) revert Bad();
        locked = true;
        _;
        locked = false;
    }

    constructor(IStable stable_, ICrepusaBook book_, uint256 skewScale_, uint256 sideCap_) {
        stable = stable_;
        book = book_;
        skewScale = skewScale_;
        sideCap = sideCap_;
        fundingAt = uint64(block.timestamp);
    }

    // ------------------------------------------------------------------ mark

    /// The 1-hour TWAP of the index, and whether it may be used for new positions.
    function mark() public view returns (uint256 price, bool live) {
        (, , uint256 n, ) = book.counts();
        if (n < TWAP_PRINTS) return (lastGoodMark, false);
        uint256 sum;
        uint64 newest;
        for (uint256 i; i < TWAP_PRINTS; i++) {
            (uint64 printedAt, uint64 idx, , , bool thin) = book.prints(n - 1 - i);
            if (thin || idx == 0) return (lastGoodMark, false);
            if (i == 0) newest = printedAt;
            sum += idx;
        }
        if (block.timestamp > newest + STALE) return (lastGoodMark, false);
        (uint64 oldest, , , , ) = book.prints(n - TWAP_PRINTS);
        if (newest > oldest + TWAP_SPAN) return (lastGoodMark, false);
        price = sum / TWAP_PRINTS;
        if (lastGoodMark > 0) {
            uint256 steps = (block.timestamp - lastGoodAt) / PRINT_EVERY; // 0: the mark has already moved in this interval
            if (steps > MAX_STEPS) steps = MAX_STEPS;
            uint256 maxMove = lastGoodMark * MAX_MOVE_BPS * steps / 10_000;
            if (price > lastGoodMark + maxMove) price = lastGoodMark + maxMove;
            else if (maxMove < lastGoodMark && price < lastGoodMark - maxMove) price = lastGoodMark - maxMove;
        }
        return (price, true);
    }

    /// Records the current mark as the last good one (anyone; the keeper calls it after every print).
    function poke() external {
        (, bool live) = mark();
        if (!live) revert Frozen();
        _mark();
    }

    function _mark() internal returns (uint256 price, bool live) {
        (price, live) = mark();
        if (live) {
            if (lastGoodMark == 0) {
                lastGoodMark = price;
                lastGoodAt = uint64(block.timestamp);
            } else {
                // whole intervals only: calling again cannot earn extra movement, nor push the next step back
                uint256 steps = (block.timestamp - lastGoodAt) / PRINT_EVERY;
                if (steps > 0) {
                    lastGoodMark = price;
                    lastGoodAt += uint64(steps * PRINT_EVERY);
                }
            }
        }
        if (price == 0) revert Frozen();
    }

    // ------------------------------------------------------------------ funding

    function fundingRate() public view returns (int256 bpsPerHour1e6) {
        int256 skew = int256(longSize) - int256(shortSize);
        int256 s = (skew * 1e6) / int256(skewScale);
        if (s > 1e6) s = 1e6;
        if (s < -1e6) s = -1e6;
        return s * int256(MAX_FUNDING_BPS); // bps x 1e6
    }

    function _accrue(uint256 price) internal {
        uint256 dt = block.timestamp - fundingAt;
        if (dt > 0) {
            // stable units (x1e6) a long pays per ONE size over dt
            fundingIndex += (fundingRate() * int256(price) * int256(dt)) / int256(10_000 * 1 hours);
            fundingAt = uint64(block.timestamp);
        }
    }

    // ------------------------------------------------------------------ LP vault

    /// Vault equity: cash minus what traders are up. Each side counts on its own, and losses are never
    /// counted before they are realized (a loss may exceed the loser's margin and never be collected).
    function vaultValue() public view returns (uint256) {
        (uint256 m, ) = mark();
        int256 longPnl = int256(longSize * m / ONE) - int256(longCost);
        int256 shortPnl = int256(shortCost) - int256(shortSize * m / ONE);
        uint256 owedOut = (longPnl > 0 ? uint256(longPnl) : 0) + (shortPnl > 0 ? uint256(shortPnl) : 0);
        return owedOut >= lpCash ? 0 : lpCash - owedOut;
    }

    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert Bad();
        uint256 v = vaultValue();
        if (totalShares > 0 && v == 0) revert Bad(); // the vault is wiped out: new money would only pay old claims
        uint256 s = totalShares == 0 ? amount : (amount * totalShares) / v;
        if (s == 0) revert Bad();
        lockedUntil[msg.sender] = uint64(block.timestamp + LP_LOCK);
        _pull(msg.sender, amount);
        lpCash += amount;
        totalShares += s;
        shares[msg.sender] += s;
        emit Deposited(msg.sender, amount, s);
    }

    /// Withdraws a share of the vault, as long as the net exposure (long minus short) stays within half of
    /// what is left. Hedged positions offset each other, so they cannot lock LPs in.
    function withdraw(uint256 s) external nonReentrant {
        if (s == 0 || s > shares[msg.sender]) revert Bad();
        if (block.timestamp < lockedUntil[msg.sender]) revert Locked();
        uint256 amount = (s * vaultValue()) / totalShares;
        shares[msg.sender] -= s;
        totalShares -= s;
        lpCash -= amount;
        (uint256 m, ) = mark();
        uint256 limit = vaultValue() / 2;
        uint256 net = longSize > shortSize ? longSize - shortSize : shortSize - longSize;
        if (net * m / ONE > limit) revert Cap();
        _push(msg.sender, amount);
        emit Withdrawn(msg.sender, amount, s);
    }

    // ------------------------------------------------------------------ trading

    /// What opening this position costs right now.
    function quote(bool isLong, uint256 size) public view returns (uint256 price, uint256 fee) {
        (uint256 m, ) = mark();
        (uint256 ref, ) = _entryRef(isLong, m);
        price = _price(ref, isLong, size);
        fee = (size * price / ONE) * FEE_BPS / 10_000;
    }

    /// The worst of mark, latest print and live book for the side being opened, and whether the live book is deep enough.
    function _entryRef(bool isLong, uint256 m) internal view returns (uint256 ref, bool deep) {
        ref = m;
        (, , uint256 n, ) = book.counts();
        if (n > 0) {
            (, uint64 idx, , , ) = book.prints(n - 1);
            if (idx > 0 && (isLong ? idx > ref : idx < ref)) ref = idx;
        }
        (uint256 next, uint256 depth, ) = book.preview();
        if (next > 0 && (isLong ? next > ref : next < ref)) ref = next;
        deep = depth >= book.DEPTH();
    }

    /// `m` moved by the average skew over the trade.
    function _price(uint256 m, bool isLong, uint256 size) internal view returns (uint256) {
        int256 before = int256(longSize) - int256(shortSize);
        int256 afterS = isLong ? before + int256(size) : before - int256(size);
        int256 avgSkew = (before + afterS) / 2;
        int256 p = int256(m) + (int256(m) * avgSkew) / int256(skewScale);
        if (p <= 0) p = 1;
        return uint256(p);
    }

    function open(bool isLong, uint256 size, uint256 margin, uint256 limitPrice) external nonReentrant {
        if (positions[msg.sender].size != 0 || size == 0 || margin == 0) revert Bad();
        (uint256 m, bool live) = _mark();
        if (!live) revert Frozen();
        _accrue(m);
        (uint256 ref, bool deep) = _entryRef(isLong, m);
        if (!deep) revert Frozen(); // the next print would be thin
        uint256 price = _price(ref, isLong, size);
        uint256 fee = (size * price / ONE) * FEE_BPS / 10_000;
        if (isLong ? price > limitPrice : price < limitPrice) revert Bad(); // slippage guard
        uint256 notional = size * price / ONE;
        if (notional > margin * MAX_LEVERAGE) revert Cap();
        uint256 limit = vaultValue() / 2;
        if (limit > sideCap) limit = sideCap;
        uint256 sideAfter = (isLong ? longSize : shortSize) + size;
        if (sideAfter * m / ONE > limit) revert Cap();
        _pull(msg.sender, margin + fee);
        lpCash += fee;
        positions[msg.sender] = Position(isLong, size, price, margin, fundingIndex);
        if (isLong) { longSize += size; longCost += notional; } else { shortSize += size; shortCost += notional; }
        // entered above (below) the mark: there must still be real margin left at the mark
        (int256 equity, , , ) = equityOf(msg.sender);
        if (equity < int256(notional * INITIAL_BPS / 10_000)) revert Cap();
        emit Opened(msg.sender, isLong, size, price, margin, fee);
    }

    /// Profit or loss and funding of a position at the current mark (before the close fee).
    function equityOf(address t) public view returns (int256 equity, int256 pnl, int256 funding, uint256 exitPrice) {
        Position memory p = positions[t];
        if (p.size == 0) return (0, 0, 0, 0);
        (uint256 m, ) = mark();
        exitPrice = _price(m, !p.isLong, p.size);
        int256 diff = int256(exitPrice) - int256(p.entry);
        pnl = (p.isLong ? diff : -diff) * int256(p.size) / int256(ONE);
        int256 fIdx = _pendingFundingIndex(m);
        int256 paidPerUnit = fIdx - p.fundingAt;
        funding = (p.isLong ? paidPerUnit : -paidPerUnit) * int256(p.size) / int256(ONE) / 1e6;
        equity = int256(p.margin) + pnl - funding;
    }

    function close(uint256 limitPrice) external nonReentrant {
        Position memory p = positions[msg.sender];
        if (p.size == 0) revert Bad();
        (uint256 m, ) = _mark();
        _accrue(m);
        (int256 equity, int256 pnl, int256 funding, uint256 price) = equityOf(msg.sender);
        if (p.isLong ? price < limitPrice : price > limitPrice) revert Bad();
        uint256 fee = (p.size * price / ONE) * FEE_BPS / 10_000;
        _remove(msg.sender, p);
        int256 payout = equity - int256(fee);
        uint256 out = payout > 0 ? uint256(payout) : 0;
        if (out > lpCash + p.margin) out = lpCash + p.margin; // profit is capped by what the vault holds
        // vault takes the margin and pays out what the trader is owed
        lpCash = lpCash + p.margin - out;
        if (out > 0) _push(msg.sender, out);
        emit Closed(msg.sender, price, pnl, funding, out);
    }

    /// Whether liquidate(t) would go through now (for keepers).
    function liquidatable(address t) external view returns (bool) {
        Position memory p = positions[t];
        if (p.size == 0) return false;
        (int256 equity, , , uint256 price) = equityOf(t);
        return equity < int256((p.size * price / ONE) * MAINT_BPS / 10_000);
    }

    function liquidate(address t) external nonReentrant {
        Position memory p = positions[t];
        if (p.size == 0) revert Bad();
        (uint256 m, ) = _mark();
        _accrue(m);
        (int256 equity, , , uint256 price) = equityOf(t);
        uint256 maint = (p.size * price / ONE) * MAINT_BPS / 10_000;
        if (equity >= int256(maint)) revert Healthy();
        _remove(t, p);
        uint256 left = equity > 0 ? uint256(equity) : 0;
        uint256 reward = left * LIQ_REWARD_BPS / 10_000;
        lpCash = lpCash + p.margin - reward;
        if (reward > 0) _push(msg.sender, reward);
        emit Liquidated(t, msg.sender, price, reward);
    }

    function _pendingFundingIndex(uint256 price) internal view returns (int256) {
        uint256 dt = block.timestamp - fundingAt;
        return fundingIndex + (fundingRate() * int256(price) * int256(dt)) / int256(10_000 * 1 hours);
    }

    function _remove(address t, Position memory p) internal {
        uint256 cost = p.size * p.entry / ONE;
        if (p.isLong) { longSize -= p.size; longCost -= cost; } else { shortSize -= p.size; shortCost -= cost; }
        delete positions[t];
    }

    function _pull(address from, uint256 v) internal {
        if (!stable.transferFrom(from, address(this), v)) revert Bad();
    }

    function _push(address to, uint256 v) internal {
        if (!stable.transfer(to, v)) revert Bad();
    }
}
